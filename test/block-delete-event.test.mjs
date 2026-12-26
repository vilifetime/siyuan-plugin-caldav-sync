/**
 * 删块事件定点触发单测（2026-12-26）。
 *
 * 验证：
 *   ① 从 ws-main 的 transactions / deleted payload 中准确提取被删块 ID；
 *   ② 定点复核只对「事件点名 ∩ 已映射 todo」按 ID 查存在性，零 CalDAV 请求；
 *   ③ 块已不在 → 立即本地标 deleted+dirty；块还在 / 查询失败 / 截断 → 一条不删；
 *   ④ 事件漏派发时低频兜底 runBlockPreview 仍能删除；
 *   ⑤ index.ts 确实把 ws-main 事件接入定点触发，不依赖 2 秒防抖。
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import assert from "node:assert";

const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const root = path.resolve(here, "..");
const outDir = path.join(root, ".test-deleteevent");

execSync(
  `npx tsc src/core/block-sync.ts src/core/store.ts src/core/types.ts ` +
    `--outDir .test-deleteevent --module commonjs --target es2020 --moduleResolution node --esModuleInterop --skipLibCheck --strict false`,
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

function makeCaller(initRows, opts = {}) {
  let rows = initRows;
  const stmts = [];
  const caller = async (url, body) => {
    if (url !== "/api/query/sql") return { code: 0, msg: "", data: null };
    const stmt = body.stmt;
    stmts.push(stmt);
    if (!/FROM\s+blocks\b/i.test(stmt) || /COUNT\(/i.test(stmt)) return { code: 0, msg: "", data: [] };
    if (/^SELECT id FROM blocks\b/i.test(stmt)) {
      if (opts.existFailed) return { code: 1, msg: "内核查询失败", data: null };
      const idIn = /id\s+IN\s*\(([^)]+)\)/i.exec(stmt);
      const ids = new Set((idIn ? idIn[1] : "").split(",").map((x) => x.trim().replace(/^'|'$/g, "")));
      const data = rows.filter((r) => ids.has(String(r.id))).map((r) => ({ id: r.id }));
      return { code: 0, msg: "", data, truncated: opts.existTruncated === true };
    }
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
    return { code: 0, msg: "", data: hit, truncated: opts.truncated === true };
  };
  caller.stmts = stmts;
  caller.setRows = (r) => { rows = r; };
  return caller;
}

const offlineSync = {
  createItem: () => { throw new Error("定点删块不得调用 sync.createItem"); },
  updateItem: () => { throw new Error("定点删块不得调用 sync.updateItem"); },
  removeItem: () => { throw new Error("定点删块不得调用 sync.removeItem"); },
  syncAll: () => { throw new Error("定点删块不得调用 sync.syncAll"); }
};

function makeStore(s) {
  const store = new CalStore({
    loadData: async () => undefined,
    saveData: async () => {}
  });
  store.settings = s;
  let emits = 0;
  store.onChange(() => emits++);
  return { store, get emits() { return emits; } };
}

/** 给 store 塞一条已映射的 todo 条目 */
function mappedItem(blockId, over = {}) {
  return {
    uid: "uid-" + blockId,
    kind: "todo",
    summary: "[文档] 任务 " + blockId,
    blockId,
    blockText: "任务 " + blockId,
    dirty: false,
    ...over
  };
}

section("① extractDeletedBlockIds：兼容内核不同 payload 形态");

check("transactions 数组：只取 action=delete 的 id", () => {
  const ids = bsync.extractDeletedBlockIds({
    cmd: "transactions",
    data: [
      { action: "update", id: "b1", data: "..." },
      { action: "delete", id: "b2", data: null },
      { action: "insert", id: "b3" },
      { action: "delete", id: "b4" }
    ]
  });
  assert.deepEqual(ids, ["b2", "b4"]);
});

check("transactions JSON 字符串：正常解析", () => {
  const ids = bsync.extractDeletedBlockIds({
    cmd: "transactions",
    data: JSON.stringify([{ action: "delete", id: "b9" }])
  });
  assert.deepEqual(ids, ["b9"]);
});

check("transactions 嵌套 doOperations：展开提取", () => {
  const ids = bsync.extractDeletedBlockIds({
    cmd: "transactions",
    data: [{ doOperations: [{ action: "delete", id: "b7" }] }]
  });
  assert.deepEqual(ids, ["b7"]);
});

check("deleted 命令：兼容 data.id / data.ids", () => {
  assert.deepEqual(bsync.extractDeletedBlockIds({ cmd: "deleted", data: { id: "b1" } }), ["b1"]);
  assert.deepEqual(bsync.extractDeletedBlockIds({ cmd: "deleted", data: { ids: ["b1", "b2"] } }), ["b1", "b2"]);
  assert.deepEqual(bsync.extractDeletedBlockIds({ cmd: "deleted", data: "b3" }), ["b3"]);
});

check("removeDoc / removeBox 不提取（rootID/boxID 不是块 ID）", () => {
  assert.deepEqual(bsync.extractDeletedBlockIds({ cmd: "removeDoc", data: { ids: ["doc1"] } }), []);
  assert.deepEqual(bsync.extractDeletedBlockIds({ cmd: "removeBox", data: { box: "box1" } }), []);
});

check("无效 payload / 去重 / 上限", () => {
  assert.deepEqual(bsync.extractDeletedBlockIds(null), []);
  assert.deepEqual(bsync.extractDeletedBlockIds({ cmd: "transactions", data: "{bad json" }), []);
  assert.deepEqual(bsync.extractDeletedBlockIds({ cmd: "transactions", data: [{ action: "update", id: "b1" }] }), []);
  const many = Array.from({ length: 250 }, (_, i) => ({ action: "delete", id: "b" + i }));
  many.push({ action: "delete", id: "b0" });
  assert.strictEqual(bsync.extractDeletedBlockIds({ cmd: "transactions", data: many }).length, bsync.BLOCK_DELETE_CHECK_MAX_IDS);
});

section("② runBlockDeleteCheck：定点复核与保守边界");

check("块已删除 → 立即本地标 deleted+dirty，零 CalDAV 请求", async () => {
  const env = makeStore(settings());
  env.store.putAndEmit(mappedItem("b1"));
  const caller = makeCaller([]);
  const r = await bsync.runBlockDeleteCheck(
    { store: env.store, sync: offlineSync, caller },
    ["b1", "unmapped"]
  );
  assert.deepEqual(r, { checked: 1, deleted: 1 });
  const it = env.store.getAll().find((x) => x.blockId === "b1");
  assert.strictEqual(it.deleted, true);
  assert.strictEqual(it.dirty, true);
  assert.strictEqual(caller.stmts.length, 1);
  assert.ok(/^SELECT id FROM blocks\b/i.test(caller.stmts[0]));
});

check("块仍在（只是本轮没扫到）→ 不删", async () => {
  const env = makeStore(settings());
  env.store.putAndEmit(mappedItem("b1"));
  const caller = makeCaller([fakeBlock("b1", "任务 b1", "20261226100000")]);
  const r = await bsync.runBlockDeleteCheck({ store: env.store, sync: offlineSync, caller }, ["b1"]);
  assert.deepEqual(r, { checked: 1, deleted: 0 });
  assert.notStrictEqual(env.store.getAll()[0].deleted, true);
});

check("存在性查询失败 / 被截断 → 一条都不删", async () => {
  for (const opts of [{ existFailed: true }, { existTruncated: true }]) {
    const env = makeStore(settings());
    env.store.putAndEmit(mappedItem("b1"));
    const r = await bsync.runBlockDeleteCheck(
      { store: env.store, sync: offlineSync, caller: makeCaller([], opts) },
      ["b1"]
    );
    assert.deepEqual(r, { checked: 1, deleted: 0 });
    assert.notStrictEqual(env.store.getAll()[0].deleted, true);
  }
});

check("已标删条目不重复处理；总开关关闭时零查询", async () => {
  const env = makeStore(settings());
  env.store.putAndEmit(mappedItem("b1", { deleted: true }));
  const caller = makeCaller([]);
  const r = await bsync.runBlockDeleteCheck({ store: env.store, sync: offlineSync, caller }, ["b1"]);
  assert.deepEqual(r, { checked: 0, deleted: 0 });
  assert.strictEqual(caller.stmts.length, 0);

  const env2 = makeStore(settings({ blockSyncLiveScan: false }));
  env2.store.putAndEmit(mappedItem("b2"));
  const caller2 = makeCaller([]);
  const r2 = await bsync.runBlockDeleteCheck({ store: env2.store, sync: offlineSync, caller: caller2 }, ["b2"]);
  assert.deepEqual(r2, { checked: 0, deleted: 0 });
  assert.strictEqual(caller2.stmts.length, 0);
});

section("③ 与兜底轮询衔接、入口接线");

check("事件漏派发时 runBlockPreview 仍能删块（保留兜底）", async () => {
  const env = makeStore(settings());
  env.store.putAndEmit(mappedItem("b1"));
  const caller = makeCaller([]);
  const r = await bsync.runBlockPreview({ store: env.store, sync: offlineSync, caller });
  assert.strictEqual(r.deleted, 1);
  assert.strictEqual(env.store.getAll()[0].deleted, true);
});

check("index.ts 在 onWsMain 中调用定点触发，且不等待 2 秒防抖", () => {
  const idx = read("src/index.ts");
  const onWs = idx.slice(idx.indexOf("private onWsMain("), idx.indexOf("private scheduleLiveScan("));
  assert.ok(onWs.includes("extractDeletedBlockIds(detail)"), "应提取事件中的被删块 ID");
  assert.ok(onWs.includes("void this.runDeleteCheck(deletedIds)"), "应即时触发定点复核");
  assert.ok(onWs.indexOf("runDeleteCheck") < onWs.indexOf("scheduleLiveScan()"), "定点复核先于防抖排程");
  assert.ok(idx.includes("runBlockDeleteCheck("), "定点复核入口应接入 core");
});

await runAll();
console.log(`\n[PASS] block-delete-event：${pass} 项全通过`);
