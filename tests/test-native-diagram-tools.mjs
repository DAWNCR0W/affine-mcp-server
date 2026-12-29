import "./require-destructive-test-safety.mjs";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { createResponseFixture } from "./support/response-fixture.mjs";

const fixture = await createResponseFixture();
const idOf = (plan, id) => plan.nodes.find(node => node.id === id).elementId;
const box = ({ x, y, width, height }) => [x, y, width, height];
const write = async (name, inputs, preview) => {
  const result = await fixture.raw(name, { ...inputs, mode: "apply", expectedRevision: preview.revision });
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent));
  return result.structuredContent;
};
const source = String.raw`flowchart LR
  A["작업 계획"] -->|"검토\n결과"| B{"승인\n확인"}
  B --- C("발행")
  C -->|"재검토"| C
`;
const origin = { x: 2000, y: 2000 };
try {
  const input = { source, origin };
  const labels = ["👩🏽‍💻", "📚", "é", "e\u0301"].map(cluster => cluster.repeat(9));
  const sizes = await fixture.call("mermaid_to_canvas", {
    source: "flowchart LR\n" + labels.map((label, index) => 'n' + index + '["' + label + '"]').join(" --> "),
    origin,
  });
  assert.deepEqual(sizes.nodes.map(node => node.label), labels);
  for (const i of [0, 2]) {
    assert.equal(sizes.nodes[i].width, sizes.nodes[i + 1].width);
    assert.equal(sizes.nodes[i].height, sizes.nodes[i + 1].height);
  }
  const beforeRevision = (await fixture.call("get_doc_revision")).revision;
  const mindmap = await fixture.call("mermaid_to_canvas", {
    source: 'mindmap\n  Root\n    Child %% note\n    "Keep %% literal"',
    origin,
  });
  assert.deepEqual(mindmap.nodes.map(node => node.label), ["Root", "Child", "Keep %% literal"]);
  const directive = await fixture.raw("mermaid_to_canvas", {
    source: "mindmap\n  Root\n    Child %%{init: {}}%%",
    mode: "apply",
    expectedRevision: beforeRevision,
  });
  assert.equal(directive.structuredContent.code, "UNSUPPORTED_SYNTAX");
  assert.equal(directive.structuredContent.details.line, 3);
  assert.equal(fixture.pushes, 0);

  const preview = await fixture.call("mermaid_to_canvas", input);
  assert.equal(preview.mode, "preview");
  assert.equal(preview.revision, beforeRevision);
  assert.equal(preview.nodes.length, 3);
  assert.equal(preview.edges.length, 3);
  assert.equal(preview.edges[0].label, "검토\n결과");
  assert.equal(preview.nodes.find(node => node.id === "B").label, "승인\n확인");
  assert(preview.nodes.every(node => node.elementId === undefined && node.width > 0 && node.height > 0));
  assert.equal(fixture.pushes, 0);
  const missingRevision = await fixture.raw("mermaid_to_canvas", { ...input, mode: "apply" });
  assert.equal(missingRevision.structuredContent.code, "invalid_arguments");
  assert.equal(fixture.pushes, 0);
  const badSource = await fixture.raw("mermaid_to_canvas", { source: "sequenceDiagram\nAlice->>Bob: hello" });
  assert.equal(badSource.structuredContent.code, "UNSUPPORTED_DIAGRAM");
  assert.equal(fixture.pushes, 0);

  // Change page content after preview, then verify the cached preview is rejected.
  await fixture.call("append_block", { type: "paragraph", text: "External change" });
  const beforeStale = fixture.pushes;
  const stale = await fixture.raw("mermaid_to_canvas", { ...input, mode: "apply", expectedRevision: preview.revision });
  assert.equal(stale.structuredContent.code, "STALE_DOCUMENT_REVISION");
  assert.equal(fixture.pushes, beforeStale);

  const current = await fixture.call("mermaid_to_canvas", input);
  const created = await write("mermaid_to_canvas", input, current);
  assert.equal(created.mode, "apply");
  assert.notEqual(created.revision, current.revision);
  assert.equal(created.revision, (await fixture.call("get_doc_revision")).revision);
  assert.deepEqual(created.nodes.map(box), current.nodes.map(box));
  assert.deepEqual(created.nodes.map(node => node.label), current.nodes.map(node => node.label));
  assert.deepEqual(created.edges.map(edge => edge.label), current.edges.map(edge => edge.label));
  assert(created.nodes.every(node => typeof node.elementId === "string"));
  const a = idOf(created, "A");
  const b = idOf(created, "B");
  const c = idOf(created, "C");

  const blockMap = fixture.docs.get(created.docId).getMap("blocks");
  const values = [...blockMap.values()].find(block => block.get("sys:flavour") === "affine:surface")
    .get("prop:elements").get("value");
  const A = values.get(a);
  const B = values.get(b);
  const C = values.get(c);
  const [ab, bc, cc] = created.edges.map(edge => values.get(edge.elementId));
  assert(A.get("text") instanceof Y.Text);
  assert.equal(A.get("text").toString(), "작업 계획");
  assert.equal(B.get("shapeType"), "diamond");
  assert.equal(B.get("text").toString(), "승인\n확인");
  assert.equal(C.get("radius"), 0.2);
  assert.equal(ab.get("text").toString(), "검토\n결과");
  assert.equal(ab.get("source").id, a);
  assert.equal(ab.get("target").id, b);
  assert.equal(bc.get("rearEndpointStyle"), "None");
  assert.equal(cc.get("source").id, c);
  assert.equal(cc.get("target").id, c);
  assert.notDeepEqual(cc.get("source").position, cc.get("target").position);
  const [cx, cy, cw] = JSON.parse(C.get("xywh"));
  const [loopLabelX, loopLabelY, , loopLabelHeight] = cc.get("labelXYWH");
  assert(loopLabelX > cx + cw && loopLabelY + loopLabelHeight < cy);
  const label = ab.get("labelXYWH");
  const connectorPorts = [ab.get("source"), ab.get("target")];
  C.set("lockedBySelf", true);
  const aBefore = A.get("xywh");
  const bBefore = B.get("xywh");
  const cBefore = C.get("xywh");

  const options = {
    elementIds: [a, b, c], fixedElementIds: [a], direction: "TB",
    origin: { x: 3000, y: 3500 },
  };
  const far = await fixture.call("add_surface_element", { type: "shape", x: 10_000_001, y: 10_000_001 });
  const farBefore = values.get(far.elementId).get("xywh");
  const beforeLayout = fixture.pushes;
  const layout = await fixture.call("auto_layout_canvas", options);
  assert.equal(layout.mode, "preview");
  assert.equal(fixture.pushes, beforeLayout);
  assert.equal(B.get("xywh"), bBefore);
  assert.deepEqual(layout.nodes.filter(node => node.fixed).map(node => node.id), [a, c]);
  assert.deepEqual(new Set(layout.edges.map(edge => edge.elementId)), new Set(created.edges.map(edge => edge.elementId)));
  const applied = await write("auto_layout_canvas", options, layout);
  assert.deepEqual(applied.nodes, layout.nodes);
  assert.equal(A.get("xywh"), aBefore);
  assert.notEqual(B.get("xywh"), bBefore);
  assert.equal(C.get("xywh"), cBefore);
  assert.deepEqual([ab.get("source"), ab.get("target")], connectorPorts);
  assert.notDeepEqual(ab.get("labelXYWH"), label);
  assert.equal(ab.get("text").toString(), "검토\n결과");

  assert.equal(values.get(far.elementId).get("xywh"), farBefore);
  ab.set("frontEndpointStyle", "Arrow");
  ab.set("rearEndpointStyle", "None");
  const reversed = await fixture.call("auto_layout_canvas", { elementIds: [a, b], direction: "LR", origin });
  assert(reversed.nodes.find(node => node.id === b).x < reversed.nodes.find(node => node.id === a).x);
  assert.deepEqual(reversed.edges.map(({ source, target, directed }) => ({ source, target, directed })), [
    { source: a, target: b, directed: true },
  ]);
  assert.deepEqual([ab.get("source"), ab.get("target")], connectorPorts);

  // A member of a native group stays put even when explicitly selected.
  await fixture.call("add_surface_element", { type: "group", children: [b] });
  const grouped = await fixture.call("auto_layout_canvas", options);
  assert(grouped.nodes.every(node => node.fixed));
  const unchangedPushes = fixture.pushes;
  const noChange = await write("auto_layout_canvas", options, grouped);
  assert.equal(noChange.revision, grouped.revision);
  assert.equal(fixture.pushes, unchangedPushes);

  await assert.rejects(() => fixture.raw("auto_layout_canvas", { elementIds: [a, a] }), /duplicates/);
  await assert.rejects(() => fixture.raw("auto_layout_canvas", { elementIds: [created.edges[0].elementId] }), /not a surface shape or text/);
  assert.equal(fixture.pushes, unchangedPushes);

  // A group without a stored xywh still supplies an endpoint. Preserve the
  // label offset from the new midpoint using native Y.Map/Y.Array fields.
  const member = await fixture.call("add_surface_element", { type: "shape", x: 4100, y: 4000 });
  const anchorGroup = await fixture.call("add_surface_element", { type: "group", children: [member.elementId] });
  const outside = await fixture.call("add_surface_element", { type: "shape", x: 4500, y: 4000 });
  const groupWire = await fixture.call("add_surface_element", {
    type: "connector", sourceId: outside.elementId, targetId: anchorGroup.elementId, label: "Group link",
  });
  const groupWireValue = values.get(groupWire.elementId);
  groupWireValue.set("source", new Y.Map([["id", outside.elementId], ["position", Y.Array.from([1, 0.5])]]));
  groupWireValue.set("labelOffset", new Y.Map([["distance", 0.25]]));
  groupWireValue.set("labelXYWH", [4300, 4100, 120, 30]);
  const groupMove = { elementIds: [outside.elementId], origin: { x: 4900, y: 4400 } };
  const groupMovePreview = await fixture.call("auto_layout_canvas", groupMove);
  await write("auto_layout_canvas", groupMove, groupMovePreview);
  assert.deepEqual(groupWireValue.get("labelXYWH"), [4600, 4400, 120, 30]);

  const beforeLargePreview = fixture.pushes;
  const largeLabel = "승인 확인 ".repeat(45).trim();
  const clipped = await fixture.call("mermaid_to_canvas", {
    source: `flowchart TB\n Long{"${largeLabel}"}\n Short{"Yes"}`,
  });
  assert(clipped.nodes[0].height > clipped.nodes[1].height * 2);
  assert.equal(clipped.mode, "preview");
  assert.equal(fixture.pushes, beforeLargePreview);

  const nearby = await fixture.call("mermaid_to_canvas", {
    source: "flowchart LR\nNew[Another diagram]",
    origin,
  });
  const [another] = nearby.nodes;
  const [ax, ay, aw, ah] = JSON.parse(A.get("xywh"));
  assert(another.x >= ax + aw || another.y >= ay + ah ||
    another.x + another.width <= ax || another.y + another.height <= ay);

  fixture.accepted = false;
  const refused = await fixture.raw("mermaid_to_canvas", {
    source: "flowchart LR\nNew[Another diagram]",
    origin, mode: "apply", expectedRevision: nearby.revision,
  });
  assert.equal(refused.isError, true);
  assert.equal(refused.structuredContent.retryable, false);
  assert.equal(refused.structuredContent.details.elementIds.length, 1);
  assert(!values.has(refused.structuredContent.details.elementIds[0]));
  assert.equal((await fixture.call("get_doc_revision")).revision, nearby.revision);

  fixture.accepted = true;
  const obstacle = { x: 144, y: -40, width: 100, height: 40 };
  await fixture.call("add_surface_element", { type: "shape", ...obstacle });
  const loops = {
    source: "flowchart LR\nB[B] -->|again| B\nB -->|second loop| B",
    origin: { x: 0, y: 0 },
  };
  const loopsPreview = await fixture.call("mermaid_to_canvas", loops);
  assert.deepEqual(box(loopsPreview.nodes[0]), [0, 0, 136, 68]);
  const loopsWritten = await write("mermaid_to_canvas", loops, loopsPreview);
  const rectangles = [box(obstacle), box(loopsWritten.nodes[0])];
  const overlap = ([x, y, w, h], [ox, oy, ow, oh]) =>
    x < ox + ow && ox < x + w && y < oy + oh && oy < y + h;
  for (const edge of loopsWritten.edges) {
    const labelBounds = values.get(edge.elementId).get("labelXYWH");
    assert.ok(rectangles.every(rectangle => !overlap(labelBounds, rectangle)), "loop label collides with existing canvas content");
    rectangles.push(labelBounds);
  }
  // A blocker can cover both forward directions while a label still fits
  // above or to the left. The generated coordinates also stay in range.
  const strip = { x: 144, y: -2040, width: 10_000_000, height: 10_003_000 };
  await fixture.call("add_surface_element", { type: "shape", ...strip });
  for (const origin of [{ x: 0, y: -2000 }, { x: 10_000_000, y: -5000 }]) {
    const request = { source: "flowchart LR\nB[B] -->|again| B", origin };
    const preview = await fixture.call("mermaid_to_canvas", request);
    const arranged = await write("mermaid_to_canvas", request, preview);
    const labelBounds = values.get(arranged.edges[0].elementId).get("labelXYWH");
    assert.ok(!overlap(labelBounds, box(strip)));
    assert.ok(!overlap(labelBounds, box(arranged.nodes[0])));
    assert.ok(labelBounds.slice(0, 2).every(coordinate => Math.abs(coordinate) <= 10_000_000));
  }
  console.log("PASS: native diagram previews, optimistic revisions, apply/readback, locks, labels, and canvas preservation");
} finally {
  await fixture.close();
}
