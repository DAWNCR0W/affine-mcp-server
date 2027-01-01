# Tool Reference

`tool-manifest.json` is the source of truth for the canonical tool names exposed by this server.

Use this document as a grouped catalog. For exact schemas, your MCP client should inspect `tools/list`.

## Conventions

- The manifest includes single-item tools kept for existing clients. The `compact` profile uses their [batch equivalents](configuration-and-deployment.md#use-a-tool-profile).
- Document editing relies on AFFiNE WebSocket-backed operations where noted
- Experimental organize tools are marked explicitly
- Choose `AFFINE_TOOL_PROFILE=read_only`, `core`, `authoring`, or `compact` to reduce the advertised tool surface
- Invalid profile, group, and tool names stop startup; the server never falls back to a broader surface

Handler failures are normalized into an MCP error result with `isError: true`,
`ok: false`, a stable `code`, `retryable`, and `recoveryGuidance`. Authentication
or network classification may also appear as `causeCode` when it differs from
the primary code. SDK-level input or schema validation can remain a native
protocol error. Use the returned fields to decide whether to inspect, correct,
or retry an operation; do not infer success from human-readable error text.

Realtime tools select legacy joins for AFFiNE 0.27.4 and document batch joins for 0.27.5-beta.3 and stable 0.27.5+ (beta.2 is unsupported). Batch sync defaults to protocol 1; lifecycle-activated workspaces require an explicit protocol-2 override for reads, and [protocol 2 writes](protocol2.md) require a separate opt-in and a verified server version. See [WebSocket compatibility](configuration-and-deployment.md#websocket-compatibility) for overrides, version rejection, and lifecycle diagnostics.

## Workspace

| Tool | Purpose | Notes |
| --- | --- | --- |
| `list_workspaces` | List all available workspaces | Includes best-effort profile names, avatar references, and direct URLs; set `includeProfile: false` for a faster GraphQL-only response |
| `get_workspace` | Read workspace details | Includes permissions plus best-effort profile metadata and a direct URL |
| `create_workspace` | Create a workspace with an initial document | Destructive in the sense that it creates new server state |
| `update_workspace` | Update workspace settings | Requires at least one of `public` or `enableAi`; use carefully in shared workspaces |
| `delete_workspace` | Permanently delete a workspace | Destructive; `confirmWorkspaceId` must exactly match `id`; unconfirmed outcomes return an MCP error instead of a success receipt |
| `list_workspace_tree` | Return the workspace document hierarchy as a tree | Useful before moving docs; depth is limited to 0-20 |
| `get_orphan_docs` | Find documents that are not linked from a parent doc | Useful for cleanup and audits |

`list_workspaces` and `get_workspace` add `name`, `avatar`, `url`, and `profileStatus` to the existing GraphQL fields. `profileStatus` is `available`, `unavailable`, or `skipped`. Profile loading is best effort, so a realtime metadata failure leaves the GraphQL workspace visible with nullable profile fields. The `avatar` value is AFFiNE's stored avatar reference and is not guaranteed to be an external URL. Set `includeProfile: false` on `get_workspace` for a GraphQL-only lookup with `profileStatus: "skipped"` and nullable profile fields.

Document metadata tools that load the workspace-root snapshot distinguish an
unavailable root from an empty one. `workspace_root_unavailable` means the root
snapshot could not be loaded or confirmed; it must not be presented as a
workspace with zero documents. An empty workspace is reported only after the
root is loaded successfully and contains no document entries. This code does not
describe the best-effort profile loading used by `list_workspaces` or
`get_workspace` above. Check `recoveryGuidance` and `affine-mcp doctor` before
trying again.

`create_workspace` creates the server workspace first and then synchronizes its
initial document. A partial result keeps `ok: true` because the workspace exists
and includes `workspaceId`, `firstDocId`, `status`/`syncStatus: "partial"`, and
`requiresManualRepair: true` when the follow-up sync is unconfirmed. Treat the
IDs as durable recovery handles: call `read_doc` with that workspace and
`firstDocId` first, because the timed-out sync may still complete, then repair
the existing document if needed. The message and `recoveryGuidance` state that
no automatic retry is scheduled; callers must not issue a second
`create_workspace` request that could produce a duplicate workspace.

Generated `url` fields are browser links built from the configured AFFiNE base
URL. `AFFINE_GRAPHQL_PATH` changes the API endpoint only; it is not appended to
workspace or document links. For a custom route, keep the deployment base in
`AFFINE_BASE_URL` and set the route separately, for example
`AFFINE_GRAPHQL_PATH=/api/graphql`.

## Organization

| Tool | Purpose | Notes |
| --- | --- | --- |
| `list_collections` | List workspace collections | |
| `get_collection` | Read a collection by id | |
| `create_collection` | Create a collection | |
| `update_collection` | Rename a collection | |
| `update_collection_rules` | Replace a collection's rules and rebuild its allow-list from workspace docs | Useful for rule-backed collections |
| `delete_collection` | Delete a collection | Destructive |
| `add_doc_to_collection` | Add a document to a collection allow-list | |
| `remove_doc_from_collection` | Remove a document from a collection allow-list | |
| `list_organize_nodes` | Dump the organize or folder tree | Experimental |
| `create_folder` | Create a root or nested folder | Experimental |
| `create_workspace_blueprint` | Create a simple workspace folder blueprint | Good for structured onboarding setups |
| `rename_folder` | Rename a folder | Experimental |
| `update_folder_icon` | Set or clear a folder's sidebar icon (emoji, or named icon with optional color) | Experimental. See [Sidebar icons](#sidebar-icons) |
| `get_folder_icon` | Read a folder's current sidebar icon | Experimental |
| `delete_folder` | Delete a folder recursively | Experimental and destructive |
| `move_organize_node` | Move a folder or link node | Experimental |
| `add_organize_link` | Add a doc, tag, or collection link under a folder | Experimental |
| `delete_organize_link` | Delete a doc, tag, or collection link | Experimental and destructive |

Collection rules accept `title` with `contains`, `equals`, or `startsWith`; `tag` with `contains` or `equals`; and `docId` with `equals` or `in`. All values are trimmed nonblank strings, except `docId` with `in`, which requires a nonempty list of nonblank strings. Invalid combinations reject the entire request before changing membership; they are never silently dropped from a submitted rule set.

## Documents

### Discovery and metadata

| Tool | Purpose | Notes |
| --- | --- | --- |
| `list_docs` | List documents with pagination | Includes `node.tags` |
| `list_tags` | List all tags in a workspace | |
| `search_docs` | Search titles with substring, prefix, or exact matching | Supports tag filter, updatedAt sorting, and zero-based `offset`; limit is 1-200 |
| `find_doc_by_title` | Find documents whose title exactly matches a supplied title | Supports optional case-insensitive matching and a result limit |
| `list_docs_by_tag` | List documents with a specific tag | |
| `get_doc` | Read document metadata | |
| `read_doc` | Read block content and plain text snapshot | WebSocket-backed; block rows include formatting-preserving `deltas`, hierarchy-derived `parentId` values, `linkedDocIds` for inline LinkedPage references, code block `language`/`preview` state (`preview` is `null` when unset), image `sourceId`, `blobUri`, `caption`, and `bounds`, and attachment `sourceId`, `blobUri`, `name`, `size`, `mimeType`, `caption`, and `embed`. `blobUri` is the `affine://blob/<key>` reference to pass to `get_blob` (with the same `docId`), or `null` when the block stores no blob key |
| `find_blocks` | Find blocks by text, type, flavour, heading section, or linked page | Returns `{ blocks, revision }` with IDs, parent IDs, types, flavours, and snippets of at most 160 characters. |
| `get_doc_revision` | Read the current document revision | Returns only `docId` and `revision`. The revision matches `read_doc`; a missing document has `revision: null`. |
| `get_capabilities` | Inspect the server's high-level authoring and fidelity capabilities | Use `view: "summary"` for profile and tool counts. The default full response reports this session's tool names in `server.effective.enabledTools` and disk upload configuration in `blobUpload.filePath`. In native mode, use `native_capabilities` to discover the official endpoint's tools. |
| `analyze_doc_fidelity` | Analyze how a document maps to Markdown and which native AFFiNE structures are lossy | Good before export or migration |
| `list_children` | List direct child docs linked from a document | |

Pass `blockIds` to `read_doc` to return up to 200 distinct blocks in document
order. It reports `missingBlockIds` in request order and returns the
document-wide revision when available. `blockCount` and `plainText` cover the returned blocks.
Parent and child IDs can refer to unselected blocks. The title is included
when the page block is selected. Targeted reads cannot render Markdown.
Both targeted reads and revision lookup reduce the MCP response size and
still load the document snapshot from AFFiNE.

`find_blocks` combines filters and returns matches in document order. Its
`query` matches a case-insensitive substring after Unicode NFKC normalization.
Snippets retain the source spelling, including full-width characters and
decomposed accents. Read the original block before editing it. `type` accepts a stored value
such as `h2` or `bulleted`, or a block kind such as `heading`, `list`, `image` or `table`.
`headingText` matches the full heading text ignoring case and scopes the results
to the heading and subsequent blocks up to the next heading of equal or higher
rank. `linkedPageId` matches inline LinkedPage references and linked or synced
document blocks. The default limit is 20 (range 1–200). A missing document
returns an empty list and `revision: null`.

### Incomplete workspace snapshots

By default, `read_doc` rejects incomplete Yjs snapshots. Set the server environment
variable `AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT=true` to allow a content-only read
when the workspace root decodes but has pending Yjs updates. The requested page
must still load independently, pass snapshot validation and contain an
`affine:page` block. Invalid bytes, permission errors and connection failures
still fail the read.

A content-only result includes `workspaceMetadataAvailable: false`, a `warning`
and `revision: null`. It omits `tags`, including on targeted and compact reads.
Use `includeMarkdown: true` on a full-page read if you need Markdown.
Standalone exports, `find_blocks`, revision lookups and writes retain their
existing checks. Wait for synchronization to recover and read the page again
before editing it or combining pages of results.

If snapshot validation fails, `read_doc`, `update_block` and `update_blocks`
identify the workspace root or page in the `document_snapshot_unavailable`
error. Both edit tools reject malformed or incomplete snapshots before saving.
On legacy connections they also reject an absent workspace root or missing
page registration before sending an edit. Protocol 2 uses server-managed
timestamps. A later `workspace_page_updated_date_failed` means the content was already
saved. Read the page before taking further action and avoid repeating the edit.

### Response size controls

These controls are optional. Omitted options preserve full responses, except
that **every `read_doc` response now includes `totalBlockCount`**. This additive
field counts all stored blocks, including page/note/surface wrappers and orphan
blocks; a missing document returns zero and `revision: null`. `blockCount`
counts returned blocks and a non-null `revision` describes the whole document.
Capability discovery also advertises the added features. No tool is added or
renamed, and `server.capabilityVersion` remains 1.

For large documents, use `limit` and continue with `afterBlockId` set to the
last returned content block ID. Repeat the same options and compare the
whole-document `revision` across calls. Restart if it changes. Selection
happens before decoding rich text and table cells. Each call still reads
the document snapshot from AFFiNE.

`read_doc` accepts:

| Parameter | Behavior |
| --- | --- |
| `view: "full"` | Existing block shape, including deltas and native fields (default). |
| `view: "compact"` | Each block is `{id, flavour, type, parentId, text, checked?}`; image and attachment blocks add `sourceId` and `blobUri`, attachments also `name`. Only blocks with delta attributes also include `deltas`; these are the **complete** runs, preserving positions and references. |
| `view: "outline"` | Same basic fields (including the image and attachment blob fields), full heading text, and up to 80 Unicode code points of other block text. No deltas. |
| `includePlainText` | Include aggregated text for selected blocks. Defaults to true for full and false for compact/outline. |
| `blockIds` | Existing selection of up to 200 distinct block IDs; missing IDs remain explicit. Works with all views. |
| `section` | Heading block ID; includes that heading and subsequent content until the next heading of the same or higher level. Unknown/non-heading IDs are errors. |
| `tail` | Last N top-level content blocks, plus their descendants. Top-level content belongs directly to a note, or is an orphan root. Page/note/surface wrappers are excluded. |
| `afterBlockId`, `limit` | Content blocks after an existing anchor in document traversal order, optionally capped by limit. `limit` alone reads from the start. Unknown anchors are errors. |

Use only one selector (`blockIds`, `section`, `tail`, `afterBlockId`). `limit`
can accompany `afterBlockId` or stand alone. Selected reads cannot combine with
`includeMarkdown`. Compact and outline are reading views; fetch full deltas
before editing rich text or native content such as tables. A compact read does
not mutate content; edits using deltas from a full read preserve references and
formatting, with the same `expectedRevision` checks as any other edit.

`update_block`, `update_blocks`, `delete_block`, `append_block`,
`append_markdown`, `move_block`, `update_database_row` and `update_database_rows` accept
`return: "full" | "after" | "minimal"`.

| Mode | Result |
| --- | --- |
| `full` (default) | Existing response, unchanged. |
| `after` | Full response without `previous`, `deletedBlock`, `deletedBlocks` or the move's `fromParentId`/`fromIndex`. `update_blocks` omits `previous` from each result. Append and database-update responses have no before snapshot and stay the same. |
| `minimal` | `{ok: true, blockId, revision}`. `append_markdown` and `update_blocks` use `blockIds`, `delete_block` uses `deletedIds`, and `update_database_rows` uses `rowBlockIds`. For `update_database_row`, `blockId` is the row block ID. |

Minimal delete responses include only the deleted block IDs alongside `ok` and
`revision`; they omit content snapshots and connector details. A missing block
is an idempotent success with `deletedIds: []`. No-op updates still return a
revision. Errors, partial writes and uncertain acknowledgements retain their
existing recovery details rather than becoming a minimal success receipt.
Frames with nonempty `missing` ownership IDs also retain their full receipt,
including `missing` and `ownedIds`, so partial placement remains visible.

`export_doc_markdown` accepts `tailSections` or `fromHeading` (mutually
exclusive). `tailSections: N` returns the last N sections at the shallowest
heading level present, including their nested headings. A document without
headings is returned whole. `fromHeading` starts at the first heading with
exactly that visible text and errors when absent. Fenced code does not create
sections; ATX and Setext headings both work. Frontmatter is added after section
selection if requested. Optional `maxChars` caps the final Markdown in Unicode
characters, including frontmatter and a `\n\n[... truncated ...]` marker (or `…`
for a tiny budget). Supplying `maxChars` adds `truncated: true | false`; omitting
it preserves the legacy shape. Outline and Markdown previews stop before an
incomplete character cluster, such as an emoji sequence. Truncated Markdown may cut a
formatting construct or frontmatter in the middle.

`read_database_cells` accepts `compact: true` to return rows as
`{rowBlockId, title, linkedDocId?, cells: {columnKey: value}}`. Values are select
labels, multi-select label arrays, UTC ISO date strings, numbers, booleans,
plain text, or arrays of attachment references. Absent cells remain omitted and
compare as null.

Both compact and full rows use display names as cell keys when unambiguous.
Unnamed columns, duplicate names and names matching another column's ID use
column IDs instead. This applies even if you select just one column. For
cell writes, projections, filters and sorts, exact IDs take precedence.
Name matching trims whitespace and ignores case. If a name has multiple
matches, retry with one of the IDs listed in the error.

Computed `created-time` and `created-by` values always come from row metadata,
even if stale stored cell entries exist for those columns.
Reference-bearing cells use `{value, deltas}` with complete runs, and
reference-bearing titles additionally retain `titleDeltas`. Other formatting
does not add deltas to compact database output.

Set `offset: 0` to [page through rows](database-sync.md#read-or-export-in-pages).
Pages default to 200 rows and accept a `limit` from 1 to 10,000. Use `nextOffset`
and `pageRevision` to continue. Without `offset` or `pageRevision`, reads
return the original `rows` object with no extra metadata.

Optional `where: [{column, op, value}]` filters are ANDed, then
`sort: [{column, dir: "asc" | "desc"}]` is applied, then `offset` and `limit`. Column lookup
uses the existing name/ID rules; filters and sorting can use columns omitted
from `columns`. Unknown columns are errors. Filtering works with either full
or compact output. Text comparisons are case-sensitive. `eq`/`ne` compare
display values (or test one multi-select label); `in` requires an array and
matches any listed value/label; `contains` tests a text substring or a
multi-select label. `lt`/`lte`/`gt`/`gte` compare numbers or strings of matching
types. `empty` takes no value and matches null, missing, empty string, or an
empty array. `eq null` also matches missing cells. Dates require valid ISO
values: `YYYY-MM-DD` compares UTC days, while timestamps compare instants.
Sorting is stable for equal keys, with missing values last in either direction.
For attachment columns, `empty` is the only supported filter operator.
Sorting by an attachment column returns an error. A cell with invalid stored
attachment data returns `value: null` and a per-cell `warning` in the full view,
or `{value: null, warning}` in compact mode. These cells do not match `empty`.

For example, a compact daily query can use:

```json
{
  "docId": "synthetic-tasks",
  "databaseBlockId": "synthetic-database",
  "compact": true,
  "where": [
    {"column": "Status", "op": "eq", "value": "open"},
    {"column": "Due", "op": "lte", "value": "2026-11-20"}
  ],
  "sort": [{"column": "Due", "dir": "asc"}],
  "limit": 10
}
```

`get_mindmap` also accepts `offset` and `limit` to keep each [node page](#native-mindmaps) small.

Discover support via `get_capabilities.responses`, `readDoc`, `database` and
`export`. These controls reduce MCP output, not the AFFiNE snapshot downloaded
by the server. Reproduce synthetic payload measurements with
`npm run build && npm run measure:responses`; the script uses only loopback
fixtures (60 content blocks, 10 dated headings, references, and 40 database rows).

`search_docs` uses zero-based `offset` pagination over the matching metadata
entries. Set `view: "compact"` for result rows containing only `docId`, `title`, and `inTrash`. Omitting `view` keeps full rows. Its response includes `offset`, `limit`, `totalCount`, `hasMore`,
`truncated`, and `nextOffset` alongside `results`:

- `hasMore` is true when another matching page remains after the returned rows.
- `truncated` is true when the requested `limit` capped the current response;
  it is a signal to continue with `nextOffset`, not an indication that results
  were lost.
- `nextOffset` is the next offset to request when more rows remain and is null
  when the page is complete.

Continue while `hasMore` is true. An empty `results` array is not by itself a
failure or proof that the workspace has no documents; check `totalCount` and
`nextOffset` as well.

`get_capabilities` separates what the server supports from what this process
currently exposes. `server.supportedTools` is the full implemented tool list;
`server.effective.profile` and `server.effective.enabledTools` describe the
surface after `AFFINE_TOOL_PROFILE`, disabled groups/tools, and any auth-mode
policy are applied. A capability can therefore be supported while its related
tool is absent from `tools/list`; use `tools/list` as the final callable-surface
check.

Omit `view` or pass `{"view":"full"}` for the full response. Pass
`{"view":"summary"}` to get only
`{ server: { profile, enabledCount, supportedCount } }`. `enabledCount` counts
the tools available to the current process after filtering. `supportedCount`
counts the tools in the server's complete catalog.

### Publish and visibility

| Tool | Purpose | Notes |
| --- | --- | --- |
| `publish_doc` | Make a document public | Checks the returned workspace, document, public flag and sharing mode. On `doc_sharing_unconfirmed`, inspect `get_doc` before retrying. |
| `revoke_doc` | Revoke public access | Requires a matching document with `public: false`. An unconfirmed result can mean the page is still public. Check sharing in AFFiNE. |

### Create, duplicate, and move

| Tool | Purpose | Notes |
| --- | --- | --- |
| `create_doc` | Create a new document | `content` is stored as one plain paragraph; accepts `folderId` for immediate organize-folder placement |
| `create_doc_from_markdown` | Create a document from Markdown content | Creates native blocks, accepts `folderId` for immediate organize-folder placement, converts `[label](LinkedPage:<docId>)` links to native inline linked-doc references, and converts `$$...$$` and `$...$` math to native equations |
| `inspect_template_structure` | Inspect a template's native AFFiNE structure and native-clone support | Helps choose a clone strategy |
| `instantiate_template_native` | Instantiate a template via native AFFiNE block cloning, with optional Markdown fallback | Higher-fidelity than Markdown-only cloning |
| `move_doc` | Move a document in the sidebar by relinking it under another parent | Validates resources and cycles. Verifies the destination link before removing linked or synced embeds and inline page references from the source. A failed verification reports partial progress and identifies which parent to inspect before retrying. |
| `trash_doc` | Move a document to the AFFiNE trash | Recoverable with `restore_doc`; preserves document content and is safe to retry |
| `restore_doc` | Restore a document from the AFFiNE trash | Preserves document content and is safe to retry |
| `delete_doc` | Delete a document | WebSocket-backed and destructive; `confirmDocId` must exactly match `docId`. Metadata removal, request acknowledgement, and verified content absence are reported separately. Servers may retain readable, syncing content; unverified deletion returns `status: partial`, `contentDeleted: false`, and a warning. Returns `revision: null` only after content absence is verified; partial and error results omit `revision`. |

If a legacy metadata write is acknowledged but the page is still listed after three reads, deletion stops before sending a content deletion request. The error includes `causeCode: doc_metadata_delete_unconfirmed` and omits `metadataRemoved`. Check the workspace before trying again.

AFFiNE `0.27.4` can acknowledge a workspace document deletion while leaving its
body readable. Treat `contentAbsenceVerified: true` as confirmation that the server
reports the content absent.

Use `create_doc_from_markdown` when the initial content contains headings, lists,
links, quotes, tables, code fences, or math. `create_doc.content` does not parse Markdown;
when structured Markdown is detected, its receipt warns that the content was
stored as one plain paragraph.

`create_doc_from_markdown`, `append_markdown`, and `replace_doc_with_markdown`
preserve nested bullet, numbered, and task lists as native parent/child blocks,
including supported inline formatting and checked states. Export uses the
parent's list marker width for indentation, so mixed list hierarchies survive
re-import. Parsed and applied block counts include nested items. Other import
losses remain reported; nested list structure alone no longer produces a
flattening warning.

Markdown import links plain text automatically only when it has a scheme such as
`https://`, starts with `www.`, or is an email address. File names such as
`README.md` and bare domains such as `example.com` stay plain text; write
`https://example.com` or `[example.com](https://example.com)` to link them.
Standalone relative links such as `[Guide](./guide.md)` and `[Details](#details)`
remain inline links. Relative images stay as text with a warning.

Markdown exports report image references as lossy because the files are
external to the Markdown. For a standalone `![caption](affine://blob/<key>)`,
append and replace can reuse an image block reachable in the original document.
When `append_markdown` targets the edgeless surface, the image starts at
100 × 100, the same default as `append_block` without dimensions.
A template's Markdown fallback can reuse an image from the source template in
the same workspace. Fresh imports and unknown blob references produce bookmarks
with a warning. External images are never downloaded automatically.

Markdown import and export map LaTeX math to AFFiNE's native equations: a
`$$...$$` block becomes an equation block and `$...$` becomes an inline
equation. TeX backslashes such as `\,` are kept as written. Inline `$` follows
Pandoc's rules, so text such as `$5 and $10` stays plain; write `\$` for a
literal dollar sign next to math. Display math inside a list item or quote is
imported as an inline equation in that block.

### Content editing

| Tool | Purpose | Notes |
| --- | --- | --- |
| `update_doc_title` | Rename a document in workspace metadata and in the page block | Resaving a title that already matches both locations keeps the existing `revision`. A metadata-only rename can return `revision: null` when the page-content snapshot is unavailable. Renaming a saved page that is missing from workspace metadata registers it, which repairs a creation that timed out before metadata was written. |
| `update_doc_icon` | Set or clear a document's sidebar icon (emoji, or named icon with optional color) | See [Sidebar icons](#sidebar-icons) |
| `get_doc_icon` | Read a document's current sidebar icon | |
| `append_block` | Append canonical block types with validation and placement control | Inline-rich-text block content accepts a plain string or formatting-preserving delta array. Also supports media, embeds, database, and edgeless blocks. `frame`/`edgeless_text`/`note`/`image` accept `x`/`y`/`width`/`height`; for `image` they set `prop:xywh` plus `prop:width`/`prop:height`, attach the block to the `affine:surface` block (edgeless, not inside a note), and make it a valid connector endpoint. When only a position is supplied, the omitted dimensions default to 100 so bounds and rendered size agree; surface-parented images that omit geometry reuse their stored `prop:width`/`prop:height` and default only a missing dimension to 100 (note images keep `[0,0,0,0]`). An explicit `placement` (a note `parentId` or a note sibling) overrides the automatic surface attachment: the image keeps its geometry but stays in the document flow and is not listed by `get_edgeless_canvas`. `note` with `text` auto-creates a child paragraph. `code` accepts `language`, `caption`, and an optional `preview` boolean, for example to open an `html` block in Preview. Bookmarks allow canonical web, mail, telephone, `affine://blob/<key>`, and `affine://doc/<id>` URLs; iframes require HTTP(S); provider embeds require HTTPS URLs on official hosts. URL validation does not make an outbound server fetch. Image and attachment `sourceId` values are exact opaque keys returned by `upload_blob`, including keys containing spaces or path separators. |
| `edit_block_text` | Replace unique text spans in a paragraph, heading, quote, list, or code block | Applies 1–200 ordered edits and returns `{ updated, blockId, revision }`. Identical plain-text replacements return `updated: false` without a write. |
| `update_block` | Edit a block in place, including [alignment](#block-alignment) | `text` accepts a plain string or formatting-preserving delta array. Also supports todo checked state, list style, code block `language` and `preview` state, and same-flavour paragraph/heading/quote conversions. Cross-flavour conversions are rejected because AFFiNE replaces the block id. |
| `update_blocks` | Edit 1–200 existing blocks in one document | Pass `updates` with a distinct `blockId` in each edit. For a single edit, move the block ID and editable fields from `update_block` into `updates[0]`. Keep `expectedRevision` and `return` on the call. Full and after responses return the number of changed blocks, per-block receipts in `results`, and `revision`. Minimal responses return all requested `blockIds` in input order, including no-op edits. |
| `add_table_rows` | Add rows to an existing native AFFiNE table | Supply a nonempty `rows` array of rich-text cells matching the column count, or omit `rows` to add one empty row. Omit `index` to append, or insert at a zero-based position from 1 through the current row count. Preserves the header, existing cells, and column widths. Returns the resulting document `revision`. |
| `update_table_cell` | Replace one cell in an existing AFFiNE table | Uses zero-based row/column coordinates, preserves arbitrary inline attributes, and keeps the first row bold. Plain-text updates preserve existing cell formatting when the text is unchanged. Returns the resulting document `revision`. |
| `update_table_column_widths` | Set every column width in an existing AFFiNE table | Widths follow current column order. Values are 60–4096 px; `null` restores AFFiNE's automatic width. `read_doc` returns `tableColumnWidths` for exact readback and rollback. Returns the resulting document `revision`. |
| `delete_table_row` | Delete a row in place | Uses a zero-based `index`. The remaining header can stand alone. |
| `insert_table_column` | Insert or append a column in place | Use a zero-based `index` or omit it to append. Accepts optional rich-text `header` and pixel `width` (60–4096). |
| `delete_table_column` | Delete a column in place | Uses a zero-based `index`. Preserves other widths and cell formatting. |
| `move_block` | Move or reorder an existing block without changing its id | Reuses `append_block` placement (`parentId`, `beforeBlockId`, `afterBlockId`, or `index`) and rejects root moves, cycles and ambiguous ownership. Only blocks with the `affine:paragraph` flavour can be placed directly in a database. Rows with stored cells can be reordered within the database but cannot be detached. `affine:image` blocks are moved as images, so an image can be moved onto the surface. A page image keeps its stored `prop:width`/`prop:height` (the editor may have resized it after `prop:xywh` was written), a dimensionless image receives the 100x100 default there, and moving a surface image into the page flow (note, paragraph, or list) copies its canvas size into the stored dimensions. |
| `create_semantic_page` | Create an AFFiNE-native page with an intentional section skeleton and native block composition | High-level authoring helper |
| `append_semantic_section` | Append a semantic section to an existing page by heading title | High-level authoring helper |
| `append_markdown` | Append Markdown content to an existing document | |
| `replace_doc_with_markdown` | Replace the main note content with Markdown | Destructive. Requires `full` or `compact` with the `destructive` group enabled. Applies the replacement as an all-or-nothing local batch. Empty output requires `allowEmpty: true`. |

### Block alignment

Pass `textAlign` as `left`, `center` or `right` to `append_block`, `update_block`
or an entry in `update_blocks`. Images and native tables accept alignment
alone in the update tools. Paragraphs, headings, quotes and list items can
also change text or formatting in the same edit. Align the children of a note
individually. A table's alignment positions the whole table.

To insert a small image after a heading, pass the blob key from `upload_blob`
and keep the image in page flow with explicit placement.

```json
{
  "docId": "project-notes",
  "type": "image",
  "sourceId": "uploaded-image-key",
  "width": 160,
  "height": 160,
  "placement": { "afterBlockId": "heading-id" },
  "textAlign": "left"
}
```

To change the alignment later, call `update_block` with
`{"docId":"project-notes","blockId":"image-id","textAlign":"right"}`.
Omitting the field preserves existing alignment or leaves the creation default
to AFFiNE. All `read_doc` views, `find_blocks` and edit snapshots include
`textAlign` when a supported value is stored. An unset image normally appears
centered. Alignment does not change canvas coordinates, size or placement.

### Native table editing

For native tables, `append_block` accepts up to 1,000 rows, 100 columns,
and 5,000 cells per creation request. The cell count bounds the generated
Yjs update. Grow the existing block through `add_table_rows` and
`insert_table_column` in batches of up to 5,000 new cells each. Editing
rejects populated flat and nested layouts in the same table, duplicate
order keys and ambiguous row or column IDs. The row and column deletion tools and
`insert_table_column` return `ok`, `blockId`, `revision`, `index`, and the
affected row or column ID. `add_table_rows` returns the inserted `rowIds`
and the resulting dimensions. All four accept `expectedRevision` and
preserve other cell deltas and widths. The final remaining row and column
are protected.

`update_table_cell` reads the previous value of the selected cell only.
`update_table_column_widths` reads layout metadata without decoding cell text.
Document reads and [backup Markdown](workspace-backup.md) use the same row and
column order for flat and nested native tables.
Feature and creation limit discovery is available through `docs.tableMutation`.

Document creation initializes the page's workspace `updatedDate`, and successful content edits advance it after the document write is acknowledged. This keeps AFFiNE's Updated lists and sorting in sync with MCP writes. Transient metadata failures, including `Too many concurrent writings` and transport timeouts, receive up to three retries after 500, 1000, and 2000 ms. Each retry reloads the workspace root and skips the write if its timestamp is already current; saved page content is never replayed. If the timestamp still cannot be confirmed, the tool returns `workspace_page_updated_date_failed` with `retryable: false`; inspect the saved document and repair its metadata rather than repeating the content edit.

New pages record the authenticated AFFiNE user's ID in the workspace's native
`docProperties.createdBy` record, so **Created by** displays the creating account.
This also applies to semantic pages, template instances (using the instantiating
account), and workspace welcome pages. Existing creator values are preserved;
editing an older page does not backfill or change its creator. HTTP/OAuth deployments
using a shared AFFiNE account record that backend account as the creator.

#### Document creation failures

Document content, workspace page registration, and native creator properties are persisted separately. Creation tools (`create_doc`, `create_doc_from_markdown`, `create_semantic_page`, and `instantiate_template_native`) reconcile failed writes using the same generated document ID and check existing metadata before retrying registration or creator writes. `metadataPersisted` covers both page registration and the creator record.

If completion still cannot be confirmed, the tool returns `isError: true`, `ok: false`, the allocated `workspaceId` and `docId`, the failed `stage`, and `recoveryGuidance`. `contentPersisted` and `metadataPersisted` are `true`, `false`, or `null` when read-back was unavailable. `DOCUMENT_CREATE_PARTIAL` identifies persisted content with incomplete workspace metadata or unconfirmed template tags; `DOCUMENT_CREATE_UNCERTAIN` identifies an unconfirmed outcome. For Markdown or native-template materialization failures, `contentPersisted: null` means the requested content is unconfirmed even though the document shell may already exist. If template tag synchronization fails after the content is saved, the tool returns `stage: "tags"` with `contentPersisted: true`. Inspect the existing document’s tags and use `add_tag_to_doc` to apply any that are missing. These responses set `retryable: false`: inspect the returned document ID and reconcile its metadata before issuing another creation request, which would allocate a different ID.

For `list_docs`, pagination follows the backend page even when deleted entries are filtered out. An empty visible page can still have `hasNextPage: true`; continue with its `endCursor` instead of treating an empty `edges` array as the end of the workspace.

Successful document-content mutations return a `revision` compatible with
`expectedRevision`, including no-op mutations. This applies to block, table,
database-row, mindmap, surface, and other document-content writes. Pass a
string revision as `expectedRevision` on the next edit. When `update_doc_title`
returns `revision: null`, verify the page title and call `get_doc_revision`
once the page is readable. Successful `deleted` and `already_absent` results
from `delete_doc` return `revision: null`. Partial results and errors omit it,
including when content absence is verified but metadata removal fails.
The token reflects the input snapshot plus acknowledged deltas, so an external
edit can make it stale before it is reused. If a revision check fails, read the
relevant content and reconcile before retrying. See
[concurrent writes](configuration-and-deployment.md#concurrent-writes).

#### Formatting-preserving block text

In `edit_block_text`, each `old_str` must occur exactly once in the plain text
after the preceding edits. Plain `new_str` inherits the first matched
character's inline attributes. Use an explicit delta array for different
formatting, or an empty string to delete a span. The tool rejects an edit
that cuts through a LinkedPage reference run or tries to extend a reference
with plain replacement text. If an edit fails, the entire call is rejected
before saving.

Code blocks accept optional `preview: true` or `preview: false` in `append_block`.
`update_block` accepts `language` and `preview` for existing code blocks without
changing their id or omitted text. Language strings are trimmed and lowercased
(up to 64 characters; blank becomes `txt`), matching code creation.
`read_doc` rows and editing snapshots include `preview`: a stored boolean, or
`null` when the native optional property is absent. Omitting `preview` during
creation leaves AFFiNE's default behavior intact; omitting it during an update
preserves the existing state. Preview rendering depends on the language and the
AFFiNE client, so setting the state does not add renderers for unsupported languages.

#### Callout appearance and body

With `append_block` and `type: "callout"`, pass `calloutIcon` as a single
emoji and `calloutColor` as one of `grey`, `blue`, `green`, `magenta`,
`orange`, `purple`, `red`, `teal`, or `yellow`. Omitted values default to
💡 and `grey`. Other block types reject these fields unless `strict: false`.

`update_block` and `update_blocks` accept both fields for existing callouts.
Omitted fields preserve their stored values. A `text` edit updates the first
child paragraph in place and preserves other children. If the callout has no
child paragraph, the edit adds one. Pass a plain string or rich-text deltas.
Use a single target ID for the paragraph's text in a batch, either the
callout or its child paragraph.

If an older callout shows 💡 in AFFiNE while `read_doc` returns a different
emoji, set `calloutIcon` to that emoji again with `update_block` or
`update_blocks`. This saves the icon in the format the editor reads.

All `read_doc` views and editing snapshots include `calloutIcon` and
`calloutColor` for callouts. `calloutIcon` is `null` for an absent icon or
a named AFFiNE icon. `calloutColor` is `null` when unset. In `read_doc`, the
body remains a separate child row. An `update_block` or `update_blocks`
snapshot shows the first child paragraph's text and deltas. Older callouts
can store text directly on the callout. A body edit replaces that text with
the child paragraph, and appearance edits preserve the existing body.
Markdown exports use a plain admonition.

For inline-rich-text blocks, `append_block.text`, `update_block.text`, and `update_table_cell.text` accept either a string or a delta array. Each delta requires a string `insert` and may contain arbitrary `attributes`; the server passes attributes through without restricting them to a fixed formatting vocabulary.

```json
[
  { "insert": "plain " },
  { "insert": "colored", "attributes": { "color": "var(--affine-text-highlight-foreground-blue)" } },
  { "insert": " highlighted", "attributes": { "background": "var(--affine-text-highlight-yellow)" } }
]
```

`read_doc` block rows and block snapshots returned by editing tools include both flattened `text` and formatting-preserving `deltas`; table rows additionally include the full `tableData` matrix and `tableCellDeltas`. Markdown export still reports and drops inline attributes it cannot represent; use `deltas` for lossless block-level read/modify/write flows.

Inline page references use `{ "insert": " ", "attributes": { "reference": { "type": "LinkedPage", "pageId": "<docId>" } } }`: one ASCII space per reference, with its label resolved by AFFiNE. Block, table-cell, and database rich-text writes reject visible reference labels and missing page IDs before saving. Exact legacy zero-width-space reference markers are normalized to native spaces when written; existing stored documents remain readable.

#### Sidebar icons

`update_doc_icon` and `update_folder_icon` accept an emoji or a named icon such as `{ "type": "affine-icon", "name": "FlagPanel", "color": "#EB4C42" }`. `name` must match an `@blocksuite/icons` export without the `Icon` suffix (for example `FlagPanel` for `FlagPanelIcon`); names are not validated, and unknown names render as no icon in AFFiNE. `color` is optional and accepts any CSS color.

### Tags

| Tool | Purpose | Notes |
| --- | --- | --- |
| `create_tag` | Create a reusable workspace-level tag | |
| `add_tag_to_doc` | Attach a tag to a document | |
| `remove_tag_from_doc` | Detach a tag from a document | |
| `delete_tag` | Delete a workspace tag and detach it from every document | Destructive; accepts a tag id or name, rejects an ambiguous name |

### Document properties and journals

| Tool | Purpose | Notes |
| --- | --- | --- |
| `list_doc_properties` | List workspace custom-property definitions and a document's current values | WebSocket-backed; reads the `db$<workspaceId>$docProperties` / `db$<workspaceId>$docCustomPropertyInfo` sub-docs |
| `create_custom_property` | Create a workspace-wide custom property definition | Types: `text`, `number`, `checkbox`, `date`. Returns the `propertyId` |
| `delete_custom_property` | Soft-delete a custom property definition by id or name | Destructive; existing values are hidden |
| `set_doc_property` | Set a document's custom property value by property id or name | Value validated per type (`checkbox` boolean, `number`, `date` `YYYY-MM-DD`, `text`) |
| `clear_doc_property` | Remove a custom property value from a document | |
| `set_doc_journal` | Set or clear a document's native AFFiNE Journal date | Requires an existing, non-trashed document; accepts a calendar-valid `YYYY-MM-DD` date or `null` to clear |

Use `set_doc_journal` with `workspaceId`, `docId`, and `date` to mark an existing document as a Journal entry. Changing `date` moves it to the new date in AFFiNE's Journals view; passing `null` removes only the native Journal assignment. Custom properties, including a custom property named "Journal", and creator metadata are preserved. Repeating an already applied date or clearing an absent date returns `updated: false` without writing.

```json
{"workspaceId":"<workspace-id>","docId":"<doc-id>","date":"2026-10-05"}
```

The result includes `workspaceId`, `docId`, the resulting `date` (or `null`), and `updated`. To clear the assignment, call the same tool with `"date": null`. A custom date property cannot substitute for this native Journal field.

If `docProperties` depends on a missing update from versions 2.2.0 through 3.8.3, `list_doc_properties` tries to reconstruct the deleted predecessors in memory. This can make pending native edits visible. It never copies live legacy values into the native result. If the old table is inaccessible or dependencies remain missing, the read fails with `doc_property_snapshot_unconfirmed`. Writes still require a complete native snapshot.

Custom properties use AFFiNE's workspace-scoped tables. To recover values written by versions before 3.8.4, call `list_doc_properties` with `includeLegacy: true`. Its separate `legacy` object contains the old definitions, decoded properties, and orphan values. If AFFiNE denies reads of the unscoped tables, the response includes the native results and `legacyUnavailable: true`. This read never imports or modifies data, so cleared native values, deleted definitions, and creator metadata stay intact. To restore an old value in AFFiNE, use `create_custom_property` for its definition and `set_doc_property` with the returned new property ID and the recovered value. Existing native properties are not automatically overwritten.

#### Repair incomplete document properties

Use this CLI command only for a workspace with property edits from 2.2.0 through 3.8.3. The account needs access to the whole properties table. Back up the workspace and pause editing before applying a repair.

```bash
affine-mcp repair-doc-properties --workspace-id WORKSPACE_ID
```

Both `list_doc_properties` and the preview can recover repeated edits to the same field in memory. Neither writes to the workspace. If a required edit is still missing, both return `doc_property_snapshot_unconfirmed`. Check workspace sync and permissions before trying again.

The preview reads both tables if needed. It returns JSON with `needsRepair`, the proposed `changes` and a `revision` when a repair is possible. Treat the output as private. It may contain document IDs, property values and account IDs. Review each change, including built-in fields such as `updatedBy`. Resolving concurrent edits can change a visible value, and the winning value may be older. If the preview is correct, replace both placeholders below.

```bash
affine-mcp repair-doc-properties --workspace-id WORKSPACE_ID --apply --expected-revision REVISION
```

The command sends only the missing deletion history and verifies the result against a fresh native read. It leaves the legacy table intact. The preview expires when either input changes. The server cannot lock out concurrent edits. If verification fails, inspect the workspace and preview again before retrying. Repeating the command on a complete table makes no changes.

This command cannot repair a missing workspace root, missing property definitions, or gaps that require importing live legacy data. If the preview fails, check permissions and sync status before considering a restore from backup. Use `includeLegacy` to inspect old values separately when the native table is readable. The CLI respects the configured workspace, document and tool restrictions. Applying requires both `set_doc_property` and `clear_doc_property` in addition to `list_doc_properties`.

### Markdown export

| Tool | Purpose | Notes |
| --- | --- | --- |
| `export_doc_markdown` | Export document content as Markdown | Preserves supported inline rich text and equations (as `$$...$$` and `$...$`), exports images as `![caption](affine://blob/<key>)` and attachments as `[name](affine://blob/<key>)` links, and safely escapes untrusted Markdown contexts, URLs, tables, code fences, and optional frontmatter. Attachment exports report fidelity loss because re-import cannot restore attachment blocks or their metadata from links. |
| `export_with_fidelity_report` | Export a document with a machine-readable fidelity report | Reports unsupported inline attributes and native block loss while using the same safe serializer |

## Database blocks

| Tool | Purpose | Notes |
| --- | --- | --- |
| `compose_database_from_intent` | Create a database block from a high-level schema intent | Useful for project boards and structured tables. `intent: "table"` builds a table view from your own `columns` (after the automatic Title column) and optional `seedRows`. The database, columns and rows are initialized in one content write; invalid columns or seed cells leave the document unchanged. |
| `add_database_column` | Add a column to a database block | Supports `title`, `rich-text`, `select`, `multi-select`, `number`, `checkbox`, `link`, `date`, and `attachment`; attachment cells accept one or more uploaded AFFiNE blob references shaped as `{ sourceId, name, mimeType?, size? }`; rejects a title addition when the current snapshot already contains one |
| `add_database_row` | Add a row to a database block | Rich-text and title values accept strings or delta arrays. Attachment values accept one `{ sourceId, name, mimeType?, size? }` object or an array with unique `sourceId` values. Each key needs an attachment or image block in the same document. AFFiNE's native schema may discard `size`. |
| `add_database_rows` | Add 1–200 rows to a database block in one write | Atomic. Each row is `{cells, linkedDocId?}`; attachment cells use the same blob-reference shape as `add_database_row`. Optional `expectedRevision` rejects stale content before adding rows. |
| `add_database_view` | Add a view (table or kanban) to an existing database block | Kanban requires `groupBy` with a select or multi-select column ID or unambiguous name. Duplicate view names are rejected. The new view inherits all current columns. Table views also support an empty stored columns array and return `groupBy: null` even when grouping input was supplied. `totalViews` includes unnamed views. Accepts optional `expectedRevision` from `read_doc` to reject stale edits before writing. |
| `update_database_column` | Rename a column or edit select options | Use stable column and option IDs from `read_database_columns`. `optionChanges` accepts `{ action: "rename", optionId, name }` and `{ action: "delete", optionId }`. |
| `delete_database_column` | Delete a non-title column and its cells | Also removes the column from view column lists. An active filter, sort, grouping or header dependency prevents deletion. |
| `update_database_view` | Reorder or hide/show columns in an existing table or kanban view | `columnOrder` is a full list of IDs. `hiddenColumnIds` sets the entire hidden set. Use `[]` to show all or omit it to keep current visibility. |
| `delete_database_row` | Delete a row by row block id | Destructive |
| `read_database_columns` | Read schema metadata, types, options, and view mappings | Useful before edits |
| `read_database_cells` | Read row titles and decoded cell values | Rich-text titles and cells include plain values and formatting-preserving deltas. Attachment cells return arrays of blob references. `mimeType` and `size` are included when available. See the attachment workflow below. |
| `update_database_row` | Update multiple cells on a row at once | Rich-text deltas are preserved; attachment values use the same blob-reference shape as `add_database_row` and `[]` clears the cell; `createOption` defaults to `true` |
| `update_database_rows` | Update 1–200 distinct rows in one database | Each entry accepts `rowBlockId`, `cells` and optional `linkedDocId`, with shared `createOption` and `expectedRevision`. Attachment cells use the same blob-reference shape as `update_database_row`; `[]` clears the cell. Validates the entire batch before one content write. Returns `{ updated, rowBlockIds, revision }` with row IDs in input order. |

To add a file to a database cell, upload it with `upload_blob`, then call
`append_block` with `type: "attachment"` and the upload key as `sourceId` in the
document containing the database. An existing attachment or image block in
that document referencing the same key also works. Set the cell value with
that `sourceId` and keep the block in the document while any cell uses the key.
Block moves and deletions, row deletion and Markdown replacement reject edits
that would detach the last image or attachment for a surviving cell. Clear
the cell with `[]` first or keep another block with the same `sourceId`.
For `compose_database_from_intent`, add the block before supplying an attachment
in `seedRows`.

To retrieve the file, call `get_blob` with the cell's `sourceId` as `key` and the
same `docId`. AFFiNE 0.27.4 and 0.27.5-beta.4 recognize attachment and image
blocks during storage cleanup. A blob referenced only by a cell may be
removed by cleanup, and 0.27.5-beta.4 rejects downloads of cell-only
references. You can still read existing cell metadata and clear the cell
with `[]`.

To add or update one row with a batch tool, wrap the single row's fields in
`rows: [row]`. The first row ID is `rowBlockIds[0]`, and `added` or `updated`
is a count. Move `cells` and `linkedDocId` into the row object, along with
`rowBlockId` for an update. Keep `createOption` and `expectedRevision` at the
top level. Use `return: "minimal"` on `update_database_rows` for
`{ ok: true, rowBlockIds, revision }`. The single-row tools retain their
original input and response formats.

Database maintenance tools accept `expectedRevision` and return a compact
result with `ok`, `blockId`, `revision`, and the affected column or view ID.
Deleting an option selected by a row requires `force: true`. Forced
removal clears matching single-select values and removes matching IDs from
multi-select values. Options used by a view must be removed from that view
first. The database title column is protected. For view order, include both
stored view column IDs and any implicit columns listed by
`read_database_columns`. Capability flags are `database.columnMutation`
and `database.viewColumnMutation`.

New rows created by `add_database_row`, `add_database_rows` and `compose_database_from_intent` record the
authenticated AFFiNE account and creation time in native block metadata. Paragraphs
inserted directly under a database by `append_block` or `append_markdown` do the same.
HTTP/OAuth deployments using a shared AFFiNE account attribute rows to that backend
account. Updating or moving an existing row preserves its creation metadata; older
rows are not backfilled.

## Edgeless canvas and surface elements

AFFiNE's edgeless doc has two layers: top-level edgeless blocks (`note`, `frame`, `edgeless-text`) with `prop:xywh`, and the surface layer (`affine:surface`) which stores free-floating shapes, connectors, canvas text, and groups in `prop:elements.value` — the native BlockSuite representation.

| Tool | Purpose | Notes |
| --- | --- | --- |
| `get_edgeless_canvas` | Read the full canvas: edgeless blocks (note/frame/edgeless-text/image/attachment) + surface elements with parsed `{x,y,width,height}`, aggregate `bounds`, per-type `elementCounts` | Image entries include `sourceId`, `blobUri`, `caption`, `width`, and `height`; attachment entries include `sourceId`, `blobUri`, `name`, `size`, `mimeType`, `caption`, and `embed`, so a reader can map a block to its blob and fetch it with `get_blob`. Only images and attachments attached to the surface block are listed; those inside page notes are excluded from canvas results and remain available through `read_doc`. Deterministic z-order (fractional-index sorted). Frame entries also include `presentationIndex`: sort by this separate key to obtain the presentation sequence; frames appended in sequence receive increasing presentation keys while remaining behind their contents in layer order. Note entries carry a structured `children` array of their block descendants (`flavour`, `type`, `text`, `language`, `checked`) so markdown-seeded content round-trips faithfully. Notes whose structured children exceed 512 levels report `childrenTruncated: true`. Their flat `text` still includes the deeper text. `compact: true` returns only id, type, index, geometry, text and links per surface element. |
| `add_surface_element` | Add a `shape`, `connector`, `text`, or `group` to the surface | Shapes: rect/ellipse/diamond/triangle with fill, stroke, and text. Each connector endpoint requires an ID or explicit position: `sourceId`/`sourcePosition` and `targetId`/`targetPosition`. Bound endpoints accept relative `[x,y]` positions in `[0,1]`; unbound endpoints use absolute positions. When both endpoints are bound by id and neither position is supplied, they auto-snap to BlockSuite's four tangent-carrying side-midpoints based on relative bounds. Creates the surface block if the doc doesn't have one. |
| `update_surface_elements` | Partially update many surface elements in one atomic write | Items take the `update_surface_element` fields; a missing element rejects the whole call. Supports `expectedRevision`. |
| `add_surface_elements` | Add many shapes/connectors/text/groups in one atomic write | Items take the `add_surface_element` fields plus an optional `key`; later connectors may use a `key` as `sourceId`/`targetId`, so a whole diagram is one call. Supports `expectedRevision`. |
| `list_surface_elements` | List all surface elements (optionally filter by `type` or `elementId`) | Returns raw `xywh` plus parsed `bounds` sorted by fractional `index` ascending; serializes `Y.Text` fields to plain strings. `compact: true` returns only id, type, index, geometry, text and links. |
| `update_surface_element` | Partially update an element by id | `x`/`y`/`width`/`height` merge with current `xywh` (move without resizing, or vice versa). `text`/`label`/`title` replace their `Y.Text` wholesale. Fields not applicable to the element's type come back in the response `ignored` list. |
| `delete_surface_element` | Delete an element by id | `pruneConnectors: true` additionally removes connectors referencing the deleted element or any cascaded node shape, listed in `prunedConnectors`. Deleting a native mindmap also deletes its node shapes, listed in `deletedNodes`. |
| `update_frame_children` | Replace a frame block's contents wholesale | Every resolved id (surface element or edgeless block) goes into `prop:childElementIds` and comes back in `ownedIds`; unknown ids in `missing`. Default `resizeToFit: true` recomputes xywh to match new contents + `padding` + title band; pass `resizeToFit: false` to preserve the current box. Pass `[]` to clear ownership (resize skipped). |
| `update_edgeless_block` | Partially update a note/frame/edgeless-text/image block | `x`/`y`/`width`/`height` merge with current `prop:xywh` (image blocks also update `prop:width`/`prop:height` so the rendered size follows, reuse their stored dimensions when a field is omitted (for page images the editor may have resized after `xywh` was written) instead of copying a stale or zero `xywh`, and reject `width`/`height` that are not integers from 1 to 10000); `background` replaces `prop:background` (edgeless-text and image blocks have none and report it under `ignored`). Fields not applicable to the flavour come back under `ignored`. Use for repositioning / resizing / recoloring without re-creating the block. |
| `delete_block` | Delete a block by id | Returns the deleted root and descendant snapshots so callers can reconstruct content. Removes descendants and unlinks from the parent's `sys:children` by default. `deleteChildren: false` keeps descendants orphaned; `pruneConnectors: true` also drops surface connectors referencing any deleted id. Protects page and surface roots and refuses to remove content shared with a different parent. Use `delete_database_row` to remove a row with stored cells. |

Single and batch surface additions/updates validate explicit `index` values as
BlockSuite base-62 fractional-index keys; malformed values reject the write.
Connector endpoint IDs must identify an existing surface element or document
block, including native image and edgeless-text blocks. Batch additions also
resolve earlier local keys. Omit an endpoint ID to use absolute endpoint
coordinates. A rejected batch saves none of its earlier items.

Group `children` must resolve to existing surface elements or native GFX blocks,
including notes, frames, images and embeds; ordinary paragraph/list/code blocks
are ineligible. Self-membership and ancestor cycles are rejected. Compact reads
retain connector `labelXYWH` alongside endpoint and element geometry.

### Layout helpers on `append_block`

When the new block is a frame/note/edgeless_text on the canvas, `append_block` accepts three optional fields that compute coordinates from the current doc state instead of the caller doing arithmetic:

| Field | Applies to | Purpose |
| --- | --- | --- |
| `markdown` | `type="note"` | Parse markdown into heading/paragraph/list/code child blocks inside the note. Height auto-estimated from the content when `height` is omitted. |
| `childElementIds: [id, ...]` | `type="frame"` | The frame's contents. Accepts ids of surface elements (shapes/connectors/groups) AND edgeless blocks (notes/frames/edgeless-text) — every resolved id goes into `prop:childElementIds`, matching what BlockSuite's editor writes when you drag members into a frame. Dragging the frame drags every owned member. Unresolved ids come back under `missing`. If `width`/`height` are omitted, the frame is sized to the union of resolvable bounds + `padding` + a 30px title band. |
| `stackAfter: { blockId, direction?, gap? }` | any canvas block | Position relative to one or more existing siblings. `blockId` may be an array — picks whichever ref is furthest in the stack direction (useful when stacking below a row of columns) and centers the new block on the union bounds' orthogonal axis (when widths match, same as inheriting the anchor's x). Caller-provided `x` / `y` on the orthogonal axis still wins. Default `gap` is direction-aware: **80px horizontal** (left/right), **40px vertical** (up/down) — mirrors native-flowchart spacing where the flow axis gets more breathing room. |
| `padding` | used by `childElementIds` auto-sizing and as fallback `gap` for `stackAfter` | Default 40. Explicit `padding` on the block overrides the direction-aware default; explicit `stackAfter.gap` wins over both. |

## Comments

| Tool | Purpose | Notes |
| --- | --- | --- |
| `list_comments` | List comments on a document | Set `includeContent: false` to return thread and reply metadata without their rich content (default `true`). Use `pageInfo.endCursor` as `after` for the next page. A positive `offset` walks earlier pages when `after` is omitted. |
| `create_comment` | Create a comment on a document | Plain text or a native AFFiNE `{ snapshot }` payload |
| `update_comment` | Update comment content | Same content format as `create_comment` |
| `delete_comment` | Delete a comment | Destructive |
| `resolve_comment` | Resolve or unresolve a comment | |

Plain strings and legacy `{ text: "..." }` comment objects are converted to BlockSuite snapshots so AFFiNE can render them. Native `{ snapshot, attachments?, mode?, preview? }` payloads retain their rich content. Malformed snapshot payloads are rejected before mutation.

## Version History

| Tool | Purpose | Notes |
| --- | --- | --- |
| `list_histories` | List document history timestamps | |

## Users and authentication

| Tool | Purpose | Notes |
| --- | --- | --- |
| `current_user` | Return the current signed-in user | |
| `sign_in` | Sign in with email and password | For compatible self-hosted servers. Applies only to the current MCP session. OAuth and native mode hide this tool. |
| `update_profile` | Update current user profile data | Requires at least one of `name` or `avatarUrl` |
| `update_settings` | Update user notification preferences | |

## Notifications

| Tool | Purpose | Notes |
| --- | --- | --- |
| `list_notifications` | List one page of notifications for the current user | Returns a stable envelope with notification cursors, server page info, explicit counts, and filter scope |
| `read_all_notifications` | Ask AFFiNE to mark notifications as read | Check `applied` and `status`; false or failed outcomes return MCP errors with stable codes |

`list_notifications` accepts either zero-based `offset` pagination or an `after` cursor, never both. `first` is limited to 1-100, offsets must fit a GraphQL signed integer, and cursors must contain 1-2,048 characters. Set `includeBody: false` to omit notification bodies while keeping metadata, pagination, and counts. Bodies are included by default. The response uses these fields:

- `notifications`: notification nodes from this page, each with its GraphQL edge `cursor`
- `pagination.pageInfo`: unmodified server `hasNextPage` and `endCursor` values
- `counts.serverTotalCount`: the server's total notification count before local filtering
- `counts.serverUnreadTotalCount`: always `null` because this endpoint does not provide a global unread total
- `counts.fetchedPageCount`, `unreadOnFetchedPageCount`, and `returnedCount`: explicit page-level counts
- `filter.scope`: `fetched_page` when `unreadOnly=true`, otherwise `none`

`unreadOnly` filters the fetched server page and leaves `serverTotalCount` and `pageInfo` intact. Continue pagination to inspect unread notifications beyond the current page. AFFiNE 0.27.4 and 0.27.5-beta.4 expose unread notifications from this endpoint, even when the MCP filter is off.

## Blob storage

Downloads, backup reads and snapshot verification request the original bytes with `Accept-Encoding: identity`, including on storage redirects. A proxy that still applies HTTP compression must disable it for these endpoints. Files stored as compressed archives can still be downloaded in their original form.

| Tool | Purpose | Notes |
| --- | --- | --- |
| `get_blob` | Download a blob from workspace storage | Accepts a raw key or an `affine://blob/<key>` reference from an image or attachment block. On servers using source-scoped downloads, pass the `docId` of a readable document that contains the reference. Returns `{ workspaceId, key, contentType, size, sha256 }` plus MCP image content for PNG, JPEG, GIF, and WebP, or an embedded base64 resource for other types. With `outputPath`, the blob is streamed to a file on the server host and the metadata also contains `path`. With `metadataOnly: true`, returns metadata and checksum without inline binary content. This option still enforces `maxBytes` and cannot be combined with `outputPath`. A directory target uses the blob key as filename, and existing files are kept unless `overwrite: true`. [File output safeguards](configuration-and-deployment.md#blob-upload-and-download-safeguards) cover the required roots, write restrictions, and platform permissions. `maxBytes` defaults to 10 MiB (max 25 MiB); `AFFINE_BLOB_DOWNLOAD_MAX_BYTES` changes the maximum and, with `outputPath` or `metadataOnly`, the default. Follows at most one storage redirect without AFFiNE credentials across origins; cross-origin HTTP is rejected except between loopback servers. Embedded redirect credentials and HTTPS downgrades are rejected. Authentication and download share a 30-second deadline, configurable with `AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS`. Read-only when file output is disabled |
| `upload_blob` | Upload a file or blob to workspace storage | Pass either `content` or `filePath`. `content` defaults to `encoding: "utf8"`; pass `encoding: "base64"` explicitly for binary content. `filePath` uploads a file from the server host and requires `AFFINE_BLOB_UPLOAD_FILE_ROOTS`; `filename` and `contentType` default to the basename and an extension-based guess. The returned opaque key is accepted as image/attachment `sourceId`; it is not an external URL |
| `delete_blob` | Delete a blob from workspace storage | Permanent deletion requires `confirmKey` to exactly match `key`. A false acknowledgement returns `not_applied`. A missing or invalid reply after submission returns `unconfirmed`. Check storage before retrying. |
| `cleanup_blobs` | Permanently remove deleted blobs | `confirmWorkspaceId` must exactly match `workspaceId`. A false acknowledgement returns `not_applied`. A missing or invalid reply after submission returns `unconfirmed`. Check storage before retrying. |

## Native mindmaps

See the [native mindmap guide](native-mindmaps.md) for request/response fields,
an executable workflow example, validation behavior, and deployment links.

| Tool | Purpose | Notes |
| --- | --- | --- |
| `create_mindmap` | Create a native mindmap root in an existing document | Returns `mindmapId` and `rootId`; default style ONE. Optional `children` outline `[{text, children?}]` builds the whole map in one call (max 500 nodes); `compact: true` returns an empty `nodes` list and is also supported by node edits, reparenting, layout and style tools. |
| `get_mindmap` | Read validated topology, child order, labels, collapsed state and geometry | Discover IDs with `get_edgeless_canvas`. Supply `offset` or `limit` to paginate in root-first depth-first order. Offset defaults to 0 and page size to 100 (range 1–500). The response reports `hasMore`, `nextOffset`, and the entire map’s `nodeCount`. Parent and child IDs can refer across pages |
| `add_mindmap_node` | Append or insert a child of `parentId` | `beforeId` must be a sibling; returns `nodeId` |
| `update_mindmap_node` | Replace text or change collapsed state | Keeps IDs and parent links |
| `reparent_mindmap_node` | Move a node and its descendants within the same map | Rejects root moves, cycles and foreign IDs |
| `set_mindmap_layout` | Persist direction and node coordinates together | `right`, `left`, `balance`; no `down`/`up` |
| `set_mindmap_style` | Apply native style and persist node appearance/size | `style`: integer 1–4; keeps hierarchy |
| `set_mindmap_lock` | Set native map lock inherited by its nodes | `locked`: boolean; retains independent node/ancestor locks |

These operations store a native `type=mindmap` element with a `Y.Map` of shape IDs
and `{index, parent?, collapsed?}` details. They do not create ordinary connectors;
BlockSuite derives its own local connectors from the hierarchy. Shape nodes only,
maximum 500 nodes and depth 64. Node removal is deliberately not exposed.

Layout values are verified against [AFFiNE 174ad9bc5](https://github.com/toeverything/AFFiNE/blob/174ad9bc5/blocksuite/affine/model/src/consts/mindmap.ts):
RIGHT=0, LEFT=1, BALANCE=2. Downward layout requires an editor change, not a new MCP
enum value. Positions are persisted because remote changes do not trigger every
local editor watcher. Text dimensions are estimated; the native editor may refine
them when opened. The root remains anchored during layout and reparenting.

Styles ONE=1, TWO=2, THREE=3, FOUR=4 are supported by `set_mindmap_style` and
the optional creation `style` (default ONE). `set_mindmap_lock` writes native
`lockedBySelf`; effective `locked` also includes containing group locks. Other
mutations reject locked maps/nodes. Unlock keeps independent node locks intact.

Create a document with its intended `folderId` first and verify its sidebar link,
then create a root, add project children to `rootId`, and add tasks to the returned
project `nodeId`. One shared MCP server serializes hierarchy mutations per
workspace. Document writes accept optional `expectedRevision` from `read_doc`
to reject stale content before mutation. The upstream persistence API has no
compare-and-swap: independent server processes or native editors can still race;
read back the map after a batch. See [concurrent writes](configuration-and-deployment.md#concurrent-writes).
A failed push may have an uncertain outcome,
so inspect the document before retrying creation. Existing malformed or shared
node ownership is rejected before persistence.

## Additional workflows

For [workspace audits](workspace-audit.md), [semantic search](semantic-search.md), [native backups](workspace-backup.md) and external imports, start with the selection and size limits. Import guides cover [record providers](integration-rows.md) and [document providers](integration-documents.md).

See the [partial edits](markdown-patch.md), [database sync](database-sync.md), [Mermaid](mermaid.md), [canvas layout](diagrams.md), [snapshot recovery](snapshots.md) and [operation receipt](operations.md) guides.

| Tool | Purpose | Notes |
| --- | --- | --- |
| `native_capabilities` | Discover official MCP tools | Uses the configured workspace key |
| `native_read_document` | Read Markdown through official MCP | Restricted to the configured workspace |
| `native_search` | Search through official MCP | Reports retrieval mode and any degraded results |
| `search_workspace` | Search indexed content, local text or related passages | Default `auto` uses the AFFiNE index when available and falls back to readable documents. With `docIds`, the default is a literal scan. Choose `local` or `hybrid` for [spacing variants](workspace-search.md#text-and-locations). Inspect `status` and follow `coverage.nextCursor` if present. See [workspace search](workspace-search.md). |
| `preview_doc_changes` | Compare proposed Markdown edits | Returns block IDs, hashes and a revision |
| `patch_doc_markdown` | Update individual native text blocks | Requires the current `expectedRevision` from a preview or read. |
| `replace_section` | Update text under a heading | Requires the current `expectedRevision` and one matching Markdown block per editable block. Retains native structure, media, and tables. |
| `verify_doc_changes` | Compare current block hashes | Can also verify a whole-document revision |
| `upsert_database_rows` | Sync rows by an external key | Previews insertions and updates by default. Apply with `dryRun: false` and the current `expectedRevision`. |
| `import_database_csv` | Sync CSV rows by a key column | Preview is the default. Apply with `dryRun: false` and the current `expectedRevision`. Blank cells leave existing values in place. |
| `export_database_csv` | Export selected database columns | Use `offset: 0` and an optional `limit` for [pages of up to 200 rows](database-sync.md#read-or-export-in-pages). Each page includes the column ID header. |
| `mermaid_to_canvas` | Create editable shapes and connectors from Mermaid | Preview before applying. In a [mindmap](mermaid.md#mindmaps), quote a plain label to keep a literal `%%`. |
| `auto_layout_canvas` | Arrange existing diagram elements | Preserves fixed nodes and avoids obstacles |
| `create_doc_snapshot` | Capture a temporary native document snapshot | The server holds the snapshot in memory |
| `revert_doc_snapshot` | Restore a document snapshot | Preview by default. Preview and apply both require the current revision and readable bytes for attachments the snapshot reintroduces. Apply also requires `dryRun: false` and `confirmDocId` matching `docId`. |
| `get_operation_status` | Check a durable write receipt | Requires `AFFINE_OPERATION_DIR` and the original caller scope. Workspace and document allowlists hide this unscoped lookup. |
| `semantic_search` | Rank passages from selected documents | Local corpus model by default. Optional loopback Ollama embeddings |
| `audit_workspace` | Audit document links and duplicates | Read-only diagnosis with a bounded cleanup plan |
| `backup_workspace` | Export selected native documents with Markdown and blobs | Returns a portable bundle and digest |
| `validate_workspace_backup` | Check an inline backup without restoring it | Verifies the manifest and its contents |
| `restore_workspace_backup` | Restore native pages into a target workspace | Creates new documents after preview and confirmation |
| `prepare_external_import` | Normalize external exports into Markdown or keyed records | Local conversion only. Inspect warnings before writing |
