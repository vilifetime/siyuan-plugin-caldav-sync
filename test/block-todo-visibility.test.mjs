/**
 * 「视图中显示文档任务块待办」开关回归
 *
 * 2026-11-17 雄哥要求在日历筛选浮层「把日程与待办插入日记」上方加一个开关，
 * 控制所有视图是否显示由**文档任务块**映射来的待办（kind=todo 且 blockId 非空）。
 * 与既有「日历视图中显示待办任务」正交：那个挡的是待办这种 kind，
 * 这个只挡块来源的待办；不删数据、不影响同步与插入日记。
 *
 * 三处收集入口统一走 core/block-todo.ts 的 isBlockTodo：
 *   ① panel.ts visibleOccurrences → 日历视图（年/月/周/日/列表）
 *   ② view-task.ts 自己的 getAll() → 任务视图
 *   ③ panel.ts renderDockList   → Dock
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

// 种子全部下线，只留下面三条被测条目（沿用 cancelled-views 的隔离手法）
for (const it of plugin.store.getAll()) plugin.store.put({ ...it, deleted: true });

const now = new Date();
const p2 = (n) => (n < 10 ? "0" + n : String(n));
const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
const CAL = "http://127.0.0.1:5232/testuser/work/";

function seedItem(uid, summary, kind, start, end, blockId) {
  plugin.store.put({
    uid,
    kind,
    calendarUrl: CAL,
    href: `${CAL}${uid}.ics`,
    etag: '"btv1"',
    summary,
    allDay: false,
    start: `${today}T${start}`,
    end: `${today}T${end}`,
    status: kind === "todo" ? "NEEDS-ACTION" : undefined,
    percent: kind === "todo" ? 0 : undefined,
    blockId,
    dirty: false,
    deleted: false
  });
}
const BLOCK_TODO = "块待办xyz";
const NATIVE_TODO = "原生待办";
const EVENT = "日程事件";
seedItem("bt-block@test", BLOCK_TODO, "todo", "08:00:00", "08:00:00", "blk-bt-1");
seedItem("bt-native@test", NATIVE_TODO, "todo", "10:00:00", "10:00:00", undefined);
seedItem("bt-event@test", EVENT, "event", "12:00:00", "13:00:00", "blk-bt-2");

const tabEl = document.createElement("div");
document.body.appendChild(tabEl);
plugin.openPanelTab("week");
const tabCustom = { element: tabEl, data: reg.lastOpenTab.custom.data };
reg.tab[0].init.call(tabCustom, tabCustom);
await settle(2);

const hosts = () => Array.from(tabEl.querySelectorAll(".cal-chip, .cal-wk-block, .cal-list-row, .cal-task"));
const has = (summary) => hosts().some((el) => (el.textContent || "").includes(summary));

// ---------------------------------------------------- ① 默认开：老数据兼容
for (const spec of [
  { name: "周视图", viewMode: "week", listMode: false },
  { name: "月视图", viewMode: "month", listMode: false },
  { name: "日视图", viewMode: "day", listMode: false },
  { name: "列表视图", viewMode: "month", listMode: true },
  { name: "任务视图", viewMode: "task", listMode: false }
]) {
  plugin.mainCtx.viewMode = spec.viewMode;
  plugin.mainCtx.listMode = spec.listMode;
  plugin.tabPanel?.refresh();
  await settle(2);
  assert.ok(has(BLOCK_TODO), `${spec.name}：默认开时块待办必须显示（老数据兼容）`);
  assert.ok(has(NATIVE_TODO), `${spec.name}：原生待办应显示`);
  console.log(`[block-todo-visibility] ${spec.name} 默认开：块待办可见 ✓`);
}

// ---------------------------------------------------- ② 关掉：各视图都不显示块待办
plugin.store.settings.showBlockTodosInViews = false;
for (const spec of [
  { name: "周视图", viewMode: "week", listMode: false },
  { name: "月视图", viewMode: "month", listMode: false },
  { name: "日视图", viewMode: "day", listMode: false },
  { name: "列表视图", viewMode: "month", listMode: true },
  { name: "任务视图", viewMode: "task", listMode: false }
]) {
  plugin.mainCtx.viewMode = spec.viewMode;
  plugin.mainCtx.listMode = spec.listMode;
  plugin.tabPanel?.refresh();
  await settle(2);
  assert.ok(!has(BLOCK_TODO), `${spec.name}：关掉后块待办不应再显示`);
  assert.ok(has(NATIVE_TODO), `${spec.name}：原生待办不受影响，仍要显示`);
  console.log(`[block-todo-visibility] ${spec.name} 关掉：块待办消失、原生待办保留 ✓`);
}

// 日程事件不受这个开关影响（任务视图默认不列日程，所以用日历视图验）
plugin.mainCtx.viewMode = "week";
plugin.mainCtx.listMode = false;
plugin.tabPanel?.refresh();
await settle(2);
assert.ok(has(EVENT), "日程事件（VEVENT）不受块待办开关影响");
console.log("[block-todo-visibility] 日程事件不受影响 ✓");

// ---------------------------------------------------- ③ 浮层 DOM：位置 + 开关可写回
const filterToggle = tabEl.querySelector('[data-opt="showBlockTodos"]');
assert.ok(filterToggle, "日历筛选浮层必须有 showBlockTodos 开关");
const insertDiary = tabEl.querySelector('[data-action="insert-diary"]');
assert.ok(insertDiary, "「把日程与待办插入日记」链接必须还在");
assert.ok(
  filterToggle.compareDocumentPosition(insertDiary) & Node.DOCUMENT_POSITION_FOLLOWING,
  "新开关必须位于「把日程与待办插入日记」上方"
);
const label = filterToggle.closest(".caldav-switch-line")?.querySelector(".caldav-switch-label");
assert.ok(label && label.textContent.includes("视图中显示文档任务块待办"), "开关文案必须是「视图中显示文档任务块待办」");

// 点击开关 → 设置写回（change 事件绑定正确）
filterToggle.checked = true;
filterToggle.dispatchEvent(new Event("change", { bubbles: true }));
await settle(2);
assert.strictEqual(plugin.store.settings.showBlockTodosInViews, true, "点开关必须写回设置");
assert.ok(has(BLOCK_TODO), "重新打开后块待办应立即回来（emit → 重渲染）");
console.log("[block-todo-visibility] 浮层位置正确、开关可写回并即时生效 ✓");

// ---------------------------------------------------- ④ 源码防漂移 + 字典
const types = readSrc("src/core/types.ts");
assert.ok(types.includes("showBlockTodosInViews?: boolean"), "CalSettings 必须有新字段");
assert.ok(types.includes("showBlockTodosInViews: true"), "默认值必须开（老数据兼容）");
const bt = readSrc("src/core/block-todo.ts");
assert.ok(bt.includes("export function isBlockTodo"), "三处视图必须共用 isBlockTodo 判断");
const panel = readSrc("src/ui/panel.ts");
assert.ok(panel.includes('data-opt="showBlockTodos"'), "浮层开关 DOM 不能丢");
assert.ok(panel.includes("showBlockTodosInput.addEventListener"), "开关事件绑定不能丢");
assert.ok(
  panel.includes("if (!showBlockTodos && isBlockTodo(it)) continue;"),
  "日历视图 visibleOccurrences 必须过滤块待办"
);
assert.ok(
  panel.includes("opts.store.settings.showBlockTodosInViews !== false || !isBlockTodo(it)"),
  "Dock 收集必须过滤块待办"
);
const task = readSrc("src/ui/view-task.ts");
assert.ok(task.includes("if (!showBlockTodos && isBlockTodo(it)) continue;"), "任务视图必须过滤块待办");

const zh = JSON.parse(readSrc("src/i18n/zh_CN.json"));
const en = JSON.parse(readSrc("src/i18n/en_US.json"));
const KEY = "视图中显示文档任务块待办";
assert.strictEqual(zh[KEY], KEY, "zh_CN 必须有新键");
assert.ok(en[KEY], "en_US 必须有新键");
assert.ok(!/[\u4e00-\u9fa5]/.test(en[KEY]), "英文译文不得含中文");
assert.strictEqual(Object.keys(zh).length, 815, "字典键数应为 815");
assert.strictEqual(Object.keys(en).length, 815);
console.log("[block-todo-visibility] 源码防漂移 + 两端字典 ✓");

console.log("\n[block-todo-visibility] 全部通过");
