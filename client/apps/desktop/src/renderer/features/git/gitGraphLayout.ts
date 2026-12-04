import type { ReviewGitGraphCommit } from '@/lib/gitReview.types';

export const GIT_GRAPH_ROW_HEIGHT = 42;
export const GIT_GRAPH_LANE_GAP = 18;
export const GIT_GRAPH_LANE_PADDING = 16;
export const GIT_GRAPH_TOP_PADDING = 20;
export const GIT_GRAPH_BOTTOM_PADDING = 18;
export const GIT_GRAPH_NODE_RADIUS = 4;
export const GIT_GRAPH_SELECTED_NODE_RADIUS = 4.25;
export const GIT_GRAPH_SELECTED_RING_RADIUS = 5.5;
/** 虚拟化窗口在可见区间外额外多挂的行数(上下各一份)。 */
export const GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS = 6;
export const GIT_GRAPH_LANE_COLORS = [
  'var(--git-descendant)',
  'var(--git-renamed)',
  'var(--git-added)',
  'var(--git-modified)',
] as const;

export interface GitGraphParentEdge {
  hash: string;
  fromLane: number;
  toLane: number;
  /**
   * 该 parent 所在的行号(布局期由 rowIndex 一次算好,渲染零查找)。
   * -1 表示 parent 不在已加载的窗口内(悬空边,渲染时跳过)。
   */
  parentIndex: number;
}

export interface GitGraphLayoutRow {
  commit: ReviewGitGraphCommit;
  lane: number;
  parents: GitGraphParentEdge[];
}

export interface GitGraphLayout {
  rows: GitGraphLayoutRow[];
  /** hash → 行号 的一次性索引;O(1) 查行,替代渲染期 findIndex。 */
  rowIndex: Map<string, number>;
  /** 反向边:childRows[i] = 把行 i 当作 parent 的所有子行号。 */
  childRows: number[][];
  laneCount: number;
  width: number;
  height: number;
}

/** 最小堆:空闲 lane 池,pop 取最小下标,等价旧实现 findIndex 找到的第一个空位。 */
class LaneFreeHeap {
  private heap: number[] = [];

  get size(): number {
    return this.heap.length;
  }

  push(value: number): void {
    const heap = this.heap;
    heap.push(value);
    let child = heap.length - 1;
    while (child > 0) {
      const parent = (child - 1) >> 1;
      if (heap[parent]! <= heap[child]!) break;
      [heap[parent], heap[child]] = [heap[child]!, heap[parent]!];
      child = parent;
    }
  }

  pop(): number | undefined {
    const heap = this.heap;
    if (heap.length === 0) return undefined;
    const top = heap[0]!;
    const last = heap.pop()!;
    if (heap.length > 0) {
      heap[0] = last;
      let parent = 0;
      for (;;) {
        const left = parent * 2 + 1;
        const right = left + 1;
        let smallest = parent;
        if (left < heap.length && heap[left]! < heap[smallest]!) smallest = left;
        if (right < heap.length && heap[right]! < heap[smallest]!) smallest = right;
        if (smallest === parent) break;
        [heap[parent], heap[smallest]] = [heap[smallest]!, heap[parent]!];
        parent = smallest;
      }
    }
    return top;
  }
}

export function layoutGitGraph(commits: ReviewGitGraphCommit[]): GitGraphLayout {
  const reserved: Array<string | null> = [];
  const freeLanes = new LaneFreeHeap();
  // hash → 停泊的 lane。与旧实现的 reserved.findIndex(item === hash) 等价:
  // key 生命周期 = 该 hash 在 reserved 里停泊的周期(从占用到被再次置 null),
  // 之后若再被引用(非拓扑序或重复 hash 行)按旧语义重新分配。
  // 注意 lane 本身释放(置 null)时也要删 key,否则同一 hash 二次入场会被
  // 误判为「已在别的 lane 停泊」——旧实现此时是分配新 lane 的。
  const laneByHash = new Map<string, number>();
  const rows: GitGraphLayoutRow[] = [];

  const release = (lane: number): void => {
    if (reserved[lane] == null) return;
    const parked = reserved[lane]!;
    reserved[lane] = null;
    laneByHash.delete(parked);
    freeLanes.push(lane);
  };

  const occupy = (hash: string, preferred: number | null): number => {
    const existing = laneByHash.get(hash);
    if (existing !== undefined) return existing;
    let lane: number;
    if (preferred !== null && reserved[preferred] == null) {
      lane = preferred;
    } else {
      // 懒删除:弹出的下标若已被复用则丢弃,继续找当前最小的空闲 lane
      for (;;) {
        const candidate = freeLanes.pop();
        if (candidate === undefined) {
          lane = reserved.length;
          break;
        }
        if (reserved[candidate] == null) {
          lane = candidate;
          break;
        }
      }
    }
    reserved[lane] = hash;
    laneByHash.set(hash, lane);
    return lane;
  };

  for (const commit of commits) {
    const lane = occupy(commit.hash, null);
    release(lane);
    const parents: GitGraphParentEdge[] = commit.parents.map((hash, index) => {
      const toLane = occupy(hash, index === 0 ? lane : null);
      return { hash, fromLane: lane, toLane, parentIndex: -1 };
    });
    rows.push({ commit, lane, parents });
  }

  // 第二趟:行号索引 + 边描述,合计 O(n+e),与 lane 分配解耦
  const rowIndex = new Map<string, number>();
  for (let index = 0; index < rows.length; index += 1) {
    const hash = rows[index]!.commit.hash;
    if (!rowIndex.has(hash)) rowIndex.set(hash, index);
  }
  const childRows: number[][] = Array.from({ length: rows.length }, () => []);
  for (let index = 0; index < rows.length; index += 1) {
    for (const edge of rows[index]!.parents) {
      const parentIndex = rowIndex.get(edge.hash);
      if (parentIndex === undefined) continue; // 悬空 parent,保持 -1
      edge.parentIndex = parentIndex;
      childRows[parentIndex]!.push(index);
    }
  }

  let maxLane = 1;
  for (const row of rows) {
    if (row.lane + 1 > maxLane) maxLane = row.lane + 1;
  }
  const laneCount = Math.max(1, reserved.length, maxLane);
  return {
    rows,
    rowIndex,
    childRows,
    laneCount,
    width: GIT_GRAPH_LANE_PADDING * 2 + Math.max(0, laneCount - 1) * GIT_GRAPH_LANE_GAP,
    height: GIT_GRAPH_TOP_PADDING + commits.length * GIT_GRAPH_ROW_HEIGHT + GIT_GRAPH_BOTTOM_PADDING,
  };
}

/**
 * 可见行窗口:[scrollTop, scrollTop+viewportHeight] 覆盖的行号,上下各扩
 * GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS 行,收拢到 [0, rowCount-1]。
 * 空列表返回 { start: 0, end: -1 }(空窗口)。
 */
export function gitGraphVisibleRange(
  scrollTop: number,
  viewportHeight: number,
  rowCount: number,
): { start: number; end: number } {
  if (rowCount <= 0) return { start: 0, end: -1 };
  const top = Math.max(0, scrollTop);
  const first = Math.floor(top / GIT_GRAPH_ROW_HEIGHT);
  const visibleCount = viewportHeight > 0 ? Math.ceil(viewportHeight / GIT_GRAPH_ROW_HEIGHT) : 0;
  const start = Math.max(0, first - GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS);
  const end = Math.min(rowCount - 1, first + Math.max(0, visibleCount - 1) + GIT_GRAPH_VIRTUAL_OVERSCAN_ROWS);
  return { start, end };
}

export function gitGraphLaneX(lane: number): number {
  return GIT_GRAPH_LANE_PADDING + lane * GIT_GRAPH_LANE_GAP;
}

export function gitGraphRowY(index: number): number {
  return GIT_GRAPH_TOP_PADDING + index * GIT_GRAPH_ROW_HEIGHT;
}

export function gitGraphLaneColor(lane: number): string {
  return GIT_GRAPH_LANE_COLORS[lane % GIT_GRAPH_LANE_COLORS.length];
}

export function gitGraphEdgePath(x1: number, y1: number, x2: number, y2: number): string {
  if (x1 === x2) return `M ${x1} ${y1} L ${x2} ${y2}`;
  const dy = Math.abs(y2 - y1);
  const offset = Math.max(14, dy * 0.38);
  if (x2 >= x1) {
    return `M ${x1} ${y1} C ${x1} ${y1 + offset}, ${x2} ${y1 + offset}, ${x2} ${y2}`;
  }
  return `M ${x1} ${y1} C ${x1} ${y2 - offset}, ${x2} ${y2 - offset}, ${x2} ${y2}`;
}
