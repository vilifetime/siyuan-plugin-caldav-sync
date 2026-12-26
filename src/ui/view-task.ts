/**
 * 任务视图：模仿思源「任务笔记管理」插件的下拉筛选风格。
 * 顶部一个筛选下拉（13 个维度 + 计数），下方展示当前筛选下的列表。
 *
 * ## 列表按时间轴分组（2026-10-08，从 Obsidian 侧回馈）
 *
 * 此前是**平铺**且**无排序** —— 顺序取决于服务器返回，190 条待办里
 * 「逾期 18 天」与「无日期」混在一起，扫不出轻重缓急。
 * 现按「逾期 / 今天 / 明天 / 本周 / 下周后 / 无日期 / 已完成」分桶，
 * 组头带计数、可折叠（已完成默认折叠）。
 *
 * 纯粹是**渲染层的分桶**，不改动 CalItem、不涉及同步逻辑。
 *
 * ## 日程事件混入（可选）
 *
 * 默认只列待办。设置里打开「任务视图中显示日程事件」后，日程也进同一列表；
 * 此时才再出现「任务视图中显示过期日程」这一层开关（嵌套联动）。
 *
 * 日程没有「完成」语义：勾选框换成圆点标记、不显示优先级、加「日程」角标；
 * 已过期的日程归入「已完成」组（时间过去了就等于结束，而非「逾期」）。
 */
import { addDays, defaultStartStamp, diffDays, parseLocalStamp, startOfWeek, todayStamp } from "../core/date";
import { occurrencesInRange } from "../core/ics";
import type { CalItem, TaskFilterKey } from "../core/types";
import { calEventColor, enabledCalendars, findCalendarByUrl, resolveDefaultCalendar } from "../core/types";
import { calColorOf, escape, keyOfItem, matchesSearchQuery, todoDueOccurrences, type ViewArgs } from "./view-common";
import { blockBadgeOn, isBlockTodo } from "../core/block-todo";
import { resolveTaskFilter, saveLastTaskFilter, TASK_FILTER_LABEL } from "./filter-pref";
import { icons } from "./icons";
import { t } from "../core/i18n";


/**
 * 键集合统一放在 core/types.ts（设置项 defaultTaskFilter 要引用它），
 * 这里保留 `FilterKey` 这个名字，全部既有用法不用改。
 */
type FilterKey = TaskFilterKey;

/**
 * 列表里的一行。`due` 为归属日期（YYYY-MM-DD），无日期为空串；
 * `expired` 仅日程有 —— 过期日程按「已完成」处理（见 isDone）。
 */
type Row = { it: CalItem; due: string; isEvent: boolean; expired?: boolean };

interface TaskFilter {
  key: FilterKey;
  label: string;
  /**
   * 筛选判定。**收整个 Row 而非 (it, due)** ——
   * 「已完成」有两条路径（percent===100 / 过期日程），只在 `it` 上判断会漏掉后者，
   * 导致**筛选数字与分组数字对不上**（Obsidian 侧 2026-10-07 实测反馈）。
   * 收 Row 后可与 GROUPS 共用同一个 `isDone(row)`，两处口径永远一致。
   */
  match: (row: Row) => boolean;
}

function completedOn(it: CalItem, dateStr: string): boolean {
  return it.percent === 100 && !!it.completedAt && it.completedAt.slice(0, 10) === dateStr;
}

/**
 * 每个 `viewEl` 上「本轮渲染挂的那对监听」的引用，供下一轮渲染摘掉。
 *
 * ⚠️ `viewEl` 是面板里**持久存在**的 `.caldav-view`（`root.innerHTML` 只在
 * `renderPanel` 里写一次，`renderAll()` 只换它的**内容**不换它本身），
 * 所以每轮 `renderTaskView()` 都往同一个元素上 `addEventListener`。
 * 不摘的话监听会一轮轮叠加，而每个监听的闭包各自捕获了**那一轮**的
 * `todos`（按当时的 `calendars[].enabled` 过滤出的快照）。
 *
 * 叠到 N 组时点一下组头，N 组监听依次跑：
 *   · 第 1 组（最老那轮）先用它那份**旧快照**重画列表 —— 于是刚在日历筛选里
 *     隐藏掉的日历，条目又冒出来了（雄哥 2026-10-30 反馈的症状）；
 *   · 它一画完，`.cal-task-list` 的 innerHTML 整段被换掉，事件里那个 `head`
 *     已不在 DOM 里，后面各组在 `toggleGroup` 的 `viewEl.contains(head)`
 *     处**全部提前 return**，再没人拿新快照纠正回来。
 *
 * 结果是「越老的快照越说了算」，日历筛选、显示日程开关等一切触发重渲染的
 * 设置都会被回退。故每轮渲染前先摘掉上一轮那对监听，只留最新这组。
 *
 * 用「记引用再 removeEventListener」而不是 AbortController：`signal` 选项在
 * 部分宿主（含 jsdom 测试桩）对**非本 realm 的 AbortSignal** 会直接抛错，
 * 而 removeEventListener 到处都一样。
 */
const VIEW_LISTENERS = new WeakMap<
  HTMLElement,
  { click: (ev: MouseEvent) => void; keydown: (ev: KeyboardEvent) => void }
>();

export function renderTaskView({ ctx, viewEl }: ViewArgs): void {
  // 本轮渲染独占监听：先摘掉上一轮挂的那对（见上方 VIEW_LISTENERS 注释）
  const prevBound = VIEW_LISTENERS.get(viewEl);
  if (prevBound) {
    viewEl.removeEventListener("click", prevBound.click);
    viewEl.removeEventListener("keydown", prevBound.keydown);
  }

  const today = todayStamp();
  const tomorrow = addDays(today, 1);
  const yesterday = addDays(today, -1);
  const in7 = addDays(today, 7);
  const weekStart = startOfWeek(today);
  const weekEnd = addDays(weekStart, 6);
  const past7Start = addDays(today, -7);

  /**
   * 「是否算已完成」的**唯一判定**。
   *
   * 两种情况：
   * 1. 待办 percent === 100 —— 本来就做完了
   * 2. **过期的日程** —— 日程没有「完成」语义，时间过去了就等于结束
   *
   * ⚠️ 统计条与分组**必须共用这一个判定**，否则会出现「已完成 +2 但待办总数
   * 没减」这种自相矛盾的数字（分组与统计是两处独立代码，最容易漂移）。
   *
   * ⚠️ 必须用**函数声明**而非箭头函数 —— 下面的 filters 在它之前就引用了，
   * 而 `const f = () => {}` 不会被提升，届时直接 ReferenceError。
   */
  function isDone(r: Row): boolean {
    return done(r.it) || r.expired === true;
  }

  /** 「是否算作废」：状态为 CANCELLED（含待办与日程）。与 isDone 共用同一口径。 */
  function isCancelled(r: Row): boolean {
    return r.it.status === "CANCELLED";
  }

  // label 统一取自 ui/filter-pref.ts 的 TASK_FILTER_LABEL（与设置页共用一份）。
  // 每项的 match 是各自的判据，抽不走，只能就地写。
  const filters: TaskFilter[] = [
    // 「所有」= 不做任何过滤（含已完成 / 作废）。
    { key: "allitems", label: TASK_FILTER_LABEL.allitems, match: () => true },
    { key: "today", label: TASK_FILTER_LABEL.today, match: (r) => !isCancelled(r) && !isDone(r) && r.due === today },
    { key: "tomorrow", label: TASK_FILTER_LABEL.tomorrow, match: (r) => !isCancelled(r) && !isDone(r) && r.due === tomorrow },
    {
      key: "next7",
      label: TASK_FILTER_LABEL.next7,
      match: (r) => !isCancelled(r) && !isDone(r) && r.due > tomorrow && r.due <= in7
    },
    {
      key: "thisweek",
      label: TASK_FILTER_LABEL.thisweek,
      match: (r) => !isCancelled(r) && !isDone(r) && r.due >= weekStart && r.due <= weekEnd
    },
    { key: "future", label: TASK_FILTER_LABEL.future, match: (r) => !isCancelled(r) && !isDone(r) && r.due > in7 },
    { key: "overdue", label: TASK_FILTER_LABEL.overdue, match: (r) => !isCancelled(r) && !isDone(r) && !!r.due && r.due < today },
    {
      key: "past7",
      label: TASK_FILTER_LABEL.past7,
      match: (r) => !isCancelled(r) && !isDone(r) && !!r.due && r.due >= past7Start && r.due < today
    },
    { key: "allincomplete", label: TASK_FILTER_LABEL.allincomplete, match: (r) => !isCancelled(r) && !isDone(r) },
    { key: "nodate", label: TASK_FILTER_LABEL.nodate, match: (r) => !isCancelled(r) && !isDone(r) && !r.due },
    { key: "todaydone", label: TASK_FILTER_LABEL.todaydone, match: ({ it }) => it.status !== "CANCELLED" && completedOn(it, today) },
    { key: "yesterdaydone", label: TASK_FILTER_LABEL.yesterdaydone, match: ({ it }) => it.status !== "CANCELLED" && completedOn(it, yesterday) },
    { key: "doneall", label: TASK_FILTER_LABEL.doneall, match: (r) => isDone(r) && !isCancelled(r) },
    { key: "cancelled", label: TASK_FILTER_LABEL.cancelled, match: (r) => isCancelled(r) }
  ];

  // 收集启用日历下的条目。默认只有待办（VTODO）；
  // 设置里打开「任务视图中显示日程事件」后，日程（VEVENT）也进同一列表。
  const enabled = new Set(enabledCalendars(ctx.store.settings).map((c) => c.url));
  const showEvents = ctx.store.settings.showEventsInTaskView === true;
  const showExpired = ctx.store.settings.showExpiredEventsInTaskView === true;
  // 「视图中显示文档任务块待办」：与日历筛选浮层的同一个设置项，默认开（老数据兼容）。
  // 任务视图自己收集待办（不读日历视图的 showTodosInCalendar），所以要在这里独立挡一道。
  const showBlockTodos = ctx.store.settings.showBlockTodosInViews !== false;
  const rows: Row[] = [];
  const endMs = parseLocalStamp(addDays(today, 400)).getTime();
  const startMs = parseLocalStamp(addDays(today, -400)).getTime();
  for (const it of ctx.store.getAll()) {
    if (it.deleted) continue;
    if (it.kind !== "todo" && it.kind !== "event") continue;
    if (!enabled.has(it.calendarUrl)) continue;
    if (it.kind === "event" && !showEvents) continue;
    if (!showBlockTodos && isBlockTodo(it)) continue;

    if (it.kind === "todo") {
      // 待办的归属时间段一律以「到期日期」为准（无到期日则进「无日期」）
      const dueSrc = it.end;
      if (!dueSrc) {
        rows.push({ it, due: "", isEvent: false });
        continue;
      }
      const occs = todoDueOccurrences(it, parseLocalStamp(today).getTime(), endMs, "due");
      rows.push({ it, due: occs.length && occs[0] ? occs[0].slice(0, 10) : dueSrc.slice(0, 10), isEvent: false });
      continue;
    }

    // 日程：取时间窗内最近一次发生；已过期是否收进列表取决于第二层开关。
    const occs = occurrencesInRange(it, startMs, endMs);
    let due = "";
    if (occs.length) {
      // occurrencesInRange 按时间升序，取第一个尚未过去的；全在过去则取最后一个
      const future = occs.find((o) => o.slice(0, 10) >= today);
      due = (future ?? occs[occs.length - 1]).slice(0, 10);
    } else {
      due = it.start.slice(0, 10);
    }
    const isPast = due !== "" && due < today;
    // 「显示过期日程」未开启时，过期日程不进列表（没有「完成」语义，
    // 默认显示只会污染待办列表）。注意是 continue 不是 break —— 还要继续遍历。
    if (isPast && !showExpired) continue;
    // 过期日程**归入「已完成」组**：日程没有「完成」语义，时间过去了就等于结束。
    // 而非塞进「逾期」—— 逾期是给「没做完且过期」的待办用的，对日程不适用。
    rows.push({ it, due, isEvent: true, expired: isPast });
  }
  const todos = rows;

  const countOf = (f: TaskFilter) => todos.filter(f.match).length;
  // 默认「所有未完成」：进任务视图先看该做的，已完成折叠着沉在下面。
  //
  // 注：早先默认是「所有项目」，为的是让统计栏与组头计数基数一致。
  // 两者的差异只在这一个筛选下成立 —— 「所有项目」时基数相同、数字必然对得上；
  // 切到别的筛选时组头是「当前筛选内」的计数、统计栏仍是全局概览。
  //
  // 2026-10-26：默认值不再写死 —— 按设置「上次使用项 / 固定某一项」解析
  // （见 ui/filter-pref.ts）。`viewEl.dataset.filter` 仍是**本次会话内**切过
  // 筛选后的当前值，优先级最高；它为空才走默认解析。
  const current: FilterKey = (viewEl.dataset.filter || resolveTaskFilter(ctx.store.settings)) as FilterKey;

  /** iCal PRIORITY（1 最高、9 最低）→ 文案与配色级别；覆盖 1~9 全部取值 */
  const priorityMeta = (p?: number): { label: string; cls: string } => {
    if (!p || p <= 0) return { label: "", cls: "" };
    if (p <= 2) return { label: t("紧急"), cls: "prio-urgent" };
    if (p <= 4) return { label: t("高"), cls: "prio-high" };
    if (p <= 6) return { label: t("中"), cls: "prio-mid" };
    return { label: t("低"), cls: "prio-low" };
  };

  /**
   * 时间轴分组。
   *
   * 顺序即「轻重缓急」：逾期的最该做，无日期的沉到最后。
   * 「本周」= **明天之后到本周日**（自然周，周一起算）。
   *  故它的跨度随「今天是周几」浮动：周一进来是 6 天，周二进来只剩 4 天。
   * 「下周后」= weekEnd 之后（含更远）；无日期 = 未设到期日。
   *
   * 组头用 --group-color 承载该组紧迫度色，点一下可折叠；只有一组时不显示组头
   * （避免「今天到期」这类筛选下多出一层无用标题）。
   */
  const GROUPS: { key: string; label: string; color: string; match: (r: Row) => boolean }[] = [
    { key: "overdue", label: t("逾期"), color: "var(--caldav-danger)", match: (r) => !isCancelled(r) && !isDone(r) && r.due !== "" && r.due < today },
    { key: "today", label: t("今天"), color: "#BA7517", match: (r) => !isCancelled(r) && !isDone(r) && r.due === today },
    { key: "tomorrow", label: t("明天"), color: "#378ADD", match: (r) => !isCancelled(r) && !isDone(r) && r.due === tomorrow },
    { key: "thisweek", label: t("本周"), color: "#1D9E75", match: (r) => !isCancelled(r) && !isDone(r) && r.due > tomorrow && r.due <= weekEnd },
    // ⚠️ 必须 `due > tomorrow`：今天若是周日，weekEnd === 今天，
    //  `due > weekEnd` 会把「明天」也吞进「下周后」，导致一条待办同时出现在两个组头下。
    //  加 `> tomorrow` 后「明天」独占那一天，其余日子因 weekEnd ≥ tomorrow 行为不变。
    { key: "later", label: t("下周后"), color: "#888780", match: (r) => !isCancelled(r) && !isDone(r) && r.due > weekEnd && r.due > tomorrow },
    { key: "nodate", label: t("无日期"), color: "#B4B2A9", match: (r) => !isCancelled(r) && !isDone(r) && r.due === "" },
    // 已完成：percent === 100（或过期日程）。作废（CANCELLED）单独沉到最末的「作废」组，
    // 这里必须显式排除，否则一条被作废的过期日程会同时落在「已完成」与「作废」两组。
    { key: "done", label: t("已完成"), color: "#1D9E75", match: (r) => isDone(r) && !isCancelled(r) },
    // 作废（CANCELLED）：含待办与日程，默认折叠、沉在最末（与「已完成」同款终端分组）。
    { key: "cancelled", label: t("已作废"), color: "#9e9e9e", match: (r) => isCancelled(r) }
  ];

  /** 把筛选后的列表按组切分；每组内部按「日期升序 → 有优先级的在前」排 */
  function bucketize(list: Row[]): { g: (typeof GROUPS)[number]; items: Row[] }[] {
    const out: { g: (typeof GROUPS)[number]; items: Row[] }[] = [];
    for (const g of GROUPS) {
      const items = list.filter(g.match);
      if (!items.length) continue;
      items.sort((a, b) => {
        // 逾期的排最前（更早的更急），无日期恒沉底
        if (a.due === "" || b.due === "") return a.due === "" ? 1 : -1;
        if (a.due !== b.due) return a.due < b.due ? -1 : 1;
        // 同一天：优先级高的（数字小）排前
        const pa = a.it.priority || 9;
        const pb = b.it.priority || 9;
        return pa - pb;
      });
      out.push({ g, items });
    }
    return out;
  }

  /** 「已完成」被用户**显式展开**的标记 —— 解决「默认值与用户状态混在一个字段」的问题 */
  /**
   * 默认折叠的分组（首次进入任务视图时折叠，不抢注意力）：
   * 「已完成」与「作废」都是已终结状态，沉在底部、默认收起。
   *
   * 折叠状态存 `viewEl.dataset.collapsedGroups`（逗号分隔的分组 key），
   * **所有分组一视同仁** —— 任何组都能点组头折叠 / 展开。
   *
   * ⚠️ Obsidian 侧连修三次才定型的坑，这里直接采用最终解法（别再走回头路）：
   *
   * ① 写成 `if (DEFAULT_COLLAPSED.has(gkey)) return false;`（只有默认组可折叠）——
   *    把「默认折叠」这个**默认值**错当成**权限限制**，
   *    其他分组永远返回 false，写了状态也读不回来，等于锁死。
   *
   * ② 只存「折叠了哪些」无法表达「用户明确要求展开默认组」：
   *    展开时删掉 key → 读回时又走默认值判成折叠 → 点一下没反应。
   *
   * ③ 更隐蔽的：把默认值和用户状态混在**同一个字段**里 ——
   *    一旦用户折叠了别的组（如逾期），字段就非空，
   *    默认组便不再走默认值，被**静默判成展开**（用户点过展开的意图丢失）。
   *
   * 正解：**默认值只认「字段未设置」这一种情况**，
   * 一旦用户动过任何分组，就完全以显式列表为准；默认组被点开时写入
   * 「显式展开标记」（形如 `+done`），这样折别的组后它仍保持展开。
   */
  const DEFAULT_COLLAPSED = new Set(["done", "cancelled"]);

  /**
   * 折叠状态存 `viewEl.dataset.collapsedGroups`（逗号分隔）。
   * 每个分组有三种状态：未碰过（走默认）/ 显式折叠（`gkey`）/ 显式展开（`+gkey`）。
   * 这样「默认折叠组」在用户没碰过它时，即便别的组被折叠，它仍按默认保持折叠
   * （否则一旦动过任何组，默认值就失效、被静默判成展开，见缺陷②）。
   */
  function isCollapsed(gkey: string): boolean {
    if (!viewEl.dataset.collapsedGroups) return DEFAULT_COLLAPSED.has(gkey);
    const set = viewEl.dataset.collapsedGroups.split(",");
    if (set.includes("+" + gkey)) return false; // 显式展开
    if (set.includes(gkey)) return true;        // 显式折叠
    return DEFAULT_COLLAPSED.has(gkey);         // 没碰过 → 走默认
  }

  function setCollapsed(gkey: string, collapsed: boolean): void {
    const cur = (viewEl.dataset.collapsedGroups || "").split(",").filter(Boolean);
    // 先抹掉本组已有的两种标记，再按本次操作重记
    const next = cur.filter((x) => x !== gkey && x !== "+" + gkey);
    if (collapsed) {
      next.push(gkey); // 显式折叠
    } else if (DEFAULT_COLLAPSED.has(gkey)) {
      next.push("+" + gkey); // 默认折叠组被点开 → 留显式展开标记
    }
    // 非默认组点开 → next 里不含它，等价于「走默认（展开）」
    if (next.length) viewEl.dataset.collapsedGroups = next.join(",");
    else delete viewEl.dataset.collapsedGroups;
  }

  /**
   * 当前搜索词。
   *
   * 存`viewEl.dataset.taskQuery`，与折叠状态同一套路：**每次重渲染都会重建
   * `viewEl.innerHTML`**，若把搜索词只放局部变量，用户每输入一个字符
   * 触发一次重渲染后就把词丢了（框被清空、列表也刷回全量）。
   */
  function searchQuery(): string {
    return viewEl.dataset.taskQuery || "";
  }

  function setSearchQuery(q: string): void {
    if (q) viewEl.dataset.taskQuery = q;
    else delete viewEl.dataset.taskQuery;
  }

  /** 单条渲染；抽成函数是为了让「分组列表」与「不分组的扁平列表」共用同一份标记 */
  function itemHtml({ it, due, isEvent, expired }: Row): string {
    const k = keyOfItem(it);
    // 复用外层的 isDone（含「过期日程算已完成」），不另写一份
    const finished = isDone({ it, due, isEvent, expired });
    const cancelled = it.status === "CANCELLED";
    const overdue = !finished && !cancelled && !!due && due < today;
    const pr = priorityMeta(it.priority);
    const cal = findCalendarByUrl(ctx.store.settings, it.calendarUrl);
    const kindLabel = isEvent ? t("日程") : t("待办");
    const dueText = cancelled
      ? t("已作废")
      : finished
        ? it.completedAt
          ? t("完成于 {0}", it.completedAt.slice(5, 10))
          : expired
            ? t("已过期")
            : t("已完成")
        : !due
          ? t("无日期")
          : due === today
            ? t("今天")
            : due === tomorrow
              ? t("明天")
              : overdue
                ? `${t("逾期")} ${Math.abs(diffDays(due, today))} ${t("天")}`
                : due.slice(5);
    // 日程没有「完成」语义：勾选框改为圆点标记，且不显示优先级（VEVENT 无 PRIORITY）。
    // 注意过期日程虽归入「已完成」组，但仍走圆点分支 —— 它并没有真的被勾选。
    const check = isEvent
      ? `<span class="cal-task-check cal-task-check--event${cancelled ? " cal-task-check--cancelled" : ""}" title="${cancelled ? t("已作废") : kindLabel}">${cancelled ? "✕" : ""}</span>`
      : `<button class="cal-task-check" data-toggle="${k}" title="${cancelled ? t("恢复为待办") : finished ? t("标记未完成") : t("标记完成")}">${cancelled ? "✕" : finished ? "✓" : ""}</button>`;
    const prio = !isEvent && pr.label ? `<span class="cal-task-priority ${pr.cls}">${pr.label}</span>` : "";
    // 「文档」角标：这条待办来自思源文档里的任务块（issue #2）。设置里可关（纯 UI，不动数据）
    const docBadge = it.blockId && blockBadgeOn(ctx.store.settings)
      ? `<span class="cal-task-doc" title="${t("来自思源文档任务块")}">${t("文档")}</span>`
      : "";
    // 附件：只在**待办**上显示，位置在备注之后、日历名之前（雄哥 2026-10-14 指定）。
    // 日程不显示 —— 附件对日程意义不大，且会把 meta 行撑得很长。
    // 只展示第一个，其余折叠成「+N」，避免一长串把行撑爆。
    //
    // 两种形式点击行为不同：
    //  - URI：新标签页打开外链（`href` + `data-attach-open` 带 URI）；
    //  - 二进制内联：没有可打开的地址，`data-attach-open` 带 `bin:<下标>`，
    //    由 panel.ts 解出 base64 走 blob 下载（见 openAttachment）。
    const atts = !isEvent ? it.attachments || [] : [];
    const first = atts[0];
    const firstIsBin = !!first?.b64;
    const attHtml = atts.length
      ? `<span class="cal-task-attach" title="${escape(atts.map((a) => a.name || a.uri || t("附件")).join("\n"))}">${icons.paperclip}<a class="cal-task-attach-link${firstIsBin ? " cal-task-attach-link--bin" : ""}" ${firstIsBin ? "" : `href="${escape(first.uri || "")}"`} data-attach-open="${firstIsBin ? "bin:0" : escape(first.uri || "")}" ${firstIsBin ? "" : 'target="_blank" rel="noreferrer"'}>${escape(first.name || first.uri || t("附件"))}</a>${atts.length > 1 ? `<span class="cal-task-attach-more">+${atts.length - 1}</span>` : ""}</span>`
      : "";
    return `
<div class="cal-task ${finished ? "is-done" : ""} ${cancelled ? "is-cancelled" : ""} ${overdue ? "is-overdue" : ""} ${isEvent ? "is-event" : "is-todo"}" data-open="${k}" style="--cal-color:${calColorOf(ctx, it)}">
  ${check}
  <div class="cal-task-body">
    <div class="cal-task-title"><span class="cal-task-kind ${isEvent ? "is-event" : "is-todo"}">${kindLabel}</span>${docBadge}${it.rrule ? "↻ " : ""}${escape(it.summary || t("(无标题)"))}
      ${prio}</div>
    <div class="cal-task-meta">
      <span class="${overdue ? "cal-task-overdue" : ""}">${dueText}</span>
      ${it.description ? `<span class="cal-task-desc" title="${escape(it.description)}">${escape(it.description).slice(0, 40)}</span>` : ""}
      ${attHtml}
      <span class="cal-task-cal"><i style="background:${calEventColor(cal)}"></i>${escape(cal?.displayName || "")}</span>
    </div>
  </div>
</div>`;
  }

  function listHtml(filterKey: FilterKey): string {
    const f = filters.find((x) => x.key === filterKey)!;
    // 搜索在筛选**之后**再过一道 —— 顺序反了的话，
    // 「所有未完成 (17)」这类计数会与列表对不上（计数是按筛选算的，不含搜索）。
    // 注意传的是 `row.it`：list 里的元素是 Row 包装（{ it, due, isEvent }），不是裸 CalItem。
    const list = todos.filter(f.match).filter((row) => matchesSearchQuery(row.it, searchQuery()));
    if (!list.length) {
      // 区分「筛选下没东西」与「筛选有、被搜索过滤光了」——
      // 后者若也报「暂无任务」，用户会以为数据没了。
      const q = searchQuery();
      return `<div class="cal-task-empty">${q ? `${t("没有匹配「")}${escape(q)}${t("」的任务")}` : t("该筛选下暂无任务")}</div>`;
    }
    /**
     * 只返回列表**内层**内容；外层 `.cal-task-list` 由模板提供。
     * （曾在这里又套一层 `<div class="cal-task-list">`，会与模板里的
     *   外层嵌套 —— 折叠时重渲染的是外层，内层多包一级虽不出错但结构冗余。）
     */
    // 按时间轴分组渲染；只有一组时不显示组头（避免「所有未完成」下多余的一层标题）
    const buckets = bucketize(list);
    if (buckets.length <= 1) {
      return list.map(itemHtml).join("");
    }
    return buckets
      .map(({ g, items }) => {
        const collapsed = isCollapsed(g.key);
        const caret = collapsed ? "▸" : "▾";
        return `
<div class="cal-task-group" data-group="${g.key}">
  <div class="cal-task-group-head" data-toggle-group="${g.key}" role="button" tabindex="0"
       style="--group-color:${g.color}"
       aria-expanded="${collapsed ? "false" : "true"}" title="${collapsed ? t("展开") : t("折叠")}">
    <span class="cal-task-group-caret" aria-hidden="true">${caret}</span>
    <span class="cal-task-group-dot" style="background:${g.color}"></span>
    <span class="cal-task-group-label">${g.label}</span>
    <span class="cal-task-group-count">${items.length}</span>
  </div>
  ${collapsed ? "" : `<div class="cal-task-group-body">${items.map(itemHtml).join("")}</div>`}
</div>`;
      })
      .join("");
  }

  /**
   * 统计条：原先 4 张大卡片（各占 1/4 宽），现改为**一行 6 项**紧凑排列。
   *
   * ⚠️ 计数**复用 GROUPS 的 match**，不要另写一套 —— 两处口径容易漂移
   * （统计说 190 待办、分组加起来却不是 190）。
   */
  const undone = todos.filter((t) => !isDone(t));
  const countBy = (key: string): number => {
    const g = GROUPS.find((x) => x.key === key);
    return g ? todos.filter(g.match).length : 0;
  };
  const statHtml = [
    { cls: "cal-stat-total", label: t("待办"), n: undone.length },
    { cls: "cal-stat-today", label: t("今日"), n: countBy("today") },
    { cls: "cal-stat-overdue", label: t("逾期"), n: countBy("overdue") },
    // 「未来」= 明天之后的全部未完成（明天 / 本周 / 下周后 三组合并）
    { cls: "cal-stat-future", label: t("未来"), n: undone.filter((t) => t.due !== "" && t.due > today).length },
    { cls: "cal-stat-nodate", label: t("无日期"), n: undone.filter((t) => t.due === "").length },
    { cls: "cal-stat-done", label: t("已完成"), n: countBy("done") }
  ]
    .map((s) => `<div class="cal-task-stat ${s.cls}"><b>${s.n}</b><span>${s.label}</span></div>`)
    .join("");

  const optsHtml = filters
    .map((f) => `<option value="${f.key}" ${f.key === current ? "selected" : ""}>${f.label} (${countOf(f)})</option>`)
    .join("");

  viewEl.innerHTML = `
<div class="cal-task-view">
  <div class="cal-task-filterbar">
    <select class="cal-task-filter" data-filter title="${t("按条件筛选")}">${optsHtml}</select>
    <input class="caldav-input cal-task-quick" placeholder="${t("快速添加待办，回车保存（默认今天）…")}" data-quickadd/>
    <!--
      搜索框（2026-10-09 雄哥要求）：原先搜索框在左侧 Dock 里，
      但Dock 只显示少量条目、在那儿搜等于「搜一个看不见全貌的列表」。
      挪到任务视图 —— 这里才是完整清单，搜到了立刻看得见。
      宽度按 2:1 分给快速添加（flex:2）与搜索（flex:1）：
      快速添加是高频操作、需要能看清标题全文；搜索是「临时过滤」用途。
    -->
    <span class="cal-task-searchwrap">
      <span class="cal-task-search-icon">${icons.search}</span>
      <input class="caldav-input cal-task-search" placeholder="${t("搜索")}..." data-task-search
             value="${escape(searchQuery())}" />
    </span>
  </div>
  <div class="cal-task-list">${listHtml(current)}</div>
</div>`;

  /**
   * 统计条**挂进工具条**（从 Obsidian 侧回馈）。
   *
   * 原先它在列表上方独占一行。任务视图时工具条的左（导航）与中（年/月/周/日）
   * 两块本来就被 `.is-task` 隐藏、只剩右侧「新建/筛选/切换」—— 正好有地方放。
   *
   * 为什么用挂载点而非直接把 DOM 挪过去：统计条每轮重渲染都会重建，
   * 留在工具条里能让它跟着重渲染走，不会与列表的渲染时机脱节。
   *
   * 挂载点在 `panel.ts` 的模板里（`[data-slot="task-stats"]`），
   * 它与 `viewEl` 是兄弟节点，故要从 `viewEl` 往上找父级。
   */
  const statsSlot = viewEl.closest(".caldav-main")?.querySelector<HTMLElement>('[data-slot="task-stats"]');
  if (statsSlot) statsSlot.innerHTML = statHtml;

  const select = viewEl.querySelector<HTMLSelectElement>("[data-filter]");
  select?.addEventListener("change", () => {
    const val = select.value as FilterKey;
    viewEl.dataset.filter = val;
    // 记下这次选的：设置里「上次使用项」下次打开就回到它（写进配置，随数据同步）
    saveLastTaskFilter(ctx.store.settings, val);
    ctx.store.markSettingsDirty();
    const list = viewEl.querySelector<HTMLElement>(".cal-task-list");
    if (list) list.innerHTML = listHtml(val);
  });

  /**
   * 当前生效的筛选项。
   *
   * ⚠️ 不能复用上面的 `current` 常量 —— 它是**渲染那一刻**算出来的，
   * 用户之后切了筛选它不会变。折叠重渲染若用它，列表会退回旧筛选
   * （表现为：切到「所有项目」后点一下组头，已完成组凭空消失）。
   * 折后重渲染一律现读 dataset。
   */
  const curFilter = (): FilterKey => (viewEl.dataset.filter || resolveTaskFilter(ctx.store.settings)) as FilterKey;

  /**
   * 搜索框：每输入一个字符就过滤一次列表。
   *
   * ⚠️ 只重渲染 `.cal-task-list`，**绝不重渲染 viewEl 整体** ——
   * 整体重渲染会把输入框连同用户刚敲进去的字一起换掉，
   * 于是「每打一个字符框就清空一次」，输入根本打不完（这是最直白的坑）。
   * 同理不用 `viewEl.innerHTML = ...` 重走模板。
   *
   * 搜索词写进 dataset 是为了跨重渲染存活（见 searchQuery 处说明）。
   */
  const searchInput = viewEl.querySelector<HTMLInputElement>("[data-task-search]");
  searchInput?.addEventListener("input", () => {
    setSearchQuery(searchInput.value);
    const list = viewEl.querySelector<HTMLElement>(".cal-task-list");
    if (list) list.innerHTML = listHtml(curFilter());
  });

  /**
   * 组头折叠 / 展开。
   *
   * 绑在 `viewEl` 上做事件委托而非逐个组头绑 —— 折叠会让列表整体重渲染，
   * 逐个绑定就得每次重新挂，漏挂一处就点不动。
   */
  const toggleGroup = (head: HTMLElement | null): void => {
    if (!head || !viewEl.contains(head)) return;
    const gkey = head.dataset.toggleGroup!;
    setCollapsed(gkey, !isCollapsed(gkey));
    const list = viewEl.querySelector<HTMLElement>(".cal-task-list");
    if (list) list.innerHTML = listHtml(curFilter());
  };

  // 记下本轮这对监听，供下一轮渲染摘掉（详见 VIEW_LISTENERS 注释）
  const onClick = (ev: MouseEvent): void => {
    toggleGroup((ev.target as HTMLElement).closest<HTMLElement>("[data-toggle-group]"));
  };
  // 键盘可达：组头是 role=button，Enter / Space 等同点击
  const onKeydown = (ev: KeyboardEvent): void => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    ev.preventDefault();
    toggleGroup((ev.target as HTMLElement).closest<HTMLElement>("[data-toggle-group]"));
  };
  viewEl.addEventListener("click", onClick);
  viewEl.addEventListener("keydown", onKeydown);
  VIEW_LISTENERS.set(viewEl, { click: onClick, keydown: onKeydown });

  const input = viewEl.querySelector<HTMLInputElement>("[data-quickadd]");
  input?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && input.value.trim()) {
      const title = input.value.trim();
      // 快速添加待办：落在「默认日历」上（全局一个，失效时回退第一个启用账户的第一个启用日历）
      const cal = enabledCalendars(ctx.store.settings).find((c) => c.supportsTodo !== false) || resolveDefaultCalendar(ctx.store.settings);
      if (!cal) return; // 一个启用日历都没有：无从落笔（面板上有「去配置」入口）
      void ctx.sync
        .createItem({
          uid: genUid(),
          kind: "todo",
          calendarUrl: cal.url,
          href: cal.url.replace(/\/+$/, "") + "/" + genUid() + ".ics",
          summary: title,
          allDay: false,
          // 快速添加同样落在「下一个整点」，而不是固定 9:00
          start: defaultStartStamp(today),
          end: defaultStartStamp(today),
          priority: 0,
          status: "NEEDS-ACTION",
          percent: 0,
          createdAt: today + "T09:00:00",
          dirty: true
        })
        .then(() => {
          input.value = "";
          // 补刷一次列表：新条目可能在当前搜索词下不匹配（用户往往正搜着别的），
          // 但统计条与下拉计数已经是全量口径，不刷会出现「计数涨了、列表没动」。
          const list = viewEl.querySelector<HTMLElement>(".cal-task-list");
          if (list) list.innerHTML = listHtml(curFilter());
        });
    }
  });
}

function done(it: CalItem): boolean {
  return it.percent === 100;
}

export function genUid(): string {
  return "sy-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}
