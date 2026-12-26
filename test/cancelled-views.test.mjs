/**
 * 作废（CANCELLED）状态在日历四个视图中的显示一致性回归
 *
 * 2026-11-16 雄哥三张截图：文档里作废的任务块「xyz」——
 *   · 列表视图：删除线 + 灰色 ⓧ 圈 +（已作废）前缀 ✓
 *   · 月视图  ：只有一条普通蓝色空心圈，无删除线、无 ⓧ   ✗
 *   · 周/日   ：默认滚到当前时间，凌晨 04:00 的块被推到视口上方，看着像「不存在」
 *
 * 根因：monthChipHtml / renderWeekView 只判 `percent === 100` 的完成态，
 * 完全没有 CANCELLED 分支；CSS 里也只有 `.cal-list-row.is-cancelled` 一套样式。
 * 修复后四种视图共用同一套 is-cancelled / ⓧ 口径，且点 ⓧ 一律「恢复为待办」。
 *
 * ⚠️ 本文件用 jsdom 加载**构建产物**，跑全量前必须先 npm run build（顺序错=假绿）。
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setupBrowserDom, loadBuiltPlugin, seedStore, settle } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

setupBrowserDom();
const Mod = loadBuiltPlugin();
const PluginClass = Mod.default || Mod;
const plugin = new PluginClass({ app: { appId: "test" }, name: "siyuan-plugin-caldav-sync", i18n: {} });
await plugin.onload();
const reg = globalThis.__syRegistrations;
seedStore(plugin);

// 种子全部下线，只保留下面三条被测待办：否则月视图「一天超 3 条优先显示未来」
// 会把 04:00 的作废项挤掉，断言就变成假绿。
for (const it of plugin.store.getAll()) plugin.store.put({ ...it, deleted: true });

const now = new Date();
const p2 = (n) => (n < 10 ? "0" + n : String(n));
const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
const CAL = "http://127.0.0.1:5232/testuser/work/";

function seedTodo(uid, summary, status, percent, time) {
  plugin.store.put({
    uid,
    kind: "todo",
    calendarUrl: CAL,
    href: `${CAL}${uid}.ics`,
    etag: '"cv1"',
    summary,
    allDay: false,
    start: `${today}T${time}`,
    end: `${today}T${time}`,
    status,
    percent,
    dirty: false,
    deleted: false
  });
}
seedTodo("cv-xyz@test", "xyz", "CANCELLED", 0, "04:00:00");
seedTodo("cv-normal@test", "普通待办", "NEEDS-ACTION", 0, "05:00:00");
seedTodo("cv-done@test", "已完成待办", "COMPLETED", 100, "06:00:00");

const tabEl = document.createElement("div");
document.body.appendChild(tabEl);
plugin.openPanelTab("week");
const tabCustom = { element: tabEl, data: reg.lastOpenTab.custom.data };
reg.tab[0].init.call(tabCustom, tabCustom);
await settle(2);

const hostOf = (summary) =>
  Array.from(tabEl.querySelectorAll(".cal-chip, .cal-wk-block, .cal-list-row")).find((el) =>
    (el.textContent || "").includes(summary)
  );

function assertStates(viewName) {
  const xyz = hostOf("xyz");
  assert.ok(xyz, `${viewName}：作废项 xyz 必须渲染（不能整条消失）`);
  assert.ok(xyz.classList.contains("is-cancelled"), `${viewName}：作废项要挂 is-cancelled，实际 class="${xyz.className}"`);
  assert.ok(!xyz.classList.contains("is-done"), `${viewName}：作废不是完成，不该挂 is-done`);
  const check = xyz.querySelector(".cal-chip-check");
  assert.ok(check, `${viewName}：作废项要有 ⓧ 圈`);
  assert.ok(check.classList.contains("is-cancelled"), `${viewName}：ⓧ 圈要挂 is-cancelled`);
  assert.strictEqual(check.textContent.trim(), "✕", `${viewName}：圈内符号必须是 ✕`);
  assert.strictEqual(check.getAttribute("title"), "恢复为待办", `${viewName}：点 ⓧ 的语义必须是恢复为待办`);
  assert.ok(check.hasAttribute("data-toggle"), `${viewName}：作废待办的 ⓧ 应可点（走 data-toggle 恢复）`);

  const normal = hostOf("普通待办");
  assert.ok(normal, `${viewName}：普通待办应渲染`);
  assert.ok(!normal.classList.contains("is-cancelled"), `${viewName}：普通待办不该被误标作废`);
  assert.ok(!normal.classList.contains("is-done"), `${viewName}：普通待办不该被误标完成`);

  const done = hostOf("已完成待办");
  assert.ok(done, `${viewName}：已完成待办应渲染`);
  assert.ok(done.classList.contains("is-done"), `${viewName}：已完成待办应挂 is-done`);
  assert.ok(!done.classList.contains("is-cancelled"), `${viewName}：完成态不该同时被标作废`);
}

for (const spec of [
  { name: "月视图", viewMode: "month", listMode: false },
  { name: "周视图", viewMode: "week", listMode: false },
  { name: "日视图", viewMode: "day", listMode: false },
  { name: "列表视图", viewMode: "month", listMode: true }
]) {
  plugin.mainCtx.viewMode = spec.viewMode;
  plugin.mainCtx.listMode = spec.listMode;
  plugin.tabPanel?.refresh();
  await settle(2);
  assertStates(spec.name);
  console.log(`[cancelled-views] ${spec.name}：作废项带 is-cancelled + ✕，普通/完成态不受影响 ✓`);
}

// ---- 源码防漂移：三处渲染分支 + CSS + 浮层恢复语义，不许被后人「顺手清理」 ----
const css = readSrc("src/index.css");
assert.ok(css.includes(".cal-chip.is-cancelled .cal-chip-title"), "CSS 必须有月视图 chip 的作废删除线");
assert.ok(css.includes(".cal-wk-block.is-cancelled .cal-wk-block-title"), "CSS 必须有周视图块的作废删除线");
assert.ok(css.includes(".cal-chip.is-cancelled .cal-chip-check"), "CSS 必须有作废 ⓧ 圈的灰色实心样式");

const common = readSrc("src/ui/view-common.ts");
assert.ok(common.includes("const cancelled = it.status === STATUS_CANCELLED;"), "monthChipHtml 必须判 CANCELLED");
const week = readSrc("src/ui/view-week.ts");
assert.ok(
  (week.match(/const cancelled = .*STATUS_CANCELLED/g) || []).length >= 2,
  "周视图全天栏与时间块两处都要判 CANCELLED"
);
const popup = readSrc("src/ui/month-day-popup.ts");
assert.ok(popup.includes('if (target.status === "CANCELLED")'), "浮层点 ⓧ 必须走恢复为待办，不能调 toggleTodoDone 标成完成");
const panel = readSrc("src/ui/panel.ts");
assert.ok(panel.includes("const cancelled = ctx.store.get(key)?.status"), "就地勾选更新必须同步 is-cancelled");

console.log("\n[cancelled-views] 全部通过");
