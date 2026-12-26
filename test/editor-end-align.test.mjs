/**
 * 编辑日程/待办：开始往后挪时自动把结束日期对齐到开始日期（jsdom + 真实插件链路）。
 *
 * 2026-11-26 雄哥截图反馈：开始 2026/11/26 19:00、结束还停在 2026/11/23 20:00，
 * 底部红字「结束时间需晚于开始时间」。要求开始日期后移导致结束更早时，
 * 自动把结束日期改成开始日期。
 *
 * 钉死：① 只挪日期、结束时刻仍晚于开始 → 保留结束时刻；② 结束时刻也早了
 * → 沿用原规则「开始 + 1 小时」（跨天日期进位）；③ 跨天合法条目不误改；④ 全天只比日期；
 * ⑤ 待办结束为空保持为空；⑥ 合法值不被覆盖。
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

const click = (el) => el?.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
const reg = globalThis.__syRegistrations;
const tabEl = document.createElement("div");
document.body.appendChild(tabEl);
const tabCustom = { element: tabEl, data: { key: "tab" } };
reg.tab[0].init.call(tabCustom, tabCustom);

const editor = () => document.querySelector(".caldav-editor");
const fld = (name) => editor()?.querySelector(`[data-f="${name}"]`);
const setField = (name, value) => {
  const inp = fld(name);
  assert.ok(inp, `字段 ${name} 应存在`);
  inp.value = value;
  inp.dispatchEvent(new Event("input", { bubbles: true }));
};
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

// ① 日程：截图场景 —— 只挪开始日期，结束时刻仍晚于开始时刻 → 结束日期对齐、时刻保留
click(tabEl.querySelector('[data-action="new-event"]'));
await settle(2);
ok(!!editor(), "新建日程应打开编辑弹窗");
setField("startDate", "2026-11-23");
setField("startTime", "19:00");
setField("endDate", "2026-11-23");
setField("endTime", "20:00");
setField("startDate", "2026-11-26"); // 雄哥的操作：开始日期往后调
eq(fld("endDate").value, "2026-11-26", "开始日期 11/23→11/26 后，结束日期应自动对齐到 11/26");
eq(fld("endTime").value, "20:00", "结束时刻仍晚于开始时刻，不应被改写");
eq(
  editor().querySelector("[data-duration]")?.textContent?.trim(),
  "1 小时",
  "联动后「持续」应重算为 1 小时"
);

// ② 结束时刻也早于开始 → 沿用原规则「开始 + 1 小时」（23:00 → 次日 00:00）
setField("startTime", "23:00");
eq(fld("endDate").value, "2026-11-27", "开始 23:00 + 1 小时跨天，结束日期进位到次日");
eq(fld("endTime").value, "00:00", "结束时刻不晚于开始时，按原规则顺延为开始 + 1 小时");

// ③ 合法值不改写：开始往前调回去，结束（次日 00:00）仍晚于开始（20:00）
setField("startTime", "20:00");
eq(fld("endDate").value, "2026-11-27", "结束本来就合法时不应被覆盖");
eq(fld("endTime").value, "00:00", "合法的结束时刻应保持");

// ④ 跨天合法条目（17 日 23:00 → 18 日 10:00）不因开始时刻变化被误判成「早于开始」
setField("startTime", "23:00");
setField("endDate", "2026-11-27");
setField("endTime", "10:00");
setField("startTime", "22:00"); // 开始时刻变化触发联动
eq(fld("endDate").value, "2026-11-27", "跨天合法结束不应被拉回开始那天");
eq(fld("endTime").value, "10:00", "跨天合法结束时刻不应被改写");

// ⑤ 全天：只看日期，开始日期后移 → 结束日期对齐
const allDay = fld("allDay");
allDay.checked = true;
allDay.dispatchEvent(new Event("change", { bubbles: true }));
setField("startDate", "2026-11-20");
setField("endDate", "2026-11-21");
setField("startDate", "2026-11-26");
eq(fld("endDate").value, "2026-11-26", "全天日程：结束日期早于开始日期时应对齐");

await closeEditor();

// ⑥ 待办：结束为空时保持为空；已有结束且早于开始时同样对齐日期
click(tabEl.querySelector('[data-action="new-todo"]'));
await settle(2);
ok(!!editor(), "新建待办应打开编辑弹窗");
setField("startDate", "2026-11-23");
setField("startTime", "09:00");
setField("endDate", "2026-11-23");
setField("endTime", "18:00");
setField("startDate", "2026-11-26");
eq(fld("endDate").value, "2026-11-26", "待办已有结束时，开始后移也应把结束日期对齐");
eq(fld("endTime").value, "18:00", "待办结束时刻合法时保留");

click(editor().querySelector('[data-clear="endDate"]'));
click(editor().querySelector('[data-clear="endTime"]'));
setField("startDate", "2026-11-27");
eq(fld("endDate").value, "", "待办结束为空时，开始后移不应硬补结束日期");
eq(fld("endTime").value, "", "待办结束为空时，开始后移不应硬补结束时刻");

await closeEditor();

// ⑦ 源码防漂移：开始日期/时间共用一条联动入口，且核心赋值不能被改回「+1 小时」
const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "ui", "editor.ts"), "utf8");
ok(src.includes('if (name === "startDate" || name === "startTime") syncEndAfterStartChange();'), "开始日期与时间必须共用联动入口");
ok(src.includes('f("endDate").value = sd;'), "核心规则：结束日期对齐开始日期");
ok(src.includes("const next = plusHour(startStamp);"), "结束时刻也早于开始时仍按原规则顺延 1 小时");
ok(!src.includes("plusMinute("), "不应残留 +1 分钟规则");
ok(!src.includes('if (name === "startTime") syncEndAfterStartChange();'), "旧的时间选择器单点联动应已移除");

console.log(`editor-end-align tests: ${pass} passed, 0 failed`);
