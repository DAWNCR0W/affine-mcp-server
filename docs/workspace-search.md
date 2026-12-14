# Workspace content search

Use `search_workspace` when you know the text you need and need a short excerpt with a document link. `search_docs` still searches titles and accepts tag filters. Use `find_blocks` when you already know the document and want to find its blocks by type, heading, or linked page.

## Search the AFFiNE index

```json
{"workspaceId":"WORKSPACE","query":"deployment checklist","limit":10}
```

Indexed mode uses AFFiNE's workspace keyword index. The server requests up to three times the desired result count, with a candidate budget of at least 20 and at most 100. It checks document read permission before applying the result limit. `resultLimitReached` means the requested number of readable excerpts was returned. `indexCoverageLimited` means the index response reached the candidate budget, so additional readable matches may exist. Results also depend on index refresh timing.

An index result includes the source document and, when available, its indexed block ID. For readable table cells and canvas elements with precise location IDs, use a selected-document scan. If AFFiNE reports that the index is disabled, still building, or unavailable, the tool returns `workspace_search_index_unavailable` with guidance to try an explicit scan. All scans require supplied document IDs.

## Scan a selected set of documents

```json
{"workspaceId":"WORKSPACE","mode":"scan","docIds":["DOC_ONE","DOC_TWO"],"query":"릴리스 일정","kinds":["block","database_cell","canvas"]}
```

Provide up to 20 explicit document IDs. This works without an indexer and searches only readable content in those documents. It matches literal text after Unicode NFKC and whitespace normalization, using Unicode simple case folding. Decomposed Hangul and full-width text normalize consistently, Greek sigma variants match, and punctuation in a query is treated literally. Excerpts retain display casing. The scan searches document titles up to the normal per-entry text limit and shortens only the title label returned alongside results. It also covers reachable blocks, native table and supported database-cell display values, and text in supported Edgeless blocks and canvas elements. It does not open files, follow links, or download and search blobs. Attachment and image blocks can still contribute their names or captions. Nothing is indexed or stored by this tool.

Every result includes the excerpt, source document, locator, and an AFFiNE URL. Both modes preserve any path prefix configured in the AFFiNE base URL. A table or database cell returns the containing block and the row and column IDs. Its URL points to the table or database block. Canvas results can include an element ID, a containing frame ID and an Edgeless URL. Ask `read_doc` or `get_edgeless_canvas` for the corresponding structured content.

A scan reports how many of the requested documents it read or skipped, and whether the corpus or result limit was reached. Missing and unreadable documents are counted together, with no individual detail disclosed. A zero-result scan with skipped documents or a truncated corpus covers only the content that was read. Scan limits include 4 MiB per document snapshot, 16 MiB total decoded snapshots, 5,000 text entries, one million UTF-16 code units, 12,000 code units per entry, and a 30-second budget between checking the workspace and completing the scan. Requests already in progress may take their upstream timeout to settle.
