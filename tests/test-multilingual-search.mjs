import assert from "node:assert/strict";
import { createSearchFts } from "../dist/searchFts.js";
import { createWorkspaceRanker } from "../dist/searchRanking.js";
import { createSearchMatcher, findOriginalMatch, normalizeWorkspaceSearchText, unicodeLiteralPattern } from "../dist/searchText.js";
import { buildSemanticPassages, passagePreview, rankWithLocalSemantics } from "../dist/semanticSearch.js";

const entry = (text, index) => ({
  docId: "doc-" + index, title: "Example", text, kind: "block", locator: { blockId: "b-" + index },
});
const rank = createWorkspaceRanker();
const index = createSearchFts();
const examples = [
  ["发布计划", "发布　计划"],
  ["開発スケジュール", "開発 スケジュール"],
  ["배포일정", "배포  일정".normalize("NFD")],
  ["แผนการทำงาน", "แผน การทำงาน"],
  ["ການວາງແຜນ", "ການ ວາງແຜນ"],
  ["គម្រោងថ្មី", "គម្រោង ថ្មី"],
  ["စီမံကိန်း", "စီမံ ကိန်း"],
  ["𠀀𠀁𠀂𠀃", "𠀀𠀁 𠀂𠀃"],
  ["[API]+ 開発計画 (v2.0)", "[api]+ 開発 計画 (v2.0)"],
];
for (const [query, variant] of examples) {
  const rows = [variant, query, "unrelated"].map(entry);
  const result = index("workspace", rows, query);
  if (result.backend === "sqlite_fts5") assert.deepEqual(result.candidates, [0, 1], query);
  for (const hybrid of [true, false]) {
    const { hits } = rank("workspace", rows, query, result.candidates, hybrid);
    assert.deepEqual(hits.map(hit => [hit.index, hit.match]), [[1, "literal"], [0, "spacing"]], query);
    assert.equal(hits[1].snippet, normalizeWorkspaceSearchText(variant));
  }
  assert.equal(createSearchMatcher(variant, true)(query)?.match, "spacing", variant);
  assert.equal(createSearchMatcher(query)(variant), undefined, "a literal scan keeps spacing significant");
}

for (const [query, different] of [
  ["re-sign", "resign"], ["nowhere", "now here"], ["résumé", "resume"],
  ["東京大阪", "東京・大阪"], ["上海 2026", "上海2026"], ["第١٢章", "第 ١٢ 章"],
  ["API 設計", "API設 計"], ["東京서울", "東京 서울"], ["東京 [v2.0]", "東 京 [v2x0]"],
  ["แผน", "แ.ผน"],
  ["a\u0e48b\u0e48", "a\u0e48 b\u0e48"],
  ["سلام", "س لام"], ["दिल्ली", "दि ल्ली"], ["новости", "ново сти"],
]) assert.equal(createSearchMatcher(query, true)(different), undefined, query);

// The trigram filter must never discard an actual Unicode match. Its
// coarser case and separator folding may admit false positives for review.
const literals = [
  ["ВСТРЕЧА", "встреча"], ["ПРОЄКТ", "проєкт"], ["ΟΔΟΣ", "οδος"], ["οδοσ", "ΟΔΟΣ"],
  ["straße", "STRAẞE"], ["CRÈME", "cre\u0300me"], ["acción", "ACCIÓN"], ["tiếng Việt", "TIẾNG VIỆT"],
  ["تخطيط المشروع", "المشروع"], ["פגישת צוות", "פגישת"], ["किताबें", "किताबें"],
  ["தமிழ்நாடு", "தமிழ்நாடு"], ["পরিকল্পনা", "পরিকল্পনা"], ["𐐀𐐁𐐂𐐃", "𐐨𐐩𐐪𐐫"], ["ＡＦＦｉＮＥ", "affine"],
];
const rows = literals.map(([text], i) => entry(text, i));
const all = rows.map((_, i) => i);
const hasIndex = index("workspace", rows, "affine").backend === "sqlite_fts5";
for (const [i, [, query]] of literals.entries()) {
  const filtered = index("workspace", rows, query);
  if (hasIndex) assert.equal(filtered.backend, "sqlite_fts5", query);
  const expected = rank("workspace", rows, query, all, false);
  assert.ok(expected.hits.some(hit => hit.index === i), query);
  assert.deepEqual(rank("workspace", rows, query, filtered.candidates, false), expected, query);
}
assert.equal(index("workspace", rows, "𐐨𐐩").backend, "literal");
assert.equal(createSearchMatcher("strasse", true)("Straße"), undefined);
assert.equal(createSearchMatcher("ς")("Σ")?.match, "literal");

// Normalization may reorder the marks or change the number of characters.
for (const [source, query, index, length] of [
  ["a\u0315\u0300", "\u0315", 1, 1],
  ["a\u0315\u0300", "à", 0, 3],
  ["a\u0315\u0300a\u0315\u0300z", "\u0315z", 4, 3],
  ["ﬃxﬃ!", "fi!", 2, 2],
  ["😀e\u0301", "é", 2, 2],
]) assert.deepEqual(findOriginalMatch(source, unicodeLiteralPattern(query)), { index, length });
const marks = "a" + "\u0301".repeat(300);
assert.equal(createSearchMatcher("\u0301")(marks)?.snippet, marks.normalize("NFKC"));
const lateMark = marks + "\u0315";
assert.equal(createSearchMatcher("\u0315")(lateMark)?.snippet, lateMark.normalize("NFKC"));

// Removing accents would collapse unrelated words with the same consonants.
for (const [text, query, other] of [
  ["किताब", "किताब", "कुतुब"], ["الْعَلَم", "الْعَلَم", "الْعِلْم"],
  ["進捗報告を提出する", "進捗", "paint"], ["版本发布计划审核完成", "发布计划", "paper"],
  ["วางแผนการประชุม", "ประชุม", "ink"], ["ການວາງແຜນ", "ວາງແຜນ", "paper"],
  ["ការគ្រប់គ្រងគម្រោង", "គម្រោង", "paper"], ["ပြုပြင်ခြင်း", "ပြုပြင်", "paper"],
]) {
  const { passages } = buildSemanticPassages([text, other].map(entry), 12);
  assert.deepEqual(rankWithLocalSemantics(passages, query).ranked.map(hit => hit.index), [0], query);
}
const emoji = "👩🏽‍💻";
const body = "x".repeat(799) + emoji + " end";
const { passages } = buildSemanticPassages([entry(body, 0)], 12);
assert.equal(passages[0].text, "x".repeat(799));
assert.ok(passages[1].text.endsWith(emoji + " end"));
for (const cluster of [emoji, "क" + "\u093c".repeat(170)]) {
  const value = ("x".repeat(649) + cluster + "z".repeat(180)).normalize("NFKC");
  const { passages: parts } = buildSemanticPassages([entry(value, 0)], 12);
  assert.ok(parts.some(part => part.text.includes(cluster.normalize("NFKC"))));
  for (const part of parts) assert.ok(Array.from(value).slice(part.offset).join("").startsWith(part.text));
}
const longCluster = "क" + "\u093c".repeat(680);
const longParts = buildSemanticPassages([entry(longCluster + "x".repeat(200), 0)], 12);
assert.equal(longParts.total, 2);
assert.equal(longParts.passages[1].text, "x".repeat(200));
assert.equal(longParts.skippedOversizedCluster, false);
const oversized = [entry("क" + "\u093c".repeat(900) + " end", 0)];
const skipped = buildSemanticPassages(oversized, 12);
assert.equal(skipped.skippedOversizedCluster, true);
assert.equal(skipped.passages[0].text, " end");
const hybrid = rank("workspace", oversized, "क", [0], true);
assert.equal(hybrid.rankingTruncated, true);
assert.equal(hybrid.hits[0].match, "literal");
assert.equal(hybrid.hits[0].snippet, oversized[0].text.slice(0, -4) + "…");
assert.equal(passagePreview({ text: "x".repeat(259) + emoji, offset: 0 }), "x".repeat(259) + "…");
const clipped = createSearchMatcher("needle")(emoji + "x".repeat(79) + "needle" + "y".repeat(134) + emoji);
assert.equal(clipped.snippet, "…" + "x".repeat(79) + "needle" + "y".repeat(134) + "…");
console.log("PASS multilingual literal, spacing, semantic, grapheme and candidate parity checks");
