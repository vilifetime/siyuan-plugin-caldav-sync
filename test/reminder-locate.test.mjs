/**
 * 提醒卡片「打开定位 / 编辑」回归（jsdom + 真实插件链路）。
 *
 * 2026-12-04 雄哥反馈：提醒卡片「打开」只能打开日历/任务界面，定位不到具体条目。
 * 拍板方案 C：
 *   ① 「打开」→ 切对应视图 + 翻到提醒锚点日期 + 按 keyOf(item) 高亮滚动到该条目；
 *   ② 卡片新增「编辑」按钮 → 直接打开该条目编辑弹窗；
 *   ③ 「稍后提醒」保持原样。
 *
 * 钉死：卡片三按钮 / 编辑打开的是本条目 / 打开带 cursor+locateKey / 视图高亮 /
 * 有效期内 innerHTML 重建后仍恢复高亮（2026-12-05 修复）/ 到期清理 / 待办走任务视图 / 源码防漂移。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setupBrowserDom, loadBuiltPlugin, seedStore, settle } from "./helpers.mjs";

setupBrowserDom();
const Mod = loadBuiltPlugin();
const PluginClass = Mod.default || Mod;
const plugin = new PluginClass({ app: { appId: "test" }, name: "siyuan-plugin-caldav-sync", i18n: {} });
await plugin.onload();
seedStore(plugin);

const reg = globalThis.__syRegistrations;
const tabEl = document.createElement("div");
document.body.appendChild(tabEl);
const tabCustom = { element: tabEl, data: { key: "tab" } };
reg.tab[0].init.call(tabCustom, tabCustom);
await settle(2);

const CAL = "http://127.0.0.1:5232/testuser/work/";
const anchor = "2026-11-26T10:00:00";
const mkItem = (uid, kind, summary) => ({
  uid,
  kind,
  calendarUrl: CAL,
  href: `${CAL}${uid}.ics`,
  etag: '"v1"',
  summary,
  allDay: false,
  start: anchor,
  end: "2026-11-26T11:00:00",
  alarms: [{ minutesBefore: 10 }],
  status: "NEEDS-ACTION",
  percent: 0,
  priority: 3,
  dirty: false,
  deleted: false
});
const event = mkItem("reminder-locate-event@test", "event", "提醒定位测试日程");
const todo = mkItem("reminder-locate-todo@test", "todo", "提醒定位测试待办");
plugin.store.put(event);
plugin.store.put(todo);

const card = () => document.querySelector(".caldav-reminder-card");
const click = (el) => el?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
const fire = (item) => plugin.fireReminder(item, anchor, 10);
const closeEditor = async () => {
  globalThis.__lastDialogInstance?.destroy();
  await settle(4);
};

let pass = 0;
const ok = (cond, msg) => {
  assert.ok(cond, msg);
  pass++;
};
const eq = (actual, expected, msg) => {
  assert.equal(actual, expected, msg);
  pass++;
};

// ① 卡片应有「打开 / 编辑 / 稍后」三个按钮
fire(event);
await settle(1);
ok(!!card(), "提醒应弹出卡片");
ok(!!card().querySelector('[data-act="open"]'), "卡片应有「打开」按钮");
ok(!!card().querySelector('[data-act="edit"]'), "卡片应有「编辑」按钮");
ok(!!card().querySelector('[data-act="snooze"]'), "卡片应保留「稍后提醒」按钮");
eq(card().querySelector('[data-act="edit"]').textContent.trim(), "编辑", "「编辑」按钮文案应走字典");

// ② 点「编辑」→ 打开该条目编辑弹窗，卡片消失
click(card().querySelector('[data-act="edit"]'));
await settle(2);
ok(!!document.querySelector(".caldav-editor"), "点「编辑」应打开编辑弹窗");
eq(document.querySelector('[data-f="summary"]').value, event.summary, "编辑弹窗应载入提醒的那一条");
ok(!card(), "点「编辑」后卡片应消失");
await closeEditor();

// ③ 点「打开」→ 切月视图 + 翻到锚点日期 + 高亮具体条目
fire(event);
await settle(1);
click(card().querySelector('[data-act="open"]'));
await settle(3);
eq(plugin.mainCtx.cursor, "2026-11-26", "「打开」应把视图翻到提醒锚点日期");
eq(plugin.mainCtx.viewMode, "month", "日程提醒应打开月视图");
const chip = document.querySelector(`[data-open="${event.uid}"]`);
ok(!!chip, "月视图应渲染出该日程 chip");
ok(chip.classList.contains("is-located"), "目标 chip 应带 is-located 高亮");
ok(!!plugin.mainCtx.locateUntil && plugin.mainCtx.locateUntil > Date.now(), "locateKey 应带有效期，供重建后恢复高亮");

// ③-b 有效期内后台 renderAll 用 innerHTML 重建视图后，高亮必须恢复（2026-12-05 雄哥实测必现 bug）
plugin.tabPanel.refresh();
await settle(2);
const chip2 = document.querySelector(`[data-open="${event.uid}"]`);
ok(!!chip2 && chip2 !== chip, "renderAll 应整体重建 chip DOM（复现前提）");
ok(chip2.classList.contains("is-located"), "视图重建后高亮应重新应用到目标条目");
plugin.tabPanel.refresh();
await settle(2);
ok(document.querySelector(`[data-open="${event.uid}"]`).classList.contains("is-located"), "多次重建后高亮仍应保持");

// ③-c 到期后（locateUntil 已过）再重绘，应清掉定位字段，不再恢复高亮
plugin.mainCtx.locateUntil = Date.now() - 1;
plugin.tabPanel.refresh();
await settle(2);
ok(!plugin.mainCtx.locateKey && !plugin.mainCtx.locateUntil, "有效期过后定位字段应被清理");
ok(!document.querySelector(`[data-open="${event.uid}"]`)?.classList.contains("is-located"), "到期后重建不应再恢复高亮");

// ④ 待办提醒走任务视图，同样高亮到那一行
fire(todo);
await settle(1);
click(card().querySelector('[data-act="open"]'));
await settle(3);
eq(plugin.mainCtx.viewMode, "task", "待办提醒应打开任务视图");
const row = document.querySelector(`[data-open="${todo.uid}"]`);
ok(!!row, "任务视图应渲染出该待办行");
ok(row.classList.contains("is-located"), "目标待办行应带 is-located 高亮");

// ⑤ 源码防漂移
const root = path.dirname(fileURLToPath(import.meta.url));
const src = (rel) => fs.readFileSync(path.join(root, "..", rel), "utf8");
const toast = src("src/ui/reminder-toast.ts");
const index = src("src/index.ts");
const panel = src("src/ui/panel.ts");
ok(toast.includes('data-act="edit"'), "提醒卡片模板应含编辑按钮");
ok(toast.includes("opts.onEdit?.()"), "编辑按钮应调用 onEdit 回调");
ok(index.includes("onEdit: edit,"), "fireReminder 应把编辑回调传给卡片");
ok(index.includes("this.openPanelTab(item.kind === \"todo\" ? \"task\" : \"month\", cursor, locateKey)"), "打开回调应带 cursor 与 locateKey");
ok(index.includes("const locateKey = keyOf(item);"), "定位键应取 keyOf(item)");
ok(panel.includes('`[data-open=${JSON.stringify(key)}]`'), "panel 应按 data-open 精确定位");
ok(panel.includes('el.classList.add("is-located")'), "panel 应给目标加高亮类");

// ⑥ CSS 防漂移：月视图格子 overflow:hidden 会把外扩 outline 裁掉，必须用 inset 内描边
//    （2026-12-05 雄哥实测：日程提醒打开后月视图里几乎看不见高亮）
const css = src("src/index.css");
const monthRule = css.match(/\.cal-month-cell \.cal-chip\.is-located\s*\{([\s\S]*?)\}/);
ok(!!monthRule, "应有月视图专用的 is-located 高亮规则");
ok(monthRule && /outline:\s*none\s*!important/.test(monthRule[1]), "月视图高亮必须关掉外扩 outline（会被格子裁剪）");
ok(monthRule && /box-shadow:\s*inset/.test(monthRule[1]), "月视图高亮必须用 inset 内描边");
ok(monthRule && /background:\s*color-mix/.test(monthRule[1]), "月视图高亮应有淡底色加强可见性");
ok(css.includes("caldav-locate-month-pulse"), "月视图脉冲应用独立关键帧（inset 扩散）");

// ⑦ 2026-12-06 雄哥拍板：框改橙色（避开当天浅蓝格子底），闪烁 4 秒 → 5 秒
ok(panel.includes("const LOCATE_MS = 5000;"), "定位高亮有效期应从 4 秒加长到 5 秒");
ok(css.includes("--caldav-locate-color: #f59e0b"), "定位高亮应定义独立的橙色变量");
ok(!css.includes("outline: 2px solid var(--caldav-accent, var(--b3-theme-primary, #3575f0)) !important"), "高亮描边不应再用蓝色主题色");
ok((css.match(/animation: caldav-locate-(month-)?pulse 1\.25s ease-in-out 4/g) || []).length === 2, "两处脉冲动画应同为 1.25s×4（共 5 秒）");
ok(css.includes("box-shadow: inset 0 0 0 4px var(--caldav-locate-color, #f59e0b)"), "月视图脉冲峰值也必须保持橙色");

console.log(`reminder-locate tests: ${pass} passed, 0 failed`);
