# Workspace content search

Use `search_workspace` when you know the text you need and need a short excerpt with a document link. `search_docs` still searches titles and accepts tag filters. Use `find_blocks` when you already know the document and want to find its blocks by type, heading, or linked page.

## Search the AFFiNE index

```json
{"workspaceId":"WORKSPACE","query":"deployment checklist","limit":10}
```

Indexed mode uses AFFiNE's workspace keyword index and verifies document read permission for returned candidates. Results reflect index coverage and refresh timing. An index result supplies the document and, when available, its indexed block ID. This mode does not do semantic search or return database-cell and canvas-element IDs. If the index is disabled or unavailable, the tool reports `workspace_search_index_unavailable` when AFFiNE returns an indexer error. It does not silently switch to scanning or widen any requested scope.

## Scan a selected set of documents

```json
{"workspaceId":"WORKSPACE","mode":"scan","docIds":["DOC_ONE","DOC_TWO"],"query":"릴리스 일정","kinds":["block","database_cell","canvas"]}
```

Provide up to 20 explicit document IDs. This works without an indexer and searches only readable content in those documents. It uses case-insensitive literal matching after Unicode NFKC and whitespace normalization. Latin characters, decomposed Hangul, and full-width text are supported. Scan includes document titles, reachable blocks, native table and supported database-cell display values, and text in supported Edgeless blocks and canvas elements. It does not open files, follow links, or download and search blobs. Attachment and image blocks can still contribute their names or captions. Nothing is indexed or stored by this tool.

Every result includes the excerpt, source document, locator, and an AFFiNE URL. A table or database cell returns the containing block and the row and column IDs. Its URL points to the table or database block. Canvas results can include an element ID, a containing frame ID and an Edgeless URL. Ask `read_doc` or `get_edgeless_canvas` for the corresponding structured content.

A scan reports how many of the requested documents it read or skipped, and whether the corpus or result limit was reached. Missing and unreadable documents are counted together, with no individual detail disclosed. A zero-result scan with skipped documents or a truncated corpus covers only the content that was read. Scan limits include 4 MiB per document snapshot, 16 MiB total decoded snapshots, 5,000 text entries, one million UTF-16 code units, 12,000 code units per entry, and a 30-second budget between checking the workspace and completing the scan. Requests already in progress may take their upstream timeout to settle.
