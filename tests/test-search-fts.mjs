import assert from "node:assert/strict";
import { createSearchFts } from "../src/searchFts.ts";
import { findWorkspaceSearchSnippet, normalizeWorkspaceSearchText } from "../src/workspaceSearch.ts";

const entry = (docId, text) => ({ docId, text, title: docId, kind: "block", locator: {} });
const fixtures = [
  entry("first", "Ｗｏｒｋｓｐａｃｅ orchid"),
  entry("second", "릴리스 일정이 다가옵니다".normalize("NFD")),
  entry("first", "Kites and ſunset; ΟΣΑ; Straße"),
  entry("third", "with\u0000hidden\ud800unicode [box] prefix"),
  entry("third", "A...B\nC doesn't literally match abc earlier"),
  entry("fourth", "only A...B\nC here"),
];
const queryFixtures = [
  "orchid", "workspace", "릴리스일정", "릴리스  일정", "스일정", "릴", "일정", "kites", "sunset",
  "οςα", "ſunset", "straße", "\u0000hidden", "unicode [box]", "[", "abc", "🦊",
];
const allIndices = fixtures.map((_, index) => index);

function supportsFts() {
  const sqlite = process.getBuiltinModule("node:sqlite");
  if (!sqlite) return false;
  const db = new sqlite.DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE probe USING fts5(body, tokenize = 'trigram case_sensitive 1', content = '', contentless_delete = 1)");
    return true;
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function hangulMatches(text, query) {
  const normalizedQuery = normalizeWorkspaceSearchText(query);
  if (!/^[가-힣 ]{2,}$/u.test(normalizedQuery)) return false;
  const normalizedText = normalizeWorkspaceSearchText(text);
  return normalizedText.replace(/(?<=[가-힣]) (?=[가-힣])/gu, "")
    .includes(normalizedQuery.replaceAll(" ", ""));
}

const backend = supportsFts() ? "sqlite_fts5" : "literal";
const search = createSearchFts();
for (const query of queryFixtures) {
  const result = search("workspace", fixtures, query);
  assert.deepEqual(result.candidates, [...new Set(result.candidates)].sort((a, b) => a - b));
  for (const [index, { text }] of fixtures.entries()) {
    if (findWorkspaceSearchSnippet(text, query) !== undefined || hangulMatches(text, query)) {
      assert.ok(result.candidates.includes(index), `candidate filter missed ${JSON.stringify(query)} in entry ${index}`);
    }
  }
}
assert.deepEqual(search("workspace", fixtures, "일정").candidates, allIndices);
assert.deepEqual(search("workspace", fixtures, "스일정").candidates, allIndices);

if (backend === "sqlite_fts5") {
  const hit = search("workspace", fixtures, "릴리스일정");
  assert.deepEqual(hit, { candidates: [1], backend, reusedDocuments: 4, updatedDocuments: 0 });
  assert.deepEqual(search("workspace", fixtures, "abc").candidates, [4, 5]);
  assert.equal(findWorkspaceSearchSnippet(fixtures[5].text, "abc"), undefined, "the final matcher rejects candidate-only hits");

  const updated = [entry("first", "replacement"), fixtures[5], fixtures[2], entry("new", "orchid")];
  assert.deepEqual(search("workspace", updated, "orchid"), {
    candidates: [3], backend, reusedDocuments: 1, updatedDocuments: 2,
  });
  assert.deepEqual(search("workspace", updated, "릴리스일정").candidates, []);
  assert.deepEqual(search("workspace", updated, "kites").candidates, [2]);
  const reauthorized = [updated[3], updated[0], updated[2]];
  assert.deepEqual(search("workspace", reauthorized, "replacement"), {
    candidates: [1], backend, reusedDocuments: 2, updatedDocuments: 0,
  });
  assert.deepEqual(search("workspace", reauthorized, "only A").candidates, []);
  const reordered = [reauthorized[0], reauthorized[2], reauthorized[1]];
  assert.deepEqual(search("workspace", reordered, "replacement"), {
    candidates: [2], backend, reusedDocuments: 1, updatedDocuments: 1,
  });

  assert.equal(search("other", [reauthorized[0]], "orchid").reusedDocuments, 0);
  assert.equal(search("workspace", reauthorized, "orchid").reusedDocuments, 0);
  assert.equal(createSearchFts()("workspace", reauthorized, "orchid").reusedDocuments, 0);
  assert.deepEqual(search("workspace", [], "orchid").candidates, []);
  assert.equal(search("workspace", reauthorized, "orchid").reusedDocuments, 0);
} else {
  assert.deepEqual(search("workspace", fixtures, "orchid"), {
    candidates: allIndices, backend, reusedDocuments: 0, updatedDocuments: 0,
  });
}

const oversized = [entry("large", "x".repeat(1_000_001))];
assert.deepEqual(search("workspace", oversized, "orchid"), {
  candidates: [0], backend: "literal", reusedDocuments: 0, updatedDocuments: 0,
});
const signal = AbortSignal.abort(new Error("search canceled"));
assert.throws(() => search("workspace", fixtures, "orchid", signal), /search canceled/);
console.log("Workspace search FTS candidates, authorization scope, and incremental updates passed (" + backend + ").");
