/**
 * 文档任务块 ⇄ VTODO 的**执行层**（对账规划在 core/block-todo.ts，内核读写在 core/block-api.ts）。
 *
 * 三个入口：
 *   runBlockSync   每轮同步后跑一遍（总开关打开时才真跑）+ 设置里的「立即扫描」按钮
 *   convertBlock   块菜单「同步此任务到 CalDAV」—— 单笔转换
 *   unsyncBlock    块菜单「取消同步」—— 删 VTODO + 打忽略标记（`custom-caldav-skip`）
 *   clearBlockSync 设置里的「一键清理」—— 删掉全部块来源 VTODO
 *
 * ⚠️ 所有上传/删除一律走 SyncEngine 的 createItem / updateItem / removeItem：
 *    它们内部有**串行推送链**（pushChain），连点两下不会拿着旧 etag 并发 PUT。
 *    自己直接调 caldav 的 putItem 会绕过这条链 —— 那是 412 丢改动的经典成因。
 */
import type { CalStore } from "./store";
import type { SyncEngine } from "./sync";
import type { CalCalendar, CalItem, CalSettings } from "./types";
import { enabledCalendars, resolveDefaultCalendar } from "./types";
import type { KernelCaller } from "./block-api";
import {
  blockDefaultEnd,
  blockDefaultStart,
  blockItemDrift,
  blockScopeSig,
  cachedStateOf,
  newBlockUid,
  planBlockSync,
  stateFields,
  stripPrefix,
  withPrefix
} from "./block-todo";
import { statusFields } from "./task-state";
import { scanTaskBlocks, scanTaskBlocksByIds, blocksExistById, setBlockState, setBlockSkip, blockStampOf } from "./block-api";
import type { BlockTask } from "./block-todo";
import { stampOfMs, todayStamp } from "./date";
import { t } from "./i18n";


/** 全量校准间隔：超过这么久就强制做一次全量扫描（兜底，防水位线漏块） */
export const BLOCK_FULL_SCAN_INTERVAL_MS = 24 * 3600 * 1000;

/**
 * 这个扫描范围是否**覆盖整个工作区**（或用户明确圈定的那个完整集合）。
 *
 * ⚠️ 只有覆盖完整的范围才允许推进增量水位线。原因：水位线的含义是
 *    「水位线之前的改动我全都看过了」。若范围是「打开的文档」或「仅日记」，
 *    它们的**成员会随时间增减**（文档会关掉、文档会被设成日记）：
 *    某个块在它还不在范围内时改了 → 等它进范围时，它的老于水位线 → 增量永远扫不到它
 *    （旧的全量行为能扫到 → 这是增量模式必须避免的回归）。
 *
 *   · `all`       → 覆盖全库 ✓
 *   · `notebooks` → 覆盖用户圈定的那几个笔记本 ✓（增删笔记本会改范围签名 → 水位线作废重扫）
 *   · `open`      → ✗ 成员随时在变
 *   · `daily`     → ✗ 文档随时可能被设成日记
 *
 * `open` / `daily` 的范围本身很小，全量扫也不贵 —— 直接全量，最省心也最安全。
 */
export function scopeCoversWorkspace(scope: string | undefined): boolean {
  return scope === "all" || scope === "notebooks";
}

/**
 * 增量水位线的**重叠窗口**（毫秒）。
 *
 * ⚠️ 内核 `blocks.updated` 只精确到**秒**：水位线记的是「上轮开始时刻」，
 *    若下一轮严格按 `updated > 水位线` 过滤，同一秒里发生的改动会被漏掉。
 *    故回退 2 秒重扫 —— 重复扫到是无害的（对账幂等），漏掉才致命。
 */
export const BLOCK_SCAN_OVERLAP_MS = 2000;

export interface BlockSyncDeps {
  store: CalStore;
  sync: SyncEngine;
  caller: KernelCaller;
  /** 当前打开的文档 ID 列表（范围 = 打开的文档时用） */
  openDocIds?: () => string[];
  /** 限定只扫这些文档（按 root_id）。只把扫描再收窄到这几篇，笔记本/日记范围照样生效（见 block-api.ts 的 scopeWhere） */
  docIds?: string[];
  /** 用户主动「扫描当前文档」时豁免自动扫描范围（仅该入口传，自动触发一律不传） */
  ignoreScope?: boolean;
  /** 强制**全量**扫描（手动「扫描全部」/「立即扫描」、首次、范围变更、24h 校准到期） */
  full?: boolean;
  /**
   * 本轮改动条数超过告警值时**询问用户**（core 不碰 UI，弹窗由入口注入）。
   *
   * 为什么需要它：2026-11-01 去掉了「服务端只能把块往前推」的单向保险，改成如实双向
   * 同步。保险从「拦方向」换成「拦数量」—— 一次改一大片（无论哪个方向）都不是常态，
   * 交给用户过一眼最稳。返回 false = 本轮取消，一条都不动。
   */
  confirm?: (info: BlockChangeAlert) => Promise<boolean>;
}

/** 一次对账的改动明细（数量告警的入参） */
export interface BlockChangeAlert {
  /** 用户可见的改动条数（不含「仅补缓存」的推送） */
  total: number;
  /** 回写文档里的任务块（服务端状态 → 块） */
  written: number;
  /** 新建 VTODO（块 → 服务端） */
  created: number;
  /** 更新 VTODO（块改了文字/状态 → 服务端） */
  updated: number;
  /** 删除 VTODO（块没了） */
  deleted: number;
  /** 触发本次询问的告警值（设置项 blockSyncChangeAlert） */
  threshold: number;
}

/** 改动数量告警的默认值（设置项未填时用它） */
export const DEFAULT_BLOCK_CHANGE_ALERT = 20;

export interface BlockSyncResult {
  scanned: number;
  created: number;
  updated: number;
  written: number;
  deleted: number;
  errors: string[];
  /** 本轮是全量还是增量（报告文案用；也便于排查「为什么只扫到几个块」） */
  mode?: "full" | "incremental";
  /** 用户在本轮数量告警里点了「取消」→ 一条都没动 */
  cancelled?: boolean;
  /** 提示性文案（非错误）：如「已取消本轮同步」 */
  message?: string;
}

const emptyResult = (): BlockSyncResult => ({
  scanned: 0,
  created: 0,
  updated: 0,
  written: 0,
  deleted: 0,
  errors: []
});

/** 块来源条目落哪个日历：「使用新建条目的默认日历」→ 复用默认日历及其回退链 */
export function resolveBlockCalendar(s: CalSettings): CalCalendar | undefined {
  const cals = enabledCalendars(s);
  const wanted = (s.blockSyncCalendarUrl || "").trim();
  if (wanted) {
    const hit = cals.find((c) => c.url === wanted);
    if (hit) return hit;
  }
  return resolveDefaultCalendar(s) || cals[0];
}

/** 块 → 新条目（只建内存对象，不上传） */
export function blockToItem(block: BlockTask, cal: CalCalendar, s: CalSettings): CalItem {
  const uid = newBlockUid();
  const start = blockDefaultStart();
  // 四态 → 服务端字段（待办/进行中/完成/放弃），见 core/task-state.ts
  const fields = stateFields(block.state);
  return {
    uid,
    kind: "todo",
    calendarUrl: cal.url,
    href: cal.url.replace(/\/+$/, "") + "/" + uid + ".ics",
    summary: withPrefix(block.text, s),
    allDay: false,
    start,
    end: blockDefaultEnd(s, start),
    priority: 0,
    ...fields,
    completedAt: block.state === "done" ? stampOfMs(Date.now()) : undefined,
    createdAt: todayStamp() + "T" + new Date().toTimeString().slice(0, 8),
    blockId: block.id,
    blockText: block.text,
    blockChecked: block.state === "done",
    blockState: block.state
  };
}

/**
 * 跑一遍块对账。
 *
 * 顺序：扫块 → 捞「服务端改了、块没动」的块 → 查「映射里有、扫描没有」的块是否还在
 *      → 规划 → 执行（推送 / 回写 / 删除）→ 推进增量水位线。
 * ⚠️ 删除判生死**按 ID 查存在性**，不靠扫描范围 —— 否则「文档被删且当时没打开」会漏删
 *    （反过来，块只是不在范围内就绝不能删）。
 *
 * ── 扫描模式：全量 vs 增量（2026-10-30）──
 *   增量：SQL 只取「最后修改时间晚于水位线」的块（内核 `blocks.updated`）。
 *   ⚠️ 但**光靠增量不够** —— 全量扫描还承担两个「非块侧变化」的职责：
 *     ① 服务端改了、块没动（手机端勾完成 / 改标题）→ 要回写块。增量看不见，
 *        靠「服务端态 vs 缓存的块态」的漂移检测挑出来，按 ID 把块捞回来对账。
 *     ② 块被删了 → 要删 VTODO。增量也看不见（删掉的块根本没有 updated），
 *        靠「按 ID 查存在性」判定 —— 这是索引命中，比全量取 content/markdown 便宜得多。
 */
export async function runBlockSync(deps: BlockSyncDeps): Promise<BlockSyncResult> {
  const res = emptyResult();
  const s = deps.store.settings;
  if (!s.blockSyncEnabled) return res;

  const cal = resolveBlockCalendar(s);
  if (!cal) {
    res.errors.push(t("没有可用的日历（账户未配置或日历全部停用）"));
    return res;
  }

  const scanOpts = {
    scope: s.blockSyncScope || "all",
    notebooks: s.blockSyncNotebooks || [],
    openDocIds: deps.openDocIds?.() || [],
    docIds: deps.docIds || [],
    ignoreScope: deps.ignoreScope === true,
    prefix: s.blockSyncPrefix
  };

  // ── 本轮用全量还是增量 ──
  const singleDoc = scanOpts.docIds.length > 0;
  // 只有「覆盖完整」的范围才敢用/推水位线（成员会变的范围一律全量，见 scopeCoversWorkspace）
  const canUseWatermark = scopeCoversWorkspace(s.blockSyncScope) && !singleDoc;
  const scopeSig = blockScopeSig(s);
  const now = Date.now();
  const lastFull = deps.store.blockScanFullAt || 0;
  const needFull =
    !canUseWatermark || // 范围覆盖不全（open / daily）或限定单文档 → 全量
    !!deps.full || // 手动「扫描全部」/「立即扫描」
    s.blockSyncIncremental === false || // 用户关了增量 → 永远全量
    !deps.store.blockScanWatermark || // 首次（没有水位线）
    deps.store.blockScanScopeSig !== scopeSig || // 范围变了 → 旧水位线不再覆盖新范围
    !lastFull || // 从没全量过
    now - lastFull > BLOCK_FULL_SCAN_INTERVAL_MS; // 24h 校准到期
  // 增量水位：回退 2 秒（updated 只到秒，防同秒改动漏掉）
  const since =
    needFull || singleDoc ? undefined : blockStampOf((deps.store.blockScanWatermark || 0) - BLOCK_SCAN_OVERLAP_MS);
  res.mode = needFull ? "full" : "incremental";

  const scanStart = now;
  const scanned = await scanTaskBlocks(deps.caller, { ...scanOpts, since });
  res.scanned = scanned.blocks.length;
  if (scanned.truncated) {
    res.errors.push(t("扫描结果被内核截断（任务块过多），本轮未推进增量水位线"));
  }

  // ── 服务端漂移：服务端改了、块没动的条目 ──
  // 增量扫描看不见它们（块没动 → updated 没变），得按 ID 把块捞回来对账，
  // 否则「手机上勾完成 → 回写到思源文档」这条链在增量模式下就断了。
  // 同样把「脏的块映射」和「快显记录的最近活跃块」并进来：内核 updated 不前进时
  // 文字变化也看不见，按 ID 回读才能让定时/手动完整同步自愈（2026-12-26 实测）。
  const mapped = deps.store.getAll().filter((it) => it.kind === "todo" && !!it.blockId);
  const driftIds = Array.from(
    new Set([
      ...mapped.filter((it) => blockItemDrift(it, s)).map((it) => it.blockId as string),
      ...mapped.filter((it) => it.dirty && !it.deleted).map((it) => it.blockId as string),
      ...(deps.store.blockLiveRecentIds || [])
    ])
  );
  // ⚠️ 漂移块是**已建立的映射**，按设计「已建立的映射照常双向同步，不受范围限制」。
  //    原先直接把 scanOpts 传进来：单文档扫描时会被 root_id IN (docIds) 收口，范围改严
  //    之后又会多一层 box IN —— 两者都会让「服务端改了 → 回写块」在这些轮次里被漏掉。
  //    这里按 ID 精确取块、范围中性：只认 ID，不认范围/docIds（判生死同理，见 blocksExistById）。
  const driftOpts = { ...scanOpts, scope: "all" as const, notebooks: [], docIds: [], ignoreScope: false };
  const drift = driftIds.length
    ? await scanTaskBlocksByIds(deps.caller, driftIds, driftOpts)
    : { blocks: [] as BlockTask[], truncated: false };
  if (drift.truncated) res.errors.push(t("按 ID 取块的结果被内核截断"));

  // 合并（扫描到的优先）：同一个块既在增量结果又在漂移结果里，只算一次
  const blocks: BlockTask[] = [...scanned.blocks];
  const seen = new Set(blocks.map((b) => b.id));
  for (const b of drift.blocks) {
    if (seen.has(b.id)) continue;
    seen.add(b.id);
    blocks.push(b);
  }

  // 映射里有、本轮没扫到的块：查还在不在（在 → 只是范围外/没改动，跳过；不在 → 删条目）
  const scannedIds = new Set(blocks.map((b) => b.id));
  const missing = Array.from(new Set(mapped.map((it) => it.blockId as string))).filter(
    (id) => !scannedIds.has(id)
  );
  // ⚠️⚠️ 免删白名单必须覆盖**全部** missing 块，不能按文档过滤（2026-10-30 修，用户实测踩中）。
  //
  // 【踩坑经过】用户「刷新」得到 100+ 条 VTODO → 编辑某篇文档删掉几个任务块 → 关闭该文档
  //   → 触发单文档扫描 → 结果**其它文档的 100 多条 VTODO 全被删了**，只剩本文档的 2 条。
  //
  // 【根因】本段原先写成「按 docIds 收口：只查本文档的块，把结果当白名单」。
  //   但白名单 `existing` 的语义是「**这些块还活着，别删**」——
  //   别的文档的块没被扫到，**只是因为本轮范围窄**，不是「块没了」。
  //   把它们排除在白名单外 → planBlockSync 判它们「不在 existing」→ **全部进删除队列**。
  //   我把「收窄删除范围」的意图，实现成了「收窄免删范围」，语义正好反了。
  //
  // 【正解】判生死**只有一个依据：这个块在数据库里还在不在**（按 ID 查存在性）。
  //   这与扫描范围完全无关 —— 范围只决定「哪些块进入本轮对账」，不决定「谁该死」。
  //   · 别的文档的块：存在 → 进白名单 → 不删 ✓
  //   · 本文档里被用户删掉的块：查不到 → 不进白名单 → 删 ✓（这才是真删除）
  //   · 本文档里被 skip 标记排除的块：存在 → 不删 ✓
  //   顺带：单文档扫描时，本文档里「还在但没改动」的块也会被查存在性命中 → 不删 ✓
  let existing = new Set<string>();
  let checked: Set<string> = new Set();
  if (missing.length) {
    const r = await blocksExistById(deps.caller, missing);
    existing = r.found;
    checked = new Set(missing);
    // ⚠️ 查询失败/被截断 → 判生死不可靠 → **本轮一个都不删**（宁可留着旧的，也别删用户的）。
    //    「查失败」若被当成「全都查到了没有」→ 全库映射被判成孤儿 → 一次性删光（与上面同类的灾难）。
    if (r.failed || r.truncated) {
      res.errors.push(t("查块存在性失败/被截断，本轮未删除任何条目（保守）"));
      existing = new Set(missing); // 全部当作「还活着」→ 白名单拉满 → 不删
    }
  }

  const plan = planBlockSync(blocks, deps.store.getAll(), s, {
    conflict: (enabledAccountsConflict(s) as "local" | "server") || "server",
    existing,
    checked
  });

  // ── 改动数量告警（2026-11-01：取代「单向保险」的兜底）──
  //
  // 如实双向同步之后，「服务端取消完成 → 文档取消勾选」这类改动会真的落到文档上。
  // 误改的兜底不再靠拦方向，而是靠**拦数量**：一次改动一大片（几十上百条）几乎必然
  // 是异常（范围配错、缓存被清、服务端重建），交给用户过一眼最稳。
  // 计入口径 = 回写块 + 新建 + 更新 + 删除；「仅补缓存」的推送不算（不改用户可见数据）。
  const threshold = blockChangeAlertThreshold(s);
  if (threshold !== undefined && deps.confirm) {
    const written = plan.writebacks.length;
    const created = plan.creates.length;
    const updated = plan.pushes.filter((p) => !p.cacheOnly).length;
    const deleted = plan.deletions.length;
    // ⚠️ 计**条目数**而不是动作数：同一条待办常常既有「回写块」又有「推送服务端」，
    //    算两次会把 3 条改动说成 6 条，阈值也就失真了。去重后才是用户感知的「改了几条」。
    const touched = new Set<string>();
    for (const w of plan.writebacks) touched.add(w.block.id);
    for (const c of plan.creates) touched.add(c.block.id);
    for (const p of plan.pushes) if (!p.cacheOnly) touched.add(p.block.id);
    for (const it of plan.deletions) touched.add(it.blockId || it.uid);
    const total = touched.size;
    if (total > threshold) {
      const ok = await deps.confirm({ total, written, created, updated, deleted, threshold });
      if (!ok) {
        res.cancelled = true;
        res.message = `${t("已取消本轮任务块同步：改动")} ${total} ${t("条，超过告警值")} ${threshold}${t("（一条都没改）")}`;
        return res; // ⚠️ 连水位线也不推进 —— 本轮等于没跑
      }
    }
  }

  // 1) 回写块（服务端状态变了）：先改块，再改条目 —— 块是用户看得见的那一边
  //
  // ⚠️ 上面已过了「改动数量告警」；这里**如实双向**写入：服务端是什么状态就写什么状态
  //    （曾经的 `canWriteState` 单向保险已于 2026-11-01 移除，见 core/task-state.ts）。
  for (const w of plan.writebacks) {
    const ok = await setBlockState(deps.caller, {
      id: w.block.id,
      state: w.state,
      markdown: w.block.markdown || ""
    });
    if (ok) res.written++;
    else res.errors.push(`${t("回写块失败：")}${w.block.text}`);
  }
  // 2) 新建
  for (const c of plan.creates) {
    try {
      await deps.sync.createItem(blockToItem(c.block, cal, s));
      res.created++;
    } catch (e) {
      res.errors.push(`${t("新建失败「")}${c.block.text}${t("」：")}${(e as Error)?.message || e}`);
    }
  }
  // 3) 推送（文字/完成态/缓存）
  for (const p of plan.pushes) {
    try {
      await deps.sync.updateItem(p.item);
      res.updated++;
    } catch (e) {
      res.errors.push(`${t("更新失败「")}${p.item.summary}${t("」：")}${(e as Error)?.message || e}`);
    }
  }
  // 4) 删除（块没了）
  for (const it of plan.deletions) {
    try {
      await deps.sync.removeItem(it);
      res.deleted++;
    } catch (e) {
      res.errors.push(`${t("删除失败「")}${it.summary}${t("」：")}${(e as Error)?.message || e}`);
    }
  }

  // ── 推进增量水位线 ──
  // 推进到「**本轮开始时刻**」而不是结束时刻：扫描期间发生的改动留给下一轮，
  // 绝不会漏（下一轮的水位线回退 2 秒，又多留一道重叠）。
  // ⚠️ 三种情况**绝不推进**：
  //   ① 范围覆盖不全（open / daily）或单文档扫描（没覆盖全库，推进了会漏掉别的范围的改动）；
  //   ② 结果被内核截断（没扫全，推进了就等于把没扫到的块永久跳过）。
  if (canUseWatermark && !scanned.truncated && !drift.truncated) {
    deps.store.blockScanWatermark = scanStart;
    if (needFull) deps.store.blockScanFullAt = scanStart;
    deps.store.blockScanScopeSig = scopeSig;
    deps.store.markStateDirty();
  }
  return res;
}

/** 实时扫描的防抖窗口（毫秒）：停下输入后约 2 秒即把新块快显到列表 */
export const BLOCK_PREVIEW_DEBOUNCE_MS = 2000;
/** 实时扫描的低频兜底轮询（毫秒）：防 ws-main 事件在个别版本/操作下不派发 */
export const BLOCK_PREVIEW_POLL_MS = 5000;
/** 单轮快显最多落多少条本地改动（首次全量轮也受它保护）；超过就整轮跳过，交给带数量告警的完整对账 */
export const BLOCK_PREVIEW_MAX_CHANGES = 200;
/** 快显「按 ID 回读」保留的近期活跃块上限（防 recent 集合无限膨胀） */
export const BLOCK_LIVE_RECENT_MAX = 200;
/**
 * 单轮快显最多直接标删多少条本地待办；超过就整轮跳过，交给带确认弹窗的完整对账。
 * 与默认「一次同步改动数量告警值」一致：批量删块风险高，宁可慢一轮也不静默误删。
 */
export const BLOCK_PREVIEW_MAX_DELETIONS = 20;

export interface BlockPreviewResult {
  scanned: number;
  created: number;
  updated: number;
  deleted: number;
  errors: string[];
  /** 超出单轮上限或扫描被截断 → 本轮一条都没动 */
  skipped?: boolean;
  message?: string;
}

/**
 * 本地快显链路（issue #2 方案 A，「实时扫描文档任务块」开关）。
 *
 * 与 `runBlockSync` 的分工：
 *   · 本函数只做「块 → 本地列表」：增量扫块 → 建/改本地条目（标 `dirty=true`）→ emit 刷新视图。
 *     **绝不调用 SyncEngine.createItem / updateItem / removeItem，也不跑 syncAll** ——
 *     没有一次 CalDAV 网络请求，所以写下任务块后约 2 秒就能在列表里看到，不用等云端。
 *   · 下一轮定时同步 / 手动同步会先 `pushDirty` 把这些脏条目统一 PUT 上云，再跑完整
 *     `runBlockSync` 对账（含删除判定、服务端漂移回写、数量告警）。
 *
 * 为什么必须有**独立水位线** `blockLiveWatermark`：
 *   若共用主水位线，快显推进后下一轮完整对账会以为这些块「已经看过」，
 *   增量模式下就漏掉它们的校验/删除判定，两条链路的进度互相污染。
 *   分开后快显只推进自己的水位线，主链路照常全量/增量扫并负责把脏条目推上云。
 *
 * 安全边界（宁可少显，不可误伤）：
 *   · 删块 → 待办消失：只按 ID 复核存在性确认块真没了才本地标删（视图立即隐藏、
 *     云端 DELETE 留下一轮 syncAll 的 pushDirty），存在性查询失败/截断或超
 *     `BLOCK_PREVIEW_MAX_DELETIONS` 则整轮跳过；不回写文档块、不处理服务端漂移；
 *   · 扫描被内核截断 → 整轮跳过且不推进水位线；
 *   · 单轮改动超过 `BLOCK_PREVIEW_MAX_CHANGES` → 整轮跳过，交给带确认弹窗的完整对账；
 *   · 范围签名变化 → 快显水位线作废，重新全量扫一遍范围内块（此时大多已映射，只推水位线）。
 */
export async function runBlockPreview(deps: BlockSyncDeps): Promise<BlockPreviewResult> {
  const res: BlockPreviewResult = { scanned: 0, created: 0, updated: 0, deleted: 0, errors: [] };
  const s = deps.store.settings;
  if (!s.blockSyncEnabled || !s.blockSyncLiveScan) return res;

  const cal = resolveBlockCalendar(s);
  if (!cal) {
    res.errors.push(t("没有可用的日历（账户未配置或日历全部停用）"));
    return res;
  }

  const scanOpts = {
    scope: s.blockSyncScope || "all",
    notebooks: s.blockSyncNotebooks || [],
    openDocIds: deps.openDocIds?.() || [],
    docIds: deps.docIds || [],
    ignoreScope: deps.ignoreScope === true,
    prefix: s.blockSyncPrefix
  };
  const scopeSig = blockScopeSig(s);
  if (deps.store.blockLiveScopeSig !== scopeSig) {
    deps.store.blockLiveWatermark = undefined;
    deps.store.blockLiveScopeSig = scopeSig;
  }
  const scanStart = Date.now();
  const since = deps.store.blockLiveWatermark
    ? blockStampOf(deps.store.blockLiveWatermark - BLOCK_SCAN_OVERLAP_MS)
    : undefined;

  const scanned = await scanTaskBlocks(deps.caller, { ...scanOpts, since });
  if (scanned.truncated) {
    res.errors.push(t("扫描结果被内核截断（任务块过多），本轮未推进增量水位线"));
    res.skipped = true;
    return res;
  }

  // ── 按 ID 回读近期活跃块（不依赖 updated）──
  // 思源内核在连续编辑同一块时，blocks.updated 可能停留在创建时刻而不随后续输入前进
  // （2026-12-26 实测：块写成「这是一个测试的文档块3」，updated 仍是 21:00:15）。
  // 若只靠 updated > 水位线，快显条目就永久卡在输入中间态「这是一个测试」。
  // 对「近期触碰过的块」和「尚未上传的脏块映射」按 ID 精确回读当前 content，
  // 就能在下一轮 2~5 秒内自动把文字补齐；已映射块按 ID 对账不受扫描范围限制。
  const dirtyIds = deps.store
    .getAll()
    .filter((it) => it.kind === "todo" && !!it.blockId && it.dirty && !it.deleted)
    .map((it) => it.blockId as string);
  const recheckIds = Array.from(new Set([...(deps.store.blockLiveRecentIds || []), ...dirtyIds]))
    .filter(Boolean)
    .slice(0, BLOCK_LIVE_RECENT_MAX);
  const rechecked = recheckIds.length
    ? await scanTaskBlocksByIds(deps.caller, recheckIds, {
        scope: "all",
        notebooks: [],
        docIds: [],
        ignoreScope: false,
        prefix: s.blockSyncPrefix
      })
    : { blocks: [] as BlockTask[], truncated: false };
  if (rechecked.truncated) {
    res.errors.push(t("按 ID 回读活跃块的结果被内核截断，本轮未推进增量水位线"));
    res.skipped = true;
    return res;
  }
  // 合并：增量扫描与按 ID 回读都是当前块态，后者补上 updated 未前进的块
  const byId = new Map<string, BlockTask>();
  for (const b of rechecked.blocks) if (b.id) byId.set(b.id, b);
  for (const b of scanned.blocks) if (b.id) byId.set(b.id, b);
  const blocks = Array.from(byId.values());
  res.scanned = blocks.length;

  // 块 → 本地条目映射；快显只认块侧状态（服务端态由完整对账负责）
  const byBlock = new Map<string, CalItem>();
  for (const it of deps.store.getAll()) {
    if (it.kind !== "todo" || !it.blockId || it.deleted) continue;
    if (!byBlock.has(it.blockId)) byBlock.set(it.blockId, it);
  }

  type Action = { kind: "create"; block: typeof blocks[number] } | { kind: "update"; item: CalItem; block: typeof blocks[number] };
  const actions: Action[] = [];
  for (const b of blocks) {
    if (!b.id) continue;
    const it = byBlock.get(b.id);
    if (!it) {
      actions.push({ kind: "create", block: b });
      continue;
    }
    const textDiffers = stripPrefix(it.summary || "", s) !== b.text;
    const stateDiffers = b.state !== cachedStateOf(it);
    if (!textDiffers && !stateDiffers) continue;
    const next: CalItem = {
      ...it,
      summary: withPrefix(b.text, s),
      blockText: b.text,
      blockChecked: b.state === "done",
      blockState: b.state,
      ...statusFields(b.state),
      completedAt: b.state === "done" ? it.completedAt || stampOfMs(Date.now()) : undefined,
      dirty: true
    };
    actions.push({ kind: "update", item: next, block: b });
  }

  // ── 删块 → 待办消失（按 ID 复核存在性）──
  // 映射里有、本轮合并扫描没扫到的块，不能直接判死：可能只是不在扫描范围，
  // 或块还在但不再是任务块。必须按 ID 查内核存在性（范围中性，与完整对账同口径），
  // 只有明确查不到才本地标 deleted+dirty：视图立刻隐藏，云端 DELETE 留给下一轮
  // syncAll 的 pushDirty（deleteItem 对 404 容忍，故从未上传过的条目也能安全收尾）。
  const scannedIds = new Set(blocks.map((b) => b.id));
  const missingIds = Array.from(
    new Set(
      deps.store
        .getAll()
        .filter((it) => it.kind === "todo" && !!it.blockId && !it.deleted && !scannedIds.has(it.blockId))
        .map((it) => it.blockId as string)
    )
  );
  const existence = missingIds.length
    ? await blocksExistById(deps.caller, missingIds)
    : { found: new Set<string>(), failed: false, truncated: false };
  const deletions: CalItem[] = [];
  if (existence.failed || existence.truncated) {
    res.errors.push(t("查块存在性失败/被截断，本轮未删除任何条目（保守）"));
    res.skipped = true;
    return res; // 判生死不可靠 → 整轮不动、不推进水位线，下一轮重试
  } else {
    for (const it of deps.store.getAll()) {
      if (it.kind !== "todo" || !it.blockId || it.deleted) continue;
      if (scannedIds.has(it.blockId) || existence.found.has(it.blockId)) continue;
      deletions.push(it);
    }
  }

  if (
    actions.length + deletions.length > BLOCK_PREVIEW_MAX_CHANGES ||
    deletions.length > BLOCK_PREVIEW_MAX_DELETIONS
  ) {
    res.skipped = true;
    res.message = `${actions.length + deletions.length} ${t("条改动超过实时扫描上限，留给下一次完整同步处理")}`;
    return res; // 不推进水位线、一条都不落
  }

  for (const a of actions) {
    if (a.kind === "create") {
      const item = blockToItem(a.block, cal, s);
      item.dirty = true;
      deps.store.putAndEmit(item);
      res.created++;
    } else {
      // 标记 dirty：等下一轮 syncAll 的 pushDirty 统一 PUT，不立刻联网
      deps.store.putAndEmit(a.item);
      res.updated++;
    }
  }
  for (const it of deletions) {
    deps.store.putAndEmit({ ...it, deleted: true, dirty: true });
    res.deleted++;
  }
  // 推进到「本轮开始时刻」，与完整对账同样留 2 秒重叠窗口（顺带排期落盘）
  deps.store.blockLiveWatermark = scanStart;
  deps.store.blockLiveScopeSig = scopeSig;
  // 近期活跃集合只留「本轮增量扫到 / 本轮改过条目 / 条目仍脏未上传」的块，
  // 稳定且已上传的块会自然移出，避免每轮无限回读全库映射。
  const changedIds = new Set(actions.map((a) => a.block.id));
  deps.store.blockLiveRecentIds = Array.from(
    new Set([...scanned.blocks.map((b) => b.id), ...changedIds, ...dirtyIds])
  )
    .filter(Boolean)
    .slice(0, BLOCK_LIVE_RECENT_MAX);
  deps.store.markStateDirty();
  return res;
}

/** 删块事件定点核对一次最多处理的块 ID 数（分批由 blocksExistById 内部按 ID_CHUNK=200 完成） */
export const BLOCK_DELETE_CHECK_MAX_IDS = 200;

/**
 * 从 ws-main 事件中提取「被删除的块 ID」。
 *
 * 本机思源实测（2026-12-26）：ws-main 并不派发 `deleted`/`created`/`updated` 命令，
 * 块级删除走 `cmd: "transactions"`，其 `data` 是操作数组（或 JSON 字符串），
 * 每项形如 `{action: "delete", id: "20261226...-xxxxxxx"}`。
 * 另兼容 `cmd: "deleted"` 的 `data.id` / `data.ids`（旧版或其他端）。
 * ⚠️ `removeDoc` / `removeBox` 带的是文档/笔记本 ID，不是块 ID，不在此提取
 *    —— 交给低频兜底轮询按映射判生死，避免把 rootID 当块 ID 误查。
 */
export function extractDeletedBlockIds(detail: unknown): string[] {
  const d = detail as { cmd?: unknown; data?: unknown } | null | undefined;
  if (!d || typeof d !== "object") return [];
  const out = new Set<string>();
  const add = (v: unknown): void => {
    if (typeof v === "string" && v.trim()) out.add(v.trim());
  };
  const collectOps = (raw: unknown): void => {
    let ops: unknown = raw;
    if (typeof ops === "string") {
      try { ops = JSON.parse(ops); } catch { return; }
    }
    if (!Array.isArray(ops)) {
      if (ops && typeof ops === "object") {
        const o = ops as Record<string, unknown>;
        ops = o.doOperations ?? o.operations ?? [];
      } else return;
    }
    if (!Array.isArray(ops)) return;
    for (const op of ops) {
      if (!op || typeof op !== "object") continue;
      const o = op as Record<string, unknown>;
      // 兼容事务包嵌套：{doOperations: [...]} / {data: [...]}
      if (Array.isArray(o.doOperations)) { collectOps(o.doOperations); continue; }
      if (o.action === "delete" || o.action === "remove") add(o.id);
    }
  };

  if (d.cmd === "transactions") {
    collectOps(d.data);
  } else if (d.cmd === "deleted") {
    const data = d.data;
    if (typeof data === "string") add(data);
    else if (Array.isArray(data)) data.forEach(add);
    else if (data && typeof data === "object") {
      const o = data as Record<string, unknown>;
      add(o.id);
      if (Array.isArray(o.ids)) o.ids.forEach(add);
    }
  }
  return Array.from(out).slice(0, BLOCK_DELETE_CHECK_MAX_IDS);
}

export interface BlockDeleteCheckResult {
  checked: number;
  deleted: number;
}

/**
 * 删块事件定点复核：只对「事件点名的块 ID ∩ 本地已映射 todo」按 ID 查存在性，
 * 确认真的不在了就本地标 `deleted + dirty`（视图即时隐藏、云端 DELETE 留给下一轮 pushDirty），
 * 全程零 CalDAV 请求。查询失败/被截断时一条都不删，交给低频兜底轮询。
 */
export async function runBlockDeleteCheck(
  deps: BlockSyncDeps,
  deletedIds: string[]
): Promise<BlockDeleteCheckResult> {
  const res: BlockDeleteCheckResult = { checked: 0, deleted: 0 };
  const s = deps.store.settings;
  if (!s.blockSyncEnabled || !s.blockSyncLiveScan) return res;
  const idSet = new Set(deletedIds.filter(Boolean));
  if (!idSet.size) return res;

  const candidates = new Map<string, CalItem>();
  for (const it of deps.store.getAll()) {
    if (it.kind !== "todo" || !it.blockId || it.deleted) continue;
    if (idSet.has(it.blockId) && !candidates.has(it.blockId)) candidates.set(it.blockId, it);
  }
  const ids = Array.from(candidates.keys()).slice(0, BLOCK_DELETE_CHECK_MAX_IDS);
  if (!ids.length) return res;
  res.checked = ids.length;

  const existence = await blocksExistById(deps.caller, ids);
  if (existence.failed || existence.truncated) return res;
  for (const id of ids) {
    if (existence.found.has(id)) continue;
    const it = candidates.get(id);
    if (it) {
      deps.store.putAndEmit({ ...it, deleted: true, dirty: true });
      res.deleted++;
    }
  }
  return res;
}

/** 冲突策略取第一个启用账户的口径（与同步提示文案同一判据） */
function enabledAccountsConflict(s: CalSettings): string {  const acc = (s.accounts || []).find((a) => a.enabled);
  return acc?.conflict || "server";
}

/**
 * 改动数量告警值。
 *
 * `undefined` = 不告警（设置里留空，或填了负数/非数字）。
 * `0` = 只要有 1 条改动就问（想要「每次都确认」就填 0）。
 */
export function blockChangeAlertThreshold(s: CalSettings): number | undefined {
  const raw = s.blockSyncChangeAlert;
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.floor(raw);
}

/** 单笔转换：块菜单「同步此任务到 CalDAV」 */
export async function convertBlock(deps: BlockSyncDeps, block: BlockTask): Promise<boolean> {
  const s = deps.store.settings;
  const cal = resolveBlockCalendar(s);
  if (!cal) throw new Error(t("没有可用的日历（账户未配置或日历全部停用）"));
  await deps.sync.createItem(blockToItem(block, cal, s));
  return true;
}

/**
 * 取消同步：删 VTODO + 打忽略标记。
 *
 * ⚠️ 必须打标记：只删 VTODO 而不标记，下一轮扫描会把它当成陌生块**再建一个**
 * （雄哥 2026-10-28 追问的正是这个洞）。标记存在块上（`custom-caldav-skip`）
 * 而不是配置里 —— 配置清空/插件重装后标记还在，不会被扫回来。
 */
export async function unsyncBlock(deps: BlockSyncDeps, item: CalItem): Promise<void> {
  if (item.blockId) await setBlockSkip(deps.caller, item.blockId, true);
  await deps.sync.removeItem(item);
}

/** 重新同步（块菜单第三态）：清标记 → 立刻建回来 */
export async function resyncBlock(deps: BlockSyncDeps, block: BlockTask): Promise<void> {
  await setBlockSkip(deps.caller, block.id, false);
  await convertBlock(deps, block);
}

/**
 * 一键清理：删掉**全部**块来源 VTODO（块本身不动 —— 那是用户自己的文字）。
 * 给「开过之后后悔了、碍眼」准备的出口；清理完若开关还开着、范围还覆盖着，
 * 下一轮又会重新建回来，所以调用方应当提示（或让用户顺手关掉开关）。
 */
export async function clearBlockSync(deps: BlockSyncDeps): Promise<BlockSyncResult> {
  const res = emptyResult();
  const items = deps.store.getAll().filter((it) => it.kind === "todo" && !!it.blockId);
  for (const it of items) {
    try {
      await deps.sync.removeItem(it);
      res.deleted++;
    } catch (e) {
      res.errors.push(`${t("删除失败「")}${it.summary}${t("」：")}${(e as Error)?.message || e}`);
    }
  }
  return res;
}
