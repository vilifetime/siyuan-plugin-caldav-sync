/**
 * 周 / 日视图时间块的横向分栏（同一时刻的多个块并排显示，不再互相盖住）
 *
 * 2026-11-16 雄哥反馈：两条待办 DUE 都是 08:00，周视图里只看到一条。
 * 根因是 .cal-wk-block 固定 left:3px / right:5px（占满整列），垂直只有 top/height，
 * 显示区间相同的块必然完全重叠，后渲染的把先渲染的盖住。
 *
 * 这里只做「排布计算」，不碰 DOM / 不依赖 UI，便于精确单测与两端同构移植。
 */

/** 输入：只需要时间区间与是否待办（待办没有真实时段） */
export interface WeekLayoutInput {
  /** 显示起点（分钟，0~1440） */
  startMin: number;
  /** 原始结束点（分钟）；待办通常等于 startMin */
  endMin: number;
  /** 待办按 1 小时保底显示，事件按 15 分钟保底 */
  isTodo: boolean;
}

export interface WeekLayoutSlot {
  /** 显示区间起点（分钟） */
  visStart: number;
  /** 显示区间终点（分钟），已含保底并被 1440 收口 */
  visEnd: number;
  /** 所在栏序号，从 0 起 */
  lane: number;
  /** 所属重叠簇的总栏数；1 表示无需分栏 */
  lanes: number;
}

const DAY_MIN = 1440;
/** 必须与 view-week.ts 的 floorMin 一致：待办 60 分钟、事件 15 分钟 */
const TODO_FLOOR_MIN = 60;
const EVENT_FLOOR_MIN = 15;

/**
 * 给同一天的时间块分配列。
 *
 * 三条规则：
 * ① **用显示区间判重叠**，不是原始 endMin。待办没有时段（occ == end == DUE），
 *    靠 floorMin 才撑成 1 小时；若按原始 15 分钟算，08:00 与 08:20 两个待办会被判成
 *    不重叠，而画面上却是 08:00-09:00 与 08:20-09:20 实打实叠着 —— 这正是要防的假绿。
 * ② **按连通重叠簇分组**：A 08:00-09:00、B 08:30-09:30、C 09:15-10:00 是同一簇，
 *    但与该簇无关的 14:00 块不能被牵连压窄；簇内 A 与 C 可共用一栏。
 * ③ **严格相邻不算重叠**（visStart >= 前一簇末端即可开新簇），否则首尾相接的日程
 *    也会被无谓地压成半宽。
 *
 * 返回数组与输入**同序同长**，只附加 lane/lanes，方便渲染层按原顺序取用
 * （保持原有 DOM 顺序 = 不改变 z-index 与点击命中）。
 */
export function layoutWeekBlocks(input: WeekLayoutInput[]): WeekLayoutSlot[] {
  const slots: WeekLayoutSlot[] = input.map((b) => {
    const floor = b.isTodo ? TODO_FLOOR_MIN : EVENT_FLOOR_MIN;
    const span = Math.max(b.endMin - b.startMin, floor);
    return {
      visStart: b.startMin,
      visEnd: Math.min(b.startMin + span, DAY_MIN),
      lane: 0,
      lanes: 1
    };
  });

  // 稳定排序：起点升序 → 终点降序（长块优先占栏）→ 原序兜底
  const order = slots
    .map((s, i) => ({ s, i }))
    .sort((a, b) => a.s.visStart - b.s.visStart || b.s.visEnd - a.s.visEnd || a.i - b.i)
    .map((x) => x.s);

  // 切分连通簇
  const clusters: WeekLayoutSlot[][] = [];
  let cluster: WeekLayoutSlot[] = [];
  let clusterEnd = 0;
  for (const s of order) {
    if (cluster.length && s.visStart >= clusterEnd) {
      clusters.push(cluster);
      cluster = [];
    }
    cluster.push(s);
    clusterEnd = Math.max(clusterEnd, s.visEnd);
  }
  if (cluster.length) clusters.push(cluster);

  // 每簇内贪心分栏：找第一条「末端 <= 本块起点」的栏复用，否则新开一栏
  for (const cl of clusters) {
    const laneEnd: number[] = [];
    for (const s of cl) {
      let lane = laneEnd.findIndex((end) => end <= s.visStart);
      if (lane < 0) {
        lane = laneEnd.length;
        laneEnd.push(s.visEnd);
      } else {
        laneEnd[lane] = s.visEnd;
      }
      s.lane = lane;
    }
    for (const s of cl) s.lanes = laneEnd.length;
  }

  return slots;
}
