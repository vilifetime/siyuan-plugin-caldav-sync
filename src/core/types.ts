import type { TaskState } from "./task-state";
import { t } from "./i18n";


/** 条目种类 */
export type CalKind = "event" | "todo";

/** 排序方式（Dock 排序菜单 + 月/周视图条目排序共用） */
export type SortMode = "start" | "end" | "priority" | "completed" | "created" | "category" | "title";

/** 本地墙上时间：时间型 "YYYY-MM-DDTHH:mm:ss"，全天 "YYYY-MM-DD" */
export type LocalStamp = string;

export interface Recurrence {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  byDay?: string[]; // ["MO", "TU", ...]（WEEKLY/MONTHLY 生效）
  byMonthDay?: number[]; // MONTHLY 生效
  count?: number;
  until?: LocalStamp;
}

export interface Alarm {
  minutesBefore: number; // 提前分钟数
}

/** 本地缓存的一条日历条目（事件或待办） */
/**
 * 附件（iCalendar ATTACH，2026-10-14）。
 *
 * ⚠️ 省力版**只认 URI 形式**（`ATTACH:https://…/a.pdf`），即「文件放在别处、这里存个链接」。
 * 二进制内嵌形式（`VALUE=BINARY;ENCODING=BASE64`）**不解析也不展示** ——
 * 但它仍然被 `raw` 原文带着、`rebuildComponent` 会原样保留，**不会因为编辑而丢失**。
 * 想丢的话得显式改 ATTACH 白名单，目前没有这样的操作。
 */
export interface CalAttachment {
  /**
   * URI 形式（外链）。与 `b64` **二选一**，两者都空 = 无效条目（保存时忽略）。
   */
  uri?: string;
  /**
   * 二进制内联形式：base64 载荷（**未折行**，折行由序列化时统一做）。
   * 对应 RFC 5545 的 `ATTACH;VALUE=BINARY;ENCODING=BASE64:…`。
   *
   * 为什么走这条路：用户的 Radicale 把每个 PUT 进日历集合的文件都当 iCalendar 解析，
   * 传 .txt/.pdf 一律 400（实测，服务端日志 `Failed to parse line`）。所以附件不能
   * 单独放一个文件，只能内联进条目本身、跟着 ICS 一起同步。
   */
  b64?: string;
  /**
   * iCloud 托管附件（RFC 8607 managed attachments）的 MANAGED-ID。
   * 上传成功后由同步层回填：文件已存进 iCloud 专用存储，本地只留托管 URI +
   * 这个 ID，不再内联 base64 —— iCloud 对内联二进制附件回 507（实测），
   * 托管形态是苹果官方支持的路径（iPhone/iPad 的提醒事项同样走它）。
   * 序列化时写 `ATTACH;MANAGED-ID="<id>":<uri>`，与 uri 并存。
   */
  managedId?: string;
  /** 文件名：URI 形式取末段，二进制件用上传时的文件名 */
  name: string;
  /** MIME 类型（FMTTYPE / FBTYPE 参数），可能为空 */
  fmttype?: string;
}

export interface CalItem {
  uid: string;
  kind: CalKind;
  calendarUrl: string;
  /** 服务器资源地址（.ics），PUT/DELETE 用 */
  href: string;
  etag?: string;
  summary: string;
  description?: string;
  location?: string;
  categories?: string[];
  allDay: boolean;
  /** 开始（本地墙上时间） */
  start: LocalStamp;
  /** 结束（本地墙上时间；待办为 due，可为空） */
  end?: LocalStamp;
  /** RRULE 描述；不存在则无重复 */
  rrule?: Recurrence;
  /** RECURRENCE-ID：覆盖实例的基准开始时间 */
  recurId?: LocalStamp;
  exdates?: LocalStamp[];
  alarms?: Alarm[];
  /**
   * 附件：URI 形式（外链）与二进制内联形式（`b64`，见 CalAttachment）并存。
   *
   * ⚠️ 这个字段**就是权威来源** —— 解析时把所有 ATTACH 都收进来，编辑时按它重写。
   * 唯一的例外：字段为 `undefined` 时（老数据，解析发生在本次改动之前），
   * `rebuildComponent` 仍会把原文里的二进制件原样带回，避免升级后第一次编辑就丢附件。
   */
  attachments?: CalAttachment[];
  /** 待办：0 无 9 低 5 中 3 高 1 紧急 */
  priority?: number;
  /** 待办状态：needs-action / in-process / completed */
  status?: string;
  /**
   * 来源思源文档任务块的 Block ID（issue #2，2026-10-28）。
   * 写入 VTODO 的自定义属性 `X-SIYUAN-BLOCK-ID`，是块与条目之间**唯一权威的身份锚点** ——
   * 文本怎么改都能对上，配置丢了也能靠服务端这份属性重建映射。
   */
  blockId?: string;
  /**
   * 上次同步时该块的文字（对账缓存）。用于判断「块改了还是服务端改了」；
   * 没有它就无法区分方向，只能拍脑袋。
   */
  blockText?: string;
  /** 上次同步时该块的勾选状态（对账缓存），作用同 blockText */
  blockChecked?: boolean;
  /**
   * 上次同步时该块的**四态任务状态**（待办 / 进行中 / 完成 / 放弃），作用同 blockText。
   *
   * ⚠️ 四态改造后新增的字段。老数据只有 `blockChecked`（布尔），由
   *    `cachedStateOf()` 推导兼容（true → 完成，false → 待办）。
   */
  blockState?: TaskState;
  /** 待办完成度 0-100 */
  percent?: number;
  completedAt?: LocalStamp;
  /** 创建时间（本地墙上时间；解析 ICS CREATED 或本地新建时写入） */
  createdAt?: LocalStamp;
  /** 本地脏标记：待上传 */
  dirty?: boolean;
  /** 本地删除标记：同步时执行服务端删除 */
  deleted?: boolean;
  /**
   * 该条目的 **ICS 资源原文**（服务端返回的整份 calendar-data）。
   *
   * 这是「编辑不丢数据」的唯一凭据：`itemToEditedICS()` 重新解析它、只重建 UID
   * （+RECURRENCE-ID）匹配的那个组件，其余内容原样带回 —— VTIMEZONE、同资源内的
   * 其它组件、ATTACH 二进制件、ORGANIZER、ATTENDEE、X- 扩展属性全靠它活着。
   *
   * ⚠️ 缺失即退化：`itemToEditedICS` 会退成 `itemToNewICS` 从 CalItem 整份重拼，
   * 上面那些**全部丢失**。所以拉取时必须赋值（`itemsFromICS` 负责），
   * 新建条目在上传成功后也要立刻补上（`sync.ts` pushDirty）。
   */
  raw?: string;
  /** 编辑器会话态：粘贴标题时自动识别其中的日期时间（仅编辑器内使用，不持久化到 ICS） */
  aiParse?: boolean;
  /**
   * 「换日历搬家」的来源资源：上传成功后要把它从原日历里删掉，否则服务端留孤儿。
   *
   * 触发场景：① 编辑器里直接换日历；② 日程↔待办互转时，原日历不支持目标类型
   * （iCloud 的日历只收 VEVENT、提醒事项只收 VTODO）必须搬到支持它的日历。
   *
   * ⚠️ 顺序铁律：**先 PUT 新资源，成功后再删旧的**。先删后建一旦新建被拒（403/400），
   * 服务端那一条就彻底没了（2026-10-24 雄哥实测）。删除失败只记提示、不阻断上传。
   */
  movedFrom?: {
    /** 原日历里的资源地址 */
    href: string;
    /** 原日历集合地址（DELETE 要用原集合的权限与路径） */
    calendarUrl?: string;
    /** 原 etag（带 If-Match 删，避免误删他人改动） */
    etag?: string;
  };
}

export interface CalCalendar {
  url: string;
  displayName: string;
  /**
   * @deprecated 旧的「整个日历一个默认颜色」。现在拆成 eventColor / todoColor，
   * 这里只作为迁移来源与向下兼容的镜像值（写数据时恒等于 eventColor），
   * 界面不再单独设置它。读取请一律走 calEventColor() / calTodoColor()。
   */
  color?: string;
  /** 该日历「日程」的默认颜色（HEX）；空则回退 color / 中性灰 */
  eventColor?: string;
  /** 该日历「待办」的默认颜色（HEX）；空则回退 eventColor / color / 中性灰 */
  todoColor?: string;
  enabled: boolean;
  /** 支持 VTODO */
  supportsTodo?: boolean;
  /** 支持 VEVENT */
  supportsEvent?: boolean;
  /**
   * 是否已真正向服务端问过 `supported-calendar-component-set`（RFC 4791 §5.2.3）。
   *
   * ⚠️ 为什么需要这个标记：`supportsEvent/supportsTodo` 缺省就是 `true`，光看字段
   * 分不清「服务端确实支持」和「压根没问过、取了默认值」。2026-10-24 之前发现日历
   * 的 PROPFIND **根本没请求**这个属性，于是 iCloud 的「提醒事项」集合也被标成
   * 「既支持日程又支持待办」，往里 PUT VEVENT 被 403（雄哥实测），且当时的降级
   * 策略先删了服务端旧资源才重建，把待办直接删没了。缺此标记的老配置要在同步前补探测。
   */
  componentSetProbed?: boolean;
  /** sync-collection 支持的 sync-token，空则回退全量 */
  syncToken?: string;
  /** 描述（如 Nextcloud 共享说明） */
  description?: string;
}

/** 找不到日历 / 日历没设颜色时的中性兜底色 */
export const NEUTRAL_ITEM_COLOR = "#64748b";

/** 日历的「日程默认色」——顺带承担日历自身的身份色（点、徽标等） */
export function calEventColor(cal?: CalCalendar | null): string {
  return cal?.eventColor || cal?.color || NEUTRAL_ITEM_COLOR;
}

/** 日历的「待办默认色」；没单独设过就跟着日程色走（迁移期观感不变） */
export function calTodoColor(cal?: CalCalendar | null): string {
  return cal?.todoColor || cal?.eventColor || cal?.color || NEUTRAL_ITEM_COLOR;
}

/**
 * 老数据迁移：过去的 `color`（一个日历一个色）升级为 eventColor + todoColor。
 * 两者都取原色 —— 存量条目颜色因此**完全不变**，用户想区分再去设置里改待办色。
 * 同时把 color 镜像成 eventColor，万一有旧版本端读同一份数据，不至于整片变灰。
 * 幂等，可重复调用。
 */
export function normalizeCalendarColors(cals: CalCalendar[] | undefined | null): void {
  if (!cals) return;
  for (const c of cals) {
    if (!c) continue;
    const base = c.eventColor || c.color || NEUTRAL_ITEM_COLOR;
    c.eventColor = base;
    c.todoColor = c.todoColor || base;
    c.color = c.eventColor;
  }
}

/** 任务分类定义（编辑弹窗的彩色药丸） */
export interface CategoryDef {
  id: string;
  name: string;
  /** 药丸底色（HEX） */
  color: string;
  /** 图标（emoji 或单字符） */
  icon: string;
}

export const DEFAULT_CATEGORIES: CategoryDef[] = [
  { id: "work", name: t("工作"), color: "#e05a4c", icon: "🎯" },
  { id: "study", name: t("学习"), color: "#3d82d6", icon: "📖" },
  { id: "life", name: t("生活"), color: "#43a05c", icon: "🍀" }
];

/**
 * 一个日历账户（2026-10-25 多账户重构）。
 *
 * 每个账户 = 一台服务器 + 它的凭据 + 它自己的日历集合。账户之间完全独立：
 * 各自的启用开关、各自的「服务器 / 日历 / 同步」三段设置。
 *
 * 迁移来源：重构前的这些字段都平铺在 CalSettings 上（单账户），
 * `migrateToAccounts()` 负责把老数据原样搬进 accounts[0]，零丢失。
 */
export interface CalAccount {
  /**
   * 账户 ID。迁移/新建时生成，**之后不再变** ——
   * 条目不存账户 ID（靠 calendarUrl 反查），但 UI 的手风琴展开态、
   * 未来可能的账户级缓存都以它为键，变过一次就会全部对不上。
   */
  id: string;
  /** 账户名（用户可改，如「公司 iCloud」「家里 NAS」）。迁移时按类型自动命名 */
  name: string;
  /** 账户级启用开关：停用后该账户的日历不显示、不参与同步、不参与定时任务 */
  enabled: boolean;
  serverUrl: string;
  username: string;
  password: string;
  /** 可选，直接指定日历集合或主目录；空则自动发现 */
  calendarPath: string;
  /**
   * 服务器类型：标准 CalDAV 服务器 / 苹果 iCloud。
   * 选 iCloud 时设置页会把服务器地址自动填成 https://caldav.icloud.com（用户留空时），
   * 留空日历路径即可走完整发现链自动找到 iCloud 日历（iCloud 的 XML 带 xmlns 属性，
   * 解析正则已对齐）。老数据缺此字段时按 caldav 处理，不影响既有连接。
   */
  serverType?: "icloud" | "caldav";
  /** auto：内核代理优先、失败回退直连 */
  channel: "auto" | "proxy" | "direct";
  /** 服务端冲突时：server 服务端优先 / local 本地优先 */
  conflict: "server" | "local";
  /** 显示范围：过去 N 天 / 未来 N 天 */
  pastDays: number;
  futureDays: number;
  /**
   * 单个内联附件的硬上限（MB），超过在挑选时直接拒绝。默认 5。
   *
   * ⚠️ 这是**服务器特性**（2026-10-26 雄哥拍板下沉到账户）：附件以 base64 内联进
   * ICS 同步，体积涨约 1/3；服务端普遍限制单条日历数据大小（Radicale 默认 10MB、
   * PHP post_max_size 8MB、iCloud 另有一套），不同服务器上限不同，所以每个账户各配。
   */
  attachSizeMaxMB?: number;
  /**
   * 整份 ICS（含全部 base64 附件）的硬上限（MB），超过拒绝保存/上传。默认 10。
   *
   * 单文件上限挡不住「多个 4MB 凑 12MB」，所以按真实序列化结果卡总账。
   * 同样是服务器特性，账户级配置（报错文案里的数字也取此值）。
   */
  icsSizeMaxMB?: number;
  /** 该账户发现的日历集合 */
  calendars: CalCalendar[];
}

/** 生成一个新账户 ID（迁移与「添加账户」共用） */
export function newAccountId(): string {
  return `acc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * 老数据迁移：单账户 settings → accounts 数组。**幂等，可重复调用。**
 *
 * 老数据里 serverUrl/凭据/日历都平铺在 CalSettings 上，这里整体搬进
 * accounts[0]，之后 settings 上不再保留这些字段（避免两处真相漂移）。
 * 老字段全空（全新安装）时建空数组，不造一个空账户占位。
 *
 * ⚠️ 幂等判据是「**老键还在不在**」而不是「accounts 是不是数组」——
 * store.load() 会先合并 DEFAULT_SETTINGS（自带 accounts: []），
 * 只看数组会让老数据被误判成「已是新结构」而跳过迁移。
 */
export function migrateToAccounts(s: any): void {
  const hasOldKeys = "serverUrl" in s || "username" in s || "password" in s || "calendarPath" in s || "calendars" in s;
  if (!hasOldKeys) return;
  const hasOld = !!(s.serverUrl || s.username || s.password || (Array.isArray(s.calendars) && s.calendars.length));
  if (!Array.isArray(s.accounts)) s.accounts = [];
  // 只有 accounts 为空时才用平铺字段造第一个账户。两者**共存**时（云同步把旧副本与
  // 新数据混在一起的极端情况）平铺字段只是残留，绝不能拿它覆盖现有账户数组 ——
  // 那是一次性抹掉用户其余全部账户的静默数据丢失。
  if (hasOld && !s.accounts.length) {
    s.accounts = [
      {
        id: newAccountId(),
        name: s.serverType === "icloud" ? t("iCloud 账户") : t("CalDAV 账户"),
        enabled: true,
        serverUrl: s.serverUrl || "",
        username: s.username || "",
        password: s.password || "",
        calendarPath: s.calendarPath || "",
        serverType: s.serverType || "caldav",
        channel: s.channel || "auto",
        conflict: s.conflict || "server",
        pastDays: typeof s.pastDays === "number" ? s.pastDays : 90,
        futureDays: typeof s.futureDays === "number" ? s.futureDays : 370,
        // 附件/ICS 上限原来是全局值，本质是服务器特性 → 迁移时原值带给每个账户
        attachSizeMaxMB: typeof s.attachSizeMaxMB === "number" ? s.attachSizeMaxMB : undefined,
        icsSizeMaxMB: typeof s.icsSizeMaxMB === "number" ? s.icsSizeMaxMB : undefined,
        calendars: Array.isArray(s.calendars) ? s.calendars : []
      }
    ];
  }
  // 老字段从 settings 上摘掉：留着就会被 persist 原样写回，变成第二处真相
  for (const k of ["serverUrl", "username", "password", "calendarPath", "serverType", "channel", "conflict", "pastDays", "futureDays", "calendars", "attachSizeMaxMB", "icsSizeMaxMB"]) {
    delete s[k];
  }
}

/** 所有启用账户 */
export function enabledAccounts(s: CalSettings): CalAccount[] {
  return (s.accounts || []).filter((a) => a && a.enabled);
}

/**
 * **真正在用**的日历集合 = 启用账户下的启用日历。
 *
 * 全仓唯一入口 —— 视图 / Dock / 日记 / 同步都走它，避免十几处
 * `settings.calendars.filter(enabled)` 各写一遍、漏改一处就表现为
 * 「停用账户的条目还在显示」。
 */
export function enabledCalendars(s: CalSettings): CalCalendar[] {
  const out: CalCalendar[] = [];
  for (const a of enabledAccounts(s)) {
    for (const c of a.calendars || []) if (c.enabled) out.push(c);
  }
  return out;
}

/** 按日历集合地址反查所属账户（同步层按它取凭据与通道） */
export function accountOfUrl(s: CalSettings, calUrl: string): CalAccount | undefined {
  if (!calUrl) return undefined;
  for (const a of s.accounts || []) {
    for (const c of a.calendars || []) {
      if (c.url === calUrl) return a;
    }
  }
  return undefined;
}

/** 按日历集合地址找日历配置（跨所有账户，含停用日历） */
export function findCalendarByUrl(s: CalSettings, calUrl: string): CalCalendar | undefined {
  if (!calUrl) return undefined;
  for (const a of s.accounts || []) {
    const hit = (a.calendars || []).find((c) => c.url === calUrl);
    if (hit) return hit;
  }
  return undefined;
}

/** 按条目反查所属账户 */
export function accountOfItem(s: CalSettings, item: CalItem): CalAccount | undefined {
  return accountOfUrl(s, item.calendarUrl);
}

/**
 * 新建条目的默认日历：设置页按「默认账户 → 默认日历」两级选，最终落在
 * `defaultCalendarUrl`。解析顺序：① url 仍有效（属于启用账户且日历启用）；
 * ② defaultAccountId 指向的启用账户的第一个启用日历；③ 回退到**第一个启用
 * 账户的第一个启用日历**（账户停用/日历删掉时不能指着空气）。
 */
export function resolveDefaultCalendar(s: CalSettings): CalCalendar | undefined {
  const all = enabledCalendars(s);
  if (s.defaultCalendarUrl) {
    const hit = all.find((c) => c.url === s.defaultCalendarUrl);
    if (hit) return hit;
  }
  if (s.defaultAccountId) {
    const acc = enabledAccounts(s).find((a) => a.id === s.defaultAccountId);
    const cal = acc?.calendars.find((c) => c.enabled);
    if (cal) return cal;
  }
  return all[0];
}

export interface CalSettings {
  /**
   * 多日历账户（2026-10-25）。「服务器 / 日历 / 同步」三类设置已下沉到这里，
   * 每个账户一套；全局只留不分服务器的设置（同步间隔、提醒、日记、显示、
   * 附件上限、默认日历）。老数据由 migrateToAccounts() 一次性迁移。
   */
  accounts: CalAccount[];
  /** 自动同步间隔（分钟），0 关闭。全局一个周期，跑的时候把所有启用账户过一遍 */
  syncIntervalMin: number;
  /** 启用提醒通知（托盘运行时，对设置了提醒时间的日程/待办到点弹系统通知） */
  enableReminders?: boolean;
  /**
   * 启用 Webhook 通知（档2·真·内核后端）：提醒触发时向 `webhookUrl` 发送 HTTP POST（JSON）。
   * 走内核 kernel.js 调度，即使关闭前端页面 / 最小化思源也能触发。
   * 需配合 `enableWebhook__` 内核后端 + 设置项 `webhookUrl`。
   */
  enableWebhook?: boolean;
  /**
   * Webhook 接收地址（仅允许 http/https，协议由内核 webhook.ts 校验）。
   * 留空则不发送。注意：URL 里常含 token，日志/缓存严禁明文打印。
   */
  webhookUrl?: string;
  /**
   * Webhook 报文通道类型（档2·内核后端扩展）：决定投递给目的地的 JSON 报文格式。
   * - `"feishu"`    飞书自定义机器人（text 类型）；
   * - `"wecom"`     企业微信群机器人（text 类型）；
   * - `"dingtalk"`  钉钉群机器人（text 类型，报文结构与企微同构：`{"msgtype":"text","text":{"content":"..."}}`）；
   * - `"custom"`    用户自定义 JSON 模板（见 `webhookTemplate`），支持 `${title}` / `${message}` 变量。
   * 默认 `"feishu"`。
   */
  webhookType?: "feishu" | "wecom" | "dingtalk" | "custom";
  /**
   * 自定义 Webhook JSON 模板（仅 `webhookType === "custom"` 时生效）。
   * 支持变量：`${title}`（提醒标题）、`${message}`（提醒正文）。
   * 留空则回落到内置默认模板（与飞书 text 同构）。
   */
  webhookTemplate?: string;
  /**
   * 钉钉机器人「加签」密钥（仅 `webhookType === "dingtalk"` 且机器人安全设置为「加签」时填写）。
   * 留空表示机器人用的是「自定义关键词」/「IP 白名单」等无需签名的模式。
   * 内部仅在内核投递时用于计算 `timestamp` + `sign` 拼到 webhook URL，绝不落日志、绝不外泄。
   */
  webhookSecret?: string;
  /**
   * 新建条目的默认日历（全局一个，不区分账户）。
   * 配套 defaultAccountId 组成设置页的「默认账户 + 默认日历」两级选择；
   * 停用/删除后由 resolveDefaultCalendar() 回退到第一个启用账户的第一个启用日历。
   */
  defaultCalendarUrl?: string;
  /**
   * 新建条目的默认**账户**（设置页第一级下拉）。只影响设置页联动与回退顺序，
   * 最终生效的仍是 defaultCalendarUrl（日历 url 全仓唯一）。
   */
  defaultAccountId?: string;
  /**
   * 日历视图（年/月/周/日）是否显示待办任务，默认 true。
   * 关掉后日历视图只显示日程事件 —— 待办仍可在「任务视图」与 Dock 列表中看到与勾选，
   * 所以这是一个纯展示开关，不影响数据与同步。
   */
  showTodosInCalendar?: boolean;
  /**
   * 所有视图（日历年/月/周/日/列表、任务视图、Dock）是否显示**文档任务块映射来的待办**
   * （kind=todo 且 blockId 非空），默认 true —— 老用户升级后不会突然少一批条目。
   * 关掉后只是不显示：不删数据、不影响双向同步、也不影响「插入日记」。
   * 与 showTodosInCalendar 正交：那个控制「待办这种 kind」，这个只控制「块来源的待办」。
   */
  showBlockTodosInViews?: boolean;
  /**
   * 任务视图是否把日程事件（VEVENT）也列进来，默认 false（只列待办）。
   * 打开后才会出现第二层开关 showExpiredEventsInTaskView。
   */
  showEventsInTaskView?: boolean;
  /**
   * 任务视图是否显示**已过期**的日程，默认 false。
   * 日程没有「完成」语义，过期的一律归入「已完成」组；默认藏起来是为了
   * 不让一堆开完的会抢走待办的注意力。
   *
   * ⚠️ 主开关 showEventsInTaskView 关闭时必须连带置 false —— 否则留着 true，
   * 下次打开主开关会突然冒出一批过期日程，看着像出 bug。
   */
  showExpiredEventsInTaskView?: boolean;
  /** 任务分类（编辑弹窗药丸选择），空数组时回退 DEFAULT_CATEGORIES */
  categories?: CategoryDef[];
  /** 分类是否允许多选 */
  categoryMulti?: boolean;
  /**
   * 插入日记时是否把逾期待办也写入，并排在日记最前面。
   *
   * 逾期 = 待办的到期日（DUE）早于今天零点、且未完成（percent !== 100）。
   * 默认 false —— 维持旧行为：只写落在当日 / 本周 / 本月范围内的条目。
   * 开启后，范围之外的逾期待办（「所有」范围里本来就含的不会重复计入）
   * 会在「日程与待办」小节最前面追加一个 `### 逾期待办` 子节。
   */
  includeOverdueTodos?: boolean;

  // ── 中国日历叠加层（2026-10-26）──
  // 纯展示：在月/周/日视图的日期数字栏上叠加节假日/农历/节气，**不进 CalDAV、不参与同步、不写服务器**。
  // 节假日是外部政策数据（按年联网拉取+缓存）；农历/节气是内置算法（lunar-javascript），运行时不联网。
  /** 显示节假日（国务院每年公布，联网拉取）。默认开 */
  showHolidaysCN?: boolean;
  /** 显示农历（内置算法，无需联网）。默认开 */
  showLunarCN?: boolean;
  /** 显示节气（内置算法，无需联网）。默认开 */
  showTermCN?: boolean;
  /**
   * 节假日数据源：预设键 "timor"（国内部署，推荐）/ "holiday-cn"（jsdelivr）/ "chinese-days"，或 "custom"（用 holidayCnCustomUrl）。
   * 默认 "holiday-cn"，但其候选含 timor.tech 兜底；新安装推荐选 "timor"。
   */
  holidayCnSource?: "timor" | "holiday-cn" | "chinese-days" | "custom";
  /** 自定义数据源 URL（holidayCnSource==="custom" 时生效，支持 {year} 占位；返回 NateScarlet 的 [{date,name,isOffDay}] 或 timor 的 {holiday:{...}} 均可） */
  holidayCnCustomUrl?: string;
  /** 节假日更新频率：weekly=每周静默复查 / daily=每天 / manual=仅手动。默认 weekly */
  holidayCnUpdateFreq?: "weekly" | "daily" | "manual";

  // ── 杂项（MISC）：两处筛选下拉的默认值（2026-10-26）──
  /**
   * 左侧 Dock 区打开时的默认筛选。
   * `"last"` = 上次使用项（记在配置里、随数据同步；无记录时回落「所有未完成」），
   * 其余取值 = 固定为该筛选，每次打开都用它。
   */
  defaultDockFilter?: "last" | DockFilterKey;
  /**
   * 任务视图打开时的默认筛选，语义同 defaultDockFilter。
   */
  defaultTaskFilter?: "last" | TaskFilterKey;
  /**
   * 新建待办任务时的默认结束（截止）时间（2026-10-27 雄哥要求可配）。
   * `"none"` = 空（无截止，DUE 不写）；`"plus1h"` = 当前时间+1小时；
   * `"plus8h"` = 当前时间+8小时。默认 `"plus8h"`（沿用 2026-10-21 的既定行为）。
   *
   * ⚠️ 计算基准实际是**开始时间**：新建时开始默认就是当前时刻的下一个整点，
   * 与「当前时间+N 小时」等价；用户若改了开始时间，截止跟着开始走，
   * 避免算出「截止早于开始」的无效区间。全天待办不受此项影响（仍为次日）。
   */
  todoDefaultEnd?: "none" | "plus1h" | "plus8h";

  /**
   * 待办任务在日历视图中归属到哪个日期单元格：
   * `"due"` = 结束日期(DUE)（默认，沿用旧行为）；
   * `"start"` = 开始日期(DTSTART)（旧待办只有 DUE 时退回到 DUE）；
   * `"start-due"` = 跨 [开始日期, 结束日期] 整个闭区间的每一天都放一个 chip（类似多天事件）。
   */
  todoDuePosition?: "due" | "start" | "start-due";
  /**
   * 待办提醒锚点（决定提醒在什么时候触发）：
   * `"due"` = 结束日期(DUE)（默认，沿用旧行为 `item.end || item.start`）；
   * `"start"` = 开始日期(DTSTART)。
   */
  todoReminderAnchor?: "due" | "start";

  // ── 思源任务块识别与映射（2026-10-28，issue #2）──
  //
  // 全部受 `blockSyncEnabled` 总开关控制：没打开就**压根不启用** —— 不自动扫描、
  // 块菜单不挂入口、不做双向状态同步，「立即扫描」按钮也只提示「功能未启用」。
  // ⚠️ 这些字段**不存在 localStorage 里**（思源端口随机、本地存储按 origin 隔离，
  // 写进去下次永远读不回来），一律走配置，随 data.json 同步到其他设备。
  /**
   * 总开关。默认 false。
   */
  blockSyncEnabled?: boolean;
  /**
   * 文档任务块转 VTODO 的默认日历。
   * 空串 / undefined = 「使用新建条目的默认日历」（复用 defaultCalendarUrl 及其回退链），
   * 其余为具体日历 URL（当前所有启用日历里选一个）。
   */
  blockSyncCalendarUrl?: string;
  /**
   * 文档任务块转 VTODO 的默认结束时间：
   * `"sameAsTodo"` = 与「新建待办任务时默认结束时间」一致（settings.todoDefaultEnd）；
   * `"none"` = 空（无日期任务，不写 DUE）。默认 `"sameAsTodo"`。
   */
  blockSyncDefaultEnd?: "sameAsTodo" | "none";
  /**
   * 自动扫描文档任务块的范围：
   * `"open"` = 打开的文档 / `"daily"` = 仅日记 / `"notebooks"` = 指定笔记本（多选）
   * / `"all"` = 全部文档。默认 `"all"`。
   *
   * ⚠️ 范围**只 gate「识别新块」**这一步。已建立的映射，双向状态同步照常走 ——
   * 块 ID 全库可定位，块也只有开着文档才能被改，所以不受范围限制。
   * 「关闭文档时扫描」/「扫描当前文档」这类单文档路径同样守这个边界（docIds 只是
   * 再收窄到该文档，不是绕过范围）；唯一例外是 `open`，单文档时由该文档取代 open 集合。
   * 边角：整篇文档（或整个笔记本）被删且当时没被范围覆盖到 → 里面块的 VTODO
   * 检测不到「块已消失」，不会自动跟删（把范围临时调成「全部文档」扫一轮即可收尾）。
   */
  blockSyncScope?: "open" | "daily" | "notebooks" | "all";
  /** 范围 = 笔记本时的笔记本 ID 列表（多选） */
  blockSyncNotebooks?: string[];
  /**
   * 文档任务块转 VTODO 的标记方式（多选，可两者都要）：
   * `"badge"` = 任务视图/Dock 上加「文档」小角标（纯 UI，不动数据）；
   * `"prefix"` = VTODO 标题加自定义前缀（会写进 SUMMARY，手机端 Tasks.org 也能看到）。
   * 默认 `["badge"]`。
   */
  blockSyncMarks?: ("badge" | "prefix")[];
  /** 前缀文本（blockSyncMarks 含 "prefix" 时用）。写入时统一拼成 `${前缀}${文本}`，默认 "[文档]" */
  blockSyncPrefix?: string;
  /**
   * 是否在**插件启动后约 3 秒**自动扫一遍任务块。默认 true。
   * 与 `blockSyncOnManualSync` 互不重叠：启动扫一次即可，手动同步另算；
   * 「立即扫描」按钮与块菜单单笔操作属用户主动触发，不受这两个开关影响。
   */
  blockSyncOnStartup?: boolean;
  /**
   * 是否在**手动点「同步」**时自动扫一遍任务块。默认 true。
   * 「立即扫描」按钮与块菜单单笔操作属用户主动触发，不受此开关影响。
   */
  blockSyncOnManualSync?: boolean;
  /**
   * 是否在**关闭当前文档**时扫描该文档的任务块（捕获刚关掉的文档里的改动 / 删除）。
   * 默认 false（保守：避免关文档时静默触发网络同步）。受总开关 gate。
   */
  blockSyncOnDocClose?: boolean;
  /**
   * 是否开启「实时扫描文档任务块」（issue #2 方案 A：本地快显）。
   *
   * 开启后，思源里写下或修改任务块，约 2 秒内就会在插件列表里看到对应条目。
   * 这条链路**只扫块、只更新本地 store 并刷新视图，绝不调用 CalDAV 的 PUT/DELETE，
   * 也不跑 syncAll** —— 新条目在本地标脏，等下一轮定时同步 / 手动同步再统一上传。
   * 删除、服务端漂移回写、数量告警等仍由完整对账链路负责。
   *
   * 默认 true（写下任务块约 2 秒即可在插件列表看到；实测本机稳态每轮内核查询约 10~15ms，
   * 开销很低，可在设置里关闭）。受总开关 gate。
   */
  blockSyncLiveScan?: boolean;
  /**
   * 是否用**增量扫描**（只查「最后修改时间」变动过的任务块）。默认 true。
   *
   * 关掉就退回「每次全量扫描」—— 行为与 2026-10-30 之前完全一致，只是慢一点。
   *
   * 增量的依据是思源内核 `blocks.updated`（`YYYYMMDDHHmmss`，秒级、逐块更新）。
   * 配套的三重保险（都在 core/block-sync.ts）：
   *   ① 水位线回退 2 秒（updated 只到秒，防同秒改动漏掉）；
   *   ② 范围一变就作废水位线、重新全量；
   *   ③ 每 24 小时强制做一次全量校准。
   */
  blockSyncIncremental?: boolean;
  /**
   * 「一次同步改动数量告警值」（2026-11-01）。
   *
   * 一轮任务块对账算出来的**用户可见改动**（回写块 + 新建 + 更新 + 删除）超过这个数，
   * 就先弹窗列出明细让用户确认再动手 —— 取代了原先「服务端只能把块往前推」的单向保险。
   * 用户点「取消」→ 本轮一条都不改、连增量水位线也不推进。
   *
   * · `undefined` / 负数 = 不告警（直接执行）
   * · `0` = 只要有 1 条改动就问
   * · 默认 20（见 DEFAULT_SETTINGS）
   */
  blockSyncChangeAlert?: number;

  // ── 「上次使用项」的记录值（2026-10-27 改存配置，随数据同步）──
  //
  // ⚠️ 为什么这些**不能**放 localStorage（血泪）：思源每次启动的内核端口是
  // **随机**的（实测 9905 / 11038 / 4008 / 8351 …），而 localStorage 按 origin
  // —— **含端口** —— 隔离。写入次次成功（Electron 的 leveldb 里能看到一串不同
  // 端口下的记录），但下次启动是另一个 origin，一条也读不回来。
  // 表现就是「上次使用项」永远回落到默认值。IndexedDB / cookie 同样按 origin
  // 隔离，一起失效，所以浏览器存储在思源里这条路是死的。
  //
  // 故按雄哥 2026-10-27 的要求改存配置：跟着 data.json 一起同步到其他设备。
  // 代价是多端会互相覆盖，但只影响「上次用的哪个视图/哪个筛选」，后果很小。
  //
  // 这几个字段**不渲染进设置页**（设置页只画它显式写出的控件），
  // 所以不会污染用户界面 —— 它是配置里带的记录值，不是给用户调的选项。

  /** 上次使用的 Dock 筛选（defaultDockFilter==="last" 时用它） */
  lastDockFilter?: DockFilterKey;
  /** 上次使用的任务视图筛选（defaultTaskFilter==="last" 时用它） */
  lastTaskFilter?: TaskFilterKey;
  /** 上次使用的视图（年/月/周/日/任务）。string 而非 ViewMode —— ViewMode 定义在 ui/panel.ts，core 不能反向依赖 ui */
  lastView?: string;
  /** 上次使用的**日历**视图（年/月/周/日，不含任务），供从任务视图切回时用 */
  lastCalendarView?: string;
}

/**
 * 左侧 Dock 区筛选下拉的全部键（顺序即下拉中的顺序，见 ui/panel.ts DOCK_FILTERS）。
 *
 * ⚠️ 放在 core/types.ts 而不是 ui/panel.ts：设置项 `defaultDockFilter` 的类型
 * 要引用它，而 core 不能反向依赖 ui（会成环）。SortMode 同理早已放这里。
 */
export type DockFilterKey =
  | "allitems" | "today" | "tomorrow" | "next7" | "thisweek" | "future"
  | "overdue" | "past7" | "undone" | "nodate"
  | "doneToday" | "doneYesterday" | "done" | "cancelled";

/** 任务视图筛选下拉的全部键（见 ui/view-task.ts filters） */
export type TaskFilterKey =
  | "allitems" | "today" | "tomorrow" | "next7" | "thisweek" | "future"
  | "overdue" | "past7" | "allincomplete" | "nodate"
  | "todaydone" | "yesterdaydone" | "doneall" | "cancelled";

/** 「默认筛选」设置的全部取值：上次使用项 + 该下拉自己的全部键 */
export type DefaultFilterSetting<K extends string> = "last" | K;

/**
 * 「清理本地条目」的备份（删账户时勾选清理产生）。
 *
 * 存的是**条目快照**（含 raw 原文），恢复时直接写回本地仓库即可，
 * 不需要再跟服务端同步一趟。
 *
 * ⚠️ 它存在**数据文件的顶层**（PersistData.purgeBackup），不是 settings 里 ——
 * settings 会被 Obsidian 的「配置备份」单独抄走（core/config-backup.ts 明确
 * 只存配置、不存条目），把条目快照塞进 settings 会让那个备份文件凭空膨胀
 * 几十 MB，破坏它「轻量配置备份」的定位。
 */
export interface PurgeBackup {
  /** 清理时间（ISO 字符串） */
  at: string;
  /** 清理后保留的账户名（可能有多个，顿号分隔） */
  keptServer: string;
  /** 被清理的账户名 */
  removedServers: string;
  /** 被清理的条目数 */
  count: number;
  /** 被清理的条目快照 */
  items: CalItem[];
  /** 一并被移除的日历配置（恢复时连配置一起还原，可直接重新启用） */
  calendars?: CalCalendar[];
}

/**
 * 「任务视图中显示日程事件」两级开关的**唯一**联动规则：主开关关闭时，
 * 第二层 `showExpiredEventsInTaskView` 恒为 false —— 否则留着 true，
 * 下次打开主开关会突然冒出一批过期日程，看着像出 bug
 * （理由详见 CalSettings 上的注释）。主开关打开时第二层才取 `expiredOn`。
 *
 * 这一对开关的**唯一入口**是日历筛选浮层（ui/panel.ts）—— 设置弹窗里不再放，
 * 避免两处都能改、改完互相打架（2026-10-08 雄哥拍板）。即便哪天要加第二个入口，
 * 也必须走本函数，分开写迟早漂移成两种口径。
 */
export function setTaskViewEventsShown(s: CalSettings, eventsOn: boolean, expiredOn = false): void {
  s.showEventsInTaskView = eventsOn;
  s.showExpiredEventsInTaskView = eventsOn && expiredOn === true;
}

export const DEFAULT_SETTINGS: CalSettings = {
  accounts: [],
  syncIntervalMin: 15,
  enableReminders: false,
  // Webhook 通知（档2·内核后端）：默认关闭，需用户显式填写地址并勾选启用
  enableWebhook: false,
  webhookUrl: "",
  webhookType: "feishu",
  webhookTemplate: "",
  webhookSecret: "",
  showTodosInCalendar: true,
  showBlockTodosInViews: true,
  showEventsInTaskView: false,
  showExpiredEventsInTaskView: false,
  categories: DEFAULT_CATEGORIES,
  categoryMulti: false,
  includeOverdueTodos: false,
  showHolidaysCN: true,
  showLunarCN: true,
  showTermCN: true,
  holidayCnSource: "holiday-cn",
  holidayCnCustomUrl: "",
  holidayCnUpdateFreq: "weekly",
  // 两处筛选下拉的默认值：一律「上次使用项」（本机记住；无记录时回落「所有未完成」）
  defaultDockFilter: "last",
  defaultTaskFilter: "last",
  // 新建待办的默认截止：开始 + 8 小时（2026-10-21 既定行为，现开放可配）
  todoDefaultEnd: "plus8h",
  // 待办在日历单元格的显示位置：默认结束日期（沿用旧行为）
  todoDuePosition: "due",
  // 待办提醒锚点：默认结束日期（DUE 优先，沿用旧行为）
  todoReminderAnchor: "due",
  // 思源任务块识别与映射：默认关闭（用户明确开启才启用），范围默认全部文档，标记默认小角标
  blockSyncEnabled: false,
  blockSyncCalendarUrl: "",
  blockSyncDefaultEnd: "sameAsTodo",
  blockSyncScope: "all",
  blockSyncNotebooks: [],
  blockSyncMarks: ["badge"],
  blockSyncPrefix: t("[文档]"),
  // 三种触发时机：启动扫 / 手动同步扫 默认开；关闭文档时扫 默认关（保守，避免关文档静默联网）
  blockSyncOnStartup: true,
  blockSyncOnManualSync: true,
  blockSyncOnDocClose: false,
  // 实时扫描（本地快显）默认开：本地只扫块、零 CalDAV 请求，用户可在设置里关闭
  blockSyncLiveScan: true,
  // 增量扫描默认开（只查改动过的任务块）；关掉则每次全量
  blockSyncIncremental: true,
  // 一次同步改动超过 20 条就先弹窗确认（取代原单向保险，见字段注释）
  blockSyncChangeAlert: 20
};

export interface SyncState {
  lastSync?: string;
  lastError?: string;
  /**
   * 上次同步的**中性提示**（如「对账清理了 N 条幽灵条目」）。
   *
   * 为什么不能塞进 `lastError`：对账是正常自愈，不是失败。塞进去会让状态栏
   * 显示「同步失败」、面板挂红色报错横幅，把一次成功同步报成失败
   * （2026-10-10 实测）。两者必须分通道。
   */
  lastNote?: string;
  /**
   * 自上次全量同步以来，**即时推送**（新建/编辑/删除单条）成功上传的**条目 key**。
   *
   * 为什么要有这个：单条编辑走 `pushAndPersist()` 立刻上云，它的计数原先被整个
   * 丢弃。用户随后点全量同步时会看到「上传 0 · 删除 0」，以为改动没同步
   * （2026-10-10 实测）。故这里先攒着，等下一轮 syncAll 合并进报告再清零。
   *
   * 为什么按 key 存而不是按条数（2026-10-19 雄哥实测：同一事件打勾/编辑几次，
   * 同步就报「上传 N 条」——虚胖）：旧实现按推送轮次累加，同一条目被操作 N 次
   * 就计 N。改成按 key 去重，同一条目只算一条。
   */
  pendingUploadedKeys?: string[];
  /** 同上，即时推送成功删除的条目 key */
  pendingDeletedKeys?: string[];
  /**
   * 任务块**增量扫描的水位线**（epoch 毫秒）：只扫「最后修改时间」晚于它的块。
   *
   * 存**毫秒**而不是内核那种 `YYYYMMDDHHmmss` 字符串：毫秒好做「回退 2 秒」的重叠
   * 计算（updated 只精确到秒，不重叠就会漏掉同一秒里的改动），落库时再换算成
   * 内核认的格式（见 core/block-api.ts 的 blockStampOf）。
   */
  blockScanWatermark?: number;
  /**
   * 上次**全量**扫描任务块的时间（epoch 毫秒）。
   *
   * 作用是安全网：距今超过 24 小时就强制做一次全量校准，兜住一切水位线可能
   * 漏掉的改动（属性变更、导入、数据库重建等不会体现在 blocks.updated 上的情况）。
   */
  blockScanFullAt?: number;
  /**
   * 上次扫描时的**范围签名**（见 core/block-todo.ts 的 blockScopeSig）。
   * 范围一变 → 水位线不再覆盖新范围 → 下一轮自动退回全量。
   */
  blockScanScopeSig?: string;
  /**
   * 「实时扫描文档任务块」（本地快显）专用的增量水位线（epoch 毫秒）。
   *
   * 与 `blockScanWatermark` **必须分开**：快显只把块映射到本地并标脏、不上传，
   * 若共用主水位线，下一轮完整对账会以为这些块已经看过了，从而漏掉云端上传。
   * 快显推进自己的水位线，主链路照常全量/增量扫并负责把脏条目推上云。
   */
  blockLiveWatermark?: number;
  /** 快显水位线对应的范围签名（范围变了 → 快显水位线作废） */
  blockLiveScopeSig?: string;
  /**
   * 快显链路「按 ID 回读」的近期活跃块 ID（上限 200）。
   *
   * 为什么需要：思源内核在连续编辑同一块时，`blocks.updated` 可能停留在创建时刻
   * （2026-12-26 实测：块写成「这是一个测试的文档块3」但 updated 仍是 21:00:15），
   * 只靠 `updated > 水位线` 的增量扫描永远看不到后续补字，快显条目就卡在输入中间态。
   * 记住最近触碰过的块 ID，每轮按 ID 精确回读当前 content（不依赖 updated），
   * 就能在 2~5 秒内自动修正半成品文字；本轮不再活跃且已不脏的块自动移出。
   */
  blockLiveRecentIds?: string[];
}

export interface PersistData {
  settings: CalSettings;
  items: CalItem[];
  sync: SyncState;
  /**
   * 凭据加密的主密钥（base64）。**故意与密文放在同一份数据里**：
   * 这份数据会被思源云同步带到别的设备，密钥同行才能保证「换设备/多端」都解得开。
   * 详见 core/secret.ts 里对 v2（设备绑定密钥）被淘汰的原因说明。
   */
  keyring?: string;
  /**
   * 最近一次「清理旧服务器条目」的备份（见 PurgeBackup）。
   *
   * 放顶层而不是 settings 里 —— settings 会被 Obsidian 的「配置备份」单独抄走，
   * 那个文件明确只存配置不存条目（见 core/config-backup.ts 的取舍说明）。
   */
  purgeBackup?: PurgeBackup;
}

export function pad2(n: number): string {
  return n < 10 ? "0" + n : String(n);
}
