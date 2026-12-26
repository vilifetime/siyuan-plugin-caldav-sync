/** 视图渲染公共类型 */
import type { CalItem, SortMode, CalSettings } from "../core/types";
import { DEFAULT_CATEGORIES, calEventColor, calTodoColor, findCalendarByUrl } from "../core/types";
import type { PanelCtx } from "./panel";
import { occurrencesInRange } from "../core/ics";
import { parseLocalStamp, stampOfMs, weekdayLabel } from "../core/date";
import { stateOfStatus, STATUS_CANCELLED, type TaskState } from "../core/task-state";
import { chinaCalendarEnabled, holidayFor, lunarFor } from "../core/holiday-cn";
import { t, isEnglish } from "../core/i18n";


export interface ViewArgs {
  ctx: PanelCtx;
  viewEl: HTMLElement;
  occurrences: (startMs: number, endMs: number) => Map<CalItem, string[]>;
}

/**
 * 星期表头文案（月 / 周视图的 7 等分表头）。
 *
 * 英文宽面板出 Monday…Sunday；面板被拖窄时由 index.css 的 @container 规则
 * 自动改显 Mon…Sun，避免全称把 1fr 网格的 min-content 撑破产生横向滚动条
 * （headless 实测 280px 面板下全称溢出 182px）。中文恒为「周一…周日」，
 * 不输出额外 span，布局与旧版完全一致。
 */
export function weekdayCellHtml(mon0: number): string {
  const full = weekdayLabel(mon0);
  if (!isEnglish()) return full;
  return `<span class="cal-wd-full">${full}</span><span class="cal-wd-short">${weekdayLabel(mon0, true)}</span>`;
}

/**
 * 待办在日历视图中归属到哪些日期单元格，由 mode 决定：
 * - "due"       ：仅到期日(DUE)（默认，沿用旧行为）
 * - "start"     ：仅开始日(DTSTART)；旧待办只有 DUE 时退回到 DUE
 * - "start-due" ：跨 [开始日, 到期日] 整个闭区间的每一天都放一个 chip（类似多天事件）
 *
 * 无日期（既无 DTSTART 也无 DUE）返回空数组，归入「无日期」。
 * 返回值为 local stamp 字符串数组，调用方按 `.slice(0,10)` 取日期分桶。
 */
export function todoDueOccurrences(
  it: CalItem,
  startMs: number,
  endMs: number,
  mode: CalSettings["todoDuePosition"] = "due",
): string[] {
  // 既无开始也无到期：归入「无日期」
  if (!it.start && !it.end) return [];

  // 非重复：直接按 mode 取归属日期（无需展开）
  if (!it.rrule) {
    const dates: string[] = [];
    if (mode === "due") {
      if (it.end) dates.push(it.end);
    } else if (mode === "start") {
      // 旧待办只有 DUE 时退回到 DUE
      dates.push(it.start || it.end!);
    } else {
      // start-due：跨 [start, end] 闭区间每天各一个
      const a = it.start || it.end!;
      const b = it.end || it.start!;
      dates.push(...eachDayInclusive(a, b));
    }
    return dates.filter((d) => {
      const ms = parseLocalStamp(d).getTime();
      return ms >= startMs && ms <= endMs;
    });
  }

  // 重复待办：先按开始时间展开实例，再按 mode 落位
  const anchor = it.start || it.end!;
  const occs = occurrencesInRange({ ...it, start: anchor }, startMs, endMs);
  const delta =
    it.start && it.end
      ? parseLocalStamp(it.end).getTime() - parseLocalStamp(it.start).getTime()
      : 0;
  const out: string[] = [];
  for (const s of occs.filter(Boolean)) {
    const sMs = parseLocalStamp(s).getTime();
    if (mode === "due") {
      // 实例整体平移到到期日（原行为）
      out.push(stampOfMs(sMs + delta));
    } else if (mode === "start") {
      // 重复待办必有 DTSTART，直接落在实例开始日
      out.push(stampOfMs(sMs));
    } else {
      // start-due：跨 [s, s+delta] 闭区间每天各一个
      const eMs = sMs + delta;
      for (let d = sMs; d <= eMs; d += DAY_MS) {
        if (d >= startMs && d <= endMs) out.push(stampOfMs(d));
      }
    }
  }
  return out;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 返回 [a, b] 闭区间内每一天的 local stamp 字符串（含端点，按日期步进） */
function eachDayInclusive(a: string, b: string): string[] {
  const aMs = parseLocalStamp(a).getTime();
  const bMs = parseLocalStamp(b).getTime();
  const lo = Math.min(aMs, bMs);
  const hi = Math.max(aMs, bMs);
  const out: string[] = [];
  for (let d = lo; d <= hi; d += DAY_MS) out.push(stampOfMs(d));
  return out;
}

export function keyOfItem(it: CalItem): string {
  // 与 core/store.ts 的 keyOf 保持同一口径（主键不含 kind，日程↔待办互转才能覆盖同一条目）
  return it.recurId ? `${it.uid}|${it.recurId}` : it.uid;
}

/**
 * 从一条日历条目（含事件）推导四态，用于 UI 状态展示（列表/任务视图的状态前缀等）。
 *
 * - 待办：直接走 `stateOfStatus`（STATUS + PERCENT-COMPLETE → 四态）。
 * - 事件：被作废（STATUS:CANCELLED）才是「已作废」；否则按是否过期判「已完成 / 未开始」
 *   （与任务视图「过期日程归入已完成」的口径一致）。
 *
 * `nowMs` 仅用于事件过期判定，便于测试注入固定时刻。
 */
export function stateOfItem(it: CalItem, nowMs?: number): TaskState {
  if (it.kind === "todo") return stateOfStatus(it.status, it.percent);
  if (it.status === STATUS_CANCELLED) return "canceled";
  const now = nowMs ?? Date.now();
  const endMs = it.end
    ? parseLocalStamp(it.end).getTime()
    : it.start
    ? parseLocalStamp(it.start).getTime()
    : 0;
  return endMs && endMs < now ? "done" : "todo";
}

/**
 * 生成「日期数字栏」右侧的中国日历叠加层 HTML。
 * 排版与优先级（雄哥 2026-10-26 调整）：
 *  - 节假日名称 + 休/班：永远与日期数字同一行、不换行（最高优先级内容）。
 *  - 节气 / 农历：至多显示一种，节气优先于农历；空间不够时先丢农历、再丢节气，绝不丢节假日。
 *  - 休/班：体积小，只要有节假日（含调休）信息就显示，无则完全不显示。
 * 纯展示：节假日来自联网缓存（holidayFor），农历/节气来自内置算法（lunarFor），均不参与同步。
 * 三个开关分别控制是否渲染对应层；全关时返回空串。
 */
export function chinaDayBarHTML(ctx: PanelCtx, dateStr: string): string {
  const s = ctx.store.settings;
  if (!chinaCalendarEnabled(s)) return "";

  // 1) 节假日名称 + 休/班（与日期数字同行、不换行）
  let holidayHTML = "";
  if (s.showHolidaysCN) {
    const h = holidayFor(dateStr);
    if (h) {
      holidayHTML =
        `<span class="cal-hl-name">${escape(h.name)}</span>` +
        `<span class="cal-hl-tag ${h.off ? "rest" : "work"}">${h.off ? t("休") : t("班")}</span>`;
    }
  }

  // 2) 节气 / 农历：至多显示一种，节气优先于农历（空间不足先丢农历）
  let lunarHTML = "";
  if (s.showTermCN || s.showLunarCN) {
    const { lunar, jieqi } = lunarFor(dateStr);
    // 节气带主题色背景框（cal-term-tag）；农历为普通小字（cal-lunar）
    if (s.showTermCN && jieqi) lunarHTML = `<span class="cal-term-tag">${escape(jieqi)}</span>`;
    else if (s.showLunarCN && lunar) lunarHTML = `<span class="cal-lunar">${escape(lunar)}</span>`;
  }

  if (!holidayHTML && !lunarHTML) return "";
  return `<span class="cal-daybar">${holidayHTML}${lunarHTML}</span>`;
}

/**
 * 按关键词匹配一个条目（标题 / 备注 / 地点 / 分类，大小写与首尾空格都不敏感）。
 *
 * 抽到 view-common 是因为**两处**都要用：任务视图工具栏的搜索框，以及
 * （历史上）Dock 的搜索框。原先它在 panel.ts 里是局部函数、Dock 搜索框
 * 移除后就成了孤儿 —— 那种「实现挪走、原函数忘了删」的残留最后都变成
 * 死代码，两份匹配口径各写一遍还会漂移（一处加字段一处没加）。
 *
 * 空关键词一律判为命中 —— 调用方不必自己先判空。
 */
export function matchesSearchQuery(it: CalItem, q: string): boolean {
  const s = q.trim().toLowerCase();
  if (!s) return true;
  return (
    (it.summary || "").toLowerCase().includes(s) ||
    (it.description || "").toLowerCase().includes(s) ||
    (it.location || "").toLowerCase().includes(s) ||
    (it.categories || []).some((c) => c.toLowerCase().includes(s))
  );
}

/**
 * 月视图专用 chip：两行显示。
 * - 第一行：复选框（待办）+ 标题；标题单行，超出直接裁切（无省略号）。
 * - 第二行：开始/到期时间；全天事件/任务不显示时间行。
 */
export function monthChipHtml(it: CalItem, occ: string, calColor: string): string {
  const k = keyOfItem(it);
  const cancelled = it.status === STATUS_CANCELLED;
  const done = it.kind === "todo" && it.percent === 100;
  // 与列表/任务视图同一口径：作废待办的 ⓧ 可点（恢复为待办），作废日程只做展示。
  // 缺了这一支，作废项在月视图会被画成「普通未完成待办」（蓝色空心圈、无删除线）。
  const check = it.kind === "todo"
    ? `<button class="cal-chip-check ${cancelled ? "is-cancelled" : ""}" data-toggle="${k}" title="${cancelled ? t("恢复为待办") : done ? t("标记未完成") : t("标记完成")}">${cancelled ? "✕" : "✓"}</button>`
    : cancelled
      ? `<span class="cal-chip-check is-cancelled" title="${t("已作废")}">✕</span>`
      : "";
  const timeRow = it.allDay
    ? ""
    : `<div class="cal-chip-row cal-chip-row-time"><span class="cal-chip-time">${occ.slice(11, 16)}</span></div>`;
  return `<div class="cal-chip cal-chip-month ${done ? "is-done" : ""} ${cancelled ? "is-cancelled" : ""}" data-open="${k}" data-kind="${it.kind}" style="--cal-color:${calColor}">
    <div class="cal-chip-row">${check}<span class="cal-chip-title">${repeatMark(it)}${escape(it.summary || t("(无标题)"))}</span></div>
    ${timeRow}
  </div>`;
}

export function repeatMark(it: CalItem): string {
  return it.rrule ? t('<span class="cal-chip-repeat" title="重复">↻</span>') : "";
}

export function escape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/**
 * 条目在日历视图上显示的颜色：
 *  - 优先用「分类颜色」：条目带分类，且能在本地分类定义里按「名称」匹配到颜色；
 *  - 否则回退到所属「日历的默认颜色」——待办取 todoColor、日程取 eventColor；
 *  - 两者皆无（无分类且日历未在设置里）再给一个中性灰。
 * 这是「日历视图按分类着色」的唯一切口，月/周/年/任务视图共用，改这里即可全局生效。
 * 分类优先于默认色的规则保持不变：只要条目命中了分类，就看不出本次拆分。
 */
export function calColorOf(ctx: PanelCtx, it: CalItem): string {
  const cats = ctx.store.settings.categories?.length
    ? ctx.store.settings.categories
    : DEFAULT_CATEGORIES;
  if (it.categories?.length) {
    for (const name of it.categories) {
      const def = cats.find((c) => c.name === name);
      if (def?.color) return def.color;
    }
  }
  const cal = findCalendarByUrl(ctx.store.settings, it.calendarUrl);
  return it.kind === "todo" ? calTodoColor(cal) : calEventColor(cal);
}

/** 条目某排序键的取值（用于比较；字符串统一字典序比较） */
function sortValueOf(mode: SortMode, it: CalItem, occ: string): string | number {
  switch (mode) {
    case "end":
      // 待办以到期日为准；无到期日的排到最后
      return it.kind === "todo" ? it.end || "9999-12-31T23:59:59" : it.end || occ;
    case "priority":
      return it.priority && it.priority > 0 ? it.priority : 9; // 无优先级视为最低（9）
    case "completed":
      return it.completedAt || "9999-12-31T23:59:59"; // 未完成/无完成时间排最后
    case "created":
      return it.createdAt || it.start;
    case "category":
      return (it.categories && it.categories[0]) || "";
    case "title":
      return (it.summary || "").toLowerCase();
    case "start":
    default:
      return occ;
  }
}

/**
 * 事件排序比较器，支持 7 种模式：
 * start 开始时间 / end 结束时间 / priority 优先级 / completed 完成时间 /
 * created 创建时间 / category 分类 / title 标题。
 * 用于月视图单元格、周视图全天行等列表；并列时回退展开实例开始时间。
 */
export function occComparator(mode: SortMode) {
  return (a: { it: CalItem; occ: string }, b: { it: CalItem; occ: string }): number => {
    const av = sortValueOf(mode, a.it, a.occ);
    const bv = sortValueOf(mode, b.it, b.occ);
    if (av < bv) return -1;
    if (av > bv) return 1;
    // 并列回退：开始时间 → 标题
    if (a.occ !== b.occ) return a.occ < b.occ ? -1 : 1;
    return (a.it.summary || "").localeCompare(b.it.summary || "", "zh");
  };
}
