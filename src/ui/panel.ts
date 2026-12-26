/**
 * 面板骨架：
 *  - 主窗口页签形态：顶部工具栏（年/月/周/日 切换 + 导航 + 新增 + 日历筛选）+ 视图容器
 *  - 左侧 Dock：标题「日历任务管理」+ 一行 5 个按钮（新增、排序、日历视图、任务视图、刷新）
 * Dock 负责导航与新增/排序/刷新，主面板只呈现日历视图。
 */
import type { CalStore } from "../core/store";
import type { BlockDetail } from "../core/block-api";
import { keyOf } from "../core/store";
import type { SyncEngine } from "../core/sync";
import type { CalAttachment, CalItem, CalKind, DockFilterKey, SortMode } from "../core/types";
import { DEFAULT_CATEGORIES, calEventColor, enabledCalendars, setTaskViewEventsShown } from "../core/types";
import { occurrencesInRange } from "../core/ics";
import { parseLocalStamp, stampOfMs, todayStamp, startOfWeek, addDays, isDateOnly, fmtTime, fmtDateCn, monthLabel, ordinalEn, diffDays } from "../core/date";
import { icons } from "./icons";
import { BRAND_ICON_HTML } from "./brand-icon";
import { blockBadgeOn, isBlockTodo } from "../core/block-todo";
import { isMobile } from "./device";
import { openEditor } from "./editor";
import { openSettingsDialog } from "./settings-dialog";
import { askDiaryRange } from "./diary-range-dialog";
import type { DiaryRange, DiaryTarget } from "./diary-range";
import { renderMonthView } from "./view-month";
import { loadCalendarView, DEFAULT_VIEW } from "./view-pref";
import { resolveDockFilter, saveLastDockFilter, DOCK_FILTER_OPTIONS } from "./filter-pref";
import { renderWeekView } from "./view-week";
import { renderTaskView } from "./view-task";
import { renderYearView } from "./view-year";
import { renderListView } from "./view-list";
import { todoDueOccurrences, stateOfItem } from "./view-common";
import { stateTextZh } from "../core/task-state";
import { chinaCalendarEnabled, warmChinaCalendar } from "../core/holiday-cn";
import { isEnglish, t as _t } from "../core/i18n";


export type ViewMode = "year" | "month" | "week" | "day" | "task";

export interface PanelCtx {
  store: CalStore;
  sync: SyncEngine;
  i18n: (key: string) => string;
  /**
   * 把日程与待办插入日记（由入口注入，依赖思源内核 API）。
   *
   * ⚠️ 必须收下 `range` / `target` 并透传 —— 无参版本会吞掉弹窗里选的范围，
   * 永远走默认「当日 + 今天」。
   */
  insertTodayToDiary: (range?: DiaryRange, target?: DiaryTarget) => Promise<string>;
  /** 发送一条测试提醒（由入口注入，用于自检提醒投递通道） */
  testReminder?: () => Promise<string>;
  /**
   * 手动触发一次同步（工具栏同步按钮），由入口注入。
   * 面板只负责触发，状态提示/重绘/重排提醒都在入口那侧统一做。
   */
  syncNow?: () => Promise<unknown>;
  /** 提醒状态摘要（由入口注入，显示已排程条数与带提醒时间的条目数） */
  reminderStatus?: () => string;
  /**
   * 让已打开的面板整体重渲染（由入口注入）。
   * 设置页保存后主面板不会自动刷新 —— 任务视图的两个开关若改了却不重渲染，
   * 用户会觉得「点了没生效」。故由设置页显式调一次。
   */
  refreshPanels?: () => void;
  /**
   * 延迟重排序：状态变为终态（完成 / 作废）或反向变更后，先就地显示勾圈，
   * 再延迟 3 秒重排把条目移入对应分组，避免勾选刹那条目从原分组跳走打断浏览。
   * 由 renderPanel 注入具体实现（内部用 suppressRerender 抑制期间重排）。
   */
  deferResort?: () => void;
  unsaved: Set<string>; // 面板实例 key，防重复渲染
  viewMode: ViewMode;
  /**
   * 「列表」正交开关（2026-10-25 雄哥拍板方案 A）。
   *
   * 列表**不是新的 ViewMode**，而是横切在年/月/周/日之上的**呈现方式**：
   * 年/月/周/日决定**范围**（整年 / 当月 / 本周 / 当天），列表决定**排版**。
   * 所以切时间段时列表自动换范围，不必再点一次「列表」。
   *
   * 放在 ctx 上而非 panel 内部局部变量：面板可能被重建（思源侧栏重建、移动端 Dock 复用），
   * 局部变量会丢；而「上次是列表模式」属于本机 UI 偏好，与 viewMode 同级。
   */
  listMode: boolean;
  cursor: string; // 当前聚焦日期 YYYY-MM-DD
  /** 排序方式：开始/结束/优先级/完成/创建/分类/标题 */
  sortMode: SortMode;
  /** 视图内导航（年视图跳月/日用），由 renderPanel 注入 */
  navigate?: (mode: ViewMode, cursor?: string) => void;
  /**
   * 提醒「打开」的定位键（keyOf(item)）：renderAll 完成后按 [data-open] 高亮并滚动到该条目。
   * 找不到对应元素时静默退化（视图筛选可能把它挡掉）。
   * ⚠️ 不是「一次性消费」：视图会被后台 renderAll（农历预热/sync/设置变更）用 innerHTML
   * 整体重建，高亮 class 会随之丢失。故配套的 locateUntil 记录有效期，期间每次 renderAll
   * 都重新给目标加高亮；到期后由 applyLocate 统一清空两个字段（2026-12-05 雄哥实测修复）。
   */
  locateKey?: string;
  /** locateKey 的到期时间戳（Date.now()+ms）；未过期时每次 renderAll 重新应用高亮 */
  locateUntil?: number;
  /** 文档任务块（issue #2）：笔记本列表（设置里「指定笔记本」多选要列出来），由入口注入 */
  listNotebooks?: () => Promise<Array<{ id: string; name: string }>>;
  /** 文档任务块：立即扫描一遍（设置区按钮），由入口注入 */
  scanBlocksNow?: () => Promise<string>;
  /** 文档任务块：一键清理全部块来源 VTODO，由入口注入 */
  clearBlockItems?: () => Promise<string>;
  /**
   * 文档任务块：按 Block ID 取块的归属信息（笔记本 / 文档 / 块文字），由入口注入。
   * 编辑弹窗的「文档任务块信息」页签用；块不存在或查询失败返回 `undefined`。
   */
  blockDetail?: (blockId: string) => Promise<BlockDetail | undefined>;
  /**
   * 档2·内核后端句柄（由入口注入，实时透传）。`this.kernel` 是思源在插件 kernel.js
   * 连接成功后设置的句柄，可能为 null（内核尚未加载 / 未连接）。设置页「测试 Webhook」
   * 等经它调内核 RPC。用 getter 透传，保证读到的始终是入口实例此刻的 `this.kernel`，
   * 而非 onload 时的快照值（那时内核多半还没连上，会是 null）。
   */
  kernel?: any;
  /**
   * 档2·把最新提醒快照推给内核后端（由入口注入）。设置保存后由设置页调用，
   * 让内核立刻拿到新的 webhook / 提醒锚点设置并重排程。
   */
  pushReminderSnapshot?: () => void;
  /**
   * 「实时扫描文档任务块」开关保存后由设置页调用，让入口立即启停本地快显链路。
   */
  reconcileLiveScan?: () => void;
}

export function renderPanel(root: HTMLElement, ctx: PanelCtx): { destroy: () => void; refresh: () => void } {
  root.classList.add("caldav-root");
  // 触摸形态标记：移动端日历格子里放不下「时间 + 标题」，只留标题（见 index.css .caldav-touch）。
  // 用类而不是媒体查询，桌面端把窗口拖窄时仍保留时间列。
  root.classList.toggle("caldav-touch", isMobile());
  root.innerHTML = `
<div class="caldav-app caldav-app--flat">
  <main class="caldav-main">
    <header class="caldav-toolbar">
      <div class="caldav-toolbar-left">
        <button class="caldav-icon-btn" data-action="prev" title="${_t("上一页")}">${icons.prev}</button>
        <button class="caldav-btn" data-action="today">${_t("今天")}</button>
        <button class="caldav-icon-btn" data-action="next" title="${_t("下一页")}">${icons.next}</button>
        <span class="caldav-cursor-title"></span>
      </div>
      <div class="caldav-toolbar-center">
        <div class="caldav-seg" role="tablist" aria-label="${_t("视图切换")}">
          <button class="caldav-seg-btn" data-view="year">${_t("年")}</button>
          <button class="caldav-seg-btn" data-view="month">${_t("月")}</button>
          <button class="caldav-seg-btn" data-view="week">${_t("周")}</button>
          <button class="caldav-seg-btn" data-view="day">${_t("日")}</button>
        </div>
        <!--
          「列表」按钮（2026-10-25 雄哥拍板方案 A）：放在 年/月/周/日 **右边**。
          它是横切在时间段之上的**正交开关** —— 年/月/周/日决定范围，
          列表决定呈现方式（见 PanelCtx.listMode）。因此切时间段时列表自动换范围，
          不用再点一次「列表」。单独成组（不塞进 .caldav-seg 内）是为了视觉上
          与「时间段选择」区分开 —— 挤在一个分段控件里会被误读成第五种时间段。
        -->
        <button class="caldav-list-toggle" data-action="toggle-list"
                title="${_t("列表视图")}" aria-label="${_t("列表视图")}" aria-pressed="false">${_t("列表")}</button>
      </div>
      <!--
        任务视图的统计条挂载点。放在 toolbar-right **之前** —— 任务视图时左中两块
        被 .is-task 隐藏，统计条自然靠左；日历视图时本元素为空（见 renderView 的清空），
        不占位。实际内容由 view-task.ts 渲染后写进来（统计数据的来源在那边）。
      -->
      <div class="caldav-toolbar-stats" data-slot="task-stats"></div>
      <div class="caldav-toolbar-right">
        <button class="caldav-btn caldav-btn-primary" data-action="new-event">${icons.plus} ${_t("日程")}</button>
        <button class="caldav-btn" data-action="new-todo">${icons.plus} ${_t("待办")}</button>
        <!--
          手动同步按钮（2026-10-09 雄哥要求，与 Obsidian 侧对齐）：
          原来只有 Dock 里的刷新键与命令面板里有同步入口，主面板工具栏没有 ——
          想立刻拉一次得先切到 Dock。图标用icons.sync。
        -->
        <button class="caldav-icon-btn" data-action="sync-now" title="${_t("立即同步")} CalDAV"
                aria-label="${_t("立即同步")} CalDAV">${icons.sync}</button>
        <div class="caldav-calfilter-wrap">
          <button class="caldav-icon-btn" data-action="calfilter" title="${_t("日历筛选")}">${icons.layers}</button>
          <div class="caldav-calfilter-pop" data-pop="calfilter" hidden>
            <div class="caldav-cal-head">${_t("日历筛选")}</div>
            <!-- 多账户（2026-10-25）：按账户分组的日历勾选（与侧栏同一份渲染，点眼睛/整行即切换） -->
            <div class="caldav-cal-list caldav-cal-list--filter"></div>
            <label class="caldav-switch-line caldav-switch-line--inline caldav-calfilter-opt">
              <span class="caldav-switch-label">${_t("日历视图中显示待办任务")}</span>
              <span class="caldav-switch">
                <input type="checkbox" data-opt="showTodos"/>
                <span class="caldav-switch-track"></span>
              </span>
            </label>
            <!--
              任务视图的两个开关（2026-10-08 对齐 Obsidian 侧：那边就放在这个浮层里）。
              **这是唯一入口** —— 设置弹窗里不再放同一对开关，避免两处都能改、
              改完互相打架。默认都是关的；第二层「显示过期日程」初始 hidden，
              主开关打开才出现，hidden 时整行不占位
              （display 由 CSS 类定为 flex，必须另写 [hidden] 规则）。
            -->
            <label class="caldav-switch-line caldav-switch-line--inline caldav-calfilter-opt">
              <span class="caldav-switch-label">${_t("任务视图中显示日程事件")}</span>
              <span class="caldav-switch">
                <input type="checkbox" data-opt="showEvents"/>
                <span class="caldav-switch-track"></span>
              </span>
            </label>
            <label class="caldav-switch-line caldav-switch-line--inline caldav-calfilter-opt caldav-switch-line--nested"
                   data-opt-row="showExpired" hidden>
              <span class="caldav-switch-label">${_t("任务视图中显示过期日程")}</span>
              <span class="caldav-switch">
                <input type="checkbox" data-opt="showExpired"/>
                <span class="caldav-switch-track"></span>
              </span>
            </label>
            <!--
              「过期」在任务视图里没有独立的「逾期」语义：分桶时直接归到「已完成」组。
              不写这句，用户会去「逾期」组里找这些日程、然后以为开关坏了。
              与主行同缩进、再小一档字号，视觉上属于上面那行的脚注。
            -->
            <div class="caldav-calfilter-note" data-note="showExpired" hidden>${_t("（过期按")}[${_t("已完成")}]${_t("处理）")}</div>
            <!-- 与「日历视图中显示待办任务」正交：那个挡的是待办这种 kind，
                 这个只挡**文档任务块映射来的**待办（blockId 非空）。默认开（老数据兼容），
                 关掉只是不显示，不删数据、不影响双向同步与「插入日记」。 -->
            <label class="caldav-switch-line caldav-switch-line--inline caldav-calfilter-opt">
              <span class="caldav-switch-label">${_t("视图中显示文档任务块待办")}</span>
              <span class="caldav-switch">
                <input type="checkbox" data-opt="showBlockTodos"/>
                <span class="caldav-switch-track"></span>
              </span>
            </label>
            <div class="caldav-calfilter-foot">
              <!-- 不再写死「今日」：点了先弹范围选择（当日/本周/本月/所有） -->
              <button class="caldav-link" data-action="insert-diary">${_t("把日程与待办插入日记")}</button>
            </div>
          </div>
        </div>
        <button class="caldav-icon-btn" data-action="toggle-view" title="${_t("切换到任务视图")}" aria-label="${_t("切换到任务视图")}"></button>
      </div>
    </header>
    <div class="caldav-view"></div>
  </main>
</div>
<div class="caldav-ctxmenu" hidden>
  <button class="caldav-ctxmenu-item" data-ctx="edit">${icons.pencil} ${_t("编辑")}</button>
  <button class="caldav-ctxmenu-item" data-ctx="delete">${icons.trash} ${_t("删除")}</button>
  <div class="caldav-ctxmenu-err" hidden></div>
</div>`;

  const app = root.querySelector(".caldav-app") as HTMLElement;
  const calfilterPop = root.querySelector(".caldav-calfilter-pop") as HTMLElement;
  const showTodosInput = root.querySelector('[data-opt="showTodos"]') as HTMLInputElement;
  const showBlockTodosInput = root.querySelector('[data-opt="showBlockTodos"]') as HTMLInputElement;
  const showEventsInput = root.querySelector('[data-opt="showEvents"]') as HTMLInputElement;
  const showExpiredInput = root.querySelector('[data-opt="showExpired"]') as HTMLInputElement;
  const showExpiredRow = root.querySelector('[data-opt-row="showExpired"]') as HTMLElement;
  const showExpiredNote = root.querySelector('[data-note="showExpired"]') as HTMLElement;
  const viewEl = root.querySelector(".caldav-view") as HTMLElement;
  const cursorTitleEl = root.querySelector(".caldav-cursor-title") as HTMLElement;
  const ctxMenu = root.querySelector(".caldav-ctxmenu") as HTMLElement;
  const segBtns = Array.from(root.querySelectorAll(".caldav-seg-btn")) as HTMLElement[];
  const listToggleBtn = root.querySelector('[data-action="toggle-list"]') as HTMLButtonElement;
  const viewToggleBtn = root.querySelector('[data-action="toggle-view"]') as HTMLElement;
  const syncBtn = root.querySelector('[data-action="sync-now"]') as HTMLButtonElement;
  /** 同步按钮的「正在同步」闸：连点时直接忽略第二次 */
  let syncBusy = false;
  let destroyed = false;
  /** 右键菜单当前指向的条目 key */
  let ctxMenuKey: string | null = null;

  function renderCalList(): void {
    const accounts = ctx.store.settings.accounts || [];
    // 侧栏与「日历筛选」浮层各有一个容器，渲染同一份内容
    const boxes = root.querySelectorAll<HTMLElement>(".caldav-cal-list");
    if (!accounts.length) {
      boxes.forEach((b) => {
        b.innerHTML = `<div class="caldav-cal-empty">${_t("尚未配置服务器")}<br><button class="caldav-link" data-action="settings">${_t("去配置")} →</button></div>`;
      });
      return;
    }
    // 多账户（2026-10-25）：按账户分组渲染。停用账户整组置灰、组内眼睛禁用 ——
    // 账户都不同步了，逐日历开关没有意义（要改先去设置里启用账户）。
    const html = accounts
      .map((acc) => {
        const off = acc.enabled ? "" : " is-off";
        const rows = (acc.calendars || [])
          .map(
            (c) => `
      <div class="caldav-cal-item ${c.enabled ? "" : "is-off"}" data-cal-url="${escapeAttr(c.url)}"
           title="${c.enabled ? _t("点击在视图中隐藏此日历") : _t("点击在视图中显示此日历")}">
        <span class="caldav-cal-dot" style="background:${calEventColor(c)}"></span>
        <span class="caldav-cal-name" title="${escapeAttr(c.url)}">${escapeHtml(c.displayName)}</span>
        <button class="caldav-icon-btn caldav-cal-toggle" type="button"${acc.enabled ? "" : " disabled"}
                aria-pressed="${c.enabled ? "true" : "false"}"
                title="${acc.enabled ? (c.enabled ? _t("隐藏此日历") : _t("显示此日历")) : _t("账户已停用")}"
                aria-label="${acc.enabled ? (c.enabled ? _t("隐藏此日历") : _t("显示此日历")) : _t("账户已停用")}">${c.enabled ? icons.eye : icons.eyeOff}</button>
      </div>`
          )
          .join("");
        return `
      <div class="caldav-cal-group${off}">
        <div class="caldav-cal-group-name" title="${escapeAttr(acc.serverUrl)}">${escapeHtml(acc.name)}${acc.enabled ? "" : _t('<span class="caldav-cal-group-state">已停用</span>')}</div>
        ${rows || _t('<div class="caldav-cal-empty">该账户还没有发现日历</div>')}
      </div>`;
      })
      .join("");
    boxes.forEach((b) => {
      b.innerHTML = html;
    });
  }

  /**
   * 切换某个日历的启用状态（眼睛按钮 / 整行点击）。
   * 关掉后：日历视图、任务视图、Dock 列表与计数同时不再包含该日历的条目（都读 settings.calendars[].enabled）。
   * persist() 不触发 onChange，所以这里必须自己 renderAll()。
   */
  function toggleCalendar(url: string): void {
    // 跨所有账户按 url 找（含停用账户——组内行在停用账户下是 disabled，理论上点不到）
    for (const acc of ctx.store.settings.accounts || []) {
      const cal = (acc.calendars || []).find((c) => c.url === url);
      if (cal) {
        cal.enabled = !cal.enabled;
        void ctx.store.persist();
        // persist() 不触发 onChange，renderAll() 只重绘本（主面板）实例；
        // 左侧 Dock 是另一个实例、也按 enabledCalendars 过滤条目
        // （见 matchesDockFilter → isEnabledCalendar），不主动刷就会残留旧日历
        // 条目（雄哥 2026-11-02 反馈：任务视图切了日历，Dock 没跟着切）。
        renderAll();
        ctx.refreshPanels?.();
        return;
      }
    }
  }

  /** 「日历视图中显示待办任务」开关：未设置过（老数据）按开启处理 */
  function todosShownInCalendar(): boolean {
    return ctx.store.settings.showTodosInCalendar !== false;
  }

  function renderFilterOpts(): void {
    showTodosInput.checked = todosShownInCalendar();
    // 文档任务块待办：未设置过（老数据）按开启处理，与 todosShownInCalendar 同口径
    showBlockTodosInput.checked = ctx.store.settings.showBlockTodosInViews !== false;
    // 任务视图的两个开关：主开关决定第二层是否出现（联动规则见 setTaskViewEventsShown）
    showEventsInput.checked = ctx.store.settings.showEventsInTaskView === true;
    showExpiredInput.checked = ctx.store.settings.showExpiredEventsInTaskView === true;
    // 脚注与它注解的那一行永远同进同出：主开关一关，两个都收起（不留孤零零一行说明）
    showExpiredRow.hidden = showExpiredNote.hidden = !showEventsInput.checked;
  }

  function cursorTitle(): string {
    const c = ctx.cursor;
    const y = +c.slice(0, 4);
    const m = +c.slice(5, 7);
    const d = +c.slice(8, 10);
    // 日期标题按语言整体换格式，别把「年/月/日」逐字直译成 "2026 Year 11 Month"
    //（雄哥 2026-11-08 截图）。中文保持原有写法不动。
    if (ctx.viewMode === "year") return isEnglish() ? `${y}` : `${y} ${_t("年")}`;
    if (ctx.viewMode === "month") return isEnglish()
      ? `${monthLabel(m)} ${y}`
      : `${y} ${_t("年")} ${m} ${_t("月")}`;
    if (ctx.viewMode === "week") {
      const ws = startOfWeek(c);
      const we = addDays(ws, 6);
      return `${fmtDateCn(ws)} ${_t("–")} ${fmtDateCn(we)}`;
    }
    if (ctx.viewMode === "day") return isEnglish()
      ? `${monthLabel(m)} ${ordinalEn(d)}, ${y}`
      : `${y} ${_t("年")} ${m} ${_t("月")} ${d} ${_t("日")}`;
    return _t("待办任务");
  }

  function renderToolbarState(): void {
    segBtns.forEach((b) => b.classList.toggle("is-active", b.dataset.view === ctx.viewMode));
    app.classList.toggle("is-task", ctx.viewMode === "task");
    cursorTitleEl.textContent = cursorTitle();
    renderViewToggle();
    renderListToggle();
  }

  /**
   * 「列表」按钮的状态（2026-10-25 方案 A）。
   *
   * 按钮本身**不切换时间段** —— 时间段由 年/月/周/日 决定。
   * 它只切换「列表 / 网格」这层呈现方式，所以高亮态是独立的一段。
   */
  function renderListToggle(): void {
    const on = ctx.listMode && ctx.viewMode !== "task";
    listToggleBtn.classList.toggle("is-active", on);
    listToggleBtn.setAttribute("aria-pressed", on ? "true" : "false");
    // 任务视图下没有「时间段」可言，列表按钮无意义 → 直接隐藏
    listToggleBtn.hidden = ctx.viewMode === "task";
  }

  /** 视图切换按钮：图标表示「点击后将切换到的视图」，标题同步说明，随当前视图模式更新 */
  function renderViewToggle(): void {
    const toTask = ctx.viewMode !== "task";
    viewToggleBtn.innerHTML = toTask ? icons.taskList : icons.calCheck;
    const label = toTask ? _t("切换到任务视图") : _t("切换到日历视图");
    viewToggleBtn.title = label;
    viewToggleBtn.setAttribute("aria-label", label);
  }

  /** 当前启用日历下、时间窗内的展开实例（待办按到期日，见 view-common.todoDueOccurrences） */
  function visibleOccurrences(startMs: number, endMs: number): Map<CalItem, string[]> {
    const enabled = new Set(enabledCalendars(ctx.store.settings).map((c) => c.url));
    const showTodos = todosShownInCalendar();
    const showBlockTodos = ctx.store.settings.showBlockTodosInViews !== false;
    const out = new Map<CalItem, string[]>();
    for (const it of ctx.store.getAll()) {
      if (it.deleted) continue;
      if (!enabled.has(it.calendarUrl)) continue;
      // 只影响日历视图（年/月/周/日）：关掉开关后只留日程事件。
      // 任务视图自己收集待办（见 view-task.ts），不读这个开关，因此不受影响。
      if (!showTodos && it.kind === "todo") continue;
      // 本开关只挡文档任务块来源的待办，与上面按 kind 的开关正交。
      if (!showBlockTodos && isBlockTodo(it)) continue;
      const occ =
        it.kind === "todo"
          ? todoDueOccurrences(it, startMs, endMs, ctx.store.settings.todoDuePosition)
          : occurrencesInRange(it, startMs, endMs);
      if (occ.length) out.set(it, occ);
    }
    return out;
  }

  function renderView(): void {
    renderToolbarState();
    // 切回日历视图时清空统计条挂载点，否则上一轮任务视图的六项数字会赖在工具条上。
    if (ctx.viewMode !== "task") {
      root.querySelector('[data-slot="task-stats"]')?.replaceChildren();
    }
    const args = { ctx, viewEl, occurrences: visibleOccurrences };
    // 任务视图优先：它是**另一个维度**（工作台 vs 日历），列表开关在任务视图下隐藏
    if (ctx.viewMode === "task") {
      renderTaskView(args);
      return;
    }
    // 列表是正交开关：开启时用列表渲染当前时间段的内容（范围仍由 viewMode 决定）
    if (ctx.listMode) {
      renderListView(args);
      return;
    }
    if (ctx.viewMode === "year") renderYearView(args);
    else if (ctx.viewMode === "month") renderMonthView(args);
    else if (ctx.viewMode === "week") renderWeekView(args, 7);
    else renderWeekView(args, 1);
    // 中国日历叠加层：渲染后异步预热当前年份（及相邻年）的节假日缓存；
    // 首次拿到数据后触发一次重绘，让日期栏上的节假日徽标「补」出来。
    // 缓存命中即不再重绘，不会形成循环。仅真实宿主内联网，单测不触发。
    if (chinaCalendarEnabled(ctx.store.settings)) {
      const y = +ctx.cursor.slice(0, 4);
      void warmChinaCalendar(ctx.store.settings, [y - 1, y, y + 1])
        .then((changed) => { if (changed) ctx.refreshPanels?.(); })
        .catch(() => {});
    }
  }

  /**
   * 提醒「打开」定位：cursor 已把视图翻到提醒那天，这里按 key 高亮并滚动到具体条目。
   *
   * 有效期模型（2026-12-05 雄哥实测修复）：视图 renderAll 会用 innerHTML 整体重建 DOM，
   * 一次性加上的 is-located 会被冲掉（日程打开后必现：农历预热/sync/设置变更随时触发重绘）。
   * 故改为：首次定位时记下 locateUntil=now+LOCATE_MS，期间每次 renderAll 都重新加高亮；
   * 到期统一清 class 与字段。滚动只在首次做，避免后台重绘反复拽滚动条。
   * 找不到元素时静默退化（视图筛选可能把它挡掉），不清 locateKey —— 下轮重绘再试。
   * 2026-12-06 雄哥拍板：闪烁时长 4 秒 → 5 秒（与 CSS 动画 1.25s×4 对齐）。
   */
  const LOCATE_MS = 5000;
  /** 本面板实例是否已为当前定位调度过到期清理（避免每次 renderAll 都排一个定时器） */
  let locateTimerFor: string | undefined;
  function applyLocate(): void {
    const key = ctx.locateKey;
    if (!key) return;
    const now = Date.now();
    if (!ctx.locateUntil) ctx.locateUntil = now + LOCATE_MS; // 首次定位：共享ctx记下到期时间
    if (now >= ctx.locateUntil) {
      // 兜底：到期定时器没跑（如面板重建），这次 renderAll 直接收尾
      ctx.locateKey = undefined;
      ctx.locateUntil = undefined;
      locateTimerFor = undefined;
      return;
    }
    // 每个面板实例各调度一次到期清理，各自摘掉自己 DOM 里的 class（避免残留成永久高亮）
    if (locateTimerFor !== key) {
      locateTimerFor = key;
      setTimeout(() => {
        root.querySelector(`[data-open=${JSON.stringify(key)}]`)?.classList.remove("is-located");
        // 共享字段由最先到期的实例收尾即可（重复清是幂等的）
        if (ctx.locateKey === key) {
          ctx.locateKey = undefined;
          ctx.locateUntil = undefined;
        }
      }, Math.max(0, ctx.locateUntil - Date.now()));
    }
    // 宏任务等渲染落定（周/日视图可能延迟排程）；每次 renderAll 都会走到这里重新加高亮
    setTimeout(() => {
      if (destroyed || ctx.locateKey !== key) return;
      // JSON.stringify 把 key 包成合法 CSS 字符串（UID 可能含引号/反斜杠/|）
      const el = root.querySelector<HTMLElement>(`[data-open=${JSON.stringify(key)}]`);
      if (!el) return;
      if (!el.classList.contains("is-located")) {
        el.classList.add("is-located");
        el.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      }
    }, 0);
  }

  function renderAll(): void {
    if (destroyed) return;
    hideCtxMenu();
    renderCalList();
    renderFilterOpts();
    renderView();
    applyLocate();
  }

  // ---- 右键菜单（日历/任务视图上的条目） ----
  const ctxErrEl = ctxMenu.querySelector(".caldav-ctxmenu-err") as HTMLElement;
  const ctxDelBtn = ctxMenu.querySelector('[data-ctx="delete"]') as HTMLElement;
  let ctxDisarmTimer: ReturnType<typeof setTimeout> | null = null;

  function resetCtxDelete(): void {
    if (ctxDisarmTimer) {
      clearTimeout(ctxDisarmTimer);
      ctxDisarmTimer = null;
    }
    ctxDelBtn.classList.remove("is-armed");
    ctxDelBtn.innerHTML = `${icons.trash} ${_t("删除")}`;
  }

  function hideCtxMenu(): void {
    if (ctxMenu.hidden) return;
    ctxMenu.hidden = true;
    ctxMenuKey = null;
    resetCtxDelete();
    ctxErrEl.hidden = true;
    ctxErrEl.textContent = "";
  }

  /** 在鼠标位置展开菜单，并做视口边界收敛 */
  function showCtxMenu(key: string, x: number, y: number): void {
    ctxMenuKey = key;
    ctxErrEl.hidden = true;
    ctxErrEl.textContent = "";
    resetCtxDelete();
    ctxMenu.hidden = false;
    // 先显示再量尺寸，否则 offsetWidth 为 0
    const w = ctxMenu.offsetWidth;
    const h = ctxMenu.offsetHeight;
    const pad = 8;
    const left = Math.max(pad, Math.min(x, window.innerWidth - w - pad));
    const top = Math.max(pad, Math.min(y, window.innerHeight - h - pad));
    ctxMenu.style.left = `${left}px`;
    ctxMenu.style.top = `${top}px`;
  }

  // ---- 条目菜单触发：桌面右键 / 触摸长按 ----
  // 触摸端长按是桌面右键的等价操作。不能只靠 contextmenu：iOS 的 WKWebView 不派发
  // contextmenu；Android WebView 长按则两者都触发，用时间戳去重避免菜单重复展开。
  const LONG_PRESS_MS = 480;
  const PRESS_MOVE_TOLERANCE = 10;
  let lastLongPressAt = 0;
  let pressTimer: ReturnType<typeof setTimeout> | null = null;
  let pressPoint = { x: 0, y: 0 };
  let longPressFired = false;

  function clearPressTimer(): void {
    if (pressTimer) {
      clearTimeout(pressTimer);
      pressTimer = null;
    }
  }

  /**
   * 注册监听并登记撤销。
   * 面板根元素与右键菜单都可能被复用（移动端 Dock 容器长期存活、思源会重建侧栏），
   * 漏摘监听就会在同一元素上叠加处理器 —— 一次点击触发多次动作。
   */
  const offs: Array<() => void> = [];
  const on = <K extends keyof HTMLElementEventMap>(
    el: HTMLElement,
    type: K,
    fn: (ev: HTMLElementEventMap[K]) => void,
    opts?: boolean | AddEventListenerOptions
  ): void => {
    el.addEventListener(type, fn as EventListener, opts);
    offs.push(() => el.removeEventListener(type, fn as EventListener, opts));
  };
  const offAll = (): void => offs.splice(0).forEach((off) => off());

  // 在条目上右键 → 展开菜单（阻止思源原生右键菜单）
  on(app, "contextmenu", (ev) => {
    const t = ev.target as HTMLElement;
    const openEl = t.closest("[data-open]") as HTMLElement | null;
    if (!openEl || !app.contains(openEl)) {
      hideCtxMenu();
      return;
    }
    const key = openEl.dataset.open!;
    if (!ctx.store.get(key)) return;
    ev.preventDefault();
    ev.stopPropagation();
    // 触摸端长按已展开过菜单，这里只挡掉系统菜单
    if (Date.now() - lastLongPressAt < 800) return;
    showCtxMenu(key, ev.clientX, ev.clientY);
  });

  // 触摸长按 → 等同于右键（命中区与右键一致：带 data-open 且 store 中存在的条目）
  on(app, "pointerdown", (ev) => {
    if (ev.pointerType !== "touch") return;
    const openEl = (ev.target as HTMLElement).closest("[data-open]") as HTMLElement | null;
    if (!openEl || !app.contains(openEl)) return;
    const key = openEl.dataset.open!;
    if (!ctx.store.get(key)) return;
    pressPoint = { x: ev.clientX, y: ev.clientY };
    longPressFired = false;
    clearPressTimer();
    pressTimer = setTimeout(() => {
      pressTimer = null;
      longPressFired = true;
      lastLongPressAt = Date.now();
      showCtxMenu(key, pressPoint.x, pressPoint.y);
    }, LONG_PRESS_MS);
  });

  // 手指移动超过阈值视为滚动，取消长按
  on(app, "pointermove", (ev) => {
    if (!pressTimer || ev.pointerType !== "touch") return;
    if (
      Math.abs(ev.clientX - pressPoint.x) > PRESS_MOVE_TOLERANCE ||
      Math.abs(ev.clientY - pressPoint.y) > PRESS_MOVE_TOLERANCE
    ) {
      clearPressTimer();
    }
  });

  on(app, "pointerup", (ev) => {
    if (ev.pointerType !== "touch") return;
    clearPressTimer();
  });

  on(app, "pointercancel", clearPressTimer);

  // 长按已弹菜单时吞掉随之而来的 click —— pointerup 的 preventDefault 挡不住 click，
  // 不拦的话手指抬起会顺带触发条目的「打开编辑弹窗」。用捕获阶段抢在条目自身处理之前。
  on(
    app,
    "click",
    (ev) => {
      if (!longPressFired) return;
      longPressFired = false;
      ev.preventDefault();
      ev.stopPropagation();
    },
    true
  );

  on(ctxMenu, "click", (ev) => {
    const btn = (ev.target as HTMLElement).closest("[data-ctx]") as HTMLElement | null;
    if (!btn || !ctxMenuKey) return;
    const key = ctxMenuKey;
    const item = ctx.store.get(key);
    if (!item) {
      hideCtxMenu();
      return;
    }
    ev.stopPropagation();

    if (btn.dataset.ctx === "edit") {
      hideCtxMenu();
      openEditor(ctx, { item });
      return;
    }
    if (btn.dataset.ctx !== "delete") return;

    // 二次点击确认：与编辑弹窗内删除保持一致，不用原生 confirm
    if (!btn.classList.contains("is-armed")) {
      btn.classList.add("is-armed");
      btn.innerHTML = `${icons.trash} ${_t("再点一次确认删除")}`;
      ctxDisarmTimer = setTimeout(resetCtxDelete, 4000);
      return;
    }
    resetCtxDelete();
    btn.setAttribute("disabled", "");
    btn.innerHTML = _t("删除中…");
    void ctx.sync
      .removeItem(item)
      .then(() => {
        if (ctx.store.get(key)) {
          // 仍留在本地 = 服务端 DELETE 未成功，会留待下次同步重试
          ctxErrEl.textContent = _t("服务器删除未成功，已记录，将在下次同步重试");
          ctxErrEl.hidden = false;
          btn.removeAttribute("disabled");
          btn.innerHTML = `${icons.trash} ${_t("删除")}`;
          return;
        }
        hideCtxMenu();
        renderCalList();
        renderView();
      })
      .catch((e: any) => {
        ctxErrEl.textContent = _t("删除失败：{0}", (e?.message || e));
        ctxErrEl.hidden = false;
        btn.removeAttribute("disabled");
        btn.innerHTML = `${icons.trash} ${_t("删除")}`;
      });
  });

  // 视图内导航（年视图跳月/日）
  ctx.navigate = (mode: ViewMode, cursor?: string) => {
    if (cursor) ctx.cursor = cursor;
    ctx.viewMode = mode;
    notifyViewChange(mode);
    renderAll();
  };

  // 勾选待办时就地更新可见视图，抑制本次 store 变更触发的整视图重渲染
  // （否则会闪烁、且周/日视图滚动位置被重置到默认当前时间）
  let suppressRerender = false;

  // 延迟重排序：勾选完成 / 改为作废（及其反向）后，先就地显示勾圈（即时），
  // 再延迟 3 秒重排，把条目平滑移入「已完成 / 已作废」分组，避免勾选刹那
  // 条目从原分组跳走打断浏览（雄哥 2026-11-02 要求）。期间用 suppressRerender
  // 抑制 store 驱动的整视图重排，定时到点才放行并 renderAll。
  let resortTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleDeferredResort(): void {
    suppressRerender = true;
    if (resortTimer) clearTimeout(resortTimer);
    resortTimer = setTimeout(() => {
      resortTimer = null;
      suppressRerender = false;
      renderAll();
    }, 3000);
  }
  // 挂到 ctx 上，供编辑器「作废」等其它状态变更入口复用同一套延迟重排。
  ctx.deferResort = scheduleDeferredResort;
  function updateTodoCheckDOM(root: HTMLElement, key: string, done: boolean): void {
    // 作废态要从 store 读真实状态：点 ⓧ 恢复为待办 / 编辑器里改作废，都要让所有视图就地同步，
    // 否则月/周视图的 chip 会残留 is-cancelled 直到 3 秒后重排。
    const cancelled = ctx.store.get(key)?.status === "CANCELLED";
    root
      .querySelectorAll<HTMLElement>(`[data-toggle="${key}"]`)
      .forEach((btn) => {
        btn.title = cancelled ? _t("恢复为待办") : done ? _t("标记未完成") : _t("标记完成");
        // ⚠️ 必须同步 textContent，不能只切 is-done class。
        // 任务视图的勾是**渲染时写死在 HTML 里**的（完成才有 ✓，见 view-task.ts），
        // 就地更新不重建 DOM，只切 class 的症状就是「圆圈填充了、勾子没有」。
        //   ⚠️ 只认这两个勾圈类，**不能一律赋 ✓**：
        //   · `.cal-chip-check` 日历视图（view-common / view-week / view-list）按状态写 ✓ / ✕ / 空
        //   · `.cal-task-check` 任务视图（view-task）✓ 按完成态写进内容
        //   Dock 的 `.caldav-dock-check` 是真 <input type=checkbox>，不能被塞文字节点。
        if (btn.classList.contains("cal-chip-check") || btn.classList.contains("cal-task-check")) {
          btn.textContent = cancelled ? "✕" : done ? "✓" : "";
          btn.classList.toggle("is-cancelled", cancelled);
        }
      });
    root
      .querySelectorAll<HTMLElement>(`[data-open="${key}"]`)
      .forEach((el) => {
        el.classList.toggle("is-done", done);
        el.classList.toggle("is-cancelled", cancelled);
      });
  }

  /**
   * 列表视图行就地更新：勾选/作废/恢复后同步行上的「完成 / 作废」样式与状态前缀文字，
   * 避免等整视图重渲染（与任务视图的 .cal-task 修补对称）。
   * 列表行的勾圈是 `.cal-chip-check`，其 ✓/✕ 已由 updateTodoCheckDOM 写过 content，
   * 这里只补 `.cal-list-row` 的 is-done / is-cancelled 类与 `.cal-list-status` 前缀。
   */
  function patchListRowStatus(toggleEl: HTMLElement, item: CalItem): void {
    const row = toggleEl.closest(".cal-list-row") as HTMLElement | null;
    if (!row) return;
    const cancelled = item.status === "CANCELLED";
    row.classList.toggle("is-cancelled", cancelled);
    row.classList.toggle("is-done", item.kind === "todo" && item.percent === 100);
    const st = row.querySelector(".cal-list-status") as HTMLElement | null;
    if (st) st.textContent = `${_t("（")}${stateTextZh(stateOfItem(item))}${_t("）")}`;
  }

  // ---- 事件委托 ----
  on(app, "click", (ev) => {
    const t0 = ev.target as HTMLElement;

    // 待办快速勾选
    const toggleEl = t0.closest("[data-toggle]") as HTMLElement | null;
    if (toggleEl && app.contains(toggleEl)) {
      const item = ctx.store.get(toggleEl.dataset.toggle!);
      if (item && item.kind === "todo") {
        // 已在「作废」态：点 ✕ 取消作废 → 恢复为普通待办（而非直接标完成，避免误判「已完成」）
        if (item.status === "CANCELLED") {
          item.percent = 0;
          item.status = "NEEDS-ACTION";
          item.completedAt = undefined;
        } else {
          const nextDone = item.percent !== 100;
          item.percent = nextDone ? 100 : 0;
          item.status = nextDone ? "COMPLETED" : "NEEDS-ACTION";
          item.completedAt = nextDone ? new Date().toISOString().slice(0, 19) : undefined;
        }
        const key = toggleEl.dataset.toggle!;
        const doneNow = item.status === "COMPLETED";
        updateTodoCheckDOM(app, key, doneNow);
        // 同步修正「作废 / 完成」视觉：恢复时去掉 is-cancelled，状态前缀也跟着改，
        // 避免等整页重渲染才刷新（任务视图改 .cal-task，列表视图改 .cal-list-row）。
        const taskEl = toggleEl.closest(".cal-task") as HTMLElement | null;
        taskEl?.classList.toggle("is-cancelled", item.status === "CANCELLED");
        patchListRowStatus(toggleEl, item);
        // 先就地显示勾圈（即时，见 updateTodoCheckDOM / patchListRowStatus），
        // 再延迟 3 秒重排：把条目移入「已完成 / 已作废」分组，不立刻跳走。
        scheduleDeferredResort();
        void ctx.sync.updateItem(item).finally(() => {
          // 同步收尾后按 store 里的真实状态校正一次：上面那次是乐观更新，
          // 若推送失败/被服务端覆盖而界面停留在乐观值，用户会以为「点了没用」。
          const real = ctx.store.get(key);
          if (real) {
            updateTodoCheckDOM(app, key, real.percent === 100);
            const te = toggleEl.closest(".cal-task") as HTMLElement | null;
            te?.classList.toggle("is-cancelled", real.status === "CANCELLED");
            patchListRowStatus(toggleEl, real);
          }
        });
        ev.stopPropagation();
        return;
      }
      ev.stopPropagation();
      return;
    }
    // 打开编辑
    const openEl = t0.closest("[data-open]") as HTMLElement | null;
    if (openEl && app.contains(openEl)) {
      const item = ctx.store.get(openEl.dataset.open!);
      if (item) openEditor(ctx, { item });
      return;
    }

    // 日历启用/禁用（眼睛按钮，或点击整行）。
    // ⚠️ 必须放在下面那句通用 target 解析**之前**：眼睛按钮自身不带 data-* 属性，
    // closest("[data-view],[data-action],[data-cal]") 会跳过它直接命中父级 .caldav-cal-item，
    // 于是后面那句 target.classList.contains("caldav-cal-toggle") 永远为 false —— 这正是
    // 「点了眼睛没任何反应」的原因（旧实现在此处静默失效）。
    const calItem = t0.closest(".caldav-cal-item") as HTMLElement | null;
    if (calItem && app.contains(calItem) && calItem.dataset.calUrl !== undefined) {
      toggleCalendar(calItem.dataset.calUrl);
      ev.stopPropagation();
      return;
    }

    const target = t0.closest("[data-view],[data-action],[data-cal]") as HTMLElement | null;
    if (!target || !app.contains(target)) return;

    const view = target.dataset.view;
    if (view) {
      ctx.viewMode = view as ViewMode;
      notifyViewChange(ctx.viewMode);
      renderAll();
      return;
    }
    const action = target.dataset.action;
    if (action === "toggle-list") {
      // 列表是正交开关：只切呈现方式，**不动时间段**（范围仍由 年/月/周/日 决定）
      ctx.listMode = !ctx.listMode;
      renderAll();
      return;
    }
    if (action === "toggle-view") {
      // 日历视图（年/月/周/日）↔ 任务视图 互切；从任务视图返回时回到
      // 上次使用的日历视图（2026-10-20 雄哥要求，原来是硬编码落回月视图）。
      // 读不到记录（配置里还没存过 / 值不合法）才回落默认月视图。
      ctx.viewMode = ctx.viewMode === "task" ? loadCalendarView(ctx.store.settings) ?? DEFAULT_VIEW : "task";
      notifyViewChange(ctx.viewMode);
      renderAll();
      return;
    }
    if (action === "prev" || action === "next") {
      const dir = action === "next" ? 1 : -1;
      ctx.cursor = stepCursor(ctx.cursor, ctx.viewMode, dir);
      renderAll();
      return;
    }
    if (action === "today") {
      ctx.cursor = todayStamp();
      renderAll();
      return;
    }
    if (action === "settings") {
      void openSettingsDialog(ctx).then(renderAll);
      return;
    }
    if (action === "insert-diary") {
      // 先问范围与目标，再插 —— 反馈与「打开日记页签」都在入口侧完成，这里不重复处理
      askDiaryRange((range, target) => void ctx.insertTodayToDiary(range, target));
      return;
    }
    if (action === "new-event" || action === "new-todo") {
      const kind: CalKind = action === "new-event" ? "event" : "todo";
      // 只给日期，时刻交给编辑弹窗补默认值（今天 = 下一个整点）
      openEditor(ctx, { kind, start: ctx.cursor });
      return;
    }
    if (action === "calfilter") {
      calfilterPop.hidden = !calfilterPop.hidden;
      return;
    }
    if (action === "sync-now") {
      // 防重复点击：同步中直接 return，否则连点会并发跑 syncAll
      //（引擎内部有 syncing闸，但用户看到的是「点了没反应」）。
      if (syncBusy || !ctx.syncNow) return;
      syncBusy = true;
      syncBtn.disabled = true;
      // 转圈不在这里手动加 class 了 —— 由 onChange 按 store.syncing 统一驱动
      //（手动同步与保存即推共用一套，见上方 onChange 的注释）。
      void ctx
        .syncNow()
        .catch(() => undefined)
        .finally(() => {
          syncBusy = false;
          syncBtn.disabled = false;
        });
      return;
    }
  });

  // 「日历视图中显示待办任务」开关：写设置后走 saveSettings()（emit → 所有面板实例
  // 自动 renderAll + 落盘），不用在这里手动重渲染。
  showTodosInput.addEventListener("change", () => {
    ctx.store.settings.showTodosInCalendar = showTodosInput.checked;
    ctx.store.saveSettings();
  });

  // 「视图中显示文档任务块待办」开关：同样走 saveSettings() 的 emit → 所有面板实例
  // 自动重渲染。三处视图入口（日历 / 任务 / Dock）都在收集时读这个设置，无需手动重画。
  showBlockTodosInput.addEventListener("change", () => {
    ctx.store.settings.showBlockTodosInViews = showBlockTodosInput.checked;
    ctx.store.saveSettings();
  });

  /**
   * 任务视图的两个开关（浮层里，与设置弹窗同一对）。
   *
   * saveSettings() 会 emit → 本实例的 onChange → renderAll()，任务视图随即重渲染，
   * 所以「勾一下就立刻见效」。这里额外先调一次 renderFilterOpts()：
   * 让第二层那一行**当场**展开/收起，不依赖 emit 的时序。
   */
  showEventsInput.addEventListener("change", () => {
    setTaskViewEventsShown(ctx.store.settings, showEventsInput.checked, showExpiredInput.checked);
    renderFilterOpts();
    ctx.store.saveSettings();
  });
  showExpiredInput.addEventListener("change", () => {
    ctx.store.settings.showExpiredEventsInTaskView = showExpiredInput.checked;
    ctx.store.saveSettings();
  });

  // 点击面板其它区域时收起浮层（日历筛选 + 右键菜单）
  const onDocClick = (ev: MouseEvent) => {
    const t = ev.target as HTMLElement;
    if (!ctxMenu.hidden && !t.closest(".caldav-ctxmenu")) hideCtxMenu();
    if (calfilterPop.hidden) return;
    if (t.closest(".caldav-calfilter-wrap")) return;
    calfilterPop.hidden = true;
  };
  document.addEventListener("click", onDocClick, true);

  // Esc 关闭；滚动/窗口尺寸变化时菜单会与条目错位，直接收起
  const onKeydown = (ev: KeyboardEvent) => {
    if (ev.key === "Escape") {
      hideCtxMenu();
      calfilterPop.hidden = true;
    }
  };
  const onReflow = () => hideCtxMenu();
  document.addEventListener("keydown", onKeydown, true);
  window.addEventListener("resize", onReflow);
  // 捕获阶段监听滚动（视图容器自身也可滚）
  document.addEventListener("scroll", onReflow, true);

  const unsub = ctx.store.onChange(() => {
    // 同步按钮的转动由 `store.syncing` **单一来源**驱动：手动同步（syncAll）与
    // 「保存即推」（pushAndPersist → doPushAndPersist）都经 SyncEngine.beginSyncing
    // 置位，按钮不再由点击处理器自己加/减 class —— 否则手动同步结束时会把
    // 保存即推的转动一并抹掉（两条路径并存时的竞态，2026-10-25 雄哥要求
    // 「条目改动提交服务器时这个按钮也要转一下」）。
    // ⚠️ 这一步**不随 suppressRerender 抑制**：快速勾选待办时会置 suppress
    //（避免整视图重渲染闪烁），但那条路径同样在推服务器（updateItem →
    // pushAndPersist），按钮必须照样转。
    syncBtn.classList.toggle("is-syncing", !!ctx.store.syncing);
    if (!suppressRerender) renderAll();
  });
  renderAll();

  return {
    destroy() {
      destroyed = true;
      // 摘掉挂在根元素/右键菜单上的监听（它们可能被复用，漏摘会叠加处理器）
      offAll();
      document.removeEventListener("click", onDocClick, true);
      document.removeEventListener("keydown", onKeydown, true);
      document.removeEventListener("scroll", onReflow, true);
      window.removeEventListener("resize", onReflow);
      unsub();
      root.innerHTML = "";
    },
    refresh() {
      // 已销毁的面板可能还被人拿着引用（旧弹层、旧页签），刷新要变成空操作：
      // 让它去动已被清空的 DOM 只会徒增抛错风险（视图切换就调它）。
      if (destroyed) return;
      renderAll();
    }
  };
}

/** 视图切换事件：Dock 导航与主面板页签联动 */
export const VIEW_CHANGE_EVENT = "caldav-view-change";

export function notifyViewChange(mode: ViewMode): void {
  document.dispatchEvent(new CustomEvent(VIEW_CHANGE_EVENT, { detail: mode }));
}

/**
 * Dock 面板：标题「日历任务管理」（右侧带设置图标按钮）+ 一行 5 个按钮。
 * 新增 / 排序 为下拉菜单；日历视图 / 任务视图 打开主窗口页签；刷新 触发重新同步。
 * 设置入口从主面板「日历筛选」浮层迁到这里 —— 浮层只留过滤相关的动作，职责更单一。
 */
/**
 * 键集合统一放在 core/types.ts（设置项 defaultDockFilter 要引用它，core 不能反向依赖 ui），
 * 这里保留 `DockFilter` 这个名字，全部既有用法不用改。
 */
type DockFilter = DockFilterKey;

/**
 * 选项表（顺序即下拉中的顺序）统一取自 ui/filter-pref.ts，
 * 与设置页「左侧 Dock 区默认筛选」共用一份，避免加项时两边漂移。
 * 下拉是**自定义**的而非原生 <select>：原生弹出列表由操作系统绘制，
 * 选中项永远是系统高亮色（蓝），CSS 无法让它跟随主题（option:hover / :checked 会被忽略）。
 */
const DOCK_FILTERS = DOCK_FILTER_OPTIONS;

export interface DockPanelOpts {
  store: CalStore;
  /** 打开主窗口页签。**不传 mode** ＝ 打开「主窗口上次用的视图」（合并后的那个按钮走这条） */
  onNav: (mode?: ViewMode) => void;
  /** 返回 Promise 才能被 .finally/.catch 链（写成 () => unknown 会在调用处报 TS2571） */
  onSync: () => Promise<unknown>;
  onSettings: () => void;
  /** 主窗口当前视图（合并按钮的悬停提示要用它说明「点下去会去哪个视图」） */
  viewMode: () => ViewMode;
  onOpenEditor: (item: CalItem) => void;
  onToggleDone: (item: CalItem) => void | Promise<void>;
}

export function renderDockPanel(
  root: HTMLElement,
  opts: DockPanelOpts
): { refresh: () => void; destroy: () => void } {
  root.classList.add("caldav-dock");
  root.classList.toggle("caldav-touch", isMobile());
  root.innerHTML = `
<div class="caldav-dock-brand">
  <span class="caldav-brand-icon">${BRAND_ICON_HTML}</span>
  <span class="caldav-brand-title">${_t("日历任务管理")}</span>
  <button class="caldav-brand-set" data-dock-action="settings" title="${_t("设置")}" aria-label="${_t("设置")}">${icons.gear}</button>
</div>
<!--
  Dock 工具行（2026-10-10 雄哥改版，同日二次调整）：
  原两行（上行 5 个图标按钮 + 下行日期范围/分类筛选）→ 现在**一行三个操作点**：
  ① 日期范围下拉框 ② 筛选 ③ 打开视图（2026-10-10 二次调整：筛选与打开视图左右互换，
  筛选靠前、打开视图居末）。
  去掉的按钮与去处：
    · 新建 / 刷新 —— 主窗口工具栏已有（+日程 / +待办 / 立即同步），
      Dock 页脚状态条也能点击同步；
    · 排序 —— 任务视图本身按时间轴分桶、组内已排序，Dock 里用处不大；
    · **日历视图 / 任务视图两个按钮合并成一个**（图标用打勾的日历 calCheck）：
      点击打开「主窗口上次用的那个视图」，省下的一格让日期范围下拉显示完整。
  筛选弹层见下方 catPop 的注释 —— 它挂在 body 上，不在这个模板里。
-->
<div class="caldav-dock-tools">
  <div class="caldav-dock-filter-wrap">
    <button class="caldav-dock-select" data-dock="filter" data-toggle="dock-filter" type="button">
      <span class="caldav-dock-select-text"></span>
    </button>
    <span class="caldav-dock-select-arrow">${icons.chevron}</span>
    <div class="caldav-dock-pop caldav-dock-filter-pop" data-pop="dock-filter" hidden>
      ${DOCK_FILTERS.map(
        (f) => `<button class="caldav-dock-popitem" data-dock-filter="${f.key}" type="button">${f.label}</button>`
      ).join("")}
    </div>
  </div>
  <div class="caldav-dock-filter-wrap caldav-dock-filter-wrap--btn">
    <button class="caldav-dock-act" data-dock="category" title="${_t("筛选（优先级")} / ${_t("分类）")}" aria-label="${_t("筛选")}">${icons.filter}</button>
  </div>
  <button class="caldav-dock-act" data-action="open-view" title="${_t("打开上次视图")}" aria-label="${_t("打开上次视图")}">${icons.calCheck}</button>
</div>
<div class="caldav-dock-list">
  <div class="caldav-dock-items" data-dock="items"></div>
</div>
<div class="caldav-dock-foot">
  <button class="caldav-dock-status" data-action="sync">${_t("未同步")}</button>
</div>`;

  const statusEl = root.querySelector(".caldav-dock-status") as HTMLElement;
  const listEl = root.querySelector("[data-dock='items']") as HTMLElement;
  const pops = Array.from(root.querySelectorAll<HTMLElement>(".caldav-dock-pop"));
  let destroyed = false;

  /**
   * 筛选弹层 —— **挂到 document.body**，而不是留在 Dock 内部。
   *
   * 为什么不留在 Dock 内：Dock 是左侧栏（默认宽仅 240px），宿主容器带
   * `overflow: hidden`。弹层要往「筛选」按钮**右侧**弹出、伸进主编辑区才放得下，
   * 留在 Dock 里无论 absolute 还是 fixed 都会被裁（fixed 还会被带 transform 的
   * 祖先重新锚定），症状是「点筛选后弹层缺半边」。挂 body 后彻底跳出裁剪链。
   *
   * 代价：祖先链里没有 `.caldav-dock` 了，拿不到它上面的 `--caldav-*` / `--d-*`。
   * 已在样式里把这两组变量同时声明到 `.caldav-dock-cat-pop` 上（见 index.css）。
   */
  const POP_GAP = 8;   // 弹层与锚点按钮之间的间距
  const VIEW_PAD = 8;  // 弹层与视口边缘的最小留白
  const catPop = document.createElement("div");
  catPop.className = "caldav-dock-cat-pop";
  catPop.dataset.pop = "category";
  catPop.hidden = true;
  catPop.innerHTML = `
  <div class="caldav-dock-cat-head">${_t("按优先级")}</div>
  <div class="caldav-dock-prio-list" data-prio-list></div>
  <div class="caldav-dock-cat-head caldav-dock-cat-head--second">${_t("选择分类")}</div>
  <div class="caldav-dock-cat-list" data-cat-list></div>
  <div class="caldav-dock-cat-foot">
    <button class="caldav-foot-btn caldav-foot-btn--ghost" data-cat-action="cancel">${_t("取消")}</button>
    <button class="caldav-foot-btn caldav-foot-btn--primary" data-cat-action="ok">${_t("确定")}</button>
  </div>`;
  document.body.appendChild(catPop);

  /**
   * 定位弹层：默认贴按钮**右侧**；右侧放不下就自动翻到**左侧**；
   * 两侧都不够则夹在视口内（宁可压住按钮也不越界）。
   * 垂直与按钮顶部对齐，底部越界则上移。
   * ⚠️ 必须先把 hidden 置 false 再调用 —— 否则 offsetWidth/Height 恒为 0，量不出尺寸。
   */
  function placeCatPop(): void {
    const btn = root.querySelector<HTMLElement>("[data-dock='category']");
    if (!btn) return;
    const r = btn.getBoundingClientRect();
    const w = catPop.offsetWidth;
    const h = catPop.offsetHeight;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;

    let left = r.right + POP_GAP;                  // 首选：按钮右侧（伸进主编辑区）
    if (left + w > vw - VIEW_PAD) {
      const onLeft = r.left - POP_GAP - w;         // 右侧放不下 → 试着翻到左侧
      left = onLeft >= VIEW_PAD ? onLeft : Math.max(VIEW_PAD, vw - VIEW_PAD - w);
    }
    let top = r.top;
    if (top + h > vh - VIEW_PAD) top = vh - VIEW_PAD - h;
    if (top < VIEW_PAD) top = VIEW_PAD;

    catPop.style.left = `${Math.round(left)}px`;
    catPop.style.top = `${Math.round(top)}px`;
  }

  function closePops(): void {
    pops.forEach((p) => (p.hidden = true));
    catPop.hidden = true;
    root.querySelectorAll(".caldav-dock-act.is-open").forEach((b) => b.classList.remove("is-open"));
  }

  function openCategoryPop(): void {
    pendingCategoryFilter = [...dockCategoryFilter];
    pendingPriorityFilter = [...dockPriorityFilter];
    renderPriorityPop();
    renderCategoryPop();
    catPop.hidden = false; // 先显示再量尺寸（placeCatPop 依赖 offsetWidth/Height）
    placeCatPop();
  }

  function togglePop(name: string): void {
    const pop = pops.find((p) => p.dataset.pop === name);
    const open = !pop?.hidden;
    closePops();
    if (open) return;
    if (pop) pop.hidden = false;
    const btn = root.querySelector(`[data-toggle="${name}"]`);
    btn?.classList.add("is-open");
  }

  /** 同步筛选触发按钮上的文案，并高亮下拉里的当前项 */
  function syncDockFilterLabel(): void {
    const label = DOCK_FILTERS.find((f) => f.key === dockFilter)?.label || "";
    const textEl = root.querySelector<HTMLElement>(".caldav-dock-select-text");
    if (textEl) textEl.textContent = label;
    root.querySelectorAll<HTMLElement>("[data-dock-filter]").forEach((b) => {
      b.classList.toggle("is-active", b.dataset.dockFilter === dockFilter);
    });
  }

  function renderStatus(): void {
    if (destroyed) return;
    const s = opts.store.settings;
    const err = opts.store.lastError;
    const cred = opts.store.credentialsIssue();
    const time = opts.store.lastSync || _t("—");

    // 凭据问题优先提示：这类错误原来只写在控制台，用户完全看不到
    if (cred) {
      statusEl.textContent = _t("同步不可用 · 凭据异常");
      statusEl.title = cred;
      statusEl.classList.add("has-error");
      return;
    }
    if (!s.accounts.length) {
      statusEl.textContent = _t("未配置服务器");
      statusEl.title = _t("点击打开设置");
      statusEl.classList.remove("has-error");
      return;
    }
    // 同步进行中：显示「同步中…」而不是上次的过时结果。两条同步入口（Dock 页脚 /
    // 主窗口工具栏）都经 syncAll 置 store.syncing，行为由此一致 —— 修复
    // 2026-10-16 雄哥实测「主窗口点刷新，Dock 挂上次的 412、按钮转几分钟」。
    if (opts.store.syncing) {
      statusEl.textContent = _t("同步中…");
      statusEl.title = _t("正在同步，请稍候");
      statusEl.classList.remove("has-error");
      return;
    }
    if (err) {
      // 一行呈现：状态 + 时间 + 失败原因，**整行就是同步按钮**。
      // 2026-10-15 雄哥要求：原来是两行，详情行不可点，看到错误想重试时点不到。
      // 超 40 字截断、悬浮看全文；容器宽度的兜底交给 CSS 的 ellipsis。
      const full = `${_t("同步失败")} · ${time}${_t("：")}${err}`;
      statusEl.textContent = full.length > 40 ? _t("{0}…", full.slice(0, 40)) : full;
      statusEl.title = full;
      statusEl.classList.add("has-error");
    } else if (opts.store.lastNote) {
      // 对账提示是**中性信息**，不是失败 —— 不能复用「同步失败」的前缀，
      // 否则一次成功同步会被报成失败（2026-10-10 实测）。同样一行呈现 + 40 字截断。
      const full = `${_t("上次同步")} ${time}${_t("：")}${opts.store.lastNote}`;
      statusEl.textContent = full.length > 40 ? _t("{0}…", full.slice(0, 40)) : full;
      statusEl.title = full;
      statusEl.classList.remove("has-error");
    } else {
      statusEl.textContent = `${_t("上次同步")} ${time}`;
      statusEl.title = _t("点击立即同步");
      statusEl.classList.remove("has-error");
    }
  }

  // 初始筛选不再写死「未来七天」：按设置「上次使用项 / 固定某一项」解析
  // （见 ui/filter-pref.ts；无记录时回落「所有未完成」）
  let dockFilter: DockFilter = resolveDockFilter(opts.store.settings);
  let dockCategoryFilter: string[] = []; // 空 = 所有分类；"__none__" = 无分类
  /** 优先级筛选：空 = 不按优先级筛；否则是 1/3/5/9 四档的代表值（与 prioMeta 分档一致） */
  let dockPriorityFilter: number[] = [];

  /** 勾选待办时抑制整列表重建：改状态只改这一行的 class/复选框，列表不闪、滚动不复位 */
  let suppressDockRerender = false;

  function isEnabledCalendar(it: CalItem): boolean {
    return enabledCalendars(opts.store.settings).some((c) => c.url === it.calendarUrl);
  }

  /** 条目用于「归属时间段」的日期：待办取到期日（DUE），事件取开始时间 */
  function dateKeyOf(it: CalItem): string {
    return (it.kind === "todo" ? it.end : it.start)?.slice(0, 10) || "";
  }

  function matchesDockFilter(it: CalItem, filter: DockFilter): boolean {
    if (it.deleted) return false;
    if (!isEnabledCalendar(it)) return false;

    const today = todayStamp();
    const date = dateKeyOf(it);
    const diff = diffDays(date, today);
    const weekStart = startOfWeek(today);
    const weekEnd = addDays(weekStart, 6).slice(0, 10);
    const isTodo = it.kind === "todo";
    const isDone = isTodo && it.percent === 100;
    /** 已过期但尚未完成的待办 —— 这类条目即使过期也要留在列表里 */
    const overdue = isTodo && !isDone && !!date && diff < 0;
    // 事件是否已结束：按**结束时间**与当前时刻比较（进行中的保留，只有真正结束的才隐藏）。
    // 全天事件只有日期，按日期比较，避免当天事件过了 00:00 就被藏掉。
    const evEnd = it.end || it.start || "";
    const ended = !isTodo && !!evEnd && (isDateOnly(evEnd) ? evEnd < today : evEnd < stampOfMs(Date.now()));

    /**
     * 时间窗筛选统一口径：
     *  - 待办：命中窗口，或者「已过期且未完成」（没完成的过期任务照样显示）
     *  - 事件：命中窗口，且尚未结束（当前时间以前的不显示）
     */
    // 作废项（CANCELLED）只在「所有」/「作废」两个筛选里出现，其余时间窗 /
    // 完成态筛选一律排除 —— 与任务视图 filters 口径统一（view-task.ts）。
    const isCancelled = it.status === "CANCELLED";
    const inWindow = (hit: boolean): boolean =>
      (isTodo ? hit || overdue : hit && !ended) && !isCancelled;

    switch (filter) {
      case "allitems":
        return true;
      case "today":
        return inWindow(date === today);
      case "tomorrow":
        return inWindow(date === addDays(today, 1).slice(0, 10));
      case "next7":
        return inWindow(diff >= 0 && diff <= 6);
      case "thisweek":
        return inWindow(date >= weekStart && date <= weekEnd);
      case "future":
        return inWindow(diff >= 0);
      case "overdue":
        return overdue && !isCancelled;
      case "past7":
        // 回顾用：保留过去 7 天（含已经结束的事件），不套用 inWindow
        return diff >= -6 && diff < 0 && !isCancelled;
      case "undone":
        return isTodo && !isDone && !isCancelled;
      case "nodate":
        return isTodo && !date && !isCancelled;
      case "doneToday":
        return isDone && !isCancelled && !!it.completedAt && it.completedAt.slice(0, 10) === today;
      case "doneYesterday":
        return isDone && !isCancelled && !!it.completedAt && it.completedAt.slice(0, 10) === addDays(today, -1).slice(0, 10);
      case "done":
        return isDone && !isCancelled;
      case "cancelled":
        return isCancelled;
      default:
        return true;
    }
  }

  function matchesDockCategoryFilter(it: CalItem, filter: string[]): boolean {
    if (!filter.length) return true;
    const hasNone = filter.includes("__none__");
    const cats = filter.filter((f) => f !== "__none__");
    const itemCats = it.categories || [];
    if (hasNone && itemCats.length === 0) return true;
    if (cats.length && itemCats.some((c) => cats.includes(c))) return true;
    return false;
  }

  function formatDockTimeRange(it: CalItem): string {
    if (it.allDay) return _t("全天");
    if (it.kind === "event" && it.end) return `${fmtTime(it.start)} - ${fmtTime(it.end)}`;
    // 待办以到期时间为准，不再展示开始时间
    if (it.kind === "todo" && it.end) return isDateOnly(it.end) ? "" : fmtTime(it.end);
    if (!isDateOnly(it.start)) return fmtTime(it.start);
    return "";
  }

  /**
   * iCal PRIORITY（1 最高、9 最低）→ 文案与配色级别。
   * 覆盖 1~9 全部取值，不只认 1/3/5/9 这四个数字。
   */
  function prioMeta(p: number): { label: string; cls: string } {
    if (p <= 2) return { label: _t("紧急"), cls: "prio-urgent" };
    if (p <= 4) return { label: _t("高"), cls: "prio-high" };
    if (p <= 6) return { label: _t("中"), cls: "prio-mid" };
    return { label: _t("低"), cls: "prio-low" };
  }

  function buildDockTags(it: CalItem): string {
    const tags: string[] = [];
    const today = todayStamp();
    const date = dateKeyOf(it);
    const diff = diffDays(date, today);
    const isDoneTodo = it.kind === "todo" && it.percent === 100;
    // 逾期天数：只有「未完成且到期日已过」的待办才算逾期（完成的过往条目不该标红）
    const overdueDays = it.kind === "todo" && !isDoneTodo && !!date && diff < 0 ? -diff : 0;

    // 主时间标签：逾期的待办直接标成红色「逾期 N 天」
    // （原来的「N 天前」说的正是同一件事，改成红色标志更醒目，也避免同一行出现两个重复标签）
    let timeLabel = "";
    let timeCls = "caldav-dock-tag--primary";
    if (overdueDays > 0) {
      timeLabel = `${_t("逾期")} ${overdueDays} ${_t("天")}`;
      timeCls = "caldav-dock-tag--overdue";
    } else if (isDoneTodo) timeLabel = _t("已完成");
    else if (!date) timeLabel = _t("无日期");
    else if (diff === 0) timeLabel = _t("今天");
    else if (diff === 1) timeLabel = _t("明天");
    else if (diff > 1) timeLabel = `${diff}${_t("天后开始")}`;
    else if (diff === -1) timeLabel = _t("昨天");
    else timeLabel = `${-diff}${_t("天前")}`;
    tags.push(`<span class="caldav-dock-tag ${timeCls}">${timeLabel}</span>`);

    // 类型 / 优先级
    if (it.kind === "event") {
      tags.push(`<span class="caldav-dock-tag caldav-dock-tag--secondary">${icons.calendar}${_t("日程")}</span>`);
    } else if (it.priority) {
      const pm = prioMeta(it.priority);
      tags.push(`<span class="caldav-dock-tag caldav-dock-tag--secondary ${pm.cls}">${icons.flag}${pm.label}</span>`);
    } else {
      tags.push(`<span class="caldav-dock-tag caldav-dock-tag--secondary">${icons.tasks}${_t("任务")}</span>`);
    }

    // 「文档」角标：这条待办来自思源文档里的任务块（issue #2）。设置里可关（纯 UI，不动数据）
    if (it.blockId && blockBadgeOn(opts.store.settings)) {
      tags.push(`<span class="caldav-dock-tag caldav-dock-tag--ghost" title="${_t("来自思源文档任务块")}">${icons.doc}${_t("文档")}</span>`);
    }

    // 自定义分类
    if (it.categories) {
      for (const c of it.categories) {
        tags.push(`<span class="caldav-dock-tag caldav-dock-tag--ghost">${icons.tag}${escapeHtml(c)}</span>`);
      }
    }

    return tags.join("");
  }

  let pendingCategoryFilter: string[] = [];
  let pendingPriorityFilter: number[] = [];

  /**
   * 优先级筛选的档位定义。
   *
   * ⚠️ 分档必须与 prioMeta() 完全一致（p<=2 紧急 / p<=4 高 / p<=6 中 / 其余低），
   * 否则同一条目在「筛选」里归到某档、在标签上却显示另一档。为此这里不硬编码
   * 2/4/6，而是复用 prioMeta 的判定：给定每档代表值（2/4/6/9），由 prioMeta
   * 反推文案与 class —— 一处定义，两处使用。
   * （与 Obsidian 侧 PRIO_TIERS 同构。）
   */
  const PRIO_TIERS: Array<{ value: number }> = [{ value: 2 }, { value: 4 }, { value: 6 }, { value: 9 }];

  function renderPriorityPop(): void {
    // 弹层挂在 body 上，不在 root 里 —— 直接从 catPop 取节点（见 catPop 注释）
    const prioListEl = catPop.querySelector<HTMLElement>("[data-prio-list]");
    if (!prioListEl) return;
    const filter = pendingPriorityFilter;
    const isAll = filter.length === 0;

    const items = [
      { value: 0, label: _t("全部"), cls: "" },
      ...PRIO_TIERS.map((tier) => {
        const m = prioMeta(tier.value);
        return { value: tier.value, label: m.label, cls: m.cls };
      })
    ];

    prioListEl.innerHTML = items
      .map((item) => {
        const checked = item.value === 0 ? isAll : filter.includes(item.value);
        return `<label class="caldav-dock-prio-item ${checked ? "is-active" : ""}" data-prio-key="${item.value}">
      <input type="checkbox" ${checked ? "checked" : ""}/>
      ${item.cls ? `<span class="caldav-dock-prio-dot ${item.cls}"></span>` : ""}<span>${escapeHtml(item.label)}</span>
    </label>`;
      })
      .join("");
  }

  /**
   * 优先级筛选判定：与 matchesDockCategoryFilter 同一条过滤链（AND）。
   *
   * ⚠️ 必须**按档位**判定，不能拿 priority 值直接 `filter.includes(p)`：
   * priority 是 1~9 连续取值，筛选是 4 档。用 includes 时 p=1 的条目在选
   * 「紧急」会被漏掉（1 ≠ 代表值 2）。档位判定复用 prioMeta，两处不漂移。
   */
  function matchesDockPriorityFilter(it: CalItem, filter: number[]): boolean {
    if (!filter.length) return true;
    // 未设优先级视为最低档（与 dockSort 里 `it.priority > 0 ? it.priority : 9` 一致）
    const p = it.priority && it.priority > 0 ? it.priority : 9;
    const tier = prioMeta(p).cls;
    return filter.some((rep) => prioMeta(rep).cls === tier);
  }

  function renderCategoryPop(): void {
    const listEl = catPop.querySelector<HTMLElement>("[data-cat-list]");
    if (!listEl) return;
    const cats = opts.store.settings.categories?.length ? opts.store.settings.categories : DEFAULT_CATEGORIES;
    const filter = pendingCategoryFilter;
    const isAll = filter.length === 0;

    const items = [
      { key: "__all__", label: _t("所有分类"), icon: "", color: "" },
      { key: "__none__", label: _t("无分类"), icon: "", color: "" },
      ...cats.map((c) => ({ key: c.name, label: c.name, icon: c.icon, color: c.color }))
    ];

    listEl.innerHTML = items
      .map((item) => {
        const checked = item.key === "__all__" ? isAll : filter.includes(item.key);
        const iconHtml = item.icon
          ? `<span class="caldav-dock-cat-icon" style="background:${escapeAttr(item.color)}">${escapeHtml(item.icon)}</span>`
          : "";
        return `<label class="caldav-dock-cat-item ${checked ? "is-active" : ""}" data-cat-key="${escapeAttr(item.key)}">
      <input type="checkbox" ${checked ? "checked" : ""}/>
      ${iconHtml}<span>${escapeHtml(item.label)}</span>
    </label>`;
      })
      .join("");
  }

  /**
   * Dock 列表排序：固定按时间轴（待办按到期日、事件按开始时间）。
   *
   * 2026-10-10 雄哥把「排序」按钮从 Dock 移除 —— 任务视图本身已按时间分桶、
   * 组内按日期升序并让高优先级在前，Dock 里再选排序方式用处不大。
   * 因此这里不再读 localSort，只保留原「按开始时间」这一支（口径与时间归属一致）。
   */
  function dockSort(a: CalItem, b: CalItem): number {
    const sv = (it: CalItem): string =>
      it.kind === "todo" ? it.end || "9999-12-31T23:59:59" : it.end || it.start;
    const av = sv(a);
    const bv = sv(b);
    if (av < bv) return -1;
    if (av > bv) return 1;
    // 并列回退：开始时间 → 标题
    if (a.start !== b.start) return a.start.localeCompare(b.start);
    return (a.summary || "").localeCompare(b.summary || "", "zh");
  }

  /**
   * 当前筛选下被隐藏的无日期未完成待办数量。
   * 用户在编辑弹窗里清空日期后，这类条目会落在「无日期」里，
   * 若不提示，看起来就像「记录消失了」（实测用户就是这么反馈的）。
   */
  function hiddenNodateCount(): number {
    if (dockFilter === "nodate" || dockFilter === "undone" || dockFilter.startsWith("done")) return 0;
    return opts.store
      .getAll()
      .filter((it) => it.kind === "todo" && !it.deleted && it.percent !== 100)
      .filter((it) => isEnabledCalendar(it))
      .filter((it) => !dateKeyOf(it))
      .filter((it) => matchesDockCategoryFilter(it, dockCategoryFilter))
      .filter((it) => matchesDockPriorityFilter(it, dockPriorityFilter)).length;
  }

  function renderDockList(): void {
    if (destroyed) return;
    const items = opts.store
      .getAll()
      .filter((it) => opts.store.settings.showBlockTodosInViews !== false || !isBlockTodo(it))
      .filter((it) => matchesDockFilter(it, dockFilter))
      .filter((it) => matchesDockCategoryFilter(it, dockCategoryFilter))
      .filter((it) => matchesDockPriorityFilter(it, dockPriorityFilter))
      .sort(dockSort)
      .slice(0, 50);

    const nodateHidden = hiddenNodateCount();
    const nodateHint = nodateHidden
      ? `<button class="caldav-dock-hint" data-dock-action="show-nodate">${_t("另有")} ${nodateHidden} ${_t("条无日期待办未显示")} · ${_t("点此查看")}</button>`
      : "";

    if (!items.length) {
      listEl.innerHTML = `<div class="caldav-dock-empty">${_t("暂无匹配条目")}</div>${nodateHint}`;
      return;
    }

    listEl.innerHTML = items
      .map((it) => {
        const key = keyOf(it);
        const date = it.kind === "todo" ? it.end : it.start;
        const dateStr = date ? fmtDateCn(date) : _t("无日期");
        const timeStr = formatDockTimeRange(it);
        const tags = buildDockTags(it);
        const isDoneTodo = it.kind === "todo" && it.percent === 100;
        return `
      <div class="caldav-dock-item ${isDoneTodo ? "is-done" : ""}" data-open="${key}">
        <span class="caldav-dock-check" data-toggle="${key}">
          ${it.kind === "todo"
            ? `<input type="checkbox" ${isDoneTodo ? "checked" : ""}/>`
            : `<span class="caldav-dock-kind">${icons.calendar}</span>`}
        </span>
        <div class="caldav-dock-item-main">
          <div class="caldav-dock-item-title">${escapeHtml(it.summary)}</div>
          <div class="caldav-dock-item-meta">
            <span class="caldav-dock-item-date">
              ${it.kind === "todo" ? icons.tasks : icons.calendar}
              ${dateStr}${timeStr ? " " + timeStr : ""}
            </span>
          </div>
          <div class="caldav-dock-item-tags">${tags}</div>
        </div>
      </div>`;
      })
      .join("") + nodateHint;
  }

  // ⚠️ 必须具名：移动端这个容器元素是**长期存活**的（思源的 removeMobilePluginDock
  // 只清 innerHTML，元素本身留着；侧栏重建也只搬运它），重挂时若不摘掉旧监听，
  // 就会在同一元素上叠加多个处理器 —— 一次点击触发多次动作，
  // 症状就是「点一次设置弹出两个设置窗口」（且随每次插件热更新越叠越多）。
  const onRootClick = (ev: MouseEvent) => {
    const t = ev.target as HTMLElement;

    // 标题栏右侧设置图标按钮
    const brandSet = t.closest("[data-dock-action='settings']");
    if (brandSet && root.contains(brandSet)) {
      opts.onSettings();
      return;
    }

    // 「另有 N 条无日期待办」提示：直接切到无日期筛选
    const nodateBtn = t.closest("[data-dock-action='show-nodate']");
    if (nodateBtn) {
      dockFilter = "nodate";
      syncDockFilterLabel();
      renderDockList();
      ev.stopPropagation();
      return;
    }

    // Dock 列表内部：复选框 / 卡片打开
    const toggleEl = t.closest("[data-toggle]") as HTMLElement | null;
    if (toggleEl && listEl.contains(toggleEl)) {
      const item = opts.store.get(toggleEl.dataset.toggle!);
      if (item && item.kind === "todo") {
        // 就地更新：只改这一行的完成态，不重建列表（否则整列闪烁、滚动位置复位）
        const nextDone = item.percent !== 100;
        const row = toggleEl.closest(".caldav-dock-item") as HTMLElement | null;
        row?.classList.toggle("is-done", nextDone);
        const cb = toggleEl.querySelector<HTMLInputElement>("input[type=checkbox]");
        if (cb) cb.checked = nextDone;
        const key = toggleEl.dataset.toggle!;
        suppressDockRerender = true;
        const guard = setTimeout(() => (suppressDockRerender = false), 10000);
        void Promise.resolve(opts.onToggleDone(item)).finally(() => {
          clearTimeout(guard);
          suppressDockRerender = false;
          // 与日历视图同理：同步收尾后按 store 真实值校正这一行
          const real = opts.store.get(key);
          if (real) {
            const done = real.percent === 100;
            row?.classList.toggle("is-done", done);
            if (cb) cb.checked = done;
          }
        });
      }
      ev.stopPropagation();
      return;
    }
    // 附件链接：点它是要**打开/下载附件**，不是打开编辑器。
    // 不拦的话它会冒泡到下面的 `[data-open]` 委托 → 弹编辑器，链接永远点不开。
    const attLink = t.closest("[data-attach-open]") as HTMLElement | null;
    if (attLink) {
      const val = attLink.dataset.attachOpen || "";
      // 二进制内联件没有可打开的地址，标记形如 `bin:<下标>`，走 blob 下载
      const m = /^bin:(\d+)$/.exec(val);
      if (m) {
        const host = attLink.closest("[data-open]") as HTMLElement | null;
        const item = host ? opts.store.get(host.dataset.open!) : undefined;
        downloadAttachment(item?.attachments?.[+m[1]]);
      }
      // URI 形式：<a href target="_blank"> 自己会打开，不用插手
      return;
    }
    const openEl = t.closest("[data-open]") as HTMLElement | null;
    if (openEl && listEl.contains(openEl)) {
      const item = opts.store.get(openEl.dataset.open!);
      if (item) opts.onOpenEditor(item);
      return;
    }

    // 下拉内的动作
    const popItem = t.closest("[data-action]") as HTMLElement | null;
    if (popItem && root.contains(popItem)) {
      const a = popItem.dataset.action!;
      closePops();
      // 注：新增 / 排序 / 刷新三个动作已从 Dock 移除（见模板顶部说明），
      // 这里不再有 add-* / sort-* 分支。`sync` 仍保留 —— 页脚状态按钮
      // （.caldav-dock-status）走的就是它，是 Dock 里剩下的唯一同步入口。
      // 不传 mode = 打开「主窗口上次用的视图」（日历/任务两个按钮已合并，见模板注释）。
      if (a === "open-view") return opts.onNav();
      if (a === "sync") {
        statusEl.textContent = _t("同步中…");
        void opts.onSync().finally(() => {
          renderStatus();
          renderDockList();
        });
        return;
      }
    }

    // 「筛选」按钮：开/关弹层（弹层本身的点击由 catPop 自己的监听处理）
    if (t.closest("[data-dock='category']")) {
      if (catPop.hidden) openCategoryPop();
      else closePops();
      return;
    }

    // 筛选下拉：选中某一项
    const filterItem = t.closest("[data-dock-filter]") as HTMLElement | null;
    if (filterItem && root.contains(filterItem)) {
      dockFilter = filterItem.dataset.dockFilter as DockFilter;
      // 记下这次选的：设置里「上次使用项」下次打开就回到它（写进配置，随数据同步）
      saveLastDockFilter(opts.store.settings, dockFilter);
      opts.store.markSettingsDirty();
      syncDockFilterLabel();
      renderDockList();
      closePops();
      return;
    }

    // 菜单展开/收起
    const toggle = t.closest("[data-toggle]") as HTMLElement | null;
    if (toggle && root.contains(toggle)) {
      togglePop(toggle.dataset.toggle!);
      return;
    }
  };
  root.addEventListener("click", onRootClick);

  /**
   * 筛选弹层内的交互（优先级 / 分类 / 取消 / 确定）。
   *
   * 弹层挂在 body 上，点击**不会冒泡到 root**，所以由弹层自己的监听调用这里；
   * 拆成独立函数是为了让「弹层在哪」与「点了做什么」解耦。
   * 返回 true 表示这一下已被消费。
   */
  function handleCatPopClick(t: HTMLElement): boolean {
    const prioItem = t.closest(".caldav-dock-prio-item") as HTMLElement | null;
    const catItem = t.closest(".caldav-dock-cat-item") as HTMLElement | null;
    const catAction = t.closest("[data-cat-action]") as HTMLElement | null;
    if (!prioItem && !catItem && !catAction) return false;

    if (catAction) {
      if (catAction.dataset.catAction === "ok") {
        dockCategoryFilter = pendingCategoryFilter;
        dockPriorityFilter = pendingPriorityFilter;
        renderDockList();
      }
      closePops();
      return true;
    }
    if (prioItem) {
      const key = Number(prioItem.dataset.prioKey);
      if (key === 0) {
        pendingPriorityFilter = [];
      } else {
        const set = new Set(pendingPriorityFilter);
        if (set.has(key)) set.delete(key);
        else set.add(key);
        pendingPriorityFilter = Array.from(set);
      }
      renderPriorityPop();
      placeCatPop(); // 内容可能换行导致高度变化，重新定位
      return true;
    }
    // catItem 非空
    const key = catItem!.dataset.catKey!;
    if (key === "__all__") {
      pendingCategoryFilter = [];
    } else {
      const set = new Set(pendingCategoryFilter);
      if (set.has(key)) set.delete(key);
      else set.add(key);
      pendingCategoryFilter = Array.from(set);
    }
    renderCategoryPop();
    placeCatPop();
    return true;
  }

  const onCatPopClick = (ev: MouseEvent) => {
    if (handleCatPopClick(ev.target as HTMLElement)) ev.stopPropagation();
  };
  catPop.addEventListener("click", onCatPopClick);

  // 筛选下拉已改为自定义控件（原生 <select> 的 change 监听随之移除）
  // Dock 搜索框已于 2026-10-09 移除（雄哥要求），原先唯一的 input 监听随之删除。

  const onDocClick = (ev: MouseEvent) => {
    const t = ev.target as HTMLElement;
    // catPop 挂在 body 上，不在 root 里，必须单独放行 —— 否则点弹层内的标签
    // 会先被这里关掉（document 捕获阶段早于弹层自身的 click 监听）。
    if (root.contains(t) || catPop.contains(t)) return;
    closePops();
  };
  document.addEventListener("click", onDocClick, true);

  const listScrollEl = root.querySelector<HTMLElement>(".caldav-dock-list");
  const onScrollClose = () => closePops();
  listScrollEl?.addEventListener("scroll", onScrollClose);
  // 视口尺寸变化（含思源侧栏拖拽）：弹层是 fixed 定位，重算一次而不是关掉
  const onWinResize = () => {
    if (!catPop.hidden) placeCatPop();
  };
  window.addEventListener("resize", onWinResize);

  const unsub = opts.store.onChange(() => {
    // 勾选引发的变更跳过重建：DOM 已就地更新，重建只会闪一下并把滚动打回顶部
    if (suppressDockRerender) return;
    renderStatus();
    renderDockList();
  });

  /**
   * 合并后的「打开视图」按钮：悬停提示跟随主窗口当前（即上次）的视图，
   * 让人一眼知道点下去会去哪。视图在主窗口被切换时通过 VIEW_CHANGE_EVENT 通知。
   */
  const syncViewBtnLabel = () => {
    const btn = root.querySelector<HTMLElement>('[data-action="open-view"]');
    if (!btn) return;
    const label = opts.viewMode() === "task" ? _t("任务视图") : _t("日历视图");
    btn.title = `${_t("打开")}${label}${_t("（上次打开的视图）")}`;
    btn.setAttribute("aria-label", `${_t("打开")}${label}`);
  };
  const onViewChange = () => syncViewBtnLabel();
  document.addEventListener(VIEW_CHANGE_EVENT, onViewChange);

  renderStatus();
  syncDockFilterLabel();
  syncViewBtnLabel();
  renderDockList();

  return {
    /** 只重画数据，不重建 DOM —— 移动端侧栏复用面板时用（见 index.ts: mountDock） */
    refresh() {
      if (destroyed) return;
      renderStatus();
      syncDockFilterLabel();
      syncViewBtnLabel();
      renderDockList();
    },
    destroy() {
      destroyed = true;
      // 先摘掉挂在容器自身上的监听：容器可能被复用（移动端 Dock），
      // 漏掉就会叠加处理器，一次点击触发多次（见 onRootClick 处说明）。
      root.removeEventListener("click", onRootClick);
      document.removeEventListener("click", onDocClick, true);
      document.removeEventListener(VIEW_CHANGE_EVENT, onViewChange);
      catPop.removeEventListener("click", onCatPopClick);
      listScrollEl?.removeEventListener("scroll", onScrollClose);
      window.removeEventListener("resize", onWinResize);
      unsub();
      // 弹层挂在 body 上，不随 root.innerHTML 一起清掉 —— 必须显式移除，
      // 否则每次重建 Dock 都会在 body 里堆一个孤儿节点。
      catPop.remove();
      root.innerHTML = "";
    }
  };
}

/**
 * 勾选待办（Dock 走这条）：返回 Promise，便于调用方在同步完成后再解除重渲染抑制。
 * 这里只负责「改状态 + 落库同步」，DOM 由调用方就地更新（避免整列表重建导致闪烁/滚动复位）。
 */
export function toggleTodoDone(ctx: PanelCtx, item: CalItem): Promise<void> {
  if (item.kind !== "todo") return Promise.resolve();
  const done = item.percent === 100;
  item.percent = done ? 0 : 100;
  item.status = done ? "NEEDS-ACTION" : "COMPLETED";
  if (!done) item.completedAt = new Date().toISOString().slice(0, 19);
  else item.completedAt = undefined;
  return ctx.sync.updateItem(item);
}

export function stepCursor(cursor: string, mode: ViewMode, dir: number): string {
  const d = parseLocalStamp(cursor);
  if (mode === "year") {
    d.setFullYear(d.getFullYear() + dir);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  if (mode === "month") {
    d.setDate(1);
    d.setMonth(d.getMonth() + dir);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
  if (mode === "week") return addDays(cursor, dir * 7);
  return addDays(cursor, dir);
}

function pad(n: number): string {
  return n < 10 ? "0" + n : String(n);
}

/**
 * 把内联二进制附件下载到本地。
 *
 * 附件是按 RFC 5545 `VALUE=BINARY;ENCODING=BASE64` 存在 ICS 里的，没有可打开的
 * 地址，只能解出来落盘。用 blob + `<a download>` 而不是 data: URL ——
 * data: URL 在顶层框架里被浏览器禁止导航，插件 iframe 里也不稳妥。
 *
 * `atob` 一次解整个 base64 没问题（它是流式实现的），但解出来的二进制串转
 * Uint8Array 必须逐字符写，`Uint8Array.from(bin, c => c.charCodeAt(0))` 同样
 * 可以，别用 `String.fromCharCode(...)` 的反向操作。
 */
function downloadAttachment(att: CalAttachment | undefined): void {
  const b64 = att?.b64;
  if (!b64) return;
  try {
    const bin = atob(b64.replace(/\s+/g, ""));
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const url = URL.createObjectURL(new Blob([bytes], { type: att!.fmttype || "application/octet-stream" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = att!.name || _t("附件");
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 马上 revoke 个别浏览器来不及发起下载，留一点时间再收
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  } catch {
    // 解码失败（base64 损坏 / 浏览器不支持 atob）就别静默，让用户知道
    alert(_t("附件读取失败：内容可能已损坏"));
  }
}

export function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function escapeAttr(s: string): string {
  return escapeHtml(s).replace(/'/g, "&#39;");
}

export { fmtTime, isDateOnly, parseLocalStamp };
