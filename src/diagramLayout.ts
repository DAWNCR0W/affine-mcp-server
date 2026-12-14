export type DiagramLayoutDirection = "LR" | "RL" | "TB" | "BT";

export interface DiagramLayoutBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DiagramLayoutNode {
  id: string;
  width?: number;
  height?: number;
  x?: number;
  y?: number;
  locked?: boolean;
}

export interface DiagramLayoutEdge {
  source: string;
  target: string;
}

export interface DiagramLayoutOptions {
  direction?: DiagramLayoutDirection;
  rankGap?: number;
  nodeGap?: number;
  origin?: { x: number; y: number };
  obstacles?: readonly DiagramLayoutBounds[];
}

export const DIAGRAM_LAYOUT_LIMITS = {
  nodes: 300,
  edges: 1_200,
  obstacles: 3_000,
} as const;

export const MAX_DIAGRAM_COORDINATE = 10_000_000;
const MAX_SPAN = 10_000_000;
const MAX_GAP = 10_000;

export interface PositionedDiagramNode extends DiagramLayoutBounds {
  id: string;
}

interface NormalizedNode {
  id: string;
  width: number;
  height: number;
  fixed?: DiagramLayoutBounds;
}

interface Axis {
  start: number;
  size: number;
}
type AxisName = "x" | "y";

function coordinate(value: number, label: string): number {
  if (!Number.isFinite(value) || Math.abs(value) > MAX_DIAGRAM_COORDINATE) {
    throw new RangeError(`${label} must be finite and within ±${MAX_DIAGRAM_COORDINATE}`);
  }
  return value;
}

function dimension(value: number, label: string): number {
  if (!Number.isFinite(value) || value <= 0 || value > MAX_SPAN) {
    throw new RangeError(`${label} must be positive and at most ${MAX_SPAN}`);
  }
  return value;
}

/** Clip an obstacle to the area a generated node can touch, including its overhang. */
export function clipLayoutObstacle(
  { x, y, width, height }: DiagramLayoutBounds,
  overhang: Pick<DiagramLayoutBounds, "width" | "height"> = { width: 0, height: 0 },
): DiagramLayoutBounds | null {
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) {
    throw new RangeError("Diagram obstacles must have finite coordinates and positive finite dimensions");
  }
  const left = Math.max(x, -MAX_DIAGRAM_COORDINATE);
  const top = Math.max(y, -MAX_DIAGRAM_COORDINATE);
  const right = Math.min(x + width, MAX_DIAGRAM_COORDINATE + overhang.width);
  const bottom = Math.min(y + height, MAX_DIAGRAM_COORDINATE + overhang.height);
  return right > left && bottom > top ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

function gap(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || value > MAX_GAP) {
    throw new RangeError(`${label} must be between 0 and ${MAX_GAP}`);
  }
  return value;
}

function normalizeNode(node: DiagramLayoutNode): NormalizedNode {
  if (typeof node.id !== "string" || node.id.length === 0) {
    throw new Error("Diagram layout node ID must be a nonempty string");
  }
  const width = dimension(node.width ?? 180, `Width of ${node.id}`);
  const height = dimension(node.height ?? 80, `Height of ${node.id}`);
  const fixed = node.locked ?? (node.x !== undefined || node.y !== undefined);
  if (!fixed) return { id: node.id, width, height };

  if (node.x === undefined || node.y === undefined) {
    throw new Error(`Fixed diagram node ${node.id} requires both x and y`);
  }
  return {
    id: node.id,
    width,
    height,
    fixed: {
      x: coordinate(node.x, `X of ${node.id}`),
      y: coordinate(node.y, `Y of ${node.id}`),
      width,
      height,
    },
  };
}

function getAdjacency(nodes: readonly NormalizedNode[], edges: readonly DiagramLayoutEdge[]): number[][] {
  const index = new Map(nodes.map((node, position) => [node.id, position]));
  if (index.size !== nodes.length) throw new Error("Diagram layout node IDs must be unique");
  const adjacency = nodes.map((): number[] => []);
  for (const { source, target } of edges) {
    const from = index.get(source);
    const to = index.get(target);
    if (from === undefined || to === undefined) {
      throw new Error(`Unknown diagram edge endpoint: ${source} → ${target}`);
    }
    adjacency[from].push(to);
  }
  return adjacency;
}

// Tarjan's algorithm collapses cycles into one rank. Recursion is bounded by the node limit.
function getComponents(adjacency: readonly number[][]): { componentOf: number[]; count: number } {
  const visited = adjacency.map(() => -1);
  const low = adjacency.map(() => -1);
  const componentOf = adjacency.map(() => -1);
  const onStack = adjacency.map(() => false);
  const stack: number[] = [];
  let nextIndex = 0;
  let count = 0;

  function visit(node: number): void {
    visited[node] = low[node] = nextIndex++;
    stack.push(node);
    onStack[node] = true;
    for (const next of adjacency[node]) {
      if (visited[next] === -1) {
        visit(next);
        low[node] = Math.min(low[node], low[next]);
      } else if (onStack[next]) {
        low[node] = Math.min(low[node], visited[next]);
      }
    }
    if (low[node] !== visited[node]) return;

    let member: number;
    do {
      member = stack.pop()!;
      onStack[member] = false;
      componentOf[member] = count;
    } while (member !== node);
    count++;
  }

  for (let node = 0; node < adjacency.length; node++) {
    if (visited[node] === -1) visit(node);
  }
  return { componentOf, count };
}

function getRanks(adjacency: readonly number[][]): number[] {
  const { componentOf, count } = getComponents(adjacency);
  const outgoing = Array.from({ length: count }, () => new Set<number>());
  const indegree = Array<number>(count).fill(0);
  for (const [node, neighbors] of adjacency.entries()) {
    const source = componentOf[node];
    for (const neighbor of neighbors) {
      const target = componentOf[neighbor];
      if (source === target || outgoing[source].has(target)) continue;
      outgoing[source].add(target);
      indegree[target]++;
    }
  }

  const rank = Array<number>(count).fill(0);
  const queue = indegree.flatMap((degree, component) => degree === 0 ? [component] : []);
  for (let index = 0; index < queue.length; index++) {
    const source = queue[index];
    for (const target of outgoing[source]) {
      rank[target] = Math.max(rank[target], rank[source] + 1);
      indegree[target]--;
      if (indegree[target] === 0) queue.push(target);
    }
  }
  return componentOf.map((component) => rank[component]);
}

function getAxis(bounds: DiagramLayoutBounds, axis: AxisName): Axis {
  return { start: bounds[axis], size: axis === "x" ? bounds.width : bounds.height };
}

function firstAvailableSlot(
  occupied: readonly DiagramLayoutBounds[],
  rankAxis: AxisName,
  crossAxis: AxisName,
  rank: Axis,
  cross: Axis,
  nodeGap: number,
): number {
  const intervals: Axis[] = [];
  for (const bounds of occupied) {
    const obstacleRank = getAxis(bounds, rankAxis);
    if (rank.start < obstacleRank.start + obstacleRank.size && obstacleRank.start < rank.start + rank.size) {
      intervals.push(getAxis(bounds, crossAxis));
    }
  }
  intervals.sort((left, right) => left.start - right.start);

  let position = cross.start;
  for (const interval of intervals) {
    if (position + cross.size + nodeGap <= interval.start) break;
    position = Math.max(position, interval.start + interval.size + nodeGap);
  }
  return position;
}

/**
 * Lay out rank columns or rows and preserve fixed nodes. Explicit coordinates
 * are fixed by default. Use locked: false to reflow a node with old coordinates.
 * The returned nodes follow input order.
 */
export function layoutDiagram(
  nodes: readonly DiagramLayoutNode[],
  edges: readonly DiagramLayoutEdge[],
  options: DiagramLayoutOptions = {},
): PositionedDiagramNode[] {
  const obstacles = options.obstacles ?? [];
  if (nodes.length > DIAGRAM_LAYOUT_LIMITS.nodes ||
      edges.length > DIAGRAM_LAYOUT_LIMITS.edges) {
    throw new RangeError("Diagram layout exceeds the node, edge, or obstacle limit");
  }

  const direction = options.direction ?? "TB";
  if (direction !== "LR" && direction !== "RL" && direction !== "TB" && direction !== "BT") {
    throw new Error(`Unsupported diagram layout direction: ${direction}`);
  }
  const rankAxis: AxisName = direction === "LR" || direction === "RL" ? "x" : "y";
  const crossAxis: AxisName = rankAxis === "x" ? "y" : "x";
  const rankDimension = rankAxis === "x" ? "width" : "height";
  const crossDimension = rankAxis === "x" ? "height" : "width";
  const rankGap = gap(options.rankGap ?? 88, "Diagram rank gap");
  const nodeGap = gap(options.nodeGap ?? 32, "Diagram node gap");
  const origin = {
    x: coordinate(options.origin?.x ?? 0, "Diagram origin x"),
    y: coordinate(options.origin?.y ?? 0, "Diagram origin y"),
  };

  const normalized = nodes.map(normalizeNode);
  const ranks = getRanks(getAdjacency(normalized, edges));
  const groups: NormalizedNode[][] = [];
  const output = new Map<string, PositionedDiagramNode>();
  const overhang = {
    width: Math.max(0, ...normalized.map(node => node.width)),
    height: Math.max(0, ...normalized.map(node => node.height)),
  };
  const occupied: DiagramLayoutBounds[] = [];
  for (const bounds of obstacles) {
    const clipped = clipLayoutObstacle(bounds, overhang);
    if (!clipped) continue;
    if (occupied.length >= DIAGRAM_LAYOUT_LIMITS.obstacles) {
      throw new RangeError("Diagram layout exceeds the obstacle limit");
    }
    occupied.push(clipped);
  }
  for (const [index, node] of normalized.entries()) {
    const rank = ranks[index];
    (groups[rank] ??= []).push(node);
    if (node.fixed) {
      output.set(node.id, { id: node.id, ...node.fixed });
      occupied.push(node.fixed);
    }
  }

  if (direction === "RL" || direction === "BT") groups.reverse();
  let rankStart = origin[rankAxis];
  for (const group of groups) {
    group.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    for (const node of group) {
      if (node.fixed) continue;
      const rank = { start: rankStart, size: node[rankDimension] };
      const cross = { start: origin[crossAxis], size: node[crossDimension] };
      const crossStart = firstAvailableSlot(occupied, rankAxis, crossAxis, rank, cross, nodeGap);
      const position = {
        id: node.id,
        x: coordinate(rankAxis === "x" ? rankStart : crossStart, `Layout x of ${node.id}`),
        y: coordinate(rankAxis === "y" ? rankStart : crossStart, `Layout y of ${node.id}`),
        width: node.width,
        height: node.height,
      };
      output.set(node.id, position);
      occupied.push(position);
    }
    rankStart += Math.max(...group.map((node) => node[rankDimension])) + rankGap;
  }

  return normalized.map((node) => output.get(node.id)!);
}
