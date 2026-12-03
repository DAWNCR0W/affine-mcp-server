#!/usr/bin/env node
// Unit test for LinkedPage inline reference support in the Markdown
// import/export pipeline. Runs against dist/ and needs no AFFiNE server.
import { parseMarkdownToOperations } from "../dist/markdown/parse.js";
import { renderBlocksToMarkdown } from "../dist/markdown/render.js";
import {
  AFFINE_LINKED_PAGE_REFERENCE_NODE,
  normalizeLinkedPageReferenceDeltas,
} from "../dist/markdown/richText.js";

function expect(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function referenceDeltas(operation) {
  return (operation.deltas ?? []).filter(delta => delta.attributes?.reference);
}

// 1. Inline LinkedPage link becomes a native reference delta.
{
  const parsed = parseMarkdownToOperations("See [Moi](LinkedPage:abc123) for details.");
  expect(parsed.operations.length === 1, "expected a single operation");
  const [op] = parsed.operations;
  expect(op.type === "paragraph", `expected paragraph, got ${op.type}`);
  const refs = referenceDeltas(op);
  expect(refs.length === 1, `expected one reference delta, got ${refs.length}`);
  expect(refs[0].insert === AFFINE_LINKED_PAGE_REFERENCE_NODE, "reference delta must use AFFiNE's native space sentinel");
  const reference = refs[0].attributes.reference;
  expect(reference.type === "LinkedPage", `expected LinkedPage type, got ${reference.type}`);
  expect(reference.pageId === "abc123", `expected pageId abc123, got ${reference.pageId}`);
  expect(op.text.includes("See"), "surrounding text must be preserved");
}

// LinkedPage writes accept native and coalesced sentinels, repair only the
// exact legacy zero-width form, and reject arbitrary visible labels or IDs.
{
  const reference = pageId => ({ type: "LinkedPage", pageId });
  const normalized = normalizeLinkedPageReferenceDeltas([
    { insert: "\u200B\u200B", attributes: { reference: reference("abc123") } },
  ]);
  expect(normalized[0].insert === "  ", "legacy coalesced sentinels must normalize to spaces");
  expect(
    normalizeLinkedPageReferenceDeltas([
      { insert: "  ", attributes: { reference: reference("abc123") } },
    ])[0].insert === "  ",
    "coalesced native reference sentinels must remain valid",
  );

  for (const [insert, pageId] of [["Component register", "abc123"], [" ", " "], [" ", 123], [" ", undefined]]) {
    let rejected = false;
    try {
      normalizeLinkedPageReferenceDeltas([
        { insert, attributes: { reference: reference(pageId) } },
      ]);
    } catch (error) {
      rejected = /LinkedPage reference deltas/.test(error.message);
    }
    expect(rejected, `malformed LinkedPage delta must be rejected: ${JSON.stringify({ insert, pageId })}`);
  }
}

// 2. A paragraph that is only a LinkedPage link stays a paragraph (no bookmark).
{
  const parsed = parseMarkdownToOperations("[Moi](LinkedPage:abc123)");
  expect(parsed.operations.length === 1, "expected a single operation");
  const [op] = parsed.operations;
  expect(op.type === "paragraph", `standalone LinkedPage link must not become a bookmark, got ${op.type}`);
  expect(op.text === " ", "standalone LinkedPage paragraph must retain the native sentinel text");
  expect(referenceDeltas(op).length === 1, "expected one reference delta");
}

// Reference-only blocks stay meaningful when their native sentinel is whitespace.
{
  const cases = [
    { markdown: "# [ref](LinkedPage:abc123)", type: "heading" },
    { markdown: "- [ref](LinkedPage:abc123)", type: "list" },
    { markdown: "- [ ] [ref](LinkedPage:abc123)", type: "list", style: "todo" },
    { markdown: "> [ref](LinkedPage:abc123)", type: "quote" },
    { markdown: "| [ref](LinkedPage:abc123) |\n| --- |", type: "table" },
  ];
  for (const testCase of cases) {
    const parsed = parseMarkdownToOperations(testCase.markdown);
    expect(parsed.operations.length === 1, `${testCase.type} LinkedPage should produce one operation`);
    const [operation] = parsed.operations;
    expect(operation.type === testCase.type, `expected ${testCase.type}, got ${operation.type}`);
    if (testCase.style) {
      expect(operation.style === testCase.style, "task-only LinkedPage should retain todo style");
    }
    const deltas = operation.type === "table"
      ? operation.tableCellDeltas.flat(2)
      : operation.deltas ?? [];
    const referenceDelta = deltas.find(delta => delta.attributes?.reference?.type === "LinkedPage");
    expect(referenceDelta, `${testCase.type} LinkedPage delta must survive text trimming`);
    expect(referenceDelta.insert === " ", `${testCase.type} reference must retain the native sentinel`);
  }

  const checkboxLookalike = parseMarkdownToOperations("- [ ][ref](LinkedPage:abc123)").operations[0];
  expect(checkboxLookalike.type === "list", "checkbox-looking list should remain a list");
  expect(checkboxLookalike.style === "bulleted", "reference sentinel must not turn literal [ ] into a todo");
  expect(checkboxLookalike.text === "[ ] ", "checkbox-looking text and reference sentinel must be preserved");
  expect(
    checkboxLookalike.deltas.some(delta => delta.insert === "[ ]"),
    "checkbox-looking source text must remain in the list deltas",
  );
  expect(
    referenceDeltas(checkboxLookalike).length === 1,
    "checkbox-looking list must retain its LinkedPage reference delta",
  );

  expect(
    parseMarkdownToOperations("   ").operations.length === 0,
    "ordinary whitespace-only Markdown must remain empty",
  );
}

// 3. Regular links keep their existing behavior.
{
  const inline = parseMarkdownToOperations("See [docs](https://example.com) for details.");
  const linkDelta = (inline.operations[0].deltas ?? []).find(delta => delta.attributes?.link);
  expect(linkDelta !== undefined, "regular inline link must keep the link attribute");
  expect(linkDelta.attributes.link === "https://example.com", "regular link href must be preserved");
  expect(referenceDeltas(inline.operations[0]).length === 0, "regular link must not create a reference");

  const standalone = parseMarkdownToOperations("[docs](https://example.com)");
  expect(standalone.operations[0].type === "bookmark", "standalone regular link must stay a bookmark");

  const adjacent = parseMarkdownToOperations("[docs](https://example.com) [support](https://example.org)");
  expect(adjacent.operations[0].type === "paragraph", "multiple links must stay in a paragraph");
  const links = adjacent.operations[0].deltas.filter(delta => delta.attributes?.link);
  expect(links.length === 2, "multiple links must each keep a link delta");
  expect(links[0].attributes.link === "https://example.com", "first link must retain its own destination");
  expect(links[1].attributes.link === "https://example.org", "second link must retain its own destination");

  const mixed = parseMarkdownToOperations("[docs](https://example.com) [reference](LinkedPage:abc123)");
  expect(mixed.operations[0].type === "paragraph", "a regular link beside a reference must stay in a paragraph");
  expect(referenceDeltas(mixed.operations[0])[0]?.attributes.reference.pageId === "abc123", "the native reference must survive");
}

// 4. Empty page id falls back to regular link handling.
{
  const parsed = parseMarkdownToOperations("Broken [ref](LinkedPage:) link.");
  expect(referenceDeltas(parsed.operations[0]).length === 0, "empty page id must not create a reference");
}

// 5. Export serializes references back to the LinkedPage scheme.
{
  const blocks = new Map();
  blocks.set("note1", {
    id: "note1", parentId: null, flavour: "affine:note", type: null, text: null,
    checked: null, language: null, childIds: ["para1"], url: null, sourceId: null,
    caption: null, tableData: null,
  });
  blocks.set("para1", {
    id: "para1", parentId: "note1", flavour: "affine:paragraph", type: "text", text: "See   for details.",
    checked: null, language: null, childIds: [], url: null, sourceId: null,
    caption: null, tableData: null,
    textDeltas: [
      { insert: "See " },
      { insert: " ", attributes: { reference: { type: "LinkedPage", pageId: "abc123" } } },
      { insert: " for details." },
    ],
  });
  const rendered = renderBlocksToMarkdown({ rootBlockIds: ["note1"], blocksById: blocks });
  expect(
    rendered.markdown.includes("[abc123](LinkedPage:abc123)"),
    `export must serialize the reference, got: ${rendered.markdown}`,
  );
  expect(
    !rendered.warnings.some(warning => warning.includes("reference")),
    `export must not report a reference loss, got: ${rendered.warnings.join(" | ")}`,
  );

  // 6. Round-trip: exported markdown re-imports as the same reference.
  const reparsed = parseMarkdownToOperations(rendered.markdown);
  const refs = referenceDeltas(reparsed.operations[0]);
  expect(refs.length === 1, "round-trip must preserve the reference");
  expect(refs[0].attributes.reference.pageId === "abc123", "round-trip must preserve the page id");
}

console.log("test-markdown-linked-page: all assertions passed");
