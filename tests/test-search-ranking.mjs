import assert from "node:assert/strict";
import { createWorkspaceRanker } from "../dist/searchRanking.js";

const row = (text, blockId, docId = "fixture-doc") => ({
  docId, title: "Fixture", text, kind: "block", locator: { blockId },
});
const rank = createWorkspaceRanker();
const shortKorean = rank("ws", [row("배포 도구는 야간에 준비됩니다.", "paragraph")], "포도구", [0], false);
assert.equal(shortKorean.hits[0].match, "spacing");
assert.match(shortKorean.hits[0].snippet, /배포 도구/);
const spacing = [
  row("사용자가 배포　계획을 확인했다.", "loose"),
  row("배포계획에 의견을 남겼다.", "exact"),
  row("배포,계획과 문서를 확인했다.", "punctuation"),
  row("이전 배포계　획도 참고했다.", "decomposed"),
  row("서울배포계획서는 임시 문서입니다.", "partial"),
];
const spaced = rank("ws", spacing, "배포계획", [3, 2, 0, 1, 4, 1], false);
assert.deepEqual(spaced.hits.map(hit => [hit.index, hit.match]), [
  [1, "literal"], [4, "literal"], [0, "spacing"], [3, "spacing"],
]);
assert.match(spaced.hits[2].snippet, /배포 계획/);
assert.match(spaced.hits[3].snippet, /배포계 획/);
assert.equal(spaced.rankingTruncated, false);
assert.deepEqual(rank("ws", spacing, "배포 계획", [0, 1, 2, 3, 4], false).hits.map(hit => hit.index), [0, 1, 3, 4]);
assert.deepEqual(rank("ws", spacing, "계", [0, 1, 2, 3, 4], false).hits.map(hit => hit.match), Array(5).fill("literal"));

const punctuation = [
  row("US+CA and Siemens", "one"),
  row("Upper case ſ, lowercase sigma ς", "two"),
  row("US + CA has separate tokens", "three"),
];
assert.deepEqual(rank("ws", punctuation, "us+ca", [0, 1, 2], false).hits.map(hit => hit.index), [0]);
assert.deepEqual(rank("ws", punctuation, "σ", [0, 1, 2], false).hits.map(hit => hit.index), [1]);
assert.deepEqual(rank("ws", punctuation, "ＳＩＥＭ", [0, 1, 2], false).hits.map(hit => hit.index), [0]);
assert.deepEqual(rank("ws", punctuation, "   ", [0, 1, 2], true).hits, []);

// An approximate latent projection can correlate completely disjoint topics
// on tiny corpora. Document IDs (and therefore passage order) vary in live runs.
for (const terms of [
  ["beta", "alpha", "gamma", "orchids thrive"],
  ["Official MCP fixture", "Aurora orchids thrive near the quiet window", "Unrelated search fixture", "배포 도구는 야간에 준비됩니다."],
]) {
  for (let shift = 0; shift < terms.length; shift++) {
    const shifted = terms.slice(shift).concat(terms.slice(0, shift));
    const entries = shifted.map((term, i) => row(term, String(i), "doc-" + i));
    const expected = entries.findIndex(entry => entry.text.includes("orchids thrive"));
    const result = rank("ws", entries, "orchids thrive", [expected], true);
    assert.deepEqual(result.hits.map(hit => hit.index), [expected], "a disconnected topic must never count as a related source");
  }
}

const corpus = [
  row("battery pack electricity power storage battery", "exact"),
  row("electricity power storage keeps essential systems running", "semantic"),
  row("paint and the supplies needed for watercolor", "unrelated"),
  row("electrical power stored in a battery", "third"),
  row("replacement battery paperwork", "exact"),
  row("watercolor paint palette brush and texture", "unrelated2"),
  row("artwork brush paint watercolor pigments", "unrelated3"),
];
const hybrid = rank("ws", corpus, "battery", [0, 3, 4], true);
assert.deepEqual(hybrid.hits.slice(0, 2).map(hit => [hit.index, hit.match]), [[0, "literal"], [3, "literal"]]);
assert(hybrid.hits.some(hit => hit.index === 1 && hit.match === "semantic" && hit.score > 0),
  "hybrid ranking can retrieve a related passage outside the keyword candidates");
assert(!hybrid.hits.some(hit => [2, 4, 5, 6].includes(hit.index)));
const changed = [row("current text", "semantic")];
assert.deepEqual(rank("ws", changed, "battery", [], true).hits, [],
  "preceding calls cannot surface content absent from the present corpus");

const many = Array.from({ length: 600 }, (_, index) => row("battery " + index, "entry-" + index));
assert.equal(rank("ws", many, "battery", [], true).rankingTruncated, true);
const controller = new AbortController();
const cancellation = new Error("request aborted");
controller.abort(cancellation);
assert.throws(() => rank("ws", corpus, "battery", [0], true, controller.signal), error => error === cancellation);

console.log("Workspace ranking preserves literal, Korean spacing, hybrid, cancellation, and bounded coverage.");
