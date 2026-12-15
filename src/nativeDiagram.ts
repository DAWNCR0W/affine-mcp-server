import * as Y from "yjs";
import {
  clipLayoutObstacle, layoutDiagram, DIAGRAM_LAYOUT_LIMITS, MAX_DIAGRAM_COORDINATE,
  type DiagramLayoutBounds, type DiagramLayoutDirection, type DiagramLayoutEdge,
} from "./diagramLayout.js";
import { encloseBounds, parseXywhString, formatXywhString } from "./edgeless/layout.js";
import type { MermaidDiagram, MermaidNode } from "./mermaid.js";
import type { BatchItem } from "./tools/surfaceBatch.js";
import { graphemes } from "./util/unicode.js";
import { ToolFailure } from "./util/mcp.js";

type Values = Y.Map<unknown>;
type Point = { x: number; y: number };
type Size = { width: number; height: number };
export type DiagramNode = DiagramLayoutBounds & {
  id: string;
  elementId?: string;
  label?: string;
  shape?: MermaidNode["shape"];
  fixed: boolean;
};
export type DiagramEdge = { source: string; target: string; elementId?: string; label?: string; directed: boolean };
export type DiagramPlan = { direction: DiagramLayoutDirection; nodes: DiagramNode[]; edges: DiagramEdge[]; warnings: string[] };
export type DiagramBatchItem = BatchItem & { type: "shape" | "connector" };

type ConnectorEnd = { id?: string; position?: [number, number] };
type ExistingConnector = {
  id: string;
  value: Values;
  source: ConnectorEnd;
  target: ConnectorEnd;
  fixed: boolean;
};

const wide = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u;
const invisible = /^[\p{Mark}\p{Cf}]+$/u;

function textWidths(label: string, fontSize: number): number[] {
  return label.split("\n").map(line => {
    let width = 0;
    for (const { segment } of graphemes.segment(line)) {
      if (invisible.test(segment)) continue;
      width += wide.test(segment) ? fontSize * 1.1 : fontSize * 0.75;
    }
    return width;
  });
}

function labelSize(label: string, fontSize: number, widthLimit: number, padding: Point): Size {
  const widths = textWidths(label, fontSize);
  const width = Math.ceil(Math.min(widthLimit, Math.max(16, ...widths) + padding.x * 2));
  const wrapWidth = Math.max(1, width - padding.x * 2);
  const rows = widths.reduce((sum, lineWidth) => sum + Math.max(1, Math.ceil(lineWidth / wrapWidth)), 0);
  return { width, height: Math.ceil(rows * fontSize * 1.35 + padding.y * 2) };
}

function nodeSize({ label, shape }: MermaidNode): Size {
  const size = labelSize(label, 20, 400, { x: 24, y: 15 });
  const shapePadding = shape === "diamond" ? 1.7 : shape === "ellipse" ? 1.2 : 1;
  return { width: Math.max(136, Math.ceil(size.width * shapePadding)), height: Math.max(68, Math.ceil(size.height * shapePadding)) };
}

function labelOf(value: Values): string {
  const label = value.get("text");
  return label instanceof Y.Text ? label.toString() : typeof label === "string" ? label : "";
}

function positiveBounds(raw: unknown): DiagramLayoutBounds | null {
  const bounds = parseXywhString(raw);
  return bounds && bounds.width > 0 && bounds.height > 0 ? bounds : null;
}

function rotatedBounds(bounds: DiagramLayoutBounds, rotate: unknown): DiagramLayoutBounds {
  if (typeof rotate !== "number" || !Number.isFinite(rotate) || rotate % 360 === 0) return bounds;
  const angle = (rotate % 360) * Math.PI / 180;
  const width = Math.abs(Math.cos(angle)) * bounds.width + Math.abs(Math.sin(angle)) * bounds.height;
  const height = Math.abs(Math.sin(angle)) * bounds.width + Math.abs(Math.cos(angle)) * bounds.height;
  return { x: bounds.x + (bounds.width - width) / 2, y: bounds.y + (bounds.height - height) / 2, width, height };
}

function edgelessBounds(block: Values, id: string, canvasChildIds: Set<string>): DiagramLayoutBounds | null {
  switch (block.get("sys:flavour")) {
    case "affine:image":
    case "affine:attachment":
      if (!canvasChildIds.has(id)) return null;
      break;
    case "affine:note":
      if (block.get("prop:displayMode") === "doc") return null;
      break;
    case "affine:frame":
    case "affine:edgeless-text":
      break;
    default:
      return null;
  }
  const bounds = positiveBounds(block.get("prop:xywh"));
  return bounds && rotatedBounds(bounds, block.get("prop:rotate"));
}

function surfaceChildren(blocks: Values): Set<string> {
  for (const block of blocks.values()) {
    if (!(block instanceof Y.Map) || block.get("sys:flavour") !== "affine:surface") continue;
    const raw = block.get("sys:children");
    const children = raw instanceof Y.Array ? raw.toArray() : raw;
    return new Set(Array.isArray(children) ? children.flat().filter(id => typeof id === "string") : []);
  }
  return new Set();
}

function canvasObstacles(
  values: Values | undefined, blocks: Values, excluded: ReadonlySet<string>, includeConnectorLabels = false,
): DiagramLayoutBounds[] {
  const result: DiagramLayoutBounds[] = [];
  const add = (bounds: DiagramLayoutBounds | null) => {
    if (bounds) result.push(bounds);
  };
  for (const [id, value] of values?.entries() ?? []) {
    if (!(value instanceof Y.Map) || excluded.has(id)) continue;
    if (value.get("type") === "connector") {
      if (includeConnectorLabels && value.get("labelDisplay") !== false) {
        const labelBounds = xywhArray(value.get("labelXYWH"));
        if (labelBounds) {
          const [x, y, width, height] = labelBounds;
          add({ x, y, width, height });
        }
      }
      continue;
    }
    const bounds = positiveBounds(value.get("xywh"));
    if (bounds) add(rotatedBounds(bounds, value.get("rotate")));
  }
  const children = surfaceChildren(blocks);
  for (const [id, block] of blocks) {
    if (block instanceof Y.Map) add(edgelessBounds(block, id, children));
  }
  return result;
}

export function planMermaidDiagram(diagram: MermaidDiagram, blocks: Values, values: Values | undefined, origin?: Point): DiagramPlan {
  // Match the surface tools' existing newline convention before measuring or
  // displaying a preview. The normalization is idempotent in the native writer.
  const normalize = (label: string) => label.replace(/\\n/g, "\n");
  const diagramNodes = diagram.nodes.map(node => ({ ...node, label: normalize(node.label) }));
  const edges = diagram.edges.map(edge => edge.label === undefined ? edge : { ...edge, label: normalize(edge.label) });
  const obstacles = canvasObstacles(values, blocks, new Set());
  const displayArea = obstacles.flatMap(bounds => {
    const clipped = clipLayoutObstacle(bounds);
    return clipped ? [clipped] : [];
  });
  const bottom = displayArea.reduce((max, bounds) => Math.max(max, bounds.y + bounds.height), -Infinity);
  const layoutOrigin = origin ?? (bottom + 100 < MAX_DIAGRAM_COORDINATE && displayArea.length ? {
    x: displayArea.reduce((min, bounds) => Math.min(min, bounds.x), Infinity),
    y: bottom + 100,
  } : undefined);
  const horizontal = diagram.direction === "LR" || diagram.direction === "RL";
  const rankDimension = horizontal ? "width" : "height";
  const maxEdgeSize = Math.max(0, ...edges.map(({ label }) =>
    label ? labelSize(label, 16, 280, { x: 4, y: 2 })[rankDimension] : 0));
  const positions = layoutDiagram(diagramNodes.map(node => ({ id: node.id, ...nodeSize(node) })), edges, {
    direction: diagram.direction, origin: layoutOrigin, obstacles,
    rankGap: Math.max(112, maxEdgeSize + 32),
  });
  const nodes = positions.map((position, index) => ({
    ...position, label: diagramNodes[index].label, shape: diagramNodes[index].shape, fixed: false,
  }));
  return { direction: diagram.direction, nodes, edges, warnings: [] };
}

export function mermaidBatch(plan: DiagramPlan): DiagramBatchItem[] {
  const shapeType = { rectangle: "rect", rounded: "rect", diamond: "diamond", ellipse: "ellipse" };
  const nodes: DiagramBatchItem[] = plan.nodes.map(({ id, x, y, width, height, label, shape }) => ({
    type: "shape", key: id, text: label,
    x, y, width, height, shapeType: shapeType[shape ?? "rectangle"], ...(shape === "rounded" ? { radius: 0.2 } : {}),
  }));
  return [...nodes, ...plan.edges.map((edge): DiagramBatchItem => ({
    type: "connector",
    sourceId: edge.source,
    targetId: edge.target,
    rearEndpointStyle: edge.directed ? "Arrow" : "None",
    label: edge.label,
    ...(edge.source === edge.target ? { sourcePosition: [1, 0.5], targetPosition: [0.5, 0] } : {}),
  }))];
}

function endpoint(value: unknown): ConnectorEnd {
  const read = (key: string) => value instanceof Y.Map ? value.get(key) :
    value && typeof value === "object" && Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
  const id = read("id");
  const rawPosition = read("position");
  const position = rawPosition instanceof Y.Array ? rawPosition.toArray() : rawPosition;
  return {
    ...(typeof id === "string" && id ? { id } : {}),
    ...(Array.isArray(position) && position.length === 2 && position.every(Number.isFinite) ?
      { position: [position[0], position[1]] as [number, number] } : {}),
  };
}

function ownedByContainer(values: Values | undefined, blocks: Values): Set<string> {
  const result = new Set<string>();
  const add = (members: unknown) => {
    if (members instanceof Y.Map) for (const id of members.keys()) result.add(id);
    else if (members && typeof members === "object" && !Array.isArray(members)) {
      for (const id of Object.keys(members)) result.add(id);
    }
  };
  for (const value of values?.values() ?? []) {
    if (value instanceof Y.Map && ["group", "mindmap"].includes(String(value.get("type")))) add(value.get("children"));
  }
  for (const block of blocks.values()) {
    if (block instanceof Y.Map && block.get("sys:flavour") === "affine:frame") add(block.get("prop:childElementIds"));
  }
  return result;
}

function connectorLabelBounds(
  label: string, fontSize: number, maxWidth: number, point: Point,
): [number, number, number, number] {
  const { width, height } = labelSize(label, fontSize, maxWidth, { x: 4, y: 2 });
  return [Math.round(point.x - width / 2), Math.round(point.y - height / 2), width, height];
}

function xywhArray(value: unknown): [number, number, number, number] | null {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite) &&
    value[2] > 0 && value[3] > 0 ? [value[0], value[1], value[2], value[3]] : null;
}

function connectorAnchor(end: ConnectorEnd, nodeBounds: DiagramLayoutBounds | null): Point | null {
  if (!end.id) return end.position ? { x: end.position[0], y: end.position[1] } : null;
  if (!nodeBounds) return null;
  const [x, y] = end.position ?? [0.5, 0.5];
  const anchor = { x: nodeBounds.x + x * nodeBounds.width, y: nodeBounds.y + y * nodeBounds.height };
  return Number.isFinite(anchor.x) && Number.isFinite(anchor.y) ? anchor : null;
}

/** Groups and mindmaps use their children's geometry rather than a stored box. */
function canvasEndpointBounds(values: Values | undefined, blocks: Values, id: string): DiagramLayoutBounds | null {
  const pending = [id];
  const visited = new Set<string>();
  const members: Parameters<typeof encloseBounds>[0] = [];
  while (pending.length) {
    const childId = pending.pop()!;
    if (visited.has(childId)) continue;
    visited.add(childId);
    const element = values?.get(childId);
    const block = blocks.get(childId);
    const bound = element instanceof Y.Map ? positiveBounds(element.get("xywh"))
      : block instanceof Y.Map ? positiveBounds(block.get("prop:xywh")) : null;
    if (bound) {
      if (childId === id) return bound;
      const rotated = rotatedBounds(bound, element instanceof Y.Map ? element.get("rotate")
        : block instanceof Y.Map ? block.get("prop:rotate") : undefined);
      members.push({ x: rotated.x, y: rotated.y, w: rotated.width, h: rotated.height });
      continue;
    }
    if (!(element instanceof Y.Map) || (element.get("type") !== "group" && element.get("type") !== "mindmap")) continue;
    const children = element.get("children");
    if (children instanceof Y.Map) for (const memberId of children.keys()) pending.push(memberId);
  }
  const bound = encloseBounds(members, { padding: 0, titleBand: 0 });
  return bound ? { x: bound.x, y: bound.y, width: bound.w, height: bound.h } : null;
}

export type CanvasPatch = {
  id: string;
  fields: { xywh: string } | { labelXYWH: [number, number, number, number] };
};

export function planCanvasLayout(
  values: Values | undefined, blocks: Values,
  options: { elementIds?: string[]; fixedElementIds?: string[]; direction?: DiagramLayoutDirection; origin?: Point },
): DiagramPlan & { patches: CanvasPatch[] } {
  const direction = options.direction ?? "LR";
  const owned = ownedByContainer(values, blocks);
  const connectors: ExistingConnector[] = [];
  const attached = new Set<string>();
  const attachedToFixedEdge = new Set<string>();
  for (const [id, value] of values?.entries() ?? []) {
    if (!(value instanceof Y.Map) || value.get("type") !== "connector") continue;
    const source = endpoint(value.get("source"));
    const target = endpoint(value.get("target"));
    const fixed = value.get("lockedBySelf") === true || owned.has(id);
    if (source.id) attached.add(source.id);
    if (target.id) attached.add(target.id);
    if (fixed) {
      if (source.id) attachedToFixedEdge.add(source.id);
      if (target.id) attachedToFixedEdge.add(target.id);
    }
    connectors.push({ id, value, source, target, fixed });
  }

  const isNode = (value: unknown): value is Values =>
    value instanceof Y.Map && (value.get("type") === "shape" || value.get("type") === "text");
  const ids = options.elementIds ?? [...attached].filter(id => isNode(values?.get(id))).sort();
  if (ids.length > DIAGRAM_LAYOUT_LIMITS.nodes) {
    throw new ToolFailure("Select a smaller diagram with elementIds before laying it out.", "canvas_layout_limit");
  }
  if (new Set(ids).size !== ids.length || new Set(options.fixedElementIds).size !== (options.fixedElementIds?.length ?? 0)) {
    throw new ToolFailure("Canvas element ID lists cannot contain duplicates.", "invalid_arguments");
  }
  const selected = new Set(ids);
  const manual = new Set(options.fixedElementIds);
  for (const id of manual) {
    if (!selected.has(id)) throw new ToolFailure("fixedElementIds must reference selected diagram nodes.", "invalid_arguments");
  }
  const currentNodes = new Map<string, DiagramNode>();
  const rotations = new Map<string, unknown>();
  for (const id of ids) {
    const value = values?.get(id);
    if (!isNode(value)) throw new ToolFailure(`Canvas element '${id}' is not a surface shape or text element.`, "invalid_arguments");
    const bounds = positiveBounds(value.get("xywh"));
    if (!bounds) throw new ToolFailure(`Canvas element '${id}' has invalid bounds.`, "invalid_arguments");
    rotations.set(id, value.get("rotate"));
    currentNodes.set(id, {
      id, elementId: id, label: labelOf(value), ...bounds,
      fixed: manual.has(id) || value.get("lockedBySelf") === true || owned.has(id) || attachedToFixedEdge.has(id),
    });
  }

  const edges: DiagramEdge[] = [];
  const rankEdges: DiagramLayoutEdge[] = [];
  const isArrow = (style: unknown) => style === "Arrow" || style === "Triangle";
  for (const { id, value, source, target } of connectors) {
    if (!source.id || !target.id || !selected.has(source.id) || !selected.has(target.id)) continue;
    const label = labelOf(value);
    const front = value.get("frontEndpointStyle") ?? "None";
    const rear = value.get("rearEndpointStyle") ?? "Arrow";
    const ends = { source: source.id, target: target.id };
    edges.push({ ...ends, elementId: id, ...(label ? { label } : {}), directed: front !== "None" || rear !== "None" });
    // A front-only arrow points toward the native source. Reverse the
    // ranking edge without changing the stored endpoint IDs or anchor positions.
    rankEdges.push(isArrow(front) && !isArrow(rear) ? { source: target.id, target: source.id } : ends);
  }
  const warnings = ids.length ? [] : ["No connected surface shapes or text elements were selected."];
  if (!ids.length) return { direction, nodes: [], edges, warnings, patches: [] };

  const prior = [...currentNodes.values()];
  const origin = options.origin ?? { x: Math.min(...prior.map(node => node.x)), y: Math.min(...prior.map(node => node.y)) };
  const positions = layoutDiagram(prior.map(node => ({
    id: node.id, ...rotatedBounds(node, rotations.get(node.id)), locked: node.fixed,
  })), rankEdges, {
    direction, origin, obstacles: canvasObstacles(values, blocks, selected),
  });
  const patches: CanvasPatch[] = [];
  const nodes = positions.map(({ id, x, y, width, height }) => {
    const node = currentNodes.get(id)!;
    if (node.fixed) return node;
    const nx = x + (width - node.width) / 2;
    const ny = y + (height - node.height) / 2;
    if (nx !== node.x || ny !== node.y) {
      patches.push({ id, fields: { xywh: formatXywhString(nx, ny, node.width, node.height) } });
    }
    return { ...node, x: nx, y: ny };
  });

  const updated = new Map(nodes.map(node => [node.id, node]));
  const moved = new Set(patches.map(patch => patch.id));
  const otherBounds = new Map<string, DiagramLayoutBounds | null>();
  const lookup = (id: string | undefined, after: boolean) => {
    if (!id) return null;
    const node = (after ? updated : currentNodes).get(id);
    if (node) return node;
    if (!otherBounds.has(id)) otherBounds.set(id, canvasEndpointBounds(values, blocks, id));
    return otherBounds.get(id)!;
  };
  for (const { id, value, source, target, fixed } of connectors) {
    if (fixed || (!moved.has(source.id ?? "") && !moved.has(target.id ?? ""))) continue;
    const label = labelOf(value);
    if (!label) continue;
    const beforeSource = connectorAnchor(source, lookup(source.id, false));
    const beforeTarget = connectorAnchor(target, lookup(target.id, false));
    const afterSource = connectorAnchor(source, lookup(source.id, true));
    const afterTarget = connectorAnchor(target, lookup(target.id, true));
    if (!beforeSource || !beforeTarget || !afterSource || !afterTarget) continue;
    const labelOffset = value.get("labelOffset");
    const rawDistance = labelOffset instanceof Y.Map ? labelOffset.get("distance")
      : (labelOffset as { distance?: unknown } | null)?.distance;
    const t = typeof rawDistance === "number" && Number.isFinite(rawDistance) ? Math.max(0, Math.min(1, rawDistance)) : 0.5;
    const center = { x: (1 - t) * afterSource.x + t * afterTarget.x, y: (1 - t) * afterSource.y + t * afterTarget.y };
    const priorLabel = xywhArray(value.get("labelXYWH"));
    if (priorLabel) {
      priorLabel[0] += center.x - ((1 - t) * beforeSource.x + t * beforeTarget.x);
      priorLabel[1] += center.y - ((1 - t) * beforeSource.y + t * beforeTarget.y);
    }
    const labelXYWH = priorLabel ?? connectorLabelBounds(label, 16, 280, center);
    if (labelXYWH.every(Number.isFinite)) patches.push({ id, fields: { labelXYWH } });
  }
  return { direction, nodes, edges, warnings, patches };
}

type LabelBounds = [number, number, number, number];
type NewConnectorLabel = { elementId: string; source: DiagramNode; target: DiagramNode; label: string };

function shiftLabelPastObstacles(
  bounds: LabelBounds, obstacles: readonly DiagramLayoutBounds[], axis: "x" | "y", reverse = false,
): LabelBounds | null {
  const [x, y, w, h] = bounds;
  const horizontal = axis === "x";
  const alignStart = horizontal ? y : x;
  if (Math.abs(alignStart) > MAX_DIAGRAM_COORDINATE) return null;
  const alignEnd = alignStart + (horizontal ? h : w);
  const shiftSize = horizontal ? w : h;
  const positionIndex = horizontal ? 0 : 1;
  const intervals = obstacles.flatMap(obstacle => {
    const fixedStart = horizontal ? obstacle.y : obstacle.x;
    const fixedSize = horizontal ? obstacle.height : obstacle.width;
    if (alignStart >= fixedStart + fixedSize || alignEnd <= fixedStart) return [];
    const start = obstacle[axis];
    const end = start + (horizontal ? obstacle.width : obstacle.height);
    return [reverse ? { start: -end, end: -start } : { start, end }];
  }).sort((left, right) => left.start - right.start);

  // Reflect intervals for a leftward/upward search, so the same sweep
  // finds the first slot that fits in all four directions.
  const offset = reverse ? -shiftSize : 0;
  let position = Math.max(reverse ? -bounds[positionIndex] + offset : bounds[positionIndex], -MAX_DIAGRAM_COORDINATE + offset);
  for (const { start, end } of intervals) {
    if (position + shiftSize <= start) break;
    if (position < end) position = Math.ceil(end) + 8;
  }
  if (!Number.isFinite(position) || position > MAX_DIAGRAM_COORDINATE + offset) return null;
  const placed: LabelBounds = [...bounds];
  placed[positionIndex] = reverse ? -position + offset : position;
  return placed;
}

function nearestExteriorLabel(
  bounds: LabelBounds, obstacles: readonly DiagramLayoutBounds[],
): LabelBounds | null {
  const distance = (candidate: LabelBounds) =>
    Math.abs(candidate[0] - bounds[0]) + Math.abs(candidate[1] - bounds[1]);
  const candidates = [
    shiftLabelPastObstacles(bounds, obstacles, "x"),
    shiftLabelPastObstacles(bounds, obstacles, "y"),
    shiftLabelPastObstacles(bounds, obstacles, "x", true),
    shiftLabelPastObstacles(bounds, obstacles, "y", true),
  ].filter(candidate => candidate !== null);
  return candidates.sort((a, b) => distance(a) - distance(b))[0] ?? null;
}

/** Place editable connector labels before sending the document update. */
export function sizeNewConnectorLabels(
  values: Values, blocks: Values, labels: readonly NewConnectorLabel[],
): void {
  const isSelfLoop = ({ source, target }: NewConnectorLabel) => source.id === target.id;
  const hasLoops = labels.some(isSelfLoop);
  const obstacles = hasLoops ? canvasObstacles(values, blocks, new Set(labels.map(label => label.elementId)), true) : [];
  // Reserve ordinary labels first, then reserve each exterior loop label as it is placed.
  const ordered = hasLoops ? [...labels.filter(label => !isSelfLoop(label)), ...labels.filter(isSelfLoop)] : labels;
  for (const { elementId, source, target, label } of ordered) {
    const element = values.get(elementId);
    if (!(element instanceof Y.Map)) throw new Error("Could not size a native connector label.");
    const start = connectorAnchor(endpoint(element.get("source")), source);
    const end = connectorAnchor(endpoint(element.get("target")), target);
    if (!start || !end) continue;
    let bounds = connectorLabelBounds(label, 16, 280, {
      x: (start.x + end.x) / 2, y: (start.y + end.y) / 2,
    });
    if (source.id === target.id) {
      // Imported self-loops use the right and top ports. Prefer that
      // corner and fall back to the opposite corner if the first is boxed in.
      bounds[0] = Math.ceil(source.x + source.width + 8);
      bounds[1] = Math.floor(source.y - bounds[3] - 8);
      const best = nearestExteriorLabel(bounds, obstacles) ?? nearestExteriorLabel([
        Math.floor(source.x - bounds[2] - 8), Math.ceil(source.y + source.height + 8), bounds[2], bounds[3],
      ], obstacles);
      if (!best) throw new RangeError("No free canvas space for the self-loop label. Choose a different origin.");
      bounds = best;
    }
    if (hasLoops) {
      const [x, y, width, height] = bounds;
      obstacles.push({ x, y, width, height });
    }
    element.set("labelXYWH", bounds);
  }
}
