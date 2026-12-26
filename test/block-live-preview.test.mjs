/**
 * 「实时扫描文档任务块」本地快显链路单测（issue #2 方案 A，2026-12-26）。
 *
 * 核心约束（逐条验证）：
 *   ① 只扫块、只改本地 store 并 emit —— 全程零 CalDAV 网络调用（sync 方法全部置雷）；
 *   ② 独立水位线 blockLiveWatermark，与主对账水位线互不干扰；
 *   ③ 截断 / 超上限 → 整轮跳过且不推进水位线（宁可少显，不可误伤）；
 *   ④ 与完整对账衔接：下一轮 runBlockSync 不会重复创建条目；
 *   ⑤ 设置开关、事件订阅、防抖、i18n 在源码/字典层面齐全。
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import assert from "node:assert";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const root = path.resolve(here, "..");
const outDir = path.join(root, ".test-livepreview");

execSync(
  `npx tsc src/core/block-sync.ts src/core/store.ts src/core/types.ts ` +
    `--outDir .test-livepreview --module commonjs --target es2020 --moduleResolution node --esModuleInterop --skipLibCheck --strict false`,
  { cwd: root, stdio: "inherit" }
);

const require = createRequire(import.meta.url);
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, "package.json"), JSON.stringify({ type: "commonjs" }));
const bsync = require(path.join(outDir, "block-sync.js"));
const { CalStore } = require(path.join(outDir, "store.js"));
const T = require(path.join(outDir, "types.js"));

const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
let pass = 0;
const pending = [];
const check = (name, fn) => pending.push({ name, fn });
const section = (title) => pending.push({ section: title });
const runAll = async () => {
  for (const c of pending) {
    if (c.section) { console.log(c.section); continue; }
    try { await c.fn(); pass++; console.log("  ✓ " + c.name); }
    catch (e) { console.log("  ✗ " + c.name + "\n    " + (e && e.message)); process.exitCode = 1; }
  }
};

const CAL = "http://127.0.0.1:5232/cal/todo/";
const settings = (over = {}) => ({
  ...T.DEFAULT_SETTINGS,
  blockSyncEnabled: true,
  blockSyncLiveScan: true,
  blockSyncScope: "all",
  blockSyncMarks: ["badge", "prefix"],
  blockSyncPrefix: "[文档]",
  accounts: [{
    id: "acc1", name: "A", enabled: true,
    serverUrl: "http://127.0.0.1:5232/", username: "u", password: "p",
    calendarPath: "", serverType: "caldav", channel: "auto", conflict: "server",
    pastDays: 90, futureDays: 370,
    calendars: [{ url: CAL, displayName: "待办", enabled: true }]
  }],
  ...over
});

const fakeBlock = (id, text, updated, over = {}) => ({
  id, content: text, markdown: `- [ ] ${text}`,
  root_id: "doc1", box: "box1", hpath: "/测试", updated, ...over
});

/** 假内核：只求值块扫描 SQL，如实还原 updated 过滤与可选的截断信号 */
function makeCaller(initRows, opts = {}) {
  let rows = initRows;
  let existRows = undefined; // 存在性查询的独立数据源（默认与 rows 一致）
  const stmts = [];
  const caller = async (url, body) => {
    if (url !== "/api/query/sql") return { code: 0, msg: "", data: null };
    const stmt = body.stmt;
    stmts.push(stmt);
    // 只关心带 updated 条件的块扫描语句（notebooks / 日记属性等范围查询不计入结果）
    if (!/FROM\s+blocks\b/i.test(stmt) || /COUNT\(/i.test(stmt)) return { code: 0, msg: "", data: [] };
    // 按 ID 查存在性（blocksExistById）：只 SELECT id，可独立模拟「块还在但本轮没扫到」
    if (/^SELECT id FROM blocks\b/i.test(stmt)) {
      if (opts.existFailed) return { code: 1, msg: "内核查询失败", data: null };
      const src = existRows || rows;
      const idIn = /id\s+IN\s*\(([^)]+)\)/i.exec(stmt);
      const ids = new Set((idIn ? idIn[1] : "").split(",").map((x) => x.trim().replace(/^'|'$/g, "")));
      const data = src.filter((r) => ids.has(String(r.id))).map((r) => ({ id: r.id }));
      return { code: 0, msg: "", data, truncated: opts.existTruncated === true };
    }
    // 按 ID 回读（scanTaskBlocksByIds）不带 updated 条件，如实还原
    const idIn = /id\s+IN\s*\(([^)]+)\)/i.exec(stmt);
    let hit;
    if (idIn) {
      const ids = new Set(idIn[1].split(",").map((x) => x.trim().replace(/^'|'$/g, "")));
      hit = rows.filter((r) => ids.has(String(r.id)));
    } else {
      const m = /updated\s*>\s*'(\d{14})'/.exec(stmt);
      const since = m ? m[1] : undefined;
      hit = rows.filter((r) => !since || !r.updated || String(r.updated) > since);
    }
    if (/mark\s*=\s*'0'/i.test(stmt)) hit = hit.filter((r) => r.mark !== "1");
    const truncated = opts.truncated === true;
    return { code: 0, msg: "", data: truncated ? hit.slice(0, 64) : hit, truncated };
  };
  caller.stmts = stmts;
  caller.setRows = (r) => { rows = r; };
  caller.setExistRows = (r) => { existRows = r; };
  return caller;
}

/** 快显链路的假 SyncEngine：任何网络方法被调用都直接炸 */
const offlineSync = {
  createItem: () => { throw new Error("快显链路不得调用 sync.createItem"); },
  updateItem: () => { throw new Error("快显链路不得调用 sync.updateItem"); },
  removeItem: () => { throw new Error("快显链路不得调用 sync.removeItem"); },
  syncAll: () => { throw new Error("快显链路不得调用 sync.syncAll"); }
};

/** 完整对账用的假 SyncEngine：模拟「上传成功 → 清 dirty、补 etag」 */
function makeOnlineSync(store) {
  const calls = { create: 0, update: 0, remove: 0 };
  const done = (item) => {
    item.dirty = false;
    item.etag = '"etag-' + item.uid + '"';
    store.putAndEmit(item);
    return Promise.resolve();
  };
  return {
    calls,
    createItem: (item) => { calls.create++; return done(item); },
    updateItem: (item) => { calls.update++; return done(item); },
    removeItem: (item) => { calls.remove++; return done(item); }
  };
}

function makeStore(s) {
  let saved = undefined;
  const store = new CalStore({
    loadData: async () => saved,
    saveData: async (d) => { saved = d; }
  });
  store.settings = s;
  let emits = 0;
  store.onChange(() => emits++);
  return {
    store,
    get saved() { return saved; },
    get emits() { return emits; },
    async reload() { await store.load(); store.onChange(() => emits++); }
  };
}

section("① 开关与本地快显（零网络、只改 store）");

check("默认开启实时扫描；总开关/实时开关任一关闭都不扫块", async () => {
  assert.strictEqual(T.DEFAULT_SETTINGS.blockSyncLiveScan, true);
  for (const over of [{ blockSyncEnabled: false }, { blockSyncLiveScan: false }]) {
    const env = makeStore(settings(over));
    const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
    const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
    assert.strictEqual(r.scanned, 0);
    assert.strictEqual(r.created, 0);
    assert.strictEqual(env.store.getAll().length, 0);
    assert.strictEqual(caller.stmts.length, 0);
  }
});

check("首次快显：新块落成本地 dirty 条目并 emit，sync 一次都没碰", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([
    fakeBlock("b1", "写周报", "20261226100000"),
    fakeBlock("b2", "交预算", "20261226100100")
  ]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.created, 2);
  assert.strictEqual(r.updated, 0);
  assert.ok(env.emits >= 2, "每条新条目都要 emit 刷新视图");
  const items = env.store.getAll();
  assert.strictEqual(items.length, 2);
  for (const it of items) {
    assert.strictEqual(it.kind, "todo");
    assert.strictEqual(it.dirty, true, "留待下一轮 syncAll 的 pushDirty 上传");
    assert.ok(it.blockId && it.blockText && it.summary && it.uid && it.href);
    assert.ok(it.summary.startsWith("[文档]"));
  }
  assert.ok(typeof env.store.blockLiveWatermark === "number");
  assert.strictEqual(env.store.blockScanWatermark, undefined, "不得污染主对账水位线");
});

check("增量轮只扫水位线之后变动的块，不重复创建", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  const before = caller.stmts.length;
  // 模拟 3 秒后用户又写了一个块；更新时刻必须晚于水位线回退 2 秒
  const wm = env.store.blockLiveWatermark;
  const fmt = (ms) => {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  };
  caller.stmts.length = 0;
  caller.rows = null; // 防误用：改数据一律走 setRows
  caller.setRows([fakeBlock("b1", "写周报", "20261226100000"), fakeBlock("b2", "新任务", fmt(wm + 3000))]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.created, 1);
  assert.ok(caller.stmts.some((s) => /updated\s*>/.test(s)), "增量轮应带 updated 条件");
  assert.ok(before > 0);
  assert.strictEqual(env.store.getAll().length, 2);
});

check("块文字 / 完成态变化 → 就地更新本地条目并保持 dirty，不新建、不联网", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  const wm = env.store.blockLiveWatermark;
  const d = new Date(wm + 3000);
  const p = (n) => String(n).padStart(2, "0");
  const later = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  caller.setRows([{ ...fakeBlock("b1", "写周报（改）", later), markdown: `- [x] 写周报（改）`, state: "done" }]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.created, 0);
  assert.strictEqual(r.updated, 1);
  const it = env.store.getAll()[0];
  assert.strictEqual(it.summary, "[文档]写周报（改）");
  assert.strictEqual(it.blockState, "done");
  assert.strictEqual(it.blockChecked, true);
  assert.strictEqual(it.status, "COMPLETED");
  assert.strictEqual(it.dirty, true);
  assert.strictEqual(env.store.getAll().length, 1);
});

check("无变化轮不产生动作，不影响已有条目的 dirty 标记", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  const emits = env.emits;
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.created, 0);
  assert.strictEqual(r.updated, 0);
  assert.strictEqual(env.emits, emits);
  assert.strictEqual(env.store.getAll()[0].dirty, true);
});

section("② 安全边界（截断 / 超上限 / 范围变更 / 无日历）");

check("内核截断 → 整轮跳过、不推进水位线、不落条目", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")], { truncated: true });
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(r.created, 0);
  assert.strictEqual(env.store.blockLiveWatermark, undefined);
  assert.strictEqual(env.store.getAll().length, 0);
  assert.ok(r.errors.length);
});

check("改动条数超过上限 → 整轮跳过，留给带数量告警的完整对账", async () => {
  const overLimit = bsync.BLOCK_PREVIEW_MAX_CHANGES + 1;
  const rows = Array.from({ length: overLimit }, (_, i) => fakeBlock("b" + i, "任务" + i, "20261226100000"));
  const env = makeStore(settings());
  const caller = makeCaller(rows);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(r.created, 0);
  assert.strictEqual(env.store.getAll().length, 0);
  assert.strictEqual(env.store.blockLiveWatermark, undefined);
  assert.ok(r.message);
});

check("扫描范围变了 → 快显水位线作废，退回全量；主水位线不受影响", async () => {
  const env = makeStore(settings({ blockSyncScope: "notebooks", blockSyncNotebooks: ["nb1"] }));
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.ok(env.store.blockLiveScopeSig);
  const oldSig = env.store.blockLiveScopeSig;
  env.store.settings.blockSyncNotebooks = ["nb2"];
  caller.stmts.length = 0;
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.ok(caller.stmts.some((s) => /updated\s*>\s*'/.test(s)) === false, "范围变化轮应是全量（不带 updated 条件）");
  assert.notStrictEqual(env.store.blockLiveScopeSig, oldSig);
});

check("没有可用日历 → 返回明确错误，不建本地条目", async () => {
  const env = makeStore(settings({ accounts: [] }));
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.ok(r.errors.length);
  assert.strictEqual(r.created, 0);
  assert.strictEqual(env.store.getAll().length, 0);
});

section("③ 落盘 / 与完整对账衔接");

check("快显水位线与范围签名随 store.persist 落盘，重载后恢复", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  await env.store.persist();
  assert.strictEqual(env.saved.sync.blockLiveWatermark, env.store.blockLiveWatermark);
  assert.strictEqual(env.saved.sync.blockLiveScopeSig, env.store.blockLiveScopeSig);
  const env2 = new CalStore({ loadData: async () => env.saved, saveData: async () => {} });
  await env2.load();
  assert.strictEqual(env2.blockLiveWatermark, env.store.blockLiveWatermark);
  assert.strictEqual(env2.blockLiveScopeSig, env.store.blockLiveScopeSig);
});

check("快显建条目后跑完整 runBlockSync：不重复创建、主水位线独立推进", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  const preview = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(preview.created, 1);
  const onlineSync = makeOnlineSync(env.store);
  // 完整对账第一步：pushDirty 把本地脏条目上传（模拟 syncAll 的做法）
  for (const it of env.store.dirtyItems()) await onlineSync.createItem(it);
  assert.strictEqual(onlineSync.calls.create, 1);
  const full = await bsync.runBlockSync({ store: env.store, sync: onlineSync, caller });
  assert.strictEqual(full.created, 0, "已快显并上传的块不得被重复创建");
  assert.strictEqual(full.deleted, 0);
  assert.ok(typeof env.store.blockScanWatermark === "number", "完整对账推进自己的主水位线");
  assert.ok(env.store.blockLiveWatermark, "快显水位线仍独立保留");
});

section("④ 开关 / 事件 / 防抖 / 字典（源码级防漂移）");

check("设置区有「实时扫描文档任务块」开关，保存时读取并通知入口启停", () => {
  const dlg = read("src/ui/settings-dialog.ts");
  assert.match(dlg, /<span>\$\{_t\("实时扫描文档任务块"\)\}<\/span>/);
  assert.match(dlg, /data-s="blockSyncLiveScan"/);
  assert.match(dlg, /s\.blockSyncLiveScan = !!\(\$\("input\[data-s='blockSyncLiveScan'\]"\)/);
  assert.match(dlg, /ctx\.reconcileLiveScan\?\.\(\)/);
});

check("入口订阅 ws-main、2 秒防抖、5 秒兜底轮询，并在 onunload 清理", () => {
  const idx = read("src/index.ts");
  assert.match(idx, /this\.eventBus\.on\("ws-main"/);
  assert.match(idx, /BLOCK_PREVIEW_DEBOUNCE_MS/);
  assert.match(idx, /BLOCK_PREVIEW_POLL_MS/);
  assert.match(idx, /private reconcileLiveScan\(\): void/);
  assert.match(idx, /reconcileLiveScan: \(\) => self\.reconcileLiveScan\(\)/);
  assert.match(idx, /if \(this\.liveScanPoll\) \{ clearInterval\(this\.liveScanPoll\); this\.liveScanPoll = null; \}/);
  assert.match(idx, /this\.store\.blockLiveRecentIds = \[\];/);
  assert.strictEqual(bsync.BLOCK_PREVIEW_DEBOUNCE_MS, 2000);
  assert.strictEqual(bsync.BLOCK_PREVIEW_POLL_MS, 5000);
  assert.strictEqual(bsync.BLOCK_LIVE_RECENT_MAX, 200);
});

check("中英字典同步且含四条新增文案（815 键）", () => {
  const zh = JSON.parse(read("src/i18n/zh_CN.json"));
  const en = JSON.parse(read("src/i18n/en_US.json"));
  assert.strictEqual(Object.keys(zh).length, 815);
  assert.strictEqual(Object.keys(en).length, 815);
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.strictEqual(zh["实时扫描文档任务块"], "实时扫描文档任务块");
  assert.match(en["实时扫描文档任务块"], /Live-scan/);
  const hint = "开启后在文档里写下或修改任务块，约 2 秒内就会显示在插件列表中（仅本地快显，不立即上传 CalDAV；云端同步仍按定时同步或手动同步进行）";
  assert.strictEqual(zh[hint], hint);
  assert.ok(!/[\u4e00-\u9fff]/.test(en[hint]));
});

section("⑤ updated 停滞导致文字截断的自动修正（2026-12-26 实测）");

check("块补字但 updated 不前进 → 下一轮按 ID 回读自动修正为完整文字，零联网", async () => {
  const env = makeStore(settings());
  const stamp = "20261226210015";
  const caller = makeCaller([fakeBlock("b3", "这是一个测试", stamp)]);
  const r1 = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r1.created, 1);
  assert.strictEqual(env.store.getAll()[0].summary, "[文档]这是一个测试");

  // 用户继续输入「的文档块3」，但内核 updated 仍停在创建时刻
  caller.setRows([fakeBlock("b3", "这是一个测试的文档块3", stamp)]);
  caller.stmts.length = 0;
  const r2 = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r2.created, 0);
  assert.strictEqual(r2.updated, 1, "按 ID 回读应发现文字差异并就地更新");
  const it = env.store.getAll()[0];
  assert.strictEqual(it.summary, "[文档]这是一个测试的文档块3");
  assert.strictEqual(it.blockText, "这是一个测试的文档块3");
  assert.strictEqual(it.dirty, true);
  assert.strictEqual(env.store.getAll().length, 1);
  assert.ok(
    caller.stmts.some((s) => /id\s+IN\s*\('b3'\)/.test(s) && !/updated\s*>/.test(s)),
    "必须存在不带 updated 条件的按 ID 精确回读"
  );
});

check("recent 集合自然收敛：稳定且已上传的块移出，不再每轮回读", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.ok(env.store.blockLiveRecentIds.includes("b1"));
  // 模拟下轮同步上传成功 → dirty 清零
  const onlineSync = makeOnlineSync(env.store);
  for (const it of env.store.dirtyItems()) await onlineSync.createItem(it);
  caller.stmts.length = 0;
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.ok(!env.store.blockLiveRecentIds.includes("b1"), "稳定块应移出近期集合");
  caller.stmts.length = 0;
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.ok(
    !caller.stmts.some((s) => /SELECT id, content/.test(s) && /id\s+IN\s*\('b1'\)/.test(s)),
    "移出后不再按 ID 回读内容（存在性复核属删块检测，另计）"
  );
});

check("完整同步链路也能自愈 updated 停滞（不依赖实时扫描开关）", async () => {
  const env = makeStore(settings({ blockSyncLiveScan: false }));
  const stamp = "20261226210015";
  const caller = makeCaller([fakeBlock("b3", "这是一个测试", stamp)]);
  const ev = { store: env.store, sync: offlineSync, caller };
  // 用临时打开快显的方式建一条半成品条目（模拟用户此前开过开关）
  env.store.settings.blockSyncLiveScan = true;
  await bsync.runBlockPreview(ev);
  assert.strictEqual(env.store.getAll()[0].summary, "[文档]这是一个测试");
  env.store.settings.blockSyncLiveScan = false;
  // 内核补字、updated 不动；直接跑完整对账
  caller.setRows([fakeBlock("b3", "这是一个测试的文档块3", stamp)]);
  const onlineSync = makeOnlineSync(env.store);
  const full = await bsync.runBlockSync({ store: env.store, sync: onlineSync, caller });
  assert.strictEqual(full.created, 0);
  assert.ok(full.updated >= 1, "按 ID 回读的漂移块应推送最新文字");
  assert.strictEqual(env.store.getAll()[0].summary, "[文档]这是一个测试的文档块3");
});

check("范围收紧后，已映射的活跃块仍按 ID 回读修正（范围中性）", async () => {
  const env = makeStore(settings({ blockSyncScope: "notebooks", blockSyncNotebooks: ["nb1"] }));
  const stamp = "20261226210015";
  const caller = makeCaller([fakeBlock("b3", "这是一个测试", stamp)]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  caller.setRows([fakeBlock("b3", "这是一个测试的文档块3", stamp)]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.updated, 1);
  assert.strictEqual(env.store.getAll()[0].summary, "[文档]这是一个测试的文档块3");
});

check("blockLiveRecentIds 随 store.persist 落盘并在重载后恢复", async () => {
  const env = makeStore(settings());
  const caller = makeCaller([fakeBlock("b1", "写周报", "20261226100000")]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  await env.store.persist();
  assert.deepEqual(env.saved.sync.blockLiveRecentIds, ["b1"]);
  await env.reload();
  assert.deepEqual(env.store.blockLiveRecentIds, ["b1"]);
});

section("⑥ 删块 → 待办消失（按 ID 复核存在性，保守防误删）");

check("删掉任务块 → 下一轮快显本地标删、视图隐藏、零联网；不重复删", async () => {
  const env = makeStore(settings());
  const rows = [fakeBlock("b1", "写周报", "20261226100000"), fakeBlock("b2", "交预算", "20261226100000")];
  const caller = makeCaller(rows);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(env.store.getAll().length, 2);

  caller.setRows([rows[0]]); // b2 从内核消失
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.deleted, 1);
  assert.strictEqual(r.created, 0);
  assert.strictEqual(r.updated, 0);
  const b2 = env.store.getAll().find((it) => it.blockId === "b2");
  assert.strictEqual(b2.deleted, true, "视图按 deleted 过滤，待办立即消失");
  assert.strictEqual(b2.dirty, true, "由下一轮 syncAll 的 pushDirty 统一发 DELETE");
  assert.ok(env.store.deletedItems().some((it) => it.blockId === "b2"));
  assert.ok(caller.stmts.some((s) => /^SELECT id FROM blocks\b/i.test(s) && /id\s+IN\s*\('b2'\)/.test(s)));

  const r2 = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r2.deleted, 0, "已标删条目不重复处理");
});

check("块仍在但本轮没扫到（范围外）→ 按 ID 复核命中，绝不误删", async () => {
  const env = makeStore(settings({ blockSyncScope: "notebooks", blockSyncNotebooks: ["nb1"] }));
  const b1 = fakeBlock("b1", "写周报", "20261226100000");
  const b2 = fakeBlock("b2", "范围外任务", "20261226100000", { box: "nb2" });
  const caller = makeCaller([b1, b2]);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  // 本轮扫描只看到 b1，但存在性查询表明 b2 仍在（只是不在扫描范围）
  caller.setRows([b1]);
  caller.setExistRows([b1, b2]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.deleted, 0);
  assert.strictEqual(env.store.getAll().find((it) => it.blockId === "b2").deleted, undefined);
});

check("存在性查询失败 / 被截断 → 本轮一条都不删，水位线不推进", async () => {
  for (const opts of [{ existFailed: true }, { existTruncated: true }]) {
    const env = makeStore(settings());
    const rows = [fakeBlock("b1", "写周报", "20261226100000")];
    const caller = makeCaller(rows, opts);
    await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
    const wm = env.store.blockLiveWatermark;
    caller.setRows([]);
    const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
    assert.strictEqual(r.deleted, 0);
    assert.strictEqual(r.skipped, true);
    assert.strictEqual(env.store.getAll()[0].deleted, undefined);
    assert.strictEqual(env.store.blockLiveWatermark, wm);
    assert.ok(r.errors.length);
  }
});

check("一轮删除超过 BLOCK_PREVIEW_MAX_DELETIONS → 整轮跳过，交给带告警的完整对账", async () => {
  const n = bsync.BLOCK_PREVIEW_MAX_DELETIONS + 1;
  const rows = Array.from({ length: n }, (_, i) => fakeBlock("b" + i, "任务" + i, "20261226100000"));
  const env = makeStore(settings());
  const caller = makeCaller(rows);
  await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  const wm = env.store.blockLiveWatermark;
  caller.setRows([]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.skipped, true);
  assert.strictEqual(r.deleted, 0);
  assert.strictEqual(env.store.blockLiveWatermark, wm);
  assert.strictEqual(env.store.deletedItems().length, 0);
});

check("入口在 r.deleted 时也刷新面板并重排提醒；云端 DELETE 走 pushDirty 且容忍 404", () => {
  const idx = read("src/index.ts");
  assert.match(idx, /if \(r\.created \|\| r\.updated \|\| r\.deleted\)/);
  const sync = read("src/core/sync.ts");
  assert.match(sync, /for \(const item of this\.store\.deletedItems\(\)\)/);
  const caldav = read("src/core/caldav.ts");
  assert.match(caldav, /res\.status >= 400 && res\.status !== 404/);
});

await runAll();
console.log(`\n[PASS] block-live-preview：${pass} 项全通过`);
