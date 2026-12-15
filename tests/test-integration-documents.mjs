#!/usr/bin/env node
import assert from "node:assert/strict";
import { convertExternalDocuments } from "../dist/integrations/documents.js";
import { parseMarkdownToOperations } from "../dist/markdown/parse.js";

const linkedPages = { "Notes/Design.md": "affine-design", "22222222222222222222222222222222": "affine-notion" };

for (const cluster of ["📝", "e\u0301", "👩🏽‍💻", "कि"]) {
  const title = "a".repeat(499) + cluster + " notes";
  const result = convertExternalDocuments("obsidian", { files: [{ path: "Title.md", title, markdown: title }] });
  assert.equal(result.documents[0].title, "a".repeat(499));
  assert.equal(result.documents[0].markdown, title);
  assert.match(result.warnings[0], /shortened/);
}

const obsidian = convertExternalDocuments("obsidian", { files: [
  { path: "Notes/Start.md", markdown: [
    "---", "title: 'Project start'", "tags: [planning]", "---",
    "See [[Design#Plan|Design notes]] and [[Missing|missing notes]].",
    "`[[Design]]`",
    "```md", "[[Design]]", "```",
  ].join("\n") },
  { path: "Notes/Design.md", markdown: "Design details." },
] }, { linkedPages });
assert.deepEqual(obsidian.documents.map(({ sourceId, title }) => [sourceId, title]), [
  ["Notes/Start.md", "Project start"], ["Notes/Design.md", "Design"],
]);
assert.match(obsidian.documents[0].markdown, /\[Design notes\]\(LinkedPage:affine-design\)/);
assert.match(obsidian.documents[0].markdown, /\\\[\\\[Missing\|missing notes\\\]\\\]/);
assert.match(obsidian.documents[0].markdown, /`\[\[Design\]\]`/);
assert.match(obsidian.documents[0].markdown, /```md\n\[\[Design\]\]\n```/);
assert.match(obsidian.documents[0].markdown, /``` ?yaml\ntitle: 'Project start'\ntags: \[planning\]\n```/);
assert.match(obsidian.warnings.join(" "), /Unresolved wiki reference.*Missing/);
assert.match(obsidian.warnings.join(" "), /heading, block, or embed/);
const containers = convertExternalDocuments("obsidian", { files: [
  { path: "Notes/Containers.md", markdown: [
    "", "  ", "    const x = '[[Design]]';", "",
    "> > ~~~md", "> > [[Design]]", "> > ~~~", "",
    "> See [[Design]].", "",
    "- Example", "  ~~~md", "  [[Design]]", "  ~~~", "",
    "> ~~~md", "> [[Design]]", "", "Outside [[Design]].", "",
  ].join("\r") },
] }, { linkedPages });
const containerMarkdown = containers.documents[0].markdown;
assert.equal(containerMarkdown.split("\n")[0], "    const x = '[[Design]]';");
assert.deepEqual(parseMarkdownToOperations(containerMarkdown).operations[0],
  { type: "code", text: "const x = '[[Design]]';", language: undefined });
assert.match(containerMarkdown, /> > ~~~md\n> > \[\[Design\]\]\n> > ~~~/);
assert.match(containerMarkdown, /> See \[Design\]\(LinkedPage:affine-design\)\./);
assert.match(containerMarkdown, /- Example\n  ~~~md\n  \[\[Design\]\]\n  ~~~/);
assert.match(containerMarkdown, /> ~~~md\n> \[\[Design\]\]\n\nOutside \[Design\]\(LinkedPage:affine-design\)\./);

const ambiguous = convertExternalDocuments("obsidian", { files: [
  { path: "Start.md", markdown: "[[Design]]" },
  { path: "Team A/Design.md", markdown: "A" },
  { path: "Team B/Design.md", markdown: "B" },
] }, { linkedPages: { "Team A/Design.md": "a", "Team B/Design.md": "b" } });
assert.doesNotMatch(ambiguous.documents[0].markdown, /LinkedPage/);
assert.match(ambiguous.warnings.join(" "), /Unresolved wiki reference/);

const notion = convertExternalDocuments("notion", { files: [
  { path: "Plan 11111111111111111111111111111111.md", markdown: "[Linked page](Other%20page%2022222222222222222222222222222222.md#section)\n\n- [x] Action" },
  { path: "Other page 22222222222222222222222222222222.md", markdown: "# Other page" },
] }, { linkedPages });
assert.deepEqual(notion.documents.map(doc => doc.sourceId), ["11111111111111111111111111111111", "22222222222222222222222222222222"]);
assert.equal(notion.documents[0].title, "Plan");
assert.match(notion.documents[0].markdown, /\[Linked page\]\(LinkedPage:affine-notion\)/);
assert.match(notion.documents[0].markdown, /- \[x\] Action/);

const nestedNotionId = "abcdef0123456789abcdef0123456789";
const nestedNotionPath = 'Folder/' + nestedNotionId + '.md';
const nestedNotionInput = { files: [
  { path: "Index.md", markdown: "[Nested](./" + nestedNotionPath + ")" },
  { path: nestedNotionPath, markdown: "Nested page." },
] };
const nestedNotionById = convertExternalDocuments("notion", nestedNotionInput, {
  linkedPages: { [nestedNotionId]: "by-id" },
});
assert.equal(nestedNotionById.documents[1].sourceId, nestedNotionId);
assert.equal(nestedNotionById.documents[0].markdown, "[Nested](LinkedPage:by-id)");
const nestedNotionByPath = convertExternalDocuments("notion", nestedNotionInput, {
  linkedPages: { [nestedNotionId]: "by-id", [nestedNotionPath]: "by-path" },
});
assert.equal(nestedNotionByPath.documents[0].markdown, "[Nested](LinkedPage:by-path)");

const paragraph = (content, paragraphStyle = {}, textStyle = {}) => ({
  paragraph: { paragraphStyle, elements: [{ textRun: { content: content + "\n", textStyle } }] },
});
const google = convertExternalDocuments("google_docs", {
  documentId: "google-doc-1", title: "Google plan",
  lists: { numbered: { listProperties: { nestingLevels: [{ glyphType: "DECIMAL" }, { glyphSymbol: "•" }] } } },
  body: { content: [
    paragraph("Overview", { namedStyleType: "HEADING_2" }),
    { paragraph: { elements: [
      { textRun: { content: "strong ", textStyle: { bold: true } } },
      { textRun: { content: "link\n", textStyle: { italic: true, link: { url: "https://example.com/" } } } },
    ] } },
    paragraph("First", { bullet: { listId: "numbered" } }),
    paragraph("Nested", { bullet: { listId: "numbered", nestingLevel: 1 } }),
    { table: { tableRows: [
      { tableCells: [{ content: [paragraph("Key")] }, { content: [paragraph("Value")] }] },
      { tableCells: [{ content: [paragraph("Q|A")] }, { content: [paragraph("42")] }] },
    ] } },
    { paragraph: { elements: [{ inlineObjectElement: { inlineObjectId: "fixture-image" } }] } },
  ] },
});
assert.equal(google.documents[0].sourceId, "google-doc-1");
assert.match(google.documents[0].markdown, /## Overview/);
assert.match(google.documents[0].markdown, /\*\*strong\*\* \[\*link\*\]\(https:\/\/example\.com\/\)/);
assert.match(google.documents[0].markdown, /1\. First\n {3}- Nested/);
const googleBlocks = parseMarkdownToOperations(google.documents[0].markdown).operations;
assert.ok(googleBlocks.some(block => block.type === "table" && block.tableData[1][0] === "Q|A"));
assert.match(google.warnings.join(" "), /separately uploaded asset/);

const googleLongMarker = convertExternalDocuments("google_docs", {
  documentId: "google-doc-list", title: "Numbered",
  lists: { numbered: { listProperties: { nestingLevels: [
    { glyphType: "DECIMAL", startNumber: 1000 }, { glyphSymbol: "•" }, { glyphSymbol: "◦" },
  ] } } },
  body: { content: [
    paragraph("Parent", { bullet: { listId: "numbered" } }),
    paragraph("Child", { bullet: { listId: "numbered", nestingLevel: 1 } }),
    paragraph("Grandchild", { bullet: { listId: "numbered", nestingLevel: 2 } }),
    paragraph("Sibling", { bullet: { listId: "numbered", nestingLevel: 1 } }),
  ] },
}).documents[0].markdown;
assert.match(googleLongMarker, /1000\. Parent\n {6}- Child\n {8}- Grandchild\n {6}- Sibling/);
const numberedRoot = parseMarkdownToOperations(googleLongMarker).operations[0];
assert.equal(numberedRoot.type, "list");
assert.deepEqual(numberedRoot.children.map(child => child.text), ["Child", "Sibling"]);
assert.equal(numberedRoot.children[0].children[0].text, "Grandchild");

const node = (type, content, attrs) => ({ type, content, ...(attrs ? { attrs } : {}) });
const adf = node("doc", [
  node("heading", [{ type: "text", text: "Overview" }], { level: 3 }),
  node("paragraph", [
    { type: "text", text: "Important", marks: [{ type: "strong" }] },
    { type: "text", text: " plan" },
  ]),
  node("orderedList", [
    node("listItem", [node("paragraph", [{ type: "text", text: "Step" }])]),
  ], { order: 3 }),
  node("codeBlock", [{ type: "text", text: "let x = 1;" }], { language: "js" }),
  node("mediaSingle", [node("media", [], { alt: "diagram" })]),
  node("panel", [node("paragraph", [{ type: "text", text: "Panel body" }])], { panelType: "info" }),
], { version: 1 });
const confluence = convertExternalDocuments("confluence", {
  id: "12345", title: "Confluence guide", body: { atlas_doc_format: { value: JSON.stringify(adf) } },
});
assert.equal(confluence.documents[0].sourceId, "12345");
assert.match(confluence.documents[0].markdown, /### Overview/);
assert.match(confluence.documents[0].markdown, /\*\*Important\*\* plan/);
assert.match(confluence.documents[0].markdown, /3\. Step/);
assert.match(confluence.documents[0].markdown, /``` ?js\nlet x = 1;\n```/);
assert.match(confluence.documents[0].markdown, /Panel body/);
assert.match(confluence.warnings.join(" "), /embedded Confluence asset/);
assert.match(confluence.warnings.join(" "), /panel or expandable section/);

for (const [provider, payload] of [
  ["obsidian", { files: [{ path: "Empty.md", markdown: " \n  " }] }],
  ["notion", { files: [{ path: "Empty.md", markdown: "" }] }],
  ["google_docs", { documentId: "empty-google", body: { content: [] } }],
  ["confluence", { id: "empty-confluence", adf: { type: "doc", content: [] } }],
]) {
  const blank = convertExternalDocuments(provider, payload).documents[0].markdown;
  assert.equal(blank, "\n");
  assert.deepEqual(parseMarkdownToOperations(blank).operations, []);
}

assert.throws(() => convertExternalDocuments("obsidian", { files: [{ path: "../escape.md", markdown: "a" }] }), /relative Markdown paths/);
assert.throws(() => convertExternalDocuments("obsidian", { files: [{ path: "a.md", markdown: "a" }] }, { linkedPages: { a: "bad document id" } }), /Mapped AFFiNE/);
assert.throws(() => convertExternalDocuments("google_docs", { documents: [
  { documentId: "same", body: { content: [] } }, { documentId: "same", body: { content: [] } },
] }), /duplicate document IDs/);
assert.throws(() => convertExternalDocuments("confluence", { id: "1", body: { atlas_doc_format: { value: "{}" } } }), /requires an ADF doc/);
let overlyNested = {};
for (let n = 0; n < 52; n++) overlyNested = { child: overlyNested };
assert.throws(() => convertExternalDocuments("confluence", overlyNested), /nesting limit/);
console.log("Obsidian, Notion, Google Docs, and Confluence document export conversion passed");
