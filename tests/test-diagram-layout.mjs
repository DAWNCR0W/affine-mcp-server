import assert from "node:assert/strict";
import { test } from "node:test";
import { DIAGRAM_LAYOUT_LIMITS, layoutDiagram } from "../dist/diagramLayout.js";

const node = (id, properties = {}) => ({ id, ...properties });
const edge = (source, target) => ({ source, target });
const byId = (nodes) => Object.fromEntries(nodes.map((position) => [position.id, position]));

function overlaps(a, b) {
  return a.x < b.x + b.width && b.x < a.x + a.width &&
    a.y < b.y + b.height && b.y < a.y + a.height;
}

function assertNoOverlaps(bounds) {
  for (const [index, first] of bounds.entries()) {
    for (const second of bounds.slice(index + 1)) {
      assert.ok(!overlaps(first, second), `${first.id} overlaps ${second.id}`);
    }
  }
}

test("packs variable-size nodes according to direction, rank gap and cross-axis gap", () => {
  const nodes = [
    node("D", { width: 32, height: 44 }),
    node("C", { width: 64, height: 56 }),
    node("B", { width: 48, height: 72 }),
    node("A", { width: 80, height: 36 }),
  ];
  const edges = [edge("A", "B"), edge("A", "C"), edge("B", "D"), edge("C", "D")];
  const origin = { x: -65, y: 120 };
  const options = { origin, rankGap: 19, nodeGap: 11 };

  for (const direction of ["LR", "RL", "TB", "BT"]) {
    const result = layoutDiagram(nodes, edges, { ...options, direction });
    const { A, B, C, D } = byId(result);
    const horizontal = ["LR", "RL"].includes(direction);
    const rank = horizontal ? "x" : "y";
    const cross = horizontal ? "y" : "x";
    const size = horizontal ? "width" : "height";
    const crossSize = horizontal ? "height" : "width";
    const reversed = ["RL", "BT"].includes(direction);
    const [start, end] = reversed ? [D, A] : [A, D];
    assert.equal(start[rank], origin[rank]);
    assert.equal(B[rank], start[rank] + start[size] + options.rankGap);
    assert.equal(C[rank], B[rank]);
    assert.equal(end[rank], B[rank] + Math.max(B[size], C[size]) + options.rankGap);
    assert.equal(C[cross], B[cross] + B[crossSize] + options.nodeGap);
    assert.deepEqual(result.map(({ id }) => id), ["D", "C", "B", "A"]);
    assertNoOverlaps(result);
  }
});

test("handles cycles, disconnected nodes, self-loops and repeated edges deterministically", () => {
  const nodes = ["late", "island", "right", "left", "root", "leaf"].map((id) => Object.freeze(node(id)));
  const edges = [
    edge("right", "left"), edge("left", "right"), edge("right", "late"),
    edge("root", "left"), edge("root", "right"), edge("right", "right"),
    edge("late", "leaf"), edge("late", "leaf"),
  ].map(Object.freeze);
  const diagram = byId(layoutDiagram(Object.freeze(nodes), Object.freeze(edges), { direction: "LR" }));
  assert.equal(diagram.root.x, diagram.island.x);
  assert.equal(diagram.left.x, diagram.right.x);
  assert.ok(diagram.root.x < diagram.left.x);
  assert.ok(diagram.right.x < diagram.late.x);
  assert.ok(diagram.late.x < diagram.leaf.x);
  assert.deepEqual(diagram, byId(layoutDiagram([...nodes].reverse(), [...edges].reverse(), { direction: "LR" })));
  assertNoOverlaps(Object.values(diagram));
});

test("leaves supplied positions untouched and packs around existing canvas obstacles", () => {
  const obstacles = Object.freeze([
    Object.freeze({ id: "low obstacle", x: 0, y: 86, width: 35, height: 14 }),
    Object.freeze({ id: "top obstacle", x: 0, y: 0, width: 20, height: 20 }),
    Object.freeze({ id: "outside lane", x: 200, y: 0, width: 400, height: 250 }),
  ]);
  const nodes = [
    node("manual", { x: 0, y: 25, width: 25, height: 15 }),
    node("locked", { x: 0, y: 51, width: 40, height: 30, locked: true }),
    node("b", { x: 500, y: 200, width: 15, height: 25, locked: false }),
    node("a", { width: 10, height: 5 }),
  ].map(Object.freeze);
  const positions = layoutDiagram(Object.freeze(nodes), [], { direction: "LR", obstacles, nodeGap: 2 });
  const { a, b, manual, locked } = byId(positions);
  assert.deepEqual(manual, { id: "manual", x: 0, y: 25, width: 25, height: 15 });
  assert.deepEqual(locked, { id: "locked", x: 0, y: 51, width: 40, height: 30 });
  assert.deepEqual(a, { id: "a", x: 0, y: 42, width: 10, height: 5 });
  assert.deepEqual(b, { id: "b", x: 0, y: 102, width: 15, height: 25 });
  assertNoOverlaps([...positions, ...obstacles]);
});

test("skips far obstacles and keeps the intersecting portion of boundary obstacles", () => {
  const bounds = { x: -10_000_012, y: 0, width: 20, height: 30 };
  const options = { direction: "LR", origin: { x: -10_000_000, y: 0 }, nodeGap: 20 };
  const obstacles = [
    bounds,
    { x: 10_001_000, y: 0, width: 30, height: 30 },
    { x: -10_001_000, y: 0, width: 30, height: 30 },
  ];
  const [result] = layoutDiagram([node("a", { width: 30, height: 20 })], [], { ...options, obstacles });
  assert.equal(result.y, 50);
  assert.ok(!overlaps(result, bounds));
  assert.equal(layoutDiagram([node("a")], [], {
    obstacles: Array(DIAGRAM_LAYOUT_LIMITS.obstacles + 1).fill({ x: 10_001_000, y: 0, width: 1, height: 1 }),
  }).length, 1);
});

test("validates bounds and references and admits exact zero-gap contact", () => {
  assert.deepEqual(layoutDiagram([], []), []);
  const touching = layoutDiagram([node("a"), node("b")], [], { nodeGap: 0 });
  assert.equal(touching[1].x, touching[0].x + touching[0].width);
  assert.throws(() => layoutDiagram([node("a"), node("a")], []), /unique/);
  assert.throws(() => layoutDiagram([node("a")], [edge("a", "missing")]), /Unknown diagram edge endpoint/);
  assert.throws(() => layoutDiagram([node("a", { x: 0 })], []), /requires both x and y/);
  assert.throws(() => layoutDiagram([node("a", { locked: true })], []), /requires both x and y/);
  assert.throws(() => layoutDiagram([node("a", { height: 0 })], []), RangeError);
  assert.throws(() => layoutDiagram([node("a", { x: Infinity, y: 0 })], []), RangeError);
  assert.throws(() => layoutDiagram([node("a")], [], { rankGap: -1 }), RangeError);
  assert.throws(() => layoutDiagram([], [], { obstacles: [{ x: 0, y: 0, width: -1, height: 5 }] }), RangeError);
  assert.throws(() => layoutDiagram([node("a"), node("b")], [edge("a", "b")], {
    direction: "LR",
    origin: { x: 10_000_000, y: 0 },
  }), RangeError);
});

test("lays out and limits a large graph", () => {
  const nodes = Array.from({ length: DIAGRAM_LAYOUT_LIMITS.nodes }, (_, index) => node(String(index)));
  const edges = nodes.slice(1).map(({ id }, index) => edge(nodes[index].id, id));
  assert.equal(layoutDiagram(nodes, edges).length, DIAGRAM_LAYOUT_LIMITS.nodes);
  assert.throws(() => layoutDiagram([...nodes, node("over limit")], edges), RangeError);
  assert.throws(() => layoutDiagram(nodes, Array(DIAGRAM_LAYOUT_LIMITS.edges + 1).fill(edges[0])), RangeError);
  assert.throws(() => layoutDiagram(nodes, edges, {
    obstacles: Array(DIAGRAM_LAYOUT_LIMITS.obstacles + 1).fill({ x: 0, y: 0, width: 1, height: 1 }),
  }), RangeError);
});
