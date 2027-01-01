# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `AFFINE_BLOB_DOWNLOAD_MAX_BYTES` and `AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS` configure the limits of `get_blob`, as their `AFFINE_BLOB_UPLOAD_*` counterparts do for `upload_blob`. Files over 25 MiB could be uploaded with those settings but not downloaded. The defaults stay 25 MiB and 30 seconds.

## [3.22.1] - 2026-12-29

### Fixed
- Recover document properties after repeated edits to the same field when earlier history is split between tables. `list_doc_properties` and the repair preview no longer reject these edits as `doc_property_snapshot_unconfirmed` ([#602](https://github.com/DAWNCR0W/affine-mcp-server/issues/602)).

## [3.22.0] - 2026-12-29

### Added
- Preview and verify repairs for missing pre-3.8.4 property history with `affine-mcp repair-doc-properties`. Applying requires an explicit workspace and the preview revision.

### Fixed
- Show the requested callout icon in AFFiNE. The icon is now stored in `prop:icon` instead of `prop:icon.type` and `prop:icon.unicode`, which the editor ignored. Callouts written by earlier releases still read back, and setting `calloutIcon` on one repairs it.
- Strip inline `%%` comments and reject `%%{` directives on unquoted mindmap labels, matching shaped nodes, quoted labels, and flowcharts.
- Let `list_doc_properties` fill gaps in the workspace `docProperties` snapshot from the unscoped `db$docProperties` document. The read is still rejected if the snapshot stays incomplete, and writes are unchanged.

### Changed
- Update the project lockfile to MCP SDK 1.32.3, Playwright 1.66.1 and TypeScript 7.1.2.

## [3.21.0] - 2026-12-21

### Added
- Set and read native alignment on images, paragraphs, headings, quotes, lists and tables. Single and batch edits preserve the block ID and existing content.
- Allow operators to opt into `read_doc` content-only results when the workspace root has pending Yjs updates. Complete pages remain readable with a warning, no tags and a null revision.

### Changed
- Name the server-side `AFFINE_BLOB_UPLOAD_FILE_ROOTS` setting when file uploads are disabled.
- Update the lockfile to `markdown-it` 14.3.4 and `linkify-it` 5.0.4. Refresh Playwright, tsx and the Node.js types used during development.

### Fixed
- Identify the failed snapshot on document reads and block edits. Reject invalid snapshots before single and batch block edits can save content. Check legacy page registration before dispatch.

## [3.20.0] - 2026-12-15

### Added
- Page through filtered database rows and CSV exports. Pass the first page's `pageRevision` to detect edits between pages.

### Changed
- Decode only selected document blocks for scoped reads. Reuse text and tables when returning both native blocks and Markdown.
- Decode output cells only for returned rows, reuse select options and compute each sort key before sorting.
- Decode each visible native table cell once. Read only the target cell for an edit and skip cell text when changing column widths.
- Speed up local CLI commands by deferring server imports. `--help <command>` now shows the same usage as `help <command>`.
- Cache inconclusive WebSocket compatibility results for five seconds and retry on the next connection after expiry. Release timers and listeners on immediate send failures and use default timeouts for invalid settings.
- Keep the README and examples in English. Check README headings, JSON examples and non-English lettering in CI.
- Extend local and hybrid spacing matches to Han and Japanese kana, Thai, Lao, Khmer and Myanmar text alongside Hangul. Index Unicode text with SQLite when available and improve offline ranking for unspaced words and combining marks.

### Fixed
- Stream progress and server requests through the stdio HTTP bridge. Return a completed result or error without waiting for the event stream to close.
- Export deep and wide documents without exhausting the JavaScript call stack. Keep nested callouts, list order and existing Markdown warnings.
- Preserve linked page IDs in database titles stored as legacy rich-text deltas.
- Finish writing CLI output before exiting so large JSON snapshots reach pipes intact. Include `all` in the list of snippet targets when the target is missing.
- Include visible table cells, formatting and native captions in backup Markdown while preserving native checkpoints and bundle limits.
- Match normalized text in `find_blocks` while returning the original spelling. Avoid marking a complete index response as partial just because it fills the requested limit.
- Keep incomplete GitHub labels and Notion relations out of sync inputs. Read GitHub GraphQL edges and preserve whitespace between Notion text runs.
- Keep character clusters intact in search excerpts, document and patch previews, and imported titles. Estimate canvas label widths without counting joined emoji or decomposed letters multiple times.
- Count bookmarks and live database links in workspace audits. Report targets beyond a partial scan separately from failed reads.

## [3.19.0] - 2026-12-14

### Added
- Add bounded workspace audits, portable native backups, local semantic search and import adapters for document and row exports.
- Add revision-checked text patches, snapshot recovery, keyed database sync and CSV, durable operation receipts, editable Mermaid diagrams and canvas layout.
- Search readable documents without a provider or preselected IDs. Add paged local search, incremental in-memory SQLite FTS5, Hangul spacing support and offline hybrid ranking.
- Add indexed and scoped workspace text search, official MCP discovery and reads, guided setup, focused profiles, deployment and caller restrictions, and opt-in protocol 2 lifecycle operations.

### Fixed
- Verify the requested public sharing state, workspace initialization, profile changes and document revisions before reporting success. Reject incomplete snapshots during patching, template cloning and export.
- Isolate operation receipts by upstream headers, validate write confirmations, honor saved login settings and skip expired cookies. Propagate cancellation through the local HTTP bridge and semantic search.
- Reject ambiguous or lossy database keys and keep literal apostrophes in third-party CSV. Use `spreadsheetEscaped: true` to reverse formula protection when reimporting this server's CSV exports.
- Preserve native attachment data and connector label positions. Check download lengths before committing file output. Report unconfirmed blob deletions or cleanup when AFFiNE might have applied the change before an error. Reject inconsistent pagination or history data.
- Verify official MCP scoped hits against the selected documents' Markdown when the search provider is unavailable. Report incomplete coverage and keep native credentials separate.
- Prevent writes from incomplete Yjs snapshots, destructive edits to shared block trees, ambiguous table layouts and accidental removal of database rows with stored cells.
- Preserve template row values, document links, page-visible notes, connector bindings and label bounds. Reject truncated file downloads and verify attachments before snapshot recovery.
- Verify document lifecycle, workspace, icon and property changes against authoritative results. Distinguish rejected operations from uncertain writes and accept minimal operation receipts.
- Bind saved credentials and headers to their AFFiNE endpoint. Isolate OAuth sessions without a subject and check signing keys and the configured GraphQL endpoint during readiness probes.
- Require observed successful tool calls from each assigned fixture before granting focused coverage in comprehensive tests.
- Keep file names such as `README.md`, `setup.py`, and `build.sh` as plain text in Markdown imports instead of storing them as links or bookmarks to `http://readme.md`. Text is now linked automatically only when it has a scheme, starts with `www.`, or is an email address, so a bare domain such as `example.com` also stays plain text. Write `https://example.com` or `[example.com](https://example.com)` to link it.
- Protect attachment cells when removing or detaching the last image or attachment block that keeps a file reachable.
- Keep columns with duplicate names or conflicting IDs distinct in database reads, filters, sorting and edits. Ambiguous names now return candidate IDs.
- Preserve standalone relative links and anchors during Markdown import. Report image portability limits and reuse native images when the original document or template provides the matching block. Images appended to the edgeless surface start at a visible 100 × 100 size.
- Limit the realtime check in `doctor` to the selected workspace and report specific sync version and protocol errors.

### Changed
- Use Node.js 24 for local development and Docker images. Keep CLI compatibility from Node.js 20.18.1.
- Test stable and beta AFFiNE servers and both native Docker architectures in CI.
- Raise the minimum runtime versions of `form-data` to 4.0.7, `jose` to 6.3.1 and `undici` to 7.30.5, and verify installed package dependencies.

## [3.18.0] - 2026-12-10

### Added
- Support attachment database columns. Writing a file reference to a cell requires an attachment or image block with the same blob key in the database document, so AFFiNE recognizes the file during storage cleanup. Read and clear existing attachment cells, and find empty cells with the `empty` filter.

## [3.17.3] - 2026-12-08

### Fixed
- Return the blob key and file metadata of attachment blocks, so their files can be downloaded with `get_blob`: `read_doc` and `get_edgeless_canvas` include `sourceId`, `blobUri`, `name`, `size`, `mimeType`, `caption`, and `embed`, image rows also include `blobUri`, and Markdown exports render attachments as `[name](affine://blob/<key>)` links instead of an unsupported placeholder. Export also reports fidelity loss because Markdown re-import cannot restore attachment blocks or their metadata from links.

## [3.17.2] - 2026-12-07

### Security
- Use `cross-spawn` 7.1.2 and `ws` 8.23.1 in source, Docker, and npm distributions.

### Fixed
- Read deep documents and cyclic workspace hierarchies safely. Keep self-linked orphans visible, skip confirmed dangling links during move validation, and clean up duplicate metadata for deleted documents.
- Preserve legacy rich text, inline links, and table cells across reads and edits. Clean up canvas membership on deletion and Markdown replacement, prevent frame and group cycles, and measure nested groups when fitting a frame. Keep canvas notes readable when their nested preview exceeds the response depth limit.
- Preserve native template embeds, membership, tags, and literal variable values. Report unconfirmed template tags with the existing document ID. Honor an explicitly empty semantic section list.
- Reject ambiguous database column names and invalid numeric or date cells. Preserve special column names in results and skip writes for empty row edits.
- Save workspace blueprints in one update, prevent folder cycles, and evaluate collection rules without loading content for metadata-only predicates.
- Honor comment offsets, keep notification response fields consistent with their schemas, and reject malformed attachment and collaboration acknowledgements.
- Preserve configured login routing headers, reject login redirects, return a clear authentication error for an empty current user, and keep legacy SSE sessions active while tools run. Forward the negotiated MCP protocol version through the stdio HTTP bridge.

## [3.17.1] - 2026-12-07

### Fixed
- Clean up native edgeless group references to deleted document embeds when moving a document to another parent.

### Changed
- Update locked `jose` from 6.2.18 to 6.2.19 (#540).
- Update development-only `@types/node` from 24.19.2 to 24.19.4 (#541).

## [3.17.0] - 2026-12-03

### Changed
- Keep `tools/list` and capability discovery aligned with OAuth and profile filters. The `docs.table` group covers table cell and width edits. The `docs.edgeless` group leaves generic `delete_block` available. To keep it hidden, add it to `AFFINE_DISABLED_TOOLS` (#534).
- Use canonical document revisions across equivalent AFFiNE snapshots and apply pending updates consistently between the Yjs and native engines (#535).
- Refresh the README with a shorter quick start, compatibility guidance, and a canvas example (#537).
- Bound Unicode processing for outline previews and length-limited Markdown exports.
- Skip remote database maintenance writes when the stored state is already current.
- Reuse visible subtree measurements when laying out native mindmaps.
- Avoid repeated rich-text flattening when importing multiline Markdown list items.
- Serialize JSON objects and arrays once when preparing MCP text and structured responses.
- Batch native table axis writes when inserting into legacy tables.
- Avoid writing explorer icons that are already present or already cleared.

### Added
- Add the opt-in `compact` profile, which uses the batch canvas, database, and block tools in place of five single-item entries (#535).
- Add an opt-in `get_capabilities` summary with the active profile and tool counts (#536).
- Add `return: "minimal"` to `update_database_rows` and `return: "after" | "minimal"` to `update_blocks` (#535).
- Accept a readable source `docId` in `get_blob` for deployments that require document-scoped blob access (#535).
- Skip realtime profile loading when `get_workspace` is called with `includeProfile: false`.
- `get_blob` accepts `outputPath` to save a blob to the server host and return its metadata (`path`, `contentType`, `size`, `sha256`). This requires `AFFINE_BLOB_DOWNLOAD_FILE_ROOTS` and a server configuration that allows file writes. Files are created with mode `0600` on POSIX and replaced only with `overwrite: true`. Calls without `outputPath` remain inline.
- Let `list_comments` skip comment and reply snapshots for metadata-only reads.
- Add opt-in node pagination to `get_mindmap` for large native mindmaps.
- Add opt-in compact title search results with IDs, titles, and trash status.
- Add a metadata-only mode to `list_notifications` that skips notification bodies.
- Add metadata-only blob reads for size and checksum checks without returning the binary payload.

### Fixed
- Rewrite inline document references when moving a page and remove source canvas frame membership when moving blocks (#534).
- Report which parts of a move were confirmed when a verification read fails.
- Restore blob uploads, native document creation and template use, and app-property handling on AFFiNE 0.27.5-beta.4. Report partial document deletion while AFFiNE still serves its content (#535).
- Serialize competing blob downloads to the same file and bound waits for a busy destination and for blob protocol detection.
- Preserve every destination when importing Markdown paragraphs that contain multiple links.
- Support `--help` and `-h` on CLI subcommands.
- Validate upstream GraphQL response envelopes so malformed responses produce actionable errors.
- Limit WebSocket compatibility discovery responses to 64 KiB.
- Preserve and read cells in older databases that store rows as plain records.
- Persist automatically created select options without losing metadata or existing choices in older databases.
- Include implicit table and kanban columns in the schema used to update view order.
- Preserve finite edgeless bounds stored in exponent notation.
- Keep fractional child bounds fully inside automatically sized frames.
- Export inline Markdown code with many backtick runs without exceeding the JavaScript argument limit.
- Preserve inline code formatting and literal pipes in exported Markdown table cells.
- Preserve formatted and escaped admonition markers as quote text during Markdown import.
- Preserve escaped closing dollar pairs in multiline Markdown math.
- Include focused database, table, and block regressions in the comprehensive suite so all registered tools receive coverage.
- Enforce the queued-write timeout even when the event loop is busy.
- Allow `edit_block_text` to preserve formatting and references in legacy rich-text blocks.
- Sort and append organize nodes using AFFiNE fractional index ordering.
- Accept valid multi-megabyte Base64 uploads and avoid re-encoding the uploaded bytes.

## [3.16.0] - 2026-11-30

### Added
- Create and edit callout emoji, background colors, and body text with `append_block`, `update_block`, and `update_blocks`. Callout appearance is available in `read_doc` and editing snapshots (#497).

### Changed
- Update the locked `jose` dependency from 6.2.17 to 6.2.18 (#496).

### Fixed
- Restore realtime reads and writes on AFFiNE 0.27.5+ by selecting `space:join-batch` per connection, subscribing to each document, and sending protocol-1 write intent. Retain legacy joins for 0.27.4 and expose join mode, protocol, and client-version overrides.
- Bound (2 seconds by default, `AFFINE_WS_INFO_TIMEOUT_MS`) and cache authenticated compatibility discovery, preserve legacy date-form canaries, reject unsupported pre-beta.3 batch servers explicitly, and prevent every mutation when protocol 2 is selected.
- Reject failed or mismatched join acknowledgements and report socket disconnects immediately, with compatibility guidance for join timeouts and workspace lifecycle mismatches.
- Replace legacy callout body text in the child paragraph and remove the old container text, keeping reads and edit snapshots consistent.

## [3.15.0] - 2026-11-23

### Added
- Added revision-checked insertion and deletion of native table rows and columns, and raised table creation limits.
- `add_table_rows` appends or inserts rows into an existing native AFFiNE table, including tables with more than 20 rows, while preserving its header, existing cells, and column widths. Returns the resulting document `revision`.
- Optional `return: "after" | "minimal"` on `update_block`, `delete_block`, `append_block`, `append_markdown`, `move_block` and `update_database_row` reduces write response size while retaining revision checks, error recovery details, and partial frame-ownership receipts. Omitted `return` keeps the full response.
- `read_doc` supports compact/outline views, optional plain text, heading sections, tail blocks, and cursor-style block pagination. Compact reads preserve complete delta arrays for attributed blocks.
- `export_doc_markdown` supports recent heading sections, heading-text lookup, and a Unicode character budget with explicit truncation.
- `read_database_cells` supports compact display values, ANDed display-value filters, stable sorting, and a row limit. Capabilities and tool schemas advertise these controls.
- `edit_block_text` makes targeted rich-text replacements without resending the full block.
- `find_blocks` returns compact matches for text, heading sections, and page references.
- `update_database_rows` applies a batch of existing-row edits in one document content write.
- Added revision-checked database column and option maintenance and in-place view column visibility and ordering.

### Changed
- Every `read_doc` result includes document-wide `totalBlockCount`, including missing documents (zero). This additive field is the sole intentional default content-response change; all other existing content-response fields remain unchanged.
- Update the locked Playwright test dependency from 1.65.0 to 1.65.1 (#488).

### Fixed
- `update_doc_title` registers a saved page missing from workspace metadata after an interrupted creation and returns the registered document revision for subsequent writes. Other content writes still leave registration to the explicit repair.

## [3.14.0] - 2026-11-18

### Added
- `get_doc_revision` returns a document revision without its block content. `update_block` returns a revision that subsequent edits can use as `expectedRevision` (#470).
- Successful document-content mutations return their resulting revision, including no-ops. `delete_doc` returns `revision: null` only after verified absence; partial and error outcomes omit it (#470).
- `read_doc` can return selected blocks with their native formatting and links, and reports missing block IDs. `update_blocks` validates and saves multiple existing block edits in one document update (#471).

### Fixed
- Keep the document revision when both stored titles already match. Verify the workspace timestamp mirror when repairing the page title and validate `delete_doc` revision fields against the deletion outcome.
- Share one socket acknowledgement timeout across retries for the automatic registration read before a tracked mutation loads its target. Explicit workspace-root reads use the normal single-attempt timeout.

## [3.13.1] - 2026-11-16

### Security
- Update Undici from 7.30.1 to 7.30.2 and require `^7.30.2`. This includes six upstream security fixes covering redirect/cache isolation, credential stripping, cache replay errors, and integrity metadata parsing (#465).

### Changed
- Update locked jose from 6.2.15 to 6.2.17, including fixes for invalid general JWS/JWE options and negative `maxTokenAge` values (#466).
- Update Playwright to 1.65.0 and the pinned Docker login action to 4.8.0 (#467, #464).
- Keep ARM64 release image builds on the Ubuntu 24.04 runner (#463).

## [3.13.0] - 2026-11-12

### Added
- `add_database_rows` adds many rows to a database block in one atomic write; an invalid row rejects the whole call.
- `compose_database_from_intent` supports `intent: "table"`: a table view with an automatic Title column, your own `columns`, and optional `seedRows`, created in one call.
- `add_surface_elements` and `update_surface_elements` write many canvas elements in one atomic call. `add_surface_elements` items accept a local `key` that later connectors can use as `sourceId`/`targetId`, so a whole diagram is built in one call.
- `list_surface_elements` and `get_edgeless_canvas` accept `compact` to return only id, type, index, geometry, text and links.
- `add_database_view` adds table or kanban views to an existing database. Table views also support native databases with no column definitions; kanban requires a select or multi-select grouping column. The tool supports optional document revision checks and counts all stored views, including unnamed views.
- `create_mindmap` accepts an optional nested `children` outline and builds the whole map in one call; the outline is validated against the 500-node and depth limits before anything is written.
- Mindmap creation, node edits, reparenting, layout and style tools accept `compact` to return `nodeCount` and ids with an empty `nodes` list, which keeps responses small for large maps.
- Document the native mindmap rendering caveat and the shapes-and-connectors fallback in `docs/native-mindmaps.md`.
- `get_capabilities` reports `blobUpload.filePath` (whether `AFFINE_BLOB_UPLOAD_FILE_ROOTS` enables disk-path uploads) and `blobUpload.inline`, so clients can tell before calling `upload_blob`.

### Fixed
- `delete_surface_element` on a native mindmap now deletes the mindmap's node shapes instead of leaving them orphaned on the canvas, and reports them in `deletedNodes`. With `pruneConnectors: true`, external connectors bound to any deleted node are also removed and reported in `prunedConnectors`.
- Preserve nested bullet, numbered, and task lists during Markdown creation, append, replacement, and export (#456). Child items retain their native hierarchy, inline formatting, and checked state; preflight validates the same recursive insertion path before creating a document, and block counts include descendants.
- Number columns created by `add_database_column` (and by database intent / data view presets) now store BlockSuite's default property data `{ decimal: 0, format: "number" }`, so the AFFiNE UI renders their cells instead of showing them blank (#457). Select and multi-select columns created without options get an empty `options` list for the same reason, and other types get `{}`. Writing a value to an existing number column that has no property data adds the default data, which repairs columns created by earlier versions.
- Batch surface writes support `expectedRevision`, matching the single-element tools. Single and batch surface additions/updates reject malformed layer indexes and nonexistent connector endpoint IDs before saving; existing surface elements, image/edgeless blocks and earlier batch keys remain valid connector targets.
- Groups reject missing, non-GFX, self-referencing and cyclic members before saving. Compact canvas reads retain connector `labelXYWH` bounds, and table-view responses report `groupBy: null` to match stored state.
- Initialize database intent columns and seed rows in one content update. Invalid custom columns or seed cells no longer leave a partially created database in the document.
- `add_database_rows` accepts the shared document `expectedRevision` precondition and rejects stale batches before changing any rows.
- Reject duplicate custom table column names, including case/whitespace variants and the implicit Title column, before composition instead of dropping later options or inflating the added-column count.
- Prevent single and batch groups from sharing individual native mindmap nodes, preserving native read/edit validity. Grouping the whole mindmap remains supported.
- Attach a validated mindmap outline before styling and laying out its completed tree, avoiding repeated intermediate Yjs writes as the tree grows.
- Reject creation or explicit replacement of empty connector endpoints before persistence; explicit positions remain valid free endpoints and omitted endpoints in partial updates are preserved.

### Security
- Refresh vulnerable runtime dependencies: body-parser to 2.4.0, Zod to 4.6.7, @hono/node-server to 2.1.7, Hono to 4.13.18, fast-uri to 3.1.9, ip-address to 10.7.6, and qs to 6.17.1. Preserve legacy tool schemas through `zod/v3` compatibility imports.
- Require MCP SDK 1.32.2 or newer and reject tool arguments above 20,000 nested object members and array elements before tool-input schema validation on both stdio and HTTP transports. Larger batches must be split into smaller calls.

## [3.12.0] - 2026-11-09

### Added
- `append_block` positions `image` blocks on the edgeless canvas: `x`/`y`/`width`/`height` now write `prop:xywh` plus `prop:width`/`prop:height`, so images can be laid out and used as `connector` endpoints. Omitting them preserves the previous `[0,0,0,0]` placement.
- `get_edgeless_canvas` includes `affine:image` blocks with `sourceId`, `caption`, `width`, and `height`; `read_doc` returns `sourceId` for image blocks; `update_edgeless_block` moves and resizes image blocks. Together these make an image diagram round-trip: write geometry, read the graph, and fetch pixels with `get_blob`. Only images attached to the surface block are reported as canvas blocks; images inside page notes stay in `read_doc`.

### Fixed
- Allocate distinct canvas layer keys for appended edgeless blocks and surface elements. Frames keep their native background layering and receive separate, increasing presentation keys, so sequentially created frames present in creation order instead of sharing `a0` (#447). `get_edgeless_canvas` includes each frame's `presentationIndex`.
- Positioned `image` blocks now store the same effective size in `prop:width`/`prop:height` as in `prop:xywh`, so a position without explicit dimensions no longer reports 0x0 dimensions for a 100x100 image.
- `update_edgeless_block` rejects `image` dimensions that are not integers from 1 to 10000 instead of persisting an invalid or invisible block.
- Images that reach the surface without geometry (explicit `placement`, or `move_block`) reuse their stored `prop:width`/`prop:height` and default only a missing dimension to 100, instead of an invisible zero-size block or a forced 100x100.
- `read_doc` returns `caption` and `bounds` for image blocks, so note-contained images stay fully described even though `get_edgeless_canvas` lists only surface-parented images.
- `move_block` maps `affine:image` to the image placement type, so images can be moved onto the surface under strict validation.
- `update_edgeless_block` reports `background` under `ignored` for image blocks, which have no background property.
- `update_edgeless_block` keeps the stored `prop:width`/`prop:height` when only `x`/`y` are supplied, instead of copying a zero `prop:xywh` back into the block.
- Moving a page image to the surface prefers its stored dimensions, so a resize made in the AFFiNE editor is not reverted by a stale `prop:xywh`.
- `update_edgeless_block` uses the same precedence: a page image keeps its editor-updated stored size when only `x`/`y` change, while surface images keep `xywh`.
- `move_block` copies a surface image's canvas dimensions into `prop:width`/`prop:height` when it moves into the page flow (note, paragraph, or list), so a later position-only update cannot revive stale values.

### Changed
- Update locked jose from 6.2.13 to 6.2.15 (#445).

## [3.11.0] - 2026-11-02

### Fixed
- Send only locally captured Yjs transactions for document and workspace mutations, including deletion-only edits, instead of replaying accumulated historical delete sets on every write (#416). Existing stored history is preserved, not compacted.

### Added
- `append_block` accepts an optional `preview` boolean for code blocks, `update_block` accepts optional `language` and `preview` for code blocks, and `read_doc` and block snapshots return the code block `preview` state. Omitted fields keep the existing behavior.
- `get_blob` downloads a workspace blob by key or `affine://blob/<key>` reference, so clients can read the files behind image and attachment blocks. Supported inline images (PNG, JPEG, GIF, and WebP) are returned as MCP image content with `{ key, contentType, size, sha256 }` metadata. The tool is read-only and grouped under `blobs.read`, so it stays enabled with `AFFINE_DISABLED_GROUPS=destructive` and the `read_only` profile.
- `upload_blob` accepts `filePath` as an alternative to inline `content`. The `filePath` mode streams a file from the server host without Base64, is disabled by default, and is limited to directories in `AFFINE_BLOB_UPLOAD_FILE_ROOTS`; inline `content` uploads remain available (#433).

### Changed
- Update locked MCP SDK, jose, undici, markdown-it, and Playwright dependencies, including the undici and markdown-it security fixes. Update the pinned Docker login action.
- Run TypeScript regression suites through the supported Node loader without optional CLI IPC sockets.

## [3.10.2] - 2026-10-26

### Fixed
- Read native database `created-by` and `created-time` values from row metadata, including absent or stale stored cells (#426).

## [3.10.1] - 2026-10-22

### Fixed
- Retry transient workspace page timestamp synchronization failures with bounded backoff and fresh-root confirmation, without replaying saved page content.
- Verify content absence after `delete_doc` is acknowledged. AFFiNE servers that retain readable content now produce a partial receipt with a warning instead of `contentDeleted: true`.

### Known Issues
- Accumulated Yjs root delete-set payloads may cause performance or memory pressure (#416). This issue is not fixed or reproduced during this release work. Bounded metadata retries can add root read/write attempts on transient errors.

## [3.10.0] - 2026-10-19

### Added
- Markdown import (`create_doc_from_markdown`, `append_markdown`, `replace_doc_with_markdown`) converts `$$...$$` to native AFFiNE equation blocks and `$...$` to inline equations, keeping TeX backslashes such as `\,` intact. Inline `$` follows Pandoc's rules, so prices such as `$5 and $10` stay text.
- Markdown export writes equation blocks as `$$...$$` and inline equations as `$...$`, and escapes `$` in text only where it could otherwise be re-imported as math.

### Fixed
- Preserve list-item text after display math, including task items and nested lists.
- Preserve literal dollar-sign text across code, link, and linked-page boundaries, including code that falls back to plain text in table cells.
- Report safety-added spaces and inline-to-display block conversion as lossy. Avoid that conversion warning for inline math inside native callouts.
- Report display equation blocks inside callouts as lossy when Markdown re-import converts them to inline math.
- Report display equation blocks below quotes or lists as lossy when Markdown re-import changes their placement or converts them to inline math.

### Changed
- Update locked Express to 5.3.0, Playwright to 1.64.0, and development Node.js types to 24.19.2; update pinned GitHub Actions dependencies.

### Tests
- Cover math import, export, round trips, dollar-sign text, container handling, and native equation persistence in fast and live integration tests.

## [3.9.1] - 2026-10-12

### Fixed
- Record the authenticated AFFiNE creator and creation time for new database rows, including composed rows and paragraph insertion, without replacing existing row metadata.

### Changed
- Update locked MCP SDK to 1.32.1 and development Node.js types to 24.19.1.

### Tests
- Verify row attribution across direct creation, composition, block insertion, and Markdown insertion, including edits by another account and native UI reloads.

## [3.9.0] - 2026-10-06

### Added
- `set_doc_journal` sets, changes, or clears an existing document's native AFFiNE Journal date while preserving custom properties and creator metadata.

### Fixed
- Reject unrecognized checkbox values in `set_doc_property` instead of storing them as `false`, as number and date values already are.
- Update transitive `proxy-addr` to 2.0.8 to address [GHSA-jqcg-44mw-7w3h](https://github.com/jshttp/proxy-addr/security/advisories/GHSA-jqcg-44mw-7w3h).

### Changed
- Update locked MCP SDK to 1.31.0, Socket.IO client to 4.8.4, Undici to 7.30.0, Yjs to 13.6.33, and development Node.js types to 24.19.0.

### Tests
- Verify native Journal assignment, date changes, and clearing in the live integration and Chrome UI suites; cover invalid dates, property preservation, idempotency, and uncertain write acknowledgements.

## [3.8.5] - 2026-10-01

### Fixed
- Reject `update_doc_title` for a document that is not in the workspace instead of reporting it renamed.
- Reject `list_doc_properties` and `clear_doc_property` for a document that is not in the workspace, as `set_doc_property` already does.

### Changed
- Pin GitHub Actions dependencies to immutable commits.
- Update locked `fast-uri` to 3.1.8 and `ip-address` to 10.7.2 to resolve moderate dependency advisories.

## [3.8.4] - 2026-09-29

### Fixed
- Record the authenticated AFFiNE user as the creator of new pages, including welcome pages and template instances, without replacing an existing creator. Reconcile incomplete creator writes before reporting document creation success.
- Read and write custom properties in AFFiNE's workspace-scoped documents so definitions and values appear in the native UI and UI edits are visible to MCP. Keep older unscoped data accessible through the opt-in `includeLegacy` recovery result without overwriting native state.
- Convert plain and legacy text comments to native BlockSuite snapshots; preserve rich snapshots and reject malformed payloads before writing.
- Save a Markdown note and its children in one document update so a rejected child cannot leave an empty note behind.
- Report a non-retryable partial-write error when saved page content has no workspace metadata entry to update.

### Tests
- Verify all custom-property types in Chrome, including UI-to-MCP edits, clearing values, and deleting definitions; verify comment creation, update, and deletion in the native sidebar.
- Add supporting-tool integration coverage to the release E2E suite and regressions for malformed comments, orphan-page metadata, and rejected Markdown children.

## [3.8.3] - 2026-09-28

### Changed
- Include occupied, established, and initializing session counts in HTTP capacity errors while preserving HTTP 503 and JSON-RPC error -32002.
- Document HTTP session limits and defaults in the README, with session termination and capacity troubleshooting guidance.

### Fixed
- Keep workspace page modification timestamps current after MCP document creation and editing so AFFiNE's updated-date lists and sorting reflect those writes.
- Validate inline LinkedPage reference writes across document blocks, table cells, and database cells, and use AFFiNE's native reference marker for generated links.
- Read named sidebar icons set in the AFFiNE UI: `get_doc_icon` and `get_folder_icon` accept AFFiNE's `{ type: "affine-icon", name, color }` shape instead of failing output validation.
- Write named icons with AFFiNE's `affine-icon` type and keep the optional CSS `color` in `update_doc_icon` and `update_folder_icon`, so they render in AFFiNE. `type: "icon"` is still accepted as input and still readable when stored by earlier versions.

### Tests
- Disable rate limiting in disposable AFFiNE test instances so repeated authentication does not interrupt E2E coverage.
- Add offline coverage for named-icon input normalization and output validation, and a colored-icon round trip to the live icon test.

## [3.8.2] - 2026-09-22

### Fixed
- Keep MCP-created page documents compatible with AFFiNE version history restore by preserving the page document's canonical top-level structure.
- Preserve canonical workspace titles and tags when collection rules evaluate documents, preventing stale legacy metadata from overriding titles or restoring removed tags.

### Tests
- Add browser and integration regression coverage for history restoration and collection-rule matching with legacy document metadata.

## [3.8.1] - 2026-09-21

### Fixed
- Reuse tool output schemas across HTTP sessions to prevent Zod metadata from retaining a new schema graph on every connection and eventually exhausting the JavaScript heap.
- Accept case-insensitive JSON and GraphQL response media types while preserving `application/graphql-response+json` support.
- Update the runnable Docker deployment examples to the 3.8.1 image.
- Allow `create_doc_from_markdown` to place the new document directly in an organize folder, and warn when structured Markdown is passed to the plain-text `create_doc.content` field, including table-only Markdown.
- Keep structured-Markdown warning detection linear for unmatched inline-link delimiters.

### Changed
- Update `markdown-it` to 14.3.2 and development Node.js type definitions to 24.13.4.

### Tests
- Check that repeated HTTP sessions release their memory after explicit termination and idle expiry, while tool discovery and output validation remain intact.
- Verify the Markdown creation folder contract, native block materialization, and the plain-text Markdown warning in the disposable E2E suite; cover long unmatched delimiters in the fast suite.

## [3.8.0] - 2026-09-14

### Added
- Added `update_table_column_widths` plus `read_doc.tableColumnWidths` for reversible, content-preserving native table sizing.
- Serialize complete MCP write operations per workspace across sessions in one server process. Separate workspaces remain independent, and queued requests have bounded waits and cancellation handling.
- Return a document content `revision` from `read_doc` and accept optional `expectedRevision` on document content mutations to reject stale edits before mutation.
- Added `login --save-credentials`, which stores the email/password used to sign in instead of the session cookie, so the server can sign in on its own and renew the session before it expires.

### Changed
- Add name-first `workspaces [--json]` discovery and validated `workspace [id]` default selection without re-authentication; selection changes only the local default workspace.
- Make login reuse the configured URL, fall back from missing workspace names to `Workspace name unavailable`, retry invalid selections, and cancel safely on `q` or end-of-file without writing credentials.
- Generate client snippets from the resolved configuration, with `--env` preserving credentials and workspace selection while keeping environment precedence explicit.
- Separate supported capabilities from the effective enabled tool surface and expose pagination state for `search_docs` through `offset`, `hasMore`, `truncated`, and `nextOffset`.
- Clarify saved-config precedence versus environment-only HTTP, proxy, WebSocket, and runtime controls, and document the actual `doctor` checks.

### Fixed
- Accept equivalent normalized saved URLs when selecting a default workspace, and classify non-JSON HTTP failures before validating successful GraphQL response content types.
- Wait for the AFFiNE healthcheck before publishing the disposable Docker gateway during standard Compose startup.
- Honor `AFFINE_ALLOW_INSECURE_HTTP` in `affine-mcp login`. The CLI granted the plain-HTTP opt-in to `validateBaseUrl` and then re-validated the same URL through `buildGraphqlEndpoint`, which dropped the option, so login always failed with "must use HTTPS for non-loopback destinations" on a self-hosted instance reached over plain HTTP. Runtime configuration was unaffected because `loadConfig` builds the endpoint itself.
- Default the `login` URL prompt to the configured `AFFINE_BASE_URL` from the environment or the saved config file. The prompt displayed and fell back to `https://app.affine.pro`, so pressing Enter silently replaced a configured self-hosted URL with the AFFiNE Cloud URL.
- Read the `AFFINE_ALLOW_INSECURE_HTTP` opt-in from the saved config file during `login`, matching runtime precedence (environment first, then config file).
- Classify AFFiNE Cloud by complete hostname labels instead of substring-matching `affine.pro`. Self-hosted deployments such as `https://affine.proxy.internal` or `https://affine.pro.example.com` previously received the Cloud login menu, which offers no email/password option.
- Suppress the Node 26 unused Web Storage startup warning without replacing an explicitly installed polyfill, and report an unavailable workspace-root snapshot instead of a false empty workspace.
- Preserve header-only Authorization/Cookie credentials and saved non-authentication headers during relogin while normalizing authentication, network, and uncertain-write failures with actionable recovery guidance.
- Make `doctor` validate selected-workspace membership, realtime root access, effective tool filters, HTTP exposure, and OAuth readiness before reporting success.
- Keep workspace and document browser links based on the configured AFFiNE base URL when `AFFINE_GRAPHQL_PATH` uses a custom route, and document manual recovery for partial workspace creation without duplicate creates.

### Tests
- Verify native table width changes and automatic sizing restoration against a live AFFiNE instance while preserving cell content.
- Cover workspace queue ordering, cancellation, failure recovery, overload, and deletion-aware document revisions.
- Verify concurrent writes through multiple HTTP sessions and independent stdio proxy processes against a local AFFiNE instance.
- Added `tests/test-insecure-http-opt-in.mjs` covering opt-in forwarding through `buildGraphqlEndpoint`, Cloud/self-hosted hostname classification, and the `login` CLI path with the opt-in supplied by the environment and by the config file.
- Cover CLI workspace selection, safe login cancellation, discovery failure handling, snippet propagation, search pagination, capability-surface reporting, and partial workspace recovery.
- Add regression coverage for Node 26 startup warnings, doctor membership/realtime/filter checks, header-only relogin, email/password credential saving with stale authentication headers, and shared handler error envelopes.

## [3.7.0] - 2026-09-10

### Added
- Added `affine-mcp-http-proxy` to connect a local stdio client to an existing loopback Streamable HTTP listener without starting another full server.

### Fixed
- Recover explicitly expired HTTP MCP sessions without replaying ambiguous writes after network failures or timeouts.
- Share email/password login attempts, retry failures after a cooldown, and renew managed cookies before expiry across long-lived transport sessions.
- Close native stdio sessions on EOF and bound proxy signal shutdown and HTTP response reads.
- Return JSON-RPC parse and invalid-request errors for malformed proxy input, allowing subsequent valid requests to continue.
- Discard restored session IDs when the initialized notification fails, and preserve expired login-cookie deadlines without treating unrelated cleared cookies as expired sessions.

### Security
- Updated locked `hono` from 4.13.0 to 4.13.7 to address reported static-output path traversal, form nesting, and query parsing advisories.

### Tests
- Verify malformed-input recovery, session expiration, ambiguous writes, response timeouts, and EOF cleanup.
- Exercise the installed proxy executable against the packaged HTTP listener and verify a live authenticated AFFiNE request through the bridge.
- Cover failed initialized notifications, expired cookies, and bounded test polling.

## [3.6.0] - 2026-09-08

### Added
- Added eight native mindmap tools for hierarchy editing, right/left/balance layouts, four styles, and native lock/unlock, with read-only discovery, validation, and request/response documentation.

### Fixed
- Declared the returned native mindmap `nodeId` in mutation output schemas; rejected reused overlay output directories and pinned the compatibility image's verified base digest.
- Retry OAuth metadata discovery after transient failures instead of retaining rejected cache entries, and bound discovery requests.
- Align CLI authentication diagnostics with server support for bearer and cookie credentials supplied through additional headers.
- Preserve document pagination progress when deleted entries are filtered from a backend page.
- Report recoverable document creation failures with the allocated document ID and persistence stage instead of losing partially created documents behind a generic error.
- Reject invalid collection filter combinations before changing collection membership.

### Changed
- Classify full-note Markdown replacement as destructive and exclude it from `core`, `authoring`, and destructive-disabled deployments. Incremental editing remains available.
- Reuse document skeleton and persistence helpers and a common collection mutation path.

### Tests
- Added native mindmap coverage for Yjs round trips, subtree moves, invalid topology, layout geometry, style transitions, lock inheritance, tool filtering, output contracts, and non-destructive overlay directory validation.
- Added regression coverage for authentication recovery, CLI header credentials, document creation failures, deleted-page cursors, invalid collection rules, and destructive tool filtering.
- Preserve credential acquisition failures in the E2E runner, verify recovery and exhaustion exit codes, and exercise native mindmap tools in the live comprehensive suite.

## [3.5.1] - 2026-09-07

### Security
- Updated locked `fast-uri` to 3.1.7 and `qs` to 6.16.0 to address reported URI parsing and query-string parsing advisories, including the required `side-channel` dependency updates.

### Added
- `append_block` now returns a `warnings` entry when a `type: "table"` call creates a table with no cell content, naming `tableData`, `tableCellDeltas` and `update_table_cell` as the ways to fill it. Creating an empty table on purpose still succeeds unchanged.

### Dependencies
- Updated locked `markdown-it` from 14.3.0 to 14.3.1, `@types/markdown-it` from 14.1.2 to 14.2.0, and `tsx` from 4.23.12 to 4.23.13.

### Tests
- Added integration coverage for empty-table warnings and filling an empty table with `update_table_cell`.

## [3.5.0] - 2026-08-31

### Added
- Added `update_table_cell` for in-place updates to AFFiNE table cells with zero-based coordinates and formatting-preserving rich-text deltas.

### Fixed
- `append_block` now accepts `tableData` and `tableCellDeltas`, so a table created with cell contents is no longer silently empty; previously the schema stripped both fields and only `append_markdown` could fill cells.

### Dependencies
- Updated `jose` from 6.2.9 to 6.2.10.

### Tests
- Hardened container startup smoke checks to fail immediately when the process exits and to require protected mode from the live health endpoint.

## [3.4.1] - 2026-08-27

### Fixed
- Markdown rich-text operations now use one canonical content input, so strict divider validation cannot accept and then discard non-empty delta content.
- The container now starts the HTTP server when run without arguments instead of inheriting the Node base image command and exiting; PR image checks now supply the required bearer token and wait for a healthy container.

## [3.4.0] - 2026-08-27

### Added
- `append_block` and `update_block` now accept formatting-preserving rich-text delta arrays as well as plain strings.
- `read_doc` and block-editing snapshots now expose canonical `deltas` alongside flattened text for lossless read-modify-write flows.

### Security
- AFFiNE document and workspace identifiers now use the shared cryptographically secure identifier generator.

### Fixed
- GraphQL, sign-in, readiness, CLI, blob-upload, and workspace-creation response bodies are bounded to 16 MiB while request timeouts remain active through complete body consumption.
- Empty workspace and profile updates are rejected before reaching AFFiNE, and ignored-only surface or edgeless updates no longer push unchanged CRDT state.
- Empty rich-text delta segments that normalize to no content no longer make divider creation fail strict validation.

### Dependencies
- Aligned the locked Node.js type definitions with the minimum supported Node.js 20 runtime.

### Tests
- Expanded CI validation to Node.js 20, 22, 24, and 26.
- Added focused and browser-backed coverage for rich-text block formatting, bounded response handling, mutation input contracts, and no-op CRDT updates.

## [3.3.0] - 2026-08-24

### Added
- Added recoverable `trash_doc` and `restore_doc` tools backed by AFFiNE workspace metadata, with idempotent retries and read-back verification.
- Added `update_block` and `move_block` for in-place text-block editing, conversion, reordering, and reparenting without replacing block IDs.
- Added `title` column support for AFFiNE databases, including duplicate-title rejection and synchronized updates across every stored view representation.

### Changed
- `read_doc` now reports hierarchy-derived `parentId` values, and `delete_block` returns snapshots of removed root and descendant blocks.
- The canonical MCP tool surface now contains 96 tools.

### Fixed
- Preserved AFFiNE rich-text deltas when reading and updating database cells, while rejecting malformed rich-text inputs before mutation.
- Unknown HTTP MCP session IDs now return `404 Session not found` instead of being treated as new-session requests.
- Markdown export no longer over-escapes ordinary punctuation or ampersands and preserves unknown entity-like text.
- Markdown fidelity reports now distinguish known import losses from lossless export behavior.

### Dependencies
- Refreshed the locked `jose` release from 6.2.8 to 6.2.9.

### Tests
- Added focused and browser-backed coverage for block editing, document trash recovery, database title columns and rich-text cells, HTTP session handling, and Markdown fidelity.

## [3.2.2] - 2026-08-18

### Fixed
- The container `HEALTHCHECK` now probes `127.0.0.1` instead of `localhost`, which can resolve to `::1` while the server listens on IPv4 only.
- Tool schemas are no longer advertised with the draft-07 JSON Schema dialect. The MCP SDK stamps `"$schema": "http://json-schema.org/draft-07/schema#"` onto every schema converted from Zod v3, which made clients that support JSON Schema 2020-12 only (Claude) reject every tool with `Tool has an invalid outputSchema`.

### Dependencies
- Raised `undici` from `^6.28.0` to `^7.29.0`, raised the supported Node.js floor to 20.18.1, and refreshed the locked `jose` and `yjs` releases.
- Refreshed the locked Node.js types, `tsx`, Playwright, and Docker login action releases.

## [3.2.1] - 2026-08-06

### Security
- Replaced the `affine-mcp login --cookie <value>` process-argument path with `--cookie-stdin` so browser session cookies do not appear in shell history or process listings.

### Fixed
- `affine-mcp login --workspace-id` now verifies that the requested workspace is available to the authenticated account before saving the configuration.
- `list_docs` now falls back to bounded workspace metadata pagination when AFFiNE denies ordinary workspace members access to the GraphQL document connection.

### Tests
- Added CLI regressions for stdin cookie authentication, legacy cookie redaction, inaccessible workspace rejection, and live workspace validation.

## [3.2.0] - 2026-08-04

### Added
- Added declared MCP `outputSchema` metadata for all 92 canonical tools so ChatGPT and other clients can validate structured results and reason about follow-up calls.

### Security
- Raised the minimum MCP SDK and `undici` versions and refreshed transitive dependency locks to remediate current `@hono/node-server`, `fast-uri`, `hono`, `ip-address`, `socket.io-parser`, and `undici` advisories.

### Tests
- Added output-schema coverage and MCP round-trip validation, and included it in the default test and CI gates.
- Configured isolated comprehensive-test instances to disable AFFiNE's new-account share delay so document publish and revoke coverage runs deterministically.
- Bounded the isolated comprehensive setup sign-in and GraphQL requests to fail promptly when AFFiNE stops responding.

## [3.1.0] - 2026-07-27

### Added
- `list_workspaces` and `get_workspace` now include best-effort workspace profile names, avatar references, direct URLs, and an explicit profile status while preserving the existing GraphQL fields and list response shape.

### Fixed
- Email/password sign-in and all GraphQL/REST requests now send the `x-affine-version` header (configurable via the new `AFFINE_CLIENT_VERSION`, default `0.26.0`). AFFiNE servers that gate on a minimum web-client version previously rejected sign-in with `403 ACTION_FORBIDDEN` (`UNSUPPORTED_CLIENT_VERSION`), leaving the MCP server unable to connect. `AFFINE_WS_CLIENT_VERSION` now falls back to `AFFINE_CLIENT_VERSION` so a single variable can govern both the HTTP and realtime-socket client versions.
- Environment authentication now overrides saved token, cookie, and authentication-header credentials as one source-scoped group, so client-provided email/password credentials cannot be masked by stale local auth state.
- Document deletion now recognizes AFFiNE 0.27.3 success acknowledgements and filters only locally acknowledged deletions from stale `list_docs` edges while upstream indexing converges.
- Acknowledged deletion tombstones now expire after ten minutes and retain at most 10,000 entries, bounding process memory while preserving the index-convergence window.
- Case-insensitive `x-affine-version` overrides now replace the default cleanly in CLI and readiness requests instead of producing duplicate header values.
- Created-workspace URLs now derive from the same canonical AFFiNE origin resolver used by workspace discovery, including custom GraphQL paths.
- Documented how to launch MCP Inspector with a named Claude Desktop server configuration instead of starting an unauthenticated standalone process.

### Tests
- Added CLI, mock-AFFiNE, and live integration regression coverage for environment email/password authentication overriding saved API tokens, cookies, and authentication headers while retaining unrelated saved headers.
- Added deterministic and live integration coverage for workspace profile enrichment, failure isolation, and the GraphQL-only `includeProfile: false` fast path.
- Hardened Playwright sign-in setup against clicks that occur before the self-hosted AFFiNE page finishes hydrating.

### Dependencies
- Updated `jose` from 6.2.3 to 6.2.4.
- Refreshed locked HTTP and URI parser dependencies, including `hono`, `body-parser`, `type-is`, and `fast-uri`, clearing the current high-severity audit finding.

## [3.0.1] - 2026-07-21

### Added
- Markdown import now converts `[label](LinkedPage:<docId>)` links into native inline linked-doc references, and Markdown export serializes those references back to the same `LinkedPage:` scheme, making inline doc references round-trip safe.

## [3.0.0] - 2026-07-20

### Changed
- Breaking: aligned authentication with AFFiNE 0.27+ by making email/password and session cookies the supported current-stable paths; compatible GraphQL bearer tokens remain accepted for older deployments.
- `affine-mcp login` now saves the authenticated session cookie instead of calling the removed personal-access-token mutation, and can accept a browser session through `--cookie`.
- OAuth-protected MCP deployments can now use email/password or a session cookie for the shared AFFiNE backend service identity instead of requiring `AFFINE_API_TOKEN`.
- Empty Markdown replacements require explicit `allowEmpty: true` confirmation, and document creation responses expose repair status when a follow-up placement step fails.
- Added bounded integer schemas for pagination, search limits, history size, and tree depth.
- Permanent document, workspace, and blob cleanup operations now require an exact identifier confirmation before any AFFiNE request is sent.
- `list_notifications` now returns a stable envelope containing cursor-bearing notifications, server page info, server and page-level counts, pagination mode, and explicit filter scope.
- `unreadOnly` now reports that it filters only the fetched page and leaves server totals and page info unchanged.
- `read_all_notifications` now returns `applied` and `status`; false and exception outcomes use stable MCP error envelopes instead of success-shaped responses.
- Raised the supported Node.js runtime floor to 20 to match the installed dependency graph and added CI coverage for Node.js 20 and 24.
- Array and scalar tool results now include a stable object-shaped `structuredContent` envelope (`items`, `text`, or `value`) while preserving the existing text content for compatibility.
- Centralized GraphQL endpoint, transport, login, port, host, CORS, and HTTP bearer settings under one `environment > saved config > defaults` resolver with strict validation.
- Updated `status`, `doctor`, `show-config`, login, and generated client snippets to use the same effective configuration as the MCP runtime, including custom GraphQL paths and non-token authentication.
- Made `/readyz` verify the exact configured AFFiNE GraphQL endpoint in addition to OAuth discovery.

### Security
- Added a fail-closed guard to destructive live-test entry points. Loopback targets remain available by default, while non-loopback targets require an explicit remote opt-in and an exact `DESTROY <target>` confirmation.
- Isolated Docker-backed test runs with unique Compose projects, private per-run credential files, scoped cleanup, and collision-resistant AFFiNE resource names.
- Stopped printing acquired session cookies from the E2E credential helper.
- OAuth deployments now default to the read-only tool profile because all callers share one AFFiNE service credential.
- Write-capable OAuth tool surfaces now fail closed unless operators explicitly set `AFFINE_OAUTH_ALLOW_SERVICE_WRITES=true` in addition to selecting a write-capable profile.
- OAuth deployment guidance now distinguishes MCP caller authentication from AFFiNE backend identity delegation.

### Fixed
- `list_docs` now falls back to a query without `public` visibility metadata when AFFiNE transiently violates that field's non-null contract; affected values are returned as `null` with an explicit warning instead of failing the whole document list.
- Tool handlers now return MCP `isError: true` with stable error codes, retryability, and machine-readable context instead of reporting failures as successful text results.
- Structured receipts derive `ok` from explicit `ok`, `success`, and failed status values rather than defaulting every operation to success.
- Document moves now validate source and destination documents, reject hierarchy cycles, add the destination link before removing the source link, and report partial outcomes without orphaning the document.
- Strict Markdown mutations now abort before any server update when an operation cannot be applied, and document creation preflights strict Markdown before creating remote state.
- Document append operations now reject missing target documents instead of writing updates to an empty Yjs document.
- Hardened URL-bearing block creation with shared runtime validation and canonicalization for bookmarks, blob-backed media, internal document links, iframes, and provider embeds. Unsafe schemes, control-character parser differentials, embedded credentials, and provider host lookalikes are rejected before AFFiNE blocks are written, while exact opaque keys returned by `upload_blob` remain valid media `sourceId` values.
- Markdown export now preserves supported AFFiNE rich-text attributes across paragraphs, headings, lists, quotes, callouts, and table cells while reporting unsupported attributes as explicit fidelity loss.
- Hardened Markdown serialization prevents untrusted block text, link labels and destinations, YAML frontmatter, code fences, table cells, and placeholder metadata from injecting new Markdown structure or unsafe URL schemes; exported frontmatter is stripped when Markdown is imported again.
- Document deletion now waits for an AFFiNE WebSocket error or success acknowledgement and falls back to a `DOC_NOT_FOUND` read-after-delete check for AFFiNE versions whose successful delete handler returns no acknowledgement.
- `delete_doc` now reports workspace metadata and document-content outcomes separately, including partial and already-absent states.
- Destructive document, workspace, and blob mutations now return stable MCP failure envelopes when AFFiNE rejects, does not confirm, or only partially completes an operation.
- `delete_workspace`, `delete_blob`, and `cleanup_blobs` no longer report success when AFFiNE returns `false` or the mutation fails.
- Added fail-closed bounds for notification page size, offset, and cursor inputs, and rejected requests that combine offset and cursor pagination.
- Blob uploads now default to exact UTF-8 handling, require explicit `encoding: "base64"` for binary payloads, validate canonical Base64, and enforce configurable decoded-size, timeout, HTTP-status, and response-size safeguards.
- Blob upload timeout and validation failures now return stable MCP error envelopes with distinct codes and explicit retryability.
- Blob delete and cleanup `false` results now return `not_applied` MCP errors instead of success-shaped responses.
- Persisted document, block, property, organize, fractional-index suffix, and surface seed values now use unbiased cryptographically secure randomness instead of `Math.random` or modulo-biased bytes.
- Fixed CLI requests that always used `/graphql`, custom GraphQL paths becoming unintended Socket.IO namespaces, environment-only credentials that `status` ignored, and missing config-file values for custom headers and HTTP runtime settings.
- Corrected documented defaults for the AFFiNE base URL, HTTP bind host, transport aliases, and browser origin policy.
- Quoted Codex snippet environment arguments safely for POSIX shells and removed saved `Authorization`/`Cookie` headers during logout without deleting unrelated headers or runtime settings.
- Email/password authentication is now process-scoped and single-flight across concurrent HTTP MCP sessions, and backend requests wait for the shared result instead of falling back to anonymous access.
- Bearer, cookie, custom-header, and email/password credentials now follow one exclusive priority order across GraphQL, multipart, and WebSocket consumers.
- Failed asynchronous login state is shared by every consumer while an explicit later `sign_in` can safely establish a new cookie session.

### Removed
- Breaking: removed `list_access_tokens`, `generate_access_token`, and `revoke_access_token` because AFFiNE 0.27 removed the legacy personal-access-token GraphQL API; the canonical public tool surface is now 92 tools.

### Tests
- Added self-contained coverage for success, error, and partial receipt contracts.
- Added self-contained regression coverage for safe document move ordering, cycle rejection, partial failures, idempotent destination links, and Markdown batch failure policy.
- Added self-contained external URL safety regressions and included them in the package CI gate.
- Added focused rich-text round-trip and Markdown output-safety regressions, including injection payloads in every supported text context, and wired them into package and workflow CI gates.
- Added self-contained input-boundary, destructive-confirmation, WebSocket positive/empty/negative acknowledgement, timeout, read-after-delete, partial-failure receipt, and false-mutation regression coverage.
- Wired the focused input-contract and destructive-mutation suites into both the package `ci` script and GitHub Actions.
- Updated live cleanup callers to use the new confirmation contract.
- Added self-contained handler coverage for notification envelopes, cursor preservation, page-local unread filtering, pagination validation, and stable list/read-all failure results.
- Added a self-contained blob upload contract test covering decoding, configuration, multipart headers, response limits, timeouts, HTTP failures, and true/false/exception mutation results.
- Added a source-wide regression guard that rejects `Math.random` in runtime TypeScript and validates identifier alphabets, lengths, uniqueness, seed ranges, and invalid generator inputs.
- Added self-contained CI coverage for destructive-target validation, remote confirmation, URL normalization, and unique test resource naming.
- Added self-contained regression coverage for config precedence, custom GraphQL paths, environment-only diagnostics, HTTP runtime flags, CORS, and upstream-aware readiness.
- Added a self-contained mock AFFiNE regression suite for concurrent authentication, async request gating, credential exclusivity, failure propagation, and explicit recovery.
- Added regression coverage for OAuth read-only defaults, explicit write acknowledgement, profile handling, and fully disabled write surfaces.

### Dependencies
- Updated GitHub Actions setup-node usage to v7.
- Refreshed locked TypeScript, Node.js type, and `tsx` development dependencies.

## [2.5.0] - 2026-07-06

### Added
- Added Glama server metadata and included it in the published npm package.
- Added MCP tool behavior annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, and `openWorldHint`) to registered tools so clients can classify read, write, and destructive operations more safely.
- Included `SECURITY.md` in the published npm package.

### Changed
- Improved descriptions and parameter schemas for auth, access token, blob, comment, document, notification, organize, tag, and user tools.
- Refreshed README and HTTP deployment guidance for auth-protected probes, CORS, TLS, and stricter production settings.

### Tests
- Strengthened tool filtering coverage to assert MCP annotations are exposed through `tools/list`.

### Dependencies
- Refreshed `fractional-indexing` from `^3.2.0` to `^4.0.0`.
- Refreshed locked `markdown-it` entries from `14.2.0` to `14.3.0`.
- Refreshed `@types/node` from `^25.2.3` to `^26.0.1`.
- Refreshed Playwright lockfile entries from `1.61.0` to `1.61.1`.
- Refreshed `tsx` lockfile entries from `4.22.4` to `4.22.5`.

## [2.4.0] - 2026-06-22

### Added
- `delete_tag` removes a workspace-level tag and detaches it from every document that references it, mirroring AFFiNE's own tag deletion (drops the option from `meta.properties.tags.options` and strips the tag id from each `pages[*].tags`, then syncs affected document metadata). Accepts a tag id or name; an ambiguous name is rejected with the candidate ids. Belongs to the `docs.tags` and `destructive` tool groups.

### Changed
- Document listing, search, tag listing, hierarchy, child, and orphan flows now surface `inTrash` so MCP clients can distinguish active and trashed documents without extra lookups.

### Tests
- Added Docker-backed regression coverage for `delete_tag` (`tests/test-tag-deletion.mjs`) and wired it into the E2E pipeline.

### Dependencies
- Refreshed `actions/checkout` to `v7` across CI, E2E, Docker, and npm publish workflows.
- Refreshed Playwright lockfile entries from `1.60.0` to `1.61.0`.
- Refreshed `undici` from `^8.0.2` to `^6.27.0`, clearing the current high-severity audit finding while preserving Node 18/20 compatibility.

## [2.3.0] - 2026-06-17

### Added
- `update_doc_icon` / `update_folder_icon` — set or clear the Notion-style sidebar icon on a document or organize folder. Accepts an emoji shorthand (`"🧪"`), a full object (`{type:"emoji",unicode:"🧪"}` or `{type:"icon",name:"check"}`), or `null` to remove the icon while keeping the entry referenceable. `update_folder_icon` is experimental, mirroring the rest of the organize-folder family.
- `get_doc_icon` / `get_folder_icon` — read the current sidebar icon of a document or folder (returns `null` when none is set).
- `src/util/explorerIcon.ts` — shared helper targeting the `db$<workspaceId>$explorerIcon` workspace sub-doc and per-entity Y.Map (`doc:<id>` / `folder:<id>`) where AFFiNE 0.26+ stores per-doc/per-folder sidebar icons.

### Fixed
- `list_children`, `list_workspace_tree`, and `get_orphan_docs` now recognize inline `LinkedPage` references and synced-doc embeds in addition to `embed_linked_doc` blocks, so inline-nested docs no longer appear flat or orphaned.
- Hierarchy tools now skip database-row title references and filter stale or external inline references when workspace metadata is available.

### Tests
- Added Docker-backed E2E coverage for sidebar icon read/write flows and wired it into the E2E validation pipeline.

### Dependencies
- Refreshed locked dependency entries for `form-data`, `hono`, `engine.io-client`, `ws`, and `hasown`, clearing current high-severity audit findings.

## [2.2.0] - 2026-06-15

### Added
- Document custom-property tools backed by the AFFiNE WorkspaceDB Yjs sub-docs (`db$docProperties`, `db$docCustomPropertyInfo`): `list_doc_properties`, `create_custom_property`, `delete_custom_property`, `set_doc_property`, and `clear_doc_property`. Supports `text`, `number`, `checkbox`, and `date` property types, with values resolvable by property id or name. Adds the `docs.properties` tool group.

### Fixed
- `read_doc` block rows now expose inline LinkedPage reference IDs through `linkedDocIds`, preserving `@`-mention targets stored in Y.Text delta attributes.
- Table row and column ordering now uses valid fractional-indexing keys when rows or columns are appended through MCP tools.
- Table extraction now preserves fractional-index key order without locale collation.
- Date custom-property values now reject semantically invalid calendar dates.

### Tests
- Added Docker-backed regression coverage for document custom properties, database linked-doc rows, and `read_doc` inline LinkedPage references, and wired those flows into comprehensive and E2E validation.
- Document custom-property regression cleanup now removes the test-created doc and workspace.

### Dependencies
- Refreshed locked dependency entries for `esbuild`, `qs`, `markdown-it`, `yjs`, `tsx`, and `@types/node`, clearing current high-severity audit findings.

## [2.1.0] - 2026-05-21

### Added
- `find_doc_by_title` resolves exact document-title matches from workspace metadata, supports optional case-insensitive matching, returns every match up to a configurable limit, and reports whether results were truncated.
- `create_doc` now accepts `folderId` so newly created docs can be placed directly inside an existing AFFiNE sidebar folder.
- CodeRabbit auto-review configuration now covers `develop` and `release/*` branches.

### Changed
- npm publishing now uses GitHub Actions trusted publishing with OIDC on Node.js 24 instead of an `NPM_TOKEN` secret.
- Docker image publishing now runs on release tags or manual dispatch only, keeping develop PR checks focused on code validation.

### Fixed
- `create_doc` now links folder placement through the organize tree and returns explicit folder placement receipt fields, with warnings when folder placement fails after document creation.
- `find_doc_by_title` now only marks responses as truncated when matches exceed the requested limit and falls back to creation time when workspace metadata has no updated time.

### Security
- Refreshed locked transitive dependencies to clear npm audit findings, including `hono`, `@hono/node-server`, `express-rate-limit`, `path-to-regexp`, `socket.io-parser`, `ws`, `ajv`, `fast-uri`, and `ip-address`.

### Tests
- Added coverage for `find_doc_by_title` and `create_doc` folder placement, and wired both flows into comprehensive and E2E validation.

## [2.0.0] - 2026-05-07

### Added
- First-class edgeless canvas support on the native BlockSuite schema (no overlay types). Eight new tools cover the full surface: `add_surface_element`, `list_surface_elements`, `update_surface_element`, `delete_surface_element` (shapes, connectors, canvas text, groups on `affine:surface` → `prop:elements`), plus `update_edgeless_block`, `delete_block`, `update_frame_children`, and `get_edgeless_canvas` — closing the gap where notes, frames, and edgeless-text blocks were append-only.
- Layout helpers on `append_block`: `x` / `y` for canvas blocks, `stackAfter` for direction-aware placement relative to one or more siblings (default gap 80px horizontal / 40px vertical, orthogonal-axis centering), `childElementIds` to write `prop:childElementIds` like the editor's drag-into-frame flow so dragging the frame drags every owned member. When `y` is omitted, new edgeless blocks stack below the bottommost existing block.
- `get_edgeless_canvas` returns edgeless blocks with parsed `{x, y, width, height}`, all surface elements with bounds, aggregate bounding box, per-type counts, and structured `children[]` per note so markdown-seeded content round-trips with heading / list / code semantics. Z-order is deterministic (fractional-index sort).
- Connector auto-snap: when both endpoints are bound by id and positions are omitted, `add_surface_element(type="connector")` picks one of BlockSuite's four tangent-carrying side-midpoints using the editor's tiered axis rule. `labelXYWH` is seeded at the source→target midpoint so labels render on first paint.
- Markdown-seeded notes: `append_block(type="note", markdown: "...")` parses into heading / paragraph / list / code child blocks, mirroring BlockSuite's paste-into-note behavior. `append_block(type="edgeless_text", text: "…")` auto-attaches a child paragraph so the block renders glyphs.
- `src/edgeless/layout.ts` — dependency-free pure-function layout module (`pickConnectorSides`, `stackRelativeTo`, `encloseBounds`, `estimateNoteHeightForMarkdown`, `sortByFractionalIndex`, …).
- `docs/edgeless-canvas-cookbook.md` worked walkthrough; `tests/test-canvas-tool-map-demo.mjs` doubles as the regression guard for stacking, frame ownership, connector snapping, and label seeding, wired into `tests/run-e2e.sh`.
- Tool surface profiles via `AFFINE_TOOL_PROFILE=full`, `read_only`, `core`, or `authoring` for least-privilege deployments.

### Changed
- Breaking: the public tool surface was reduced from the unreleased 95 registered tools to 84 canonical tools by removing redundant convenience tools and consolidating overlapping flows behind the canonical APIs.
- `get_capabilities`, `tool-manifest.json`, and `tools/list` now report the same public surface, including profile-filtered views.

### Fixed
- `extractTableData` now reads `affine:table` blocks stored with flat dot-notation Y.js keys (`prop:rows.{rowId}.order`, `prop:columns.{colId}.order`, `prop:cells.{rowId}:{colId}.text`) used by self-hosted AFFiNE instances. Previously `block.get("prop:rows")` returned `undefined` for this schema, causing all table exports to show empty tables with `had no readable cell data` warnings.
- Caller-supplied note `background` strings are no longer silently replaced with the default Y.Map. The default-background helper is now shared across note creation and template instantiation so they cannot drift.
- Default stroke and text colors on surface connectors, canvas text, and edgeless-text blocks moved off hardcoded `#000000` onto `--affine-text-primary-color`, restoring legibility in dark mode. Shape labels stay at `#000000` to match AFFiNE's native `shapeTextColor` (shape fills are fixed palette colors).
- Tool filtering now fails closed when profiles or disabled-tool configuration reference unknown tools.

### Removed
- Removed redundant public tools: `append_paragraph`, `batch_create_docs`, `cleanup_orphan_embeds`, `create_doc_from_template`, `duplicate_doc`, `find_and_replace`, `get_doc_by_title`, `get_docs_by_tag`, `list_backlinks`, `list_unresolved_threads`, and `update_database_cell`.

### Tests
- Added focused coverage for tool surface profile filtering and manifest consistency.

## [1.13.0] - 2026-04-10

### Added
- High-level AFFiNE-native workflows:
  - `create_semantic_page`
  - `append_semantic_section`
  - `compose_database_from_intent`
  - `inspect_template_structure`
  - `instantiate_template_native`
  - `get_capabilities`
  - `analyze_doc_fidelity`
  - `export_with_fidelity_report`
  - `update_collection_rules`
  - `create_workspace_blueprint`
  - `list_unresolved_threads`
- Structured mutation receipts for write-oriented document, workspace, and comment flows.
- Productized documentation under `docs/` with dedicated getting-started, client setup, deployment, workflow, and tool reference guides.

### Changed
- Tool surface expanded from 76 to 87 canonical tools.
- Document creation and duplication flows now support placement-aware creation and richer machine-readable receipts.
- Native template, fidelity, and capability workflows now surface explicit loss-risk and feature support metadata.
- Release and setup documentation now include first-class Docker and HTTP deployment paths.

### Fixed
- Rich-text marks are preserved for paragraphs, headings, quotes, and callouts instead of degrading to raw markdown syntax.
- `list_docs` now treats timestamp-only tombstone snapshots as deleted documents, preventing stale GraphQL edges from resurfacing after `delete_doc`.
- Document discovery end-to-end coverage now waits for eventual workspace convergence after delete/list synchronization.

### Tests
- Added live regression coverage for structured receipts, semantic page composition, placement-aware document creation, intent-driven databases, capability/fidelity reporting, native templates, organize flows, and supporting tools.
- Re-ran full Docker-backed Playwright validation through `npm run test:e2e`.

### Dependencies
- Refreshed GitHub Actions and runtime/development dependencies, including `actions/github-script`, `actions/checkout`, `docker/build-push-action`, `docker/metadata-action`, `docker/login-action`, `docker/setup-buildx-action`, `undici`, and `@types/node`.

## [1.12.0] - 2026-04-09

### Added
- Database rows can now point to linked AFFiNE documents via `linkedDocId` on `add_database_row`, `update_database_cell`, and `update_database_row`. `read_database_cells` now returns `linkedDocId` when present.
- Release tags now publish multi-arch GHCR images with a committed Docker runtime (`Dockerfile`, `.dockerignore`, `.github/workflows/docker.yml`) and documented container startup instructions.

### Fixed
- Database row read, update, and delete flows now work for rows created from the AFFiNE UI, even when the row is attached through database children instead of `sys:parent`.
- `extractTableData` now reads `affine:table` blocks stored with flat dot-notation Y.js keys (`prop:rows.{rowId}.order`, `prop:columns.{colId}.order`, `prop:cells.{rowId}:{colId}.text`) used by self-hosted AFFiNE instances. Previously `block.get("prop:rows")` returned `undefined` for this schema, causing table exports to show empty tables with `had no readable cell data` warnings.

### Tests
- Added live regression coverage for linked database rows in `tests/test-database-linked-doc.mjs`.
- Added live regression coverage for UI-created database rows in `tests/test-database-ui-rows.mjs`.

### Dependencies
- Refreshed locked dependencies used by verification flows, including `@modelcontextprotocol/sdk` `1.29.0` and `@playwright/test` `1.59.1`.

## [1.11.2] - 2026-03-31

### Fixed
- `list_docs` now filters out deleted documents that briefly remain in GraphQL edges after workspace metadata has already dropped them.
- Completed the delete/list_docs hardening introduced in `v1.11.1` so the visible edge list, `totalCount`, and `endCursor` stay aligned after `delete_doc`.

### Tests
- Re-ran live delete/list regression coverage against Dockerized AFFiNE `0.26.4` with `tests/test-doc-discovery.mjs`.

## [1.11.1] - 2026-03-31

### Fixed
- `list_docs` now clamps stale `totalCount` metadata after `delete_doc` removes a document but AFFiNE GraphQL still reports the pre-delete count.
- `list_docs.pageInfo.endCursor` now aligns with the last returned edge cursor after delete-driven metadata drift.

### Tests
- Added live regression coverage for delete/list count correction in `tests/test-doc-discovery.mjs`.

## [1.11.0] - 2026-03-27

### Added
- Sidebar organize workflows:
  - `list_collections`
  - `get_collection`
  - `create_collection`
  - `update_collection`
  - `delete_collection`
  - `add_doc_to_collection`
  - `remove_doc_from_collection`
  - `list_organize_nodes`
  - `create_folder`
  - `rename_folder`
  - `delete_folder`
  - `move_organize_node`
  - `add_organize_link`
  - `delete_organize_link`
- Tool filtering controls:
  - `AFFINE_DISABLED_GROUPS`
  - `AFFINE_DISABLED_TOOLS`
- `delete_database_row` to remove existing rows from AFFiNE database blocks.

### Changed
- Tool surface expanded from 61 to 76 canonical tools.
- Markdown import now preserves inline rich-text marks in list items and table cells.
- CLI setup now supports non-interactive login with `affine-mcp login --url ... --token ... --workspace-id ... --force`.
- `affine-mcp status --json` now returns machine-readable connection details.
- `affine-mcp snippet all --env` now prints Claude, Cursor, and Codex setup in a single response.
- README and release-facing docs now describe organize tools, tool filtering, and the new database row delete workflow.

### Fixed
- Table-cell and list-item markdown imports no longer keep literal `**...**` markers when AFFiNE rich-text attributes should be written.

### Dependencies
- Refreshed GitHub Actions, runtime lockfile entries, and development tooling, including `actions/github-script`, `jose`, `@modelcontextprotocol/sdk`, `undici`, `yjs`, `typescript`, and `@types/node`.

## [1.10.1] - 2026-03-18

### Changed
- Refreshed packaged `README.md` and release metadata so the published v1.10.x docs match the shipped toolset.
- `.github/workflows/npm-publish.yml` now runs Docker-backed `npm run test:e2e` before `npm publish`.
- `CONTRIBUTING.md` now documents the release workflow and the `RELEASE_NOTES.md` source-of-truth convention.

## [1.10.0] - 2026-03-18

### Added
- Document discovery and navigation workflows:
  - `search_docs`
  - `get_doc_by_title`
  - `get_docs_by_tag`
  - `list_children`
  - `list_backlinks`
  - `get_orphan_docs`
  - `list_workspace_tree`
- Document utility workflows:
  - `batch_create_docs`
  - `create_doc_from_template`
  - `duplicate_doc`
  - `move_doc`
  - `cleanup_orphan_embeds`
  - `find_and_replace`
  - `update_doc_title`
- Optional OAuth-protected HTTP mode for remote MCP deployments.
- Focused HTTP transport regression coverage for bearer, OAuth, and email/password multi-session flows.

### Changed
- Toolset expanded from 47 to 61 canonical tools.
- CLI usability and setup guidance improved with richer diagnostics and ready-to-paste config snippets.
- `test:e2e` now validates HTTP email/password multi-session auth alongside bearer and OAuth HTTP coverage.

### Fixed
- `list_docs` titles are restored from workspace metadata snapshots.
- HTTP transport now preserves email/password credentials across fresh sessions so repeated Streamable HTTP connections can re-authenticate successfully.

## [1.9.0] - 2026-03-10

### Added
- `read_database_columns` to expose database schema metadata for empty or sparsely populated AFFiNE databases.
- Preset-backed `data_view` creation for kanban-oriented AFFiNE database views.
- Focused supporting-tools regression coverage via `npm run test:supporting-tools`.
- Markdown callout round-trips for admonition-style import/export flows.

### Changed
- `test:comprehensive` now self-bootstraps a local Docker AFFiNE stack and provides a raw mode for pre-provisioned environments.
- `test:e2e` now isolates Docker stacks per run and seeds data-view state before Playwright verification.
- README release history was trimmed in favor of dedicated changelog and release-note sources.

### Fixed
- Empty database workflows no longer depend on existing rows to discover column names, IDs, types, and view mappings.
- Reduced Docker bootstrap flakiness in the E2E pipeline by isolating Compose projects and staging startup checks.
- Prevented the E2E Playwright suite from failing on missing `test-data-view-state.json` by adding the data-view setup phase.

## [1.8.0] - 2026-03-09

### Added
- Database cell workflows:
  - `read_database_cells`
  - `update_database_cell`
  - `update_database_row`
- CLI version commands:
  - `affine-mcp --version`
  - `affine-mcp -v`
  - `affine-mcp version`
- Focused regression runners:
  - `npm run test:db-cells`
  - `npm run test:cli-version`

### Changed
- Tool surface expanded from 43 to 46 canonical tools.
- Database workflows now support row title persistence and cell-level sync for Kanban-oriented databases.
- README and release documentation now describe the new database cell workflows and CLI version support.

### Fixed
- `add_database_row` now persists `title` / `Title` into the built-in row paragraph used by AFFiNE Kanban card headers.
- CLI version handling now exits early without starting the server, including forwarded wrapper args such as `affine-mcp -- --version`.

## [1.7.2] - 2026-03-04

### Added
- Tag visibility regression coverage in Docker E2E:
  - MCP setup scenario: `tests/test-tag-visibility.mjs`
  - Playwright UI verification: `tests/playwright/verify-tag-visibility.pw.ts`
- Docker E2E credential bootstrap retry controls:
  - `AFFINE_HEALTH_MAX_RETRIES`
  - `AFFINE_HEALTH_INTERVAL_MS`
  - `AFFINE_CREDENTIAL_ACQUIRE_RETRIES`
  - `AFFINE_CREDENTIAL_RETRY_DELAY_SECONDS`

### Changed
- Tag persistence now aligns with AFFiNE tag option schema by storing canonical tag option IDs and normalizing legacy tag entries.
- Tag-facing tool outputs now resolve option IDs back to labels for stable UX parity (`read_doc`, `list_docs`, `list_tags`, `list_docs_by_tag`, markdown export).
- Docker E2E credential bootstrap now emits health-check configuration and retries credential acquisition before failing.

### Fixed
- Resolved issue where tags persisted via MCP were not visible in the AFFiNE UI.
- Reduced CI flakiness from transient AFFiNE container startup timing by adding retry and on-failure Docker diagnostics.

## [1.7.1] - 2026-03-03

### Changed
- MCP-created document block hierarchy now follows AFFiNE UI parity by writing `sys:parent` as `null` and relying on `sys:children` relationships.
- Placement resolution for `append_block` (`beforeBlockId` / `afterBlockId`) now resolves parent context from child links when `sys:parent` is null.
- Workspace bootstrap document blocks were aligned to the same null-parent shape for consistency.

### Fixed
- Resolved UI invisibility/inconsistency risk for MCP-created docs caused by parent linkage mismatch versus UI-created docs.
- Fixed callout rendering parity by creating/storing callout text in a child paragraph block so text is visible in AFFiNE UI.
- Added regression assertions in Docker E2E scripts to verify null-parent structure after `create_doc`, `append_paragraph`, and `create_doc_from_markdown`.

## [1.7.0] - 2026-02-27

### Added
- Optional HTTP deployment mode with Streamable HTTP endpoint `/mcp` and backward-compatible legacy endpoints (`/sse`, `/messages`) for remote MCP clients.
- New `start:http` npm script (`MCP_TRANSPORT=http node dist/index.js`) for one-command HTTP mode startup.
- HTTP runtime dependencies and typings for remote hosting (`express`, `cors`, `@types/express`, `@types/cors`).

### Changed
- `MCP_TRANSPORT` now supports `stdio` (default), `http`/`streamable`, and legacy alias `sse`.
- Added HTTP deployment environment controls: `AFFINE_MCP_HTTP_HOST`, `AFFINE_MCP_HTTP_TOKEN`, `AFFINE_MCP_HTTP_ALLOWED_ORIGINS`, `AFFINE_MCP_HTTP_ALLOW_ALL_ORIGINS`.
- WebSocket ack flow was simplified with shared timeout/error handling utilities.
- Workspace bootstrap now propagates the optional `avatar` argument into initial workspace metadata.
- README and remote deployment guidance expanded with security defaults and hosting presets.

### Fixed
- `/mcp` now consistently applies the 50MB JSON parser for large MCP payloads.
- HTTP bearer authentication now accepts case-insensitive scheme variants (`Bearer` / `bearer`).
- Removed dead config/type scaffolding and tightened internal config parsing for header JSON.

## [1.6.0] - 2026-02-24

### Added
- 11 new document workflow tools: `list_tags`, `list_docs_by_tag`, `create_tag`, `add_tag_to_doc`, `remove_tag_from_doc`, `export_doc_markdown`, `create_doc_from_markdown`, `append_markdown`, `replace_doc_with_markdown`, `add_database_column`, `add_database_row`.
- Interactive CLI subcommands: `affine-mcp login`, `affine-mcp status`, `affine-mcp logout`.
- End-to-end verification pipeline with Docker and Playwright (`tests/run-e2e.sh`, `.github/workflows/e2e.yml`).
- New npm test commands: `test:e2e`, `test:db-create`, `test:bearer`, `test:playwright`.

### Changed
- Tool surface expanded from 32 to 43 canonical tools.
- Runtime server version now resolves from `package.json` through `src/config.ts` (`VERSION`) and is reused by runtime/CLI user-agent headers.
- Authentication/bootstrap flow supports config-file fallback (`~/.config/affine-mcp/config`) and Bearer headers across GraphQL/WebSocket paths.
- `list_docs` now enriches each document node with tags from workspace metadata snapshots.
- Added markdown and E2E test dependencies in package metadata (`markdown-it`, `@types/markdown-it`, `@playwright/test`).
- `workspaces` and `blobStorage` tools now use typed `GraphQLClient` accessors and shared bearer/cookie propagation.
- `test-comprehensive.mjs` now asserts tag workflows and markdown roundtrip workflows.

### Fixed
- Hardened GraphQL/auth error handling for redirects, non-JSON responses, and timeout boundaries.
- Added CR/LF guardrails for cookie/header handling to prevent header-injection edge cases.
- Added `.gitignore` rules for generated E2E and Playwright artifacts.

## [1.5.0] - 2026-02-13

### Added
- `append_block` Step4 types: `database`, `data_view`, `surface_ref`, `frame`, `edgeless_text`, `note`.
- Local integration coverage for all append profiles (`step1`..`step4`) in `scripts/test-append-block-expansion.mjs`.

### Changed
- `append_block` canonical type set expanded to 30 verified cases with stricter field validation and parent-container checks.
- Step4 creation payloads now use Yjs-native value types (`Y.Map`/`Y.Array`) to avoid runtime serialization failures.

### Fixed
- Resolved `Unexpected content type` failures while appending database/edgeless blocks.
- Aligned `surface_ref` caption validation with block creation behavior.
- Prevented AFFiNE UI runtime crashes from `type=data_view` by mapping it to stable `affine:database` output.

## [1.4.0] - 2026-02-13

### Added
- `read_doc` tool to read document block snapshots and plain text via WebSocket.

### Changed
- README now includes Cursor MCP setup examples and explicit troubleshooting for `Method not found` JSON-RPC misuse.
- README now documents that browser local-storage workspaces are not accessible via server APIs.

### Fixed
- Runtime MCP server metadata version in `src/index.ts` updated to `1.4.0`.

## [1.3.0] - 2026-02-13

### Added
- Open-source community health files: `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md`.
- GitHub community templates: bug/feature issue templates and PR template.
- CI workflow (`.github/workflows/ci.yml`) and Dependabot config.
- Tool manifest (`tool-manifest.json`) and static verification script (`npm run test:tool-manifest`).

### Changed
- Tool surface simplified to 31 canonical tools with no duplicated alias names.
- Comprehensive integration test script now validates runtime tool list against `tool-manifest.json`.
- Package metadata improved (`bugs`, `homepage`) and new quality scripts (`npm run ci`, `npm run pack:check`).

### Removed
- Duplicated alias tools (`affine_*`) and low-value/unstable tools from default surface.
- Deprecated `src/tools/updates.ts` and legacy workspace fixed alias tooling.

## [1.2.2] - 2025-09-18

### Fixed
- CLI binary now runs through Node via `bin/affine-mcp`, preventing shells from misinterpreting ESM JS files and avoiding false startup timeouts.

### Changed
- Documentation: removed `.env`-based configuration guidance; recommend environment variables via shell or app configuration.
- Version badges and examples refreshed; clarified non-blocking login default.

## [1.2.1] - 2025-09-17

### Changed
- Default startup authentication is now asynchronous when using email/password to avoid MCP stdio handshake timeouts. Use `AFFINE_LOGIN_AT_START=sync` only when blocking startup is required.
- Docs fully refreshed: clear instructions for Codex CLI and Claude Desktop using npm, npx, and local clone workflows.

### Added
- README examples for `codex mcp add` with `affine-mcp` and with `npx -p affine-mcp-server affine-mcp`.
- Local clone usage guide and `npm link` workflow.

### Removed
- Unnecessary repo artifacts (e.g., `.env.example`, `.dockerignore`).

## [1.2.0] - 2025-09-16

### 🚀 Major
Document create/edit/delete is now supported. These are synchronized to real AFFiNE docs via WebSocket (Yjs) updates. Tools: `create_doc`, `append_paragraph`, `delete_doc`.

### Added
- WebSocket-based document tools: `create_doc`, `append_paragraph`, `delete_doc`
- CLI binary `affine-mcp` for stdio MCP integration (Claude / Codex)
- Tool aliases: support both prefixed (`affine_*`) and non-prefixed names
- Published on npm with a one-line global install: `npm i -g affine-mcp-server`

### Changed
- TypeScript ESM resolution switched to NodeNext for stable `.js` imports in TS
- Docs updated for npm publish and Codex usage

### Fixed
- Unified MCP return types with helper to satisfy SDK type constraints

## [1.1.0] - 2025-08-12

### 🎯 Key Achievement
- **FIXED**: Critical workspace creation issue - workspaces are now fully accessible in UI
- Successfully creates workspaces with initial documents using Yjs CRDT structure

### Added
- ✨ Workspace creation with initial document support
- 📦 Blob storage management tools (3 tools)
- 🔔 Notification management tools (3 tools)
- 👤 User CRUD operations (4 tools)
- 🧪 Comprehensive test suite

### Changed
- 🎯 Simplified tool names (removed `affine_` prefix)
- 📁 Consolidated workspace tools into single module
- 🔧 Improved authentication with fallback chain
- 📝 Enhanced error messages and validation
- ⚡ Streamlined codebase structure

### Fixed
- 🐛 Workspace creation now works correctly with UI
- 🐛 Document metadata properly structured
- 🐛 Authentication flow issues resolved
- 🐛 GraphQL query structures corrected

### Removed
- ❌ Experimental tools (not production ready)
- ❌ Docker support (incompatible with stdio)
- ❌ Non-working realtime tools
- ❌ Redundant CRUD duplicates

### Technical Details
- Uses Yjs CRDT for document structure
- BlockSuite-compatible document format
- WebSocket support for sync operations
- 30+ verified working tools

## [1.0.0] - 2025-08-12

### Added
- Initial stable release
- 21 core tools for AFFiNE operations
- Full MCP SDK 1.17.2 compatibility
- Complete authentication support (Token, Cookie, Email/Password)
- GraphQL API integration
- Comprehensive documentation

### Features
- Workspace management
- Document operations
- Comments system
- Version history
- User management
- Access tokens

[3.10.2]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.10.2
[3.10.1]: https://github.com/DAWNCR0W/affine-mcp-server/releases/tag/v3.10.1
[3.10.0]: https://github.com/DAWNCR0W/affine-mcp-server/releases/tag/v3.10.0
[3.9.1]: https://github.com/DAWNCR0W/affine-mcp-server/releases/tag/v3.9.1
[3.9.0]: https://github.com/DAWNCR0W/affine-mcp-server/releases/tag/v3.9.0
[3.8.5]: https://github.com/DAWNCR0W/affine-mcp-server/releases/tag/v3.8.5
[3.8.4]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.8.4
[3.8.3]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.8.3
[3.8.2]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.8.2
[3.8.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.8.1
[3.8.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.8.0
[3.7.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.7.0
[3.6.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.6.0
[3.5.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.5.1
[3.5.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.5.0
[3.4.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.4.1
[3.4.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.4.0
[3.3.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.3.0
[3.2.2]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.2.2
[3.2.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.2.1
[3.2.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.2.0
[3.1.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.1.0
[3.0.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.0.1
[3.0.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.0.0
[2.5.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v2.5.0
[2.4.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v2.4.0
[2.3.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v2.3.0
[2.2.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v2.2.0
[2.1.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v2.1.0
[2.0.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v2.0.0
[1.13.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.13.0
[1.12.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.12.0
[1.11.2]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.11.2
[1.11.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.11.1
[1.11.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.11.0
[1.10.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.10.1
[1.10.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.10.0
[1.9.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.9.0
[1.8.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.8.0
[1.7.2]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.7.2
[1.7.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.7.1
[1.7.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.7.0
[1.2.2]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.2.2
[1.2.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.2.1
[1.2.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.2.0
[1.1.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.1.0
[1.0.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.0.0
[1.5.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.5.0
[1.4.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.4.0
[1.3.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.3.0
[1.6.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v1.6.0
[3.11.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.11.0
[3.12.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.12.0
[3.13.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.13.0
[3.13.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.13.1
[3.14.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.14.0
[3.15.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.15.0
[3.16.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.16.0
[3.17.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.17.0
[3.17.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.17.1
[3.17.2]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.17.2
[3.17.3]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.17.3
[3.18.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.18.0
[3.19.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.19.0
[3.20.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.20.0
[3.21.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.21.0
[3.22.0]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.22.0
[3.22.1]: https://github.com/dawncr0w/affine-mcp-server/releases/tag/v3.22.1
[Unreleased]: https://github.com/dawncr0w/affine-mcp-server/compare/v3.22.1...HEAD
