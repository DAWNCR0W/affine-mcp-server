# Workspace content search

Use `search_workspace` to find text in AFFiNE when you do not know which document contains it. An extended or hybrid MCP deployment can search without an AFFiNE indexer, embedding service or additional credential. To search only titles and tags, use `search_docs`. To inspect the structure of a known document, use `find_blocks`.

```json
{"workspaceId":"WORKSPACE","query":"deployment checklist","limit":10}
```

## Choose the search scope

| Mode | Behavior |
| --- | --- |
| `auto` (default) | Uses the AFFiNE index. If the search provider or index is unavailable, searches readable documents locally. Supplying `docIds` selects a bounded scan. Supplying only `kinds` selects local search. |
| `indexed` | Requires the AFFiNE keyword index. Fails with `workspace_search_index_unavailable` if it cannot be used. Never downloads documents as a fallback. |
| `local` | Discovers active documents and searches actual text. Use this for offline matching, exact source locations or an index that may be out of date. |
| `hybrid` | Combines local text matching with offline topic ranking. Exact matches come first, then spacing matches, then related passages. |
| `scan` | Searches 1–20 explicit `docIds` for a literal substring without an index or workspace discovery. |

Before querying the index, the server checks the workspace and the indexer feature in AFFiNE’s server configuration. Set `mode` to `indexed` to prevent local fallback when the index is unavailable. A successful empty index response stays empty. Authentication failures, permission errors, rate limiting, invalid responses and connection errors do not trigger automatic local search.

Both `local` and `hybrid` accept an optional explicit set of up to 20 document IDs. Supplying IDs never broadens the search. A [document allowlist](access-policy.md) requires explicit permitted IDs on every page. The hybrid **search** mode is independent of the server's [official MCP integration](native-mcp.md) and never uses an official MCP token or sends passages to an embedding service.

```json
{"workspaceId":"WORKSPACE","mode":"local","query":"release schedule","kinds":["block","database_cell","canvas"]}
```

## Interpret the answer

- `mode` identifies the route that actually ran. `indexStatus` is `available`, `unavailable` or `not_requested` for this call.
- `status` is `matches`, `no_matches` or `partial`. A partial page may have zero hits. Check `warnings` and `coverage` before drawing conclusions. A failed tool call is an error, never an empty result.
- When `coverage.nextCursor` is present, repeat the same request in this connection with that value in `cursor`. Continue even after an empty page. Combine results and coverage from all pages. A later page cannot fill in previously skipped or truncated text.
- A continuation rechecks the inventory and access. A changed document list, changed source content within a page of hits or a restarted connection may invalidate it. On `workspace_search_cursor_invalid`, restart without a cursor. Results reflect the live workspace at each read.
- For indexed search, the candidate budget is three times the requested result limit, bounded to 20–100. Document permissions are checked before returning hits. `resultLimitReached` and `indexCoverageLimited` flag possible omissions. Use local search for pagination or to check content before the index refreshes.

Local and hybrid results label the match as `literal`, `spacing` or `semantic`. A semantic match can share a term with a passage containing a query term. The local ranker excludes passages with neither a direct match nor that connection. Topic ranking considers up to 512 passages distributed across the current page using the [local corpus model](semantic-search.md). It reports `rankingTruncated` when the passage count or size limit prevents ranking all the collected text. Ranking is per page.

## Text and locations

Local text matching uses Unicode NFKC normalization, case-insensitive comparison and collapsed whitespace. A full-width Latin letter matches its standard form. Accents remain significant, and punctuation is literal. For example, `re-sign` and `resign` are different queries.

In `local` and `hybrid` modes, spacing may also vary within runs of Han and Japanese kana, Hangul, Thai, Lao, Khmer or Myanmar text. This works in mixed-language queries. Spaces between Latin words, around numbers or across script groups still matter. For example, `project plan` does not match `projectplan` as a spacing variant. Excerpts keep the normalized source spacing.

With `docIds`, specify `mode: "local"` to keep spacing matches and paginate results. Omitting the mode selects a literal `scan`. If a scan reports `resultLimitReached`, increase `limit` up to 50 or narrow the scope. The upstream index uses its own matching rules.

Local reads include titles, reachable blocks, native table and supported database display cells, Edgeless blocks and canvas text. They do not open files, follow links or search binary data. A filename or caption may match. Results include the document ID, excerpt, locator and AFFiNE link. Cell links open the containing block and include separate row and column IDs in the locator. Canvas results can include frame and element IDs. Use `read_doc` or `get_edgeless_canvas` for more detail.

## Resource and privacy limits

Local discovery uses the workspace root metadata (up to 4 MiB) or the protocol 2 inventory, excluding trashed pages. A failed inventory lookup reports an error. Each page checks up to 100 candidate documents under one credential, verifies read permission and loads current snapshots. Missing and inaccessible documents count together, without exposing individual IDs. For selected scans, only the supplied IDs are checked.

Each collection has a 30-second budget, up to 4 MiB per snapshot, 16 MiB overall, 5,000 text entries, one million UTF-16 code units and 12,000 units per entry. The complete tool request has a 50-second deadline. A truncated document may require a narrower search or direct reading.

Where Node provides SQLite FTS5, an in-memory trigram index narrows the candidates for local and hybrid search. Every candidate is verified against the source text. The index holds one current page per tool registration, is capped at 32 MiB and expires after 30 seconds. Searches recheck permissions and fetch fresh documents, reuse unchanged index entries, update changed entries and remove absent entries. No document index is persisted to disk. On runtimes without SQLite, or for a short or unsupported query, the same matcher checks the full collected text. `coverage.backend` reports `sqlite_fts5` or `literal`.
