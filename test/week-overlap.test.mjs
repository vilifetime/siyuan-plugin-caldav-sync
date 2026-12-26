/**
 * 周 / 日视图：同一时刻的多个时间块必须并排显示，不能互相盖住
 *
 * 2026-11-16 雄哥反馈：两条待办 DUE 都是 08:00，周视图里只看到一条。
 * 根因：.cal-wk-block 固定 left:3px / right:5px 占满整列，垂直只有 top/height，
 * 显示区间相同的块必然完全重叠，后渲染的盖住先渲染的。
 * 修法：core/week-layout.ts 按「显示区间」做连通重叠簇 + 贪心分栏，
 * 渲染层给簇内块内联 left/width/right:auto 并排；单栏块保持全宽不变。
 *
 * ⚠️ 第二段用 jsdom 加载**构建产物**，跑全量前必须先 npm run build（顺序错=假绿）。
 */
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { transformSync } from "esbuild";
import { setupBrowserDom, loadBuiltPlugin, seedStore, settle } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const readSrc = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

// ---------------------------------------------------------------- ① 纯函数
// 单文件零依赖，直接 transformSync 后走 data: URL import，不落临时文件。
const js = transformSync(readSrc("src/core/week-layout.ts"), {
  loader: "ts",
  format: "esm",
  target: "es2020"
}).code;
const { layoutWeekBlocks } = await import(
  "data:text/javascript;base64," + Buffer.from(js).toString("base64")
);

const M = (h, m = 0) => h * 60 + m;
/** [起点, 终点, 是否待办] → slots */
const L = (rows) =>
  layoutWeekBlocks(rows.map(([a, b, todo]) => ({ startMin: a, endMin: b, isTodo: !!todo })));

{
  const s = L([
    [M(8), M(8, 15), true],
    [M(8), M(8, 15), true]
  ]);
  assert.deepStrictEqual(s.map((x) => x.lane), [0, 1], "两条 08:00 待办必须分到不同栏");
  assert.deepStrictEqual(s.map((x) => x.lanes), [2, 2], "两条 08:00 待办同属 2 栏簇");
  assert.deepStrictEqual(s.map((x) => x.visEnd), [M(9), M(9)], "待办按 1 小时保底，显示到 09:00");
  console.log("[week-overlap] 两条同刻待办 → 并排 2 栏 ✓");
}
{
  const s = L([[M(8), M(8, 15), true], [M(8), M(8, 15), true], [M(8), M(8, 15), true]]);
  assert.deepStrictEqual(s.map((x) => x.lane), [0, 1, 2], "三条同刻待办 → 3 栏");
  assert.ok(s.every((x) => x.lanes === 3));
  console.log("[week-overlap] 三条同刻待办 → 并排 3 栏 ✓");
}
{
  // 严格相邻不算重叠：不能被无谓压成半宽
  const s = L([
    [M(8), M(9), false],
    [M(9), M(10), false]
  ]);
  assert.deepStrictEqual(s.map((x) => x.lanes), [1, 1], "首尾相接的两条日程各自保持满宽");
  console.log("[week-overlap] 严格相邻 → 不分栏 ✓");
}
{
  // 传递重叠：A/B 重叠、B/C 重叠，但 A/C 不重叠 → 最少 2 栏且 A、C 共用栏 0
  const s = L([
    [M(8), M(9), false],
    [M(8, 30), M(9, 30), false],
    [M(9, 15), M(10, 15), false]
  ]);
  assert.ok(s.every((x) => x.lanes === 2), "传递重叠簇最少 2 栏");
  assert.deepStrictEqual(s.map((x) => x.lane), [0, 1, 0], "A 与 C 复用同一栏，B 另起一栏");
  console.log("[week-overlap] 传递重叠链 → 最少栏数、非重叠项复用栏 ✓");
}
{
  // 独立簇不能被牵连压窄
  const s = L([
    [M(8), M(8, 15), true],
    [M(8), M(8, 15), true],
    [M(14), M(14, 15), true]
  ]);
  assert.deepStrictEqual(s.map((x) => x.lanes), [2, 2, 1], "14:00 那条与 08:00 簇无关，必须保持满宽");
  console.log("[week-overlap] 无关时间段的块不被牵连 ✓");
}
{
  // ★ 关键回归：重叠判定必须用「显示区间」，不能用原始 endMin。
  // 08:00 与 08:20 两个待办原始数据只占 15 分钟、互不重叠，
  // 但画面上是 08:00-09:00 与 08:20-09:20 实打实叠着 —— 按原始值算会漏判成 1 栏。
  const s = L([
    [M(8), M(8, 15), true],
    [M(8, 20), M(8, 35), true]
  ]);
  assert.deepStrictEqual(s.map((x) => x.lanes), [2, 2], "待办 1 小时保底必须参与重叠判定");
  assert.deepStrictEqual(s.map((x) => x.lane), [0, 1]);
  console.log("[week-overlap] ★ 待办保底时长参与重叠判定（08:00 / 08:20）✓");
}
{
  const s = L([[M(23, 50), M(23, 59), true]]);
  assert.strictEqual(s[0].visEnd, 1440, "深夜待办的显示区间必须被 24:00 收口，不越界");
  assert.strictEqual(s[0].lanes, 1);
  assert.deepStrictEqual(L([]), [], "空输入返回空数组");
  console.log("[week-overlap] 24:00 贴底收口 + 空输入 ✓");
}

// 返回顺序必须与输入一致（渲染层按索引取，DOM 顺序不能变）
{
  const s = L([
    [M(14), M(14, 15), true],
    [M(8), M(8, 15), true],
    [M(8), M(8, 15), true]
  ]);
  assert.deepStrictEqual(s.map((x) => x.visStart), [M(14), M(8), M(8)], "返回值必须与输入同序同长");
  assert.strictEqual(s[0].lanes, 1);
  console.log("[week-overlap] 返回顺序与输入一致 ✓");
}

// ---------------------------------------------------------------- ② 真实渲染
setupBrowserDom();
const Mod = loadBuiltPlugin();
const PluginClass = Mod.default || Mod;
const plugin = new PluginClass({ app: { appId: "test" }, name: "siyuan-plugin-caldav-sync", i18n: {} });
await plugin.onload();
const reg = globalThis.__syRegistrations;
seedStore(plugin);
for (const it of plugin.store.getAll()) plugin.store.put({ ...it, deleted: true });

const now = new Date();
const p2 = (n) => (n < 10 ? "0" + n : String(n));
const today = `${now.getFullYear()}-${p2(now.getMonth() + 1)}-${p2(now.getDate())}`;
const CAL = "http://127.0.0.1:5232/testuser/work/";

function seedTodo(uid, summary, time) {
  plugin.store.put({
    uid,
    kind: "todo",
    calendarUrl: CAL,
    href: `${CAL}${uid}.ics`,
    etag: '"wo1"',
    summary,
    allDay: false,
    start: `${today}T${time}`,
    end: `${today}T${time}`,
    status: "NEEDS-ACTION",
    percent: 0,
    dirty: false,
    deleted: false
  });
}
const A = "xyz";
const B = "我从其他地方改状态看看";
const C = "下午单独一条";
seedTodo("wo-a@test", A, "08:00:00");
seedTodo("wo-b@test", B, "08:00:00");
seedTodo("wo-c@test", C, "14:00:00");

const tabEl = document.createElement("div");
document.body.appendChild(tabEl);
plugin.openPanelTab("week");
const tabCustom = { element: tabEl, data: reg.lastOpenTab.custom.data };
reg.tab[0].init.call(tabCustom, tabCustom);
await settle(2);

const blockOf = (summary) =>
  Array.from(tabEl.querySelectorAll(".cal-wk-block")).find((el) =>
    (el.querySelector(".cal-wk-block-title")?.textContent || "").includes(summary)
  );

function assertSideBySide(viewName) {
  const a = blockOf(A);
  const b = blockOf(B);
  const c = blockOf(C);
  assert.ok(a && b && c, `${viewName}：三条待办都要在 DOM 里，不能互相盖住后「只看到一条」`);

  const sa = a.getAttribute("style") || "";
  const sb = b.getAttribute("style") || "";
  const sc = c.getAttribute("style") || "";
  const topOf = (s) => (/top:([\d.]+)%/.exec(s) || [])[1];
  assert.strictEqual(topOf(sa), topOf(sb), `${viewName}：两条 08:00 待办的 top 相同（原本必然完全重叠）`);
  assert.ok(a.classList.contains("is-split") && b.classList.contains("is-split"), `${viewName}：重叠块必须挂 is-split`);
  assert.ok(sa.includes("right:auto") && sb.includes("right:auto"), `${viewName}：多栏必须内联 right:auto`);

  const leftOf = (s) => (/(?:^|;)left:([^;]+)/.exec(s) || [])[1];
  const widthOf = (s) => (/width:([^;]+)/.exec(s) || [])[1];
  assert.notStrictEqual(leftOf(sa), leftOf(sb), `${viewName}：两条重叠块的 left 必须不同`);
  assert.strictEqual(widthOf(sa), widthOf(sb), `${viewName}：同簇内每栏等宽`);
  assert.ok(widthOf(sa).includes("50%"), `${viewName}：2 栏时每栏宽 = 50% - 6px，实际 ${widthOf(sa)}`);
  assert.ok(leftOf(sa).includes("0% + 3px"), `${viewName}：第 0 栏贴左边距，实际 ${leftOf(sa)}`);
  assert.ok(leftOf(sb).includes("50% + 3px"), `${viewName}：第 1 栏从 50% 起，实际 ${leftOf(sb)}`);

  assert.ok(!c.classList.contains("is-split"), `${viewName}：14:00 那条不重叠，必须保持满宽`);
  assert.ok(!sc.includes("left:") && !sc.includes("width:") && !sc.includes("right:"), `${viewName}：单栏块不得内联横向定位`);

  assert.strictEqual(a.getAttribute("title"), A, `${viewName}：并排后给窄栏补全文提示（A）`);
  assert.strictEqual(b.getAttribute("title"), B, `${viewName}：并排后给窄栏补全文提示（B）`);
  assert.strictEqual(c.getAttribute("title"), null, `${viewName}：单栏块 DOM 保持原样，不加 title`);
  console.log(`[week-overlap] ${viewName}：两条 08:00 待办并排可见，14:00 保持满宽 ✓`);
}

assertSideBySide("周视图");
plugin.mainCtx.viewMode = "day";
plugin.mainCtx.listMode = false;
plugin.tabPanel?.refresh();
await settle(2);
assertSideBySide("日视图");

// ---------------------------------------------------------------- ③ 源码防漂移
const layout = readSrc("src/core/week-layout.ts");
assert.ok(layout.includes("TODO_FLOOR_MIN = 60"), "待办保底必须写进分栏模块，且与渲染层一致");
assert.ok(layout.includes("Math.min(b.startMin + span, DAY_MIN)"), "显示区间必须做 24:00 收口");
const week = readSrc("src/ui/view-week.ts");
assert.ok(week.includes("layoutWeekBlocks("), "周视图必须调用分栏函数");
assert.ok(week.includes("right:auto"), "多栏必须内联 right:auto 压住触摸端 CSS");
assert.ok(week.includes("const titleAttr = split"), "并排块的全文提示不能被顺手删掉");
const css = readSrc("src/index.css");
assert.ok(css.includes(".caldav-touch .cal-wk-block"), "触摸端全宽规则仍在（分栏靠内联优先级覆盖，别改 CSS 特异性打架）");

console.log("\n[week-overlap] 全部通过");
