# Release Notes

## Version 3.22.1 (2026-12-29)

### Read document properties after repeated edits

In workspaces with property history split across the old and current tables, editing the same field twice could cause `list_doc_properties` and the repair preview to fail for every document. Version 3.22.0 looked for earlier edits in the old table even when they were already waiting in the current table. Version 3.22.1 recovers the missing predecessors and lets Yjs replay those edits. A genuinely incomplete history still returns `doc_property_snapshot_unconfirmed`.

After upgrading, retry `list_doc_properties` and preview with `affine-mcp repair-doc-properties --workspace-id WORKSPACE_ID`. Both operations are read-only. You can verify the fix without applying a repair. Keep preview output private. If you need to restore writes, back up the workspace, pause editing and review the [repair instructions](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.22.1/docs/tool-reference.md#repair-incomplete-document-properties) first.

Thanks to [@0x-Yang](https://github.com/0x-Yang) for retesting [#602](https://github.com/DAWNCR0W/affine-mcp-server/issues/602) on self-hosted AFFiNE 0.27.4 and isolating the two-write case fixed in [#608](https://github.com/DAWNCR0W/affine-mcp-server/pull/608).

### Upgrade from 3.22.0

- **npm** — Use Node.js 20.18.1 or later. Run `npm install -g affine-mcp-server@3.22.1`, restart the MCP server and check `affine-mcp --version` and `affine-mcp doctor`.
- **Docker** — Run `docker pull ghcr.io/dawncr0w/affine-mcp-server:3.22.1`. Stop the old container and rename it if you want to reuse its name. [Create a new container](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.22.1/README.md#docker-and-http) with the same environment, port mappings and mounted volumes.
- **Docker checks** — Replace `CONTAINER` with the new container name or ID. Run `docker exec CONTAINER node /app/bin/affine-mcp --version` and expect `3.22.1`. For HTTP deployments, check `/healthz` and `/readyz` from your private network.
- All 146 tool names, schemas and annotations remain unchanged.

## Version 3.22.0 (2026-12-29)

### Read and repair incomplete document properties

If a workspace used `set_doc_property` in versions 2.2.0 through 3.8.3, later edits can depend on records missing from the workspace properties table. This can make `list_doc_properties` fail for every page. The tool now tries to reconstruct those deleted records in memory. It keeps unrelated legacy values out of the native result. Use `includeLegacy: true` to inspect them separately.

Property writes still need a complete native table. To preview a permanent repair, run `affine-mcp repair-doc-properties --workspace-id WORKSPACE_ID`. The JSON output may contain private values. Back up the workspace and review the proposed changes. Resolving pending edits can change visible values. Follow the [repair instructions](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.22.0/docs/tool-reference.md#repair-incomplete-document-properties) to apply the reviewed revision and verify the result.

Thanks to [@0x-Yang](https://github.com/0x-Yang) for tracing [#602](https://github.com/DAWNCR0W/affine-mcp-server/issues/602) and [@anubhavlal07](https://github.com/anubhavlal07) for [#603](https://github.com/DAWNCR0W/affine-mcp-server/pull/603).

### Show the requested callout icon in AFFiNE

New and edited callouts now store the emoji where the editor reads it. For an older callout that still shows a light bulb, set `calloutIcon` to the desired emoji again with `update_block` or `update_blocks`. Thanks to [@zombie241088](https://github.com/zombie241088) for [#600](https://github.com/DAWNCR0W/affine-mcp-server/issues/600) and [@therajchhetri](https://github.com/therajchhetri) for [#601](https://github.com/DAWNCR0W/affine-mcp-server/pull/601).

### Keep comments out of mindmap labels

In a Mermaid mindmap, `Child %% note` now displays as `Child`. Quote the label to keep a literal `%%`. Unsupported `%%{` directives are rejected before any canvas changes. Thanks to [@hunar2006](https://github.com/hunar2006) for [#604](https://github.com/DAWNCR0W/affine-mcp-server/pull/604).

### Upgrade from 3.21.0

- **npm** — Use Node.js 20.18.1 or later. Run `npm install -g affine-mcp-server@3.22.0`, restart the MCP server and check `affine-mcp --version` and `affine-mcp doctor`.
- **Docker** — Run `docker pull ghcr.io/dawncr0w/affine-mcp-server:3.22.0`. Stop the old container and rename it if you want to reuse its name. [Create a new container](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.22.0/README.md#docker-and-http) with the same environment, port mappings and mounted volumes.
- **Docker checks** — Replace `CONTAINER` with the new container name or ID. Run `docker exec CONTAINER node /app/bin/affine-mcp --version` and expect `3.22.0`. For HTTP deployments, check `/healthz` and `/readyz` from your private network.
- All 146 tool names and the default protocol remain unchanged. The project lockfile now uses MCP SDK 1.32.3.

## Version 3.21.0 (2026-12-21)

### Align images and other blocks

To move an existing page image to the left, call `update_block` with `{"docId":"project-notes","blockId":"image-id","textAlign":"left"}`. This keeps the image, size and block ID intact. To insert a sized image on a page, supply its placement as well as its alignment. See the [image example](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.21.0/docs/tool-reference.md#block-alignment).

- `append_block`, `update_block` and `update_blocks` accept `left`, `center` and `right` for images, paragraphs, headings, quotes, list items and native tables. Align the children of a note individually. Alignment leaves Edgeless coordinates unchanged.
- `read_doc` and `find_blocks` report the stored alignment when available. Omitting `textAlign` preserves an existing value and leaves the default for new blocks to AFFiNE.
- For local file uploads, set `AFFINE_BLOB_UPLOAD_FILE_ROOTS` on the MCP server. The `upload_blob` error now names this setting.

### Read a complete page while the workspace is syncing

If the workspace root has pending Yjs updates, an operator can set `AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT=true` on the MCP server and restart it. This option is off by default. The requested page must still load and pass validation independently.

- A content-only `read_doc` result includes a warning, `workspaceMetadataAvailable: false` and `revision: null`. It omits tags. To get Markdown, use `includeMarkdown: true` on a full-page read.
- The option leaves exports, revision checks and writes unchanged. Wait for synchronization to recover and read again before editing. See [incomplete workspace snapshots](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.21.0/docs/tool-reference.md#incomplete-workspace-snapshots). Thanks to [@ts2580](https://github.com/ts2580) for [#591](https://github.com/DAWNCR0W/affine-mcp-server/pull/591).

### Avoid partial block edits

`update_block` and `update_blocks` check the workspace and page snapshots before saving. On legacy connections they also check the root and page registration needed for the timestamp update. Snapshot errors identify the affected document. If a later timestamp update fails with `workspace_page_updated_date_failed`, the content was already saved. Read the page before deciding what to do next.

### Upgrade from 3.20.0

- **npm** — Use Node.js 20.18.1 or later. Run `npm install -g affine-mcp-server@3.21.0`, restart the MCP server and check `affine-mcp --version` and `affine-mcp doctor`.
- **Docker** — Run `docker pull ghcr.io/dawncr0w/affine-mcp-server:3.21.0`. Stop the old container and rename it if you want to reuse its name. [Create a new container](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.21.0/README.md#docker-and-http) with the same environment, port mappings and mounted volumes.
- **Docker checks** — Replace `CONTAINER` with the new container name or ID. Run `docker exec CONTAINER node /app/bin/affine-mcp --version` and expect `3.21.0`. For HTTP deployments, check `/healthz` and `/readyz` from your private network.
- All 146 tool names and the default protocol remain unchanged. The project lockfile updates `markdown-it` to 14.3.4 and `linkify-it` to 5.0.4.

## Version 3.20.0 (2026-12-15)

### Export a database in pages

- Start `read_database_cells` or `export_database_csv` with `offset: 0`. Both default to 200 rows per page. Reads apply filters and sorting first. CSV exports follow database order and can now cover more than 200 rows across multiple calls.
- Keep the same selection, pass `nextOffset` as the next `offset` and include the first page's `pageRevision`. Stop when `nextOffset` is null. If the document changes, `database_page_changed` tells you to discard the earlier pages and restart without a revision.
- Each CSV page includes a column ID header. Keep one header when joining files. Reduce the page size if a page exceeds 2 MiB. See the [database guide](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.20.0/docs/database-sync.md#read-or-export-in-pages).

### Read and back up large documents

- Scoped reads decode only the requested blocks. Database reads skip unrequested output cells. Editing one native table cell or resizing a column no longer decodes the text of the entire table.
- Markdown exports can traverse deeply nested and very wide documents without exhausting the call stack.
- Backup Markdown now includes visible table cells in display order with supported formatting. Bookmark captions appear as link labels. Tables still carry `markdownLossy: true`. Large tables can use placeholders to fit the Markdown limit. Restore from the native checkpoint to keep the full table.
- Workspace audits count local bookmarks and active database links. A partial scan reports pending link targets in `unscannedTargets` separately from failed reads.

### Search, imports and connections

- Local and hybrid searches handle spacing differences in Han, Japanese kana, Thai, Lao, Khmer and Myanmar text as well as Hangul. Search excerpts and previews keep character clusters intact.
- Incomplete GitHub label lists and Notion relations produce warnings and leave the stored field unchanged during sync. A complete empty list still clears it. GitHub imports accept GraphQL edges, and Notion text keeps spaces between runs.
- The stdio bridge forwards progress and server requests immediately and returns the matching reply even if the event stream stays open. A new workspace connection can retry an inconclusive compatibility check after five seconds.
- Local CLI commands load fewer modules. Large JSON results finish writing before the command exits.

### Upgrade from 3.19.0

- **npm** — Use Node.js 20.18.1 or later. Run `npm install -g affine-mcp-server@3.20.0`, restart the MCP server, then run `affine-mcp --version` and `affine-mcp doctor`.
- **Docker** — Run `docker pull ghcr.io/dawncr0w/affine-mcp-server:3.20.0`. Stop the old container. Rename it if you want to reuse its name. [Create a new container](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.20.0/README.md#docker-and-http) from that image with the same environment, port mappings and mounted volumes. Restarting the old container keeps its original image.
- **Docker checks** — Replace `CONTAINER` with the new container name or ID. Run `docker exec CONTAINER node /app/bin/affine-mcp --version` and expect `3.20.0`. For HTTP deployments, check `/healthz` and `/readyz` from your private network.
- The 146 tool names and default protocol are unchanged. Unpaged reads keep their existing response format. An unpaged CSV export still rejects more than 200 rows to prevent silent truncation.

## Version 3.19.0 (2026-12-14)

### Search with or without an AFFiNE index

- Use `search_workspace` to find text in pages, database cells and Edgeless canvases. The default `auto` mode searches readable documents locally when the index is unavailable. Check `coverage.nextCursor` and warnings for partial results. Choose `indexed` to require the index.
- Search locally with Hangul spacing support or try offline hybrid ranking. Use `semantic_search` to find related passages.
- Connect to the official AFFiNE MCP service with a separate workspace key. If the provider is unavailable, `native_search` can check Markdown in up to 20 supplied documents. For workspace-wide fallback, use `search_workspace` in extended or hybrid mode.

### Editing, recovery and automation

- Preview and apply revision-checked Markdown patches, verify changes, look up operation receipts and revert snapshots. Audit workspaces and validate portable backups before restoring them.
- Sync database rows by external key, import and export CSV, prepare external imports and turn Mermaid diagrams into editable canvas elements.
- Run `affine-mcp setup` to choose a connection and tool profile. The full extended profile offers 143 tools. Hybrid mode adds three official MCP tools. Choose `--profile full` during hybrid setup to include the extended writing tools.
- Writes now check more upstream responses and reject incomplete snapshots. If a write or blob deletion has an uncertain outcome, check the stored state before retrying.

### Upgrade from 3.18.0

- Run `npm install -g affine-mcp-server@3.19.0` or pull `ghcr.io/dawncr0w/affine-mcp-server:3.19.0`. Restart the MCP server and run `affine-mcp doctor`. Node.js 20.18.1 remains the minimum. Docker uses Node.js 24.
- Extended mode and sync protocol 1 remain the defaults. Protocol 2 writes require explicit opt-in on a [supported lifecycle-enabled server](https://github.com/DAWNCR0W/affine-mcp-server/blob/v3.19.0/docs/protocol2.md).
- Saved credentials and headers are tied to the AFFiNE URL. Sign in again if you change servers. OAuth deployments should check the exact issuer URL and signing key availability.
- Use column IDs for ambiguous database names. When reimporting this server's spreadsheet-protected CSV, set `spreadsheetEscaped: true`. Leave it off for third-party files to preserve literal apostrophes.
- Markdown imports keep filenames and bare domains as text. Use an explicit URL or Markdown link to make a domain clickable. Thanks to @agerescue for [#558](https://github.com/DAWNCR0W/affine-mcp-server/pull/558).

## Version 3.18.0 (2026-12-10)

### Database attachments
- Create native attachment columns and add, read, update, or clear attachment cells through the existing database tools. Use `empty` to find empty attachment cells. Malformed stored values return a warning on the affected cell. [#552](https://github.com/DAWNCR0W/affine-mcp-server/pull/552)
- Before saving a file reference in a cell, add an attachment or image block with the same `sourceId` in the database document. Keep that block while the cell uses the file so AFFiNE can recognize the reference during storage cleanup. Read and clear existing cells through the same tools. [#555](https://github.com/DAWNCR0W/affine-mcp-server/pull/555)

### Compatibility
- Download a referenced file with `get_blob` using the cell's `sourceId` as `key` and the database document's ID as `docId`. Tested with AFFiNE 0.27.4 and 0.27.5-beta.4. The beta rejects downloads when the file is referenced only by a database cell.
- Upgrade the npm package or pull `ghcr.io/dawncr0w/affine-mcp-server:3.18.0`, then restart the MCP server.

### Thanks
- Thanks to @MXMLN-sec for contributing database attachment support and the editor tests.

## Version 3.17.3 (2026-12-08)

### Fixed
- Download an existing attachment by passing its `blobUri` and the same `docId` from `read_doc` or `get_edgeless_canvas` to `get_blob`. Full reads include the filename, size, MIME type, caption, and embed state. Compact and outline document reads retain the download reference.
- Keep attachment blob links in Markdown exports and report fidelity loss because Markdown re-import cannot restore the original attachment blocks or their metadata.

### Upgrade
- Upgrade the npm package or pull `ghcr.io/dawncr0w/affine-mcp-server:3.17.3`, then restart the MCP server.

### Thanks
- Thanks to @NazarkinRoman for reporting the attachment issue and contributing the fix and download test in [#550](https://github.com/DAWNCR0W/affine-mcp-server/pull/550).

## Version 3.17.2 (2026-12-07)

### Security
- Use `cross-spawn` 7.1.2 and `ws` 8.23.1 in source, Docker, and npm distributions. See the [cross-spawn advisory](https://github.com/advisories/GHSA-w3gc-668g-rf8f) and [ws advisory](https://github.com/advisories/GHSA-37g9-w4hg-h9qr).
- Reject redirects on login, GraphQL, and multipart requests that carry configured authentication or routing headers.

### Fixed
- Read deeply nested documents and canvas notes safely. Preserve legacy rich text, inline links, and table cells. Remove stale references after deletion, moves, or Markdown replacement.
- Preserve templates, embedded content, and literal variable values. Report a tag-sync failure with the ID of the document already created.
- Validate database columns and cell values before saving. Prevent cycles in folders, groups, and frames, and save workspace blueprints in one update.
- Apply comment offsets, validate collaboration and attachment responses, and keep SSE sessions active through long calls. Forward the negotiated MCP version through the stdio HTTP bridge.

### Compatibility
- The 124 MCP tools and existing tool profiles carry forward. Local integration verified calls to all 124 tools against AFFiNE 0.27.4 and 0.27.5-beta.4.
- Upgrade the npm package or pull `ghcr.io/dawncr0w/affine-mcp-server:3.17.2`, then restart the MCP server.

## Version 3.17.1 (2026-12-07)

### Fixed
- When `move_doc` removes an embedded document link from its source canvas, it also removes that embed's references from native edgeless groups. The other group members stay in place.

### Updated
- Update locked `jose` to 6.2.19 for stricter JWT audience option validation (#540).
- Update development-only `@types/node` to 24.19.4 (#541).

Pull `ghcr.io/dawncr0w/affine-mcp-server:3.17.1` or upgrade the npm package, then restart the MCP server.

## Version 3.17.0 (2026-12-03)

### Highlights
- Reduce the advertised tool list from 124 to 119 with `AFFINE_TOOL_PROFILE=compact`. Consolidate single-item canvas, database-row, and block edits into the existing batch tools.
- Pass `{"view":"summary"}` to `get_capabilities` for the active profile and enabled and supported tool counts. Omit the argument to keep the full response.
- Run against AFFiNE 0.27.4 and 0.27.5-beta.4, including the beta's document-scoped attachment reads, native templates, and workspace properties.

### What Changed
- Request smaller batch edit receipts, compact title search results, metadata-only comments and notifications, or a page of mindmap nodes. Blob reads can omit the binary payload, use a readable source document ID, or save directly to a configured directory on the MCP server host (#502, #503, #513–#516, #535).
- Preserve links and formatting across Markdown import and export, legacy rich-text editing, and document moves. Preserve existing values when editing older databases and keep canvas frame membership and geometry consistent (#506, #510–#512, #518–#524, #530, #534).
- Skip unchanged database and explorer-icon writes, reuse mindmap layout measurements, serialize MCP responses once, and remove redundant encoding from large Base64 uploads (#517, #520, #527, #531, #533).
- Make document revisions consistent across equivalent snapshots. When AFFiNE acknowledges a deletion and the content is still readable, `delete_doc` reports a partial result (#535).
- Serialize competing file downloads and report confirmed progress when a document move needs manual verification.

### Compatibility
- The canonical surface stays at 124 tools. Existing profile defaults and single-item calls carry forward. Choose `compact` after migrating callers to the [batch equivalents](docs/configuration-and-deployment.md#use-a-tool-profile).
- If you disable `docs.edgeless` and rely on it to hide `delete_block`, add `delete_block` to `AFFINE_DISABLED_TOOLS` before upgrading. Disabling `docs.table` now also hides `update_table_cell` and `update_table_column_widths` (#534).
- Refresh an older rejected revision with `get_doc_revision` before retrying the edit. Use a readable document containing the attachment as `get_blob.docId` on servers that require scoped access.
- Node.js 20.18.1 remains the minimum. Realtime protocol 2 supports reads only, and 0.27.5-beta.2 remains unsupported.
- Upgrade the npm package or pull `ghcr.io/dawncr0w/affine-mcp-server:3.17.0`, then restart the MCP server.

### Thanks
- Thanks to @NazarkinRoman for contributing server-host blob downloads.

## Version 3.16.0 (2026-11-30)

### Highlights
- Set a native callout's emoji and background color when creating or editing it, and read the styling back in MCP document results.
- Use realtime reads and writes with the AFFiNE 0.27.5-beta.3 batch gateway while retaining legacy sync with 0.27.4.

### What Changed
- `append_block`, `update_block`, and `update_blocks` accept optional callout styling, and `read_doc` returns the stored icon and color. Callout text can also be updated in place (#497, #498).
- Choose the realtime join contract per server, subscribe to documents over batch joins, and report join or connection failures with clearer diagnostics (#495).
- Update the locked `jose` dependency to 6.2.18 (#496).

### Compatibility
- Realtime synchronization supports AFFiNE 0.27.4 and the beta.3-compatible 0.27.5 batch gateway (verified with 0.27.5-beta.3; beta.2 is unsupported). Earlier release sections below describe their original validation targets.
- Select the join mode from each server's `/info` compatibility version, using batch joins for beta.3 and stable 0.27.5+ with conservative date-form canary detection. Authenticated discovery has a separate 2 second budget (`AFFINE_WS_INFO_TIMEOUT_MS`) and an expiring cache. If a proxy hides `/info`, set `AFFINE_WS_JOIN_MODE=batch` explicitly.
- Batch mode defaults to client version `0.27.5` and sync protocol 1, matching the beta.3 web client. Existing client-version overrides remain supported. Protocol 2 can be selected for reads on lifecycle-activated workspaces; selecting protocol 2 rejects every mutating tool, push, and document deletion before mutation because lifecycle registration is not implemented. No migration is activated automatically.
- See [realtime configuration](docs/configuration-and-deployment.md#websocket-compatibility) for overrides and diagnostics.
- Callout styling fields are optional. Existing tool names and required inputs are unchanged.
- Editing the body of an older callout saves it in a native child paragraph and removes the superseded text stored on the callout itself. Appearance-only edits preserve the stored body.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.16.0`, then restart the MCP server.

### Thanks
- Thanks to @biolimbo for the batch sync fix and compatibility testing, and to @zombie241088 for the detailed callout proposal and AFFiNE verification.

## Version 3.15.0 (2026-11-23)

### Highlights
- Edit native table rows and columns and maintain database columns, select options, and views in place.
- Find blocks, edit rich text, and update database rows in batches. Request compact results and limit document, Markdown, and database reads.
- Recover a saved page missing from workspace metadata and continue editing with the returned revision.

### What Changed
- Add `add_table_rows`, `delete_table_row`, `insert_table_column`, and `delete_table_column`. Keep the table ID, existing cell formatting, and widths. Omit `rows` to insert one blank row. A table can keep just its header, and its final row and column are protected. New tables support up to 1,000 rows, 100 columns, and 5,000 cells per request (#479, #480, #484).
- Add `update_database_column`, `delete_database_column`, and `update_database_view` for column and select-option maintenance and view column visibility and order. Preserve IDs on rename and protect view dependencies during removal (#481, #485).
- Add `find_blocks`, `edit_block_text`, and `update_database_rows`. Search for blocks by text, type, section, or linked page, replace unique literal spans while preserving surrounding formatting, and validate up to 200 row updates before a single content write (#482, #483).
- Add opt-in compact and outline document views, bounded Markdown exports, filtered and sorted database reads, and smaller write receipts (#486, #487).
- Repair a saved page missing from workspace metadata through `update_doc_title`. The tool registers the page and returns a revision that subsequent writes can use (#489, #490).
- Update the locked Playwright test dependency to 1.65.1 (#488).

### Compatibility
- The canonical MCP surface increases from 114 to 124 tools. Existing tool names and required inputs carry forward. Full responses remain the default, and `read_doc` now includes the document-wide `totalBlockCount`.
- Pass `expectedRevision` to reject stale document and table edits through a shared MCP server. Existing configuration and stored data work as-is.
- Node.js 20.18.1 or newer remains required. Release integration targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.15.0`, then restart the MCP server.

### Thanks
- Thanks to @Clauber, @NazarkinRoman, and @nurtaiuly-b for the contributions, proposals, and reports.

## Version 3.14.0 (2026-11-18)

### Highlights
- Continue editing with a document revision from the previous write, or use a lightweight lookup that returns the revision without block content.
- Read selected blocks and update up to 200 existing blocks in one call.

### What Changed
- Add `get_doc_revision` and return reusable revisions from successful content mutations, including no-ops and edits to tables, databases, Markdown, canvas elements, and mindmaps. Successful verified `delete_doc` results return `revision: null`. Partial and failed writes omit the token (#470, #472, #473).
- Add optional `read_doc.blockIds` for up to 200 selected blocks. Results preserve native formatting and references and report missing block IDs (#471, #472).
- Add `update_blocks` with a single optional `expectedRevision` for the batch. The tool validates every entry before saving, sends one content update, and returns results in request order (#471, #472).
- Preserve the revision when the title already matches in the sidebar and page. Confirm the workspace timestamp when repairing a page title and bound automatic registration retries to one acknowledgement budget, 10 seconds by default (#474, #475).

### Compatibility
- The canonical MCP surface increases from 112 to 114 tools. Existing tool names and required inputs remain unchanged. Targeted `read_doc` results omit rendered Markdown.
- Pass a string revision as `expectedRevision` to reject stale content edits through one shared MCP server. Edits in the AFFiNE client or through another server can make the token stale.
- No configuration or data migration is required. Node.js 20.18.1 or newer remains required. Release integration targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.14.0`, then restart the MCP server.

### Thanks
- Thanks to @CloudelMat for requesting document revisions, targeted reads, and batch editing in #470 and #471.

## Version 3.13.1 (2026-11-16)

### Highlights
- Refresh runtime dependencies with Undici security fixes and jose validation fixes.
- Update browser-test and Docker CI tooling without changing the MCP tool API.

### What Changed
- Update Undici from 7.30.1 to 7.30.2 and require `^7.30.2` for new installations. The [upstream release](https://github.com/nodejs/undici/releases/tag/v7.30.2) fixes six vulnerabilities involving redirect/cache isolation, credential stripping, cache replay errors, and integrity metadata parsing (#465).
- Update locked jose from 6.2.15 to 6.2.17. The update exposes invalid caller options in general JWS/JWE operations and rejects negative JWT `maxTokenAge` values (#466).
- Update Playwright from 1.64.1 to 1.65.0 and the pinned Docker login action from 4.7.0 to 4.8.0 (#467, #464).
- Keep ARM64 release image builds on the Ubuntu 24.04 runner (#463).

### Compatibility
- The canonical MCP surface remains at 112 tools. Existing tool names, inputs, and outputs are unchanged.
- The Undici fixes cover upstream APIs and interceptor configurations; this release does not establish that every affected configuration is used by this server.
- No configuration or data migration is required. Node.js 20.18.1 or newer remains required; release integration targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.13.1`, then restart the MCP server.

## Version 3.13.0 (2026-11-12)

### Highlights
- Add database views, insert rows in atomic batches, and compose custom tables with columns and seed rows.
- Build canvas diagrams and nested native mindmaps with fewer calls, with compact readback for large results.
- Preserve nested Markdown lists and render newly created number columns correctly in AFFiNE.

### What Changed
- Add `add_database_view` for table and kanban views on existing databases, preserving column widths when present, title bindings, and select/multi-select grouping. Support zero-column table views and accurate view counts (#446).
- Add `add_database_rows` and extend `compose_database_from_intent` with `intent: "table"`. Stage database columns and seed rows before one content write, and preserve native row creators, rich titles, select options, and linked rows (#454).
- Add atomic `add_surface_elements` and `update_surface_elements`; later connectors can reference earlier items by local keys. Integrate document revision checks and reject malformed layer indexes, missing targets, and invalid or cyclic native group members before saving (#453).
- Add compact canvas reads through `list_surface_elements` and `get_edgeless_canvas`, retaining geometry, links, text, and manually positioned connector label bounds (#453).
- Let `create_mindmap` build a nested `children` outline in one call, up to 500 nodes and depth 64. Creation, node edits, reparenting, layout and style tools support compact responses (#452).
- Cascade native mindmap deletion to its owned node shapes. With `pruneConnectors: true`, remove external connectors bound to any deleted node and clean frame ownership (#451).
- Report configured inline and file-path blob-upload modes through `get_capabilities.blobUpload` (#455).
- Store BlockSuite default property data for new database columns so number cells and empty select/multi-select columns render correctly (#458, #457).
- Preserve native parent/child list hierarchy, supported inline formatting, and checked states across Markdown creation, append, replacement, and export. Validate the same recursive insertion path before creation (#459, #456).
- Add fast and live regressions for stale revisions, atomic rollback, native database readback, group safety, connector cleanup, and Markdown round-trips.
- Reject duplicate custom column names before composition and prevent groups from taking ownership of individual native mindmap nodes. Build nested mindmap topology before the final style/layout pass to avoid repeated intermediate writes.
- Require an ID or explicit position when adding connectors or replacing their endpoints, preventing invalid native connections from being saved.
- Refresh vulnerable runtime dependencies, including body-parser 2.4.0 and Zod 4.6.7. Keep legacy tool schemas on the `zod/v3` compatibility API and require MCP SDK 1.32.2 or newer for input-cost protection.
- Reject tool arguments above 20,000 nested object members and array elements before tool-input schema validation, across stdio and HTTP transports.

### Compatibility
- The canonical MCP surface increases from 108 to 112 tools. Existing tool names and required inputs remain unchanged; new tools and optional fields are additive.
- Tool calls now have a 20,000-element structural input ceiling, including unknown fields. Split larger batches into smaller calls; this is separate from the HTTP request-body byte limit.
- Single and batch canvas writes now reject malformed indexes, missing connector targets, and invalid group membership that older versions could accept. Existing valid elements and indexes are preserved.
- Custom table column names must be unique after trimming and case folding, including the implicit Title column. Group an entire native mindmap instead of its individual node shapes.
- New connectors require `sourceId` or `sourcePosition`, and `targetId` or `targetPosition`. An explicitly replaced endpoint must also remain valid; omitted endpoints, explicit free positions and other partial updates remain supported.
- Optional `expectedRevision` checks apply to the new database and canvas mutations. Coordination requires a shared MCP server; independent servers and native editor writes do not gain cross-client compare-and-swap protection.
- No data migration is required. Older number columns without property data are repaired on their next numeric cell write; custom number formatting is preserved.
- Blob-upload capability flags describe configuration, not directory existence or readability. File-path uploads remain opt-in through `AFFINE_BLOB_UPLOAD_FILE_ROOTS` and retain their runtime safety checks.
- Native mindmap rendering still depends on the AFFiNE client version; see the native mindmap guide for the shapes-and-connectors fallback.
- Markdown import retains its conservative overall `lossy` flag for other documented limitations; ordinary nested list hierarchy no longer produces a flattening warning.
- Node.js 20.18.1 or newer remains required; release integration targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.13.0`, then restart the MCP server.

### Thanks
- Thanks to @Muzhen2000 for database views, @ahautelman for database/canvas batches, mindmap improvements and capability reporting, and @NazarkinRoman for the column-data fix and number-column report.
- Thanks to @someone132s for the detailed nested-list reproduction and to all contributors for their regression coverage and follow-up discussion.

## Version 3.12.0 (2026-11-09)

### Highlights
- Place, resize, and connect images on edgeless canvases, then read their geometry and blob identifiers back through MCP.
- Keep newly created frames in creation-order presentation sequence while preserving native background layering.

### What Changed
- Support image geometry in `append_block`; positioned images attach to the surface and can serve as connector endpoints. Missing dimensions default to 100, while an explicit note placement keeps the image in document flow (#444).
- Move and resize images with `update_edgeless_block`, validate dimensions as integers from 1 to 10000, and preserve editor-updated dimensions across page and canvas moves. Unsupported image backgrounds are reported as ignored (#444).
- Include surface images and their source IDs, captions, bounds, and dimensions in `get_edgeless_canvas`; `read_doc` also returns image source IDs, captions, and bounds. Use the existing `get_blob` tool to retrieve the image bytes (#444).
- Allocate distinct shared layer keys for canvas blocks and surface elements. Give frames separate, increasing presentation keys and keep their layer keys behind their contents. Account for legacy frames whose presentation key is supplied by AFFiNE on load (#447, #448).
- Return each frame's `presentationIndex` from `get_edgeless_canvas` so clients can inspect the presentation sequence (#448).
- Update locked jose from 6.2.13 to 6.2.15 (#445).
- Add image geometry and frame-order regressions, including ten sequential frames against a real AFFiNE instance.

### Compatibility
- The canonical MCP surface remains at 108 tools. Existing tool names and required inputs are unchanged; read responses gain image metadata and frame presentation keys.
- Omitting image geometry preserves page-mode placement. An explicit note parent or note sibling overrides automatic surface attachment even when geometry is supplied.
- Canvas response arrays remain sorted by layer `index`. Sort frame entries by `presentationIndex` to read the presentation sequence.
- No data migration is required. Existing frame keys and document order are not automatically rewritten; the fix prevents collisions in newly created content.
- Node.js 20.18.1 or newer remains required; release integration targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.12.0`, then restart the MCP server.

### Thanks
- Thanks to @modpanyakorn for image support, follow-up fixes, and regression tests, and to @mikerigler for the frame-order report and reproduction steps.

## Version 3.11.0 (2026-11-02)

### Highlights
- Read workspace blob content with the new read-only `get_blob` tool and upload local files through an explicit server-side directory allowlist.
- Read and edit native code-block preview state and language.
- Stop replaying historical Yjs delete sets on routine document and workspace mutations.

### What Changed
- Add bounded, authenticated blob downloads with image/resource output, SHA-256 metadata, redirect credential isolation, response cancellation, and timeouts (#427).
- Add opt-in `upload_blob.filePath` streaming with directory and descriptor checks, exact bounded reads, truncation detection, and cleanup (#433, #434).
- Support optional code `preview` on append, `language` and `preview` on update, and preview readback. Preserve omitted state and explicit `false` (#431, #432).
- Capture local Yjs mutation transactions, including deletion-only updates, instead of retransmitting accumulated historical delete sets. Preserve concurrent updates, bounded metadata retries, and full snapshots for new documents (#416).
- Update locked MCP SDK to 1.32.2, jose to 6.2.13, undici to 7.30.1, markdown-it to 14.3.3, and Playwright to 1.64.1. Update docker/login-action to 4.7.0.
- Add regression coverage for blob limits and cleanup, file-path safety, native preview round trips, and Yjs history/convergence. Make the fast-suite runner work without optional TypeScript CLI IPC sockets.

### Compatibility and Security
- The canonical MCP surface increases from 107 to 108 tools. `get_blob` belongs to `blobs.read`; existing tool names remain unchanged.
- Local-file uploads are disabled by default. Enable only dedicated trusted directories through `AFFINE_BLOB_UPLOAD_FILE_ROOTS`. Every authorized caller can upload readable files from these roots.
- Linux uses descriptor-path validation when procfs is available. Other platforms and unavailable-procfs fallback require trusted writers for roots and their ancestors; they are not a sandbox against hostile local filesystem writers.
- Blob downloads trust the configured AFFiNE server and its storage endpoints. Cross-origin redirects do not receive configured authentication headers.
- Existing Yjs history is preserved, not compacted. The change reduces outgoing mutation payloads; it does not repair or shrink historical server data.
- No migration is required. Node.js 20.18.1 or newer remains required; release integration targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.11.0`, then restart the MCP server.

### Thanks
- Thanks to @pato-gonzalez, @NazarkinRoman, and @orshih6 for the blob and code-preview contributions, and to the issue reporters for detailed reproductions and requests.

## Version 3.10.2 (2026-10-26)

### Highlights
- Read the native Created by and Created time database columns correctly through `read_database_cells`.

### What Changed
- Resolve `created-by` from row `prop:meta:createdBy` and `created-time` from `prop:meta:createdAt`, including rows with absent, empty, null, or stale stored cells (#426).
- Match AFFiNE's metadata-first computed-column behavior after a column is converted to a native type.
- Return the creator user ID and numeric creation timestamp; missing or invalid metadata returns `null` without backfilling rows or substituting the current user.
- Preserve ordinary cell decoding, rich-text titles, and row/column filters. Add regression coverage for renamed columns, invalid metadata, zero timestamps, and read-only behavior.

### Compatibility
- The canonical MCP surface remains at 107 tools. Existing tool names and required inputs remain unchanged.
- Native creation columns can now appear in results even when no stored cell exists. User display names are not resolved; `created-by` returns the native user ID.
- No configuration or data migration is required. Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.10.2`, then restart the MCP server.

### Known Issues
- [#416](https://github.com/DAWNCR0W/affine-mcp-server/issues/416): Accumulated Yjs root delete-set payloads may cause performance or memory pressure. This release does not address that issue.

## Version 3.10.1 (2026-10-22)

### Highlights
- Report document deletion according to verified content absence, rather than acknowledgement alone.
- Recover transient workspace timestamp synchronization failures without replaying saved page content.

### What Changed
- Make `delete_doc` report workspace metadata removal, deletion acknowledgement, and verified content absence separately (#417, #419). An acknowledged request that leaves readable content returns a partial receipt with a warning.
- Retry transient workspace metadata reads and writes up to three times after 500, 1000, and 2000 ms (#418, #420). Reload the root before each attempt and accept a timestamp that is already current.
- Preserve acknowledgement error names and codes so permanent errors stop promptly while recognized transient errors can retry.
- Keep permanent or exhausted timestamp failures as non-retryable partial-write errors. Inspect the saved document and repair metadata instead of repeating the content edit.
- Add regressions for retained content after deletion acknowledgement, unconfirmed content state, verification timeouts, transient metadata errors, lost acknowledgements, concurrent timestamps, and a large content payload.

### Compatibility
- The canonical MCP surface remains at 107 tools. Existing tool names and required inputs remain unchanged.
- `delete_doc` can return `ok: true` with `status: partial`, `deleted: false`, and `contentDeleted: false`. Inspect the receipt and warnings; `contentDeleted: true` requires verified content absence.
- Upstream AFFiNE deletion behavior is unchanged. Some servers retain readable, syncing content after acknowledging deletion. Use `trash_doc` for recoverable cleanup.
- Timestamp retries affect only workspace metadata. Saved page content is never replayed.
- No configuration or data migration is required. Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.10.1`, then restart the MCP server.

### Known Issues
- [#416](https://github.com/DAWNCR0W/affine-mcp-server/issues/416): Accumulated Yjs root delete-set payloads may cause performance or memory pressure. This issue is not fixed or reproduced during this release work. Bounded metadata retries can add root read/write attempts on transient errors.

## Version 3.10.0 (2026-10-19)

### Highlights
- Import and export LaTeX equations as native AFFiNE math with `$...$` inline equations and `$$...$$` equation blocks.

### What Changed
- Support equations in `create_doc_from_markdown`, `append_markdown`, and `replace_doc_with_markdown`, keeping TeX backslashes intact (#412).
- Export native equation blocks and inline equations as Markdown math. Escape literal dollar signs where needed to keep ordinary text from becoming equations on re-import.
- Preserve list-item text after display math, including task items and nested lists. Report safety respacing and standalone inline-to-display conversion as lossy, with context-aware handling for native callouts.
- Preserve literal dollar-sign text across code, link, and linked-page boundaries, including code that falls back to plain text.
- Report display equation blocks inside callouts as lossy when re-import converts them to inline math.
- Report display equation blocks below quotes or lists as lossy when re-import changes their placement or converts them to inline math.
- Add fast parser, export, and round-trip regressions and live integration checks for native equation storage.
- Update locked Express to 5.3.0, Playwright to 1.64.0, and development Node.js types to 24.19.2; update pinned GitHub Actions dependencies.

### Compatibility
- The canonical MCP surface remains at 107 tools. Existing tool names and required inputs remain unchanged.
- Markdown imports now interpret matching `$...$` and `$$...$$` delimiters as math. Common prices such as `$5 and $10` remain text; write `\$` for a literal dollar sign next to math.
- Display math inside lists or quotes becomes inline math. Export reports safety-added spaces and inline-to-display block conversion through `lossy` and warnings.
- No configuration or data migration is required. Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.10.0`, then restart the MCP server.

### Thanks
- Thanks to @Yeh35 for contributing Markdown math support.

## Version 3.9.1 (2026-10-12)

### Highlights
- Keep the original creator visible for new MCP-created database rows after another account edits them in AFFiNE.

### What Changed
- Record the authenticated AFFiNE user and creation time when adding rows through `add_database_row`, `compose_database_from_intent`, `append_block`, and `append_markdown` (#401, #404).
- Preserve existing row attribution during edits and moves. Reject new row creation before writing if the authenticated user cannot be resolved.
- Add live integration and Chrome coverage for cross-account editing, native Created by columns, and attribution after a reload.
- Update locked MCP SDK to 1.32.1 and development Node.js types to 24.19.1.

### Compatibility
- The canonical MCP surface remains at 107 tools. Existing tool names, inputs, and outputs remain unchanged.
- Creator attribution uses the authenticated AFFiNE account. Clients sharing backend credentials share that attribution.
- Existing rows are not backfilled. No configuration or data migration is required.
- Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.9.1`, then restart the MCP server.

### Thanks
- Thanks to @pagliarinimvp for reporting the row attribution issue.

## Version 3.9.0 (2026-10-06)

### Highlights
- Set, change, and clear native AFFiNE Journal dates with `set_doc_journal`.
- Reject invalid checkbox property values instead of silently storing `false`.

### What Changed
- Add `set_doc_journal` for existing, non-trashed documents. A calendar-valid `YYYY-MM-DD` date assigns or moves the document in AFFiNE's Journals view; `null` clears only the native Journal assignment.
- Preserve custom properties, including properties named "Journal", creator metadata, and unrelated document records. Repeating the current date or clearing an absent assignment returns `updated: false` without writing.
- Reject conflicting document IDs and deleted property records. Confirm uncertain write acknowledgements through fresh readback; unconfirmed writes return `doc_journal_write_failed` with recovery guidance.
- Make `set_doc_property` reject unrecognized checkbox values. Booleans, numeric `1`/`0`, and case-insensitive, whitespace-trimmed strings `true`/`false`, `1`/`0`, and `yes`/`no` remain supported.
- Add regression, live integration, and native UI coverage for the Journal lifecycle and write recovery.
- Update locked MCP SDK to 1.31.0, Socket.IO client to 4.8.4, Undici to 7.30.0, Yjs to 13.6.33, and development Node.js types to 24.19.0.
- Update the transitive `proxy-addr` dependency from 2.0.7 to 2.0.8 to address [GHSA-jqcg-44mw-7w3h](https://github.com/jshttp/proxy-addr/security/advisories/GHSA-jqcg-44mw-7w3h).

### Compatibility
- One tool was added, bringing the canonical MCP surface to 107 tools. Existing tool names and required inputs remain unchanged.
- Invalid checkbox inputs now return an error; replace unsupported values such as `"on"` with a supported boolean representation.
- Native Journal assignments are separate from custom date properties. No configuration or data migration is required.
- Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.9.0`, then restart the MCP server.

### Thanks
- Thanks to @ConnorMoss02 for contributing the checkbox validation fix.

## Version 3.8.5 (2026-10-01)

### Highlights
- Reject missing documents before reporting a successful rename or accessing their properties.

### What Changed
- Make `update_doc_title` check workspace metadata before writing, matching the existing document tools (#384, #385).
- Make `list_doc_properties` and `clear_doc_property` check document membership, matching `set_doc_property` (#386, #387).
- Add regression tests for all three missing-document requests and retain both fixes after integration.
- Pin GitHub Actions dependencies to immutable commits.
- Update locked `fast-uri` to 3.1.8 and `ip-address` to 10.7.2 to resolve moderate dependency advisories.

### Compatibility
- Requests for documents absent from the workspace now return an error instead of `updated: true`, unset properties, or `cleared: false`. Existing documents keep their current behavior.
- The canonical MCP surface remains at 106 tools. No configuration or data migration is required.
- Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.8.5`, then restart the MCP server.

### Thanks
- Thanks to @ConnorMoss02 for reporting both issues and contributing the focused fixes.

## Version 3.8.4 (2026-09-29)

### Highlights
- Show the authenticated creator for new MCP-created pages in AFFiNE.
- Keep custom properties and comments visible and editable in the native AFFiNE UI.
- Prevent empty Markdown notes after rejected content and report missing page metadata explicitly.

### What Changed
- Record creators for pages, workspace welcome pages, and template instances without overwriting existing attribution. Reconcile incomplete creator writes before returning success.
- Store custom-property definitions and values in AFFiNE's workspace-scoped documents; preserve the creator stored alongside property values.
- Convert strings and legacy `{ text: string }` comments into native BlockSuite snapshots. Preserve rich snapshot content and reject malformed snapshots, including non-page roots, before mutation.
- Save a Markdown note and its children in one page update, so invalid child content cannot leave an empty note behind.
- Return non-retryable `workspace_page_updated_date_failed` when page content was saved but the workspace page metadata entry is missing.
- Add native UI coverage for all four property types and comment creation, editing, and deletion, plus integration coverage for supporting tools and partial-write regressions.

### Compatibility
- The canonical MCP surface remains at 106 tools. No configuration migration is required.
- Existing pages are not backfilled with creator attribution. Existing creator values are preserved.
- Older custom-property data is recoverable through `list_doc_properties` with `includeLegacy: true`, in a separate `legacy` result. Nothing is automatically imported or overwritten. Recreate affected definitions with `create_custom_property`, then use the new property IDs with `set_doc_property` to restore recovered values.
- Legacy comments already stored without a native snapshot are not rewritten automatically. Update their content through `update_comment` to make them renderable.
- After a partial-write error, inspect the existing document and repair its metadata instead of replaying the content edit.
- Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.8.4`, then restart the MCP server.

## Version 3.8.3 (2026-09-28)

### Highlights
- Keep AFFiNE's Updated lists and sorting current after MCP page creation and editing.
- Write native page-reference chips without accepting malformed visible-label deltas.
- Read and write named, colored sidebar icons in AFFiNE's native format.

### What Changed
- Initialize workspace page modification dates on creation and advance them after acknowledged page-content writes. Internal workspace subdocuments retain their existing write behavior.
- Validate LinkedPage deltas across blocks, table cells, and database cells. Generated links use AFFiNE's ASCII-space marker, and legacy zero-width markers normalize when written.
- Preserve reference-only Markdown content, references at text boundaries, and consecutive references during import and export.
- Accept AFFiNE's `affine-icon` shape and optional CSS color for document and folder icons while keeping legacy `icon` inputs readable.
- Include occupied, established, and initializing HTTP session counts in capacity errors, with documented session limits and recovery guidance.
- Update development dependencies `tsx` to 4.23.15 and Node.js type definitions to 24.13.6.

### Compatibility
- The canonical MCP surface remains at 106 tools. Existing tool names and required inputs remain available.
- Malformed LinkedPage deltas with visible labels or missing page IDs now fail before saving. Existing stored documents remain readable; no bulk data migration is performed.
- A saved page whose modification timestamp cannot be confirmed reports non-retryable `workspace_page_updated_date_failed`. Inspect the existing document and repair metadata instead of repeating the content edit.
- Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.8.3`, then restart the MCP server. No configuration migration is required.

## Version 3.8.2 (2026-09-22)

### Highlights
- Restore AFFiNE version history for documents created or modified by `affine-mcp-server`.

### What Changed
- Keep newly created page documents limited to AFFiNE's canonical `blocks` shared type so version-history restore can apply older versions.
- Read legacy page metadata without recreating the non-canonical top-level map.
- Use workspace title and tags as the canonical source for collection rules, preventing stale legacy metadata from overriding title matches or resurrecting removed tags.

### Compatibility
- Existing tools and required inputs and output contracts remain unchanged; the canonical MCP surface remains at 106 tools.
- Existing documents remain readable, and no configuration migration is required.
- Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.8.2`, then restart the MCP server.

## Version 3.8.1 (2026-09-21)

### Highlights
- Fix memory growth in long-running HTTP servers when clients repeatedly create MCP sessions (issue #357; PR #358).
- Create Markdown documents directly in organize folders while preserving their native block structure.

### What Changed
- Reuse tool output schemas across sessions so Zod metadata no longer retains a new validation graph on every connection. Existing session limits, idle expiry, and output validation remain unchanged.
- Accept case-insensitive JSON and GraphQL response media types.
- Support folder placement in `create_doc_from_markdown` and warn when structured Markdown is passed to the plain-text `create_doc.content` field, including table-only Markdown.
- Keep Markdown warning detection bounded for malformed or escaped link syntax.
- Update `markdown-it` to 14.3.2 and development Node.js type definitions to 24.13.4.
- Add HTTP memory regression coverage for explicit session termination and idle expiry, alongside the existing live integration and browser checks.

### Compatibility
- The canonical MCP surface remains at 106 tools. No existing required inputs or output contracts changed.
- Node.js 20.18.1 or newer remains required; release validation targets AFFiNE 0.27.4.
- Upgrade the npm package or use `ghcr.io/dawncr0w/affine-mcp-server:3.8.1`, then restart the MCP server. No configuration migration is required.

## Version 3.8.0 (2026-09-14)

### Highlights
- Added per-workspace write coordination in one server process, with a FIFO queue of up to 100 waiting calls and a 60-second start deadline.
- Added optional document revisions for stale-edit checks and native table column sizing, raising the canonical MCP tool surface from 105 to 106 tools.
- Expanded CLI onboarding with workspace discovery and selection, generated snippets, actionable recovery, and `doctor` diagnostics.

### What Changed
- `read_doc` returns a content `revision`; document content mutations can pass `expectedRevision` to reject stale edits before mutation. The check is process-local and is not distributed compare-and-swap.
- Added reversible, content-preserving `update_table_column_widths` support with `read_doc.tableColumnWidths` readback.
- Login now honors plain-HTTP opt-in, uses complete AFFiNE Cloud hostname matching, preserves header-only authentication and saved non-authentication headers during relogin, and optionally saves email/password credentials for renewal.
- Structured error envelopes, `search_docs` pagination state, and supported-versus-effective capability reporting make recovery and tool exposure explicit.
- Workspace selection accepts equivalent normalized deployment URLs, and HTTP authentication, permission, rate-limit, and server failures keep their recovery codes even when the upstream returns HTML or plain text.
- Updated locked `jose` to 6.2.12, `undici` to 7.29.1, and Playwright to 1.63.0; raised the minimum `zod` version to 3.25.76.

### Compatibility
- Existing tools and required inputs remain available; the canonical MCP surface is now 106 tools.
- Node.js 20.18.1 or newer remains required, and release behavior targets AFFiNE 0.27.4.
- All coordinated writers for a workspace must share one HTTP server process. Separate processes or replicas do not share the queue, and revisions do not provide distributed CAS.
- `login --save-credentials` is opt-in and stores the password unencrypted in the owner-only mode-600 config file. Generated snippets with `--env` may contain secrets.
- Remote plain HTTP still requires explicit opt-in.

## Version 3.7.0 (2026-09-10)

### Highlights
- Added an opt-in `affine-mcp-http-proxy` command for local stdio clients that share an existing HTTP server.
- Improved session recovery and managed authentication renewal for long-running clients.

### What Changed
- The bridge forwards one stdio session to a loopback `/mcp` listener, uses the host's `AFFINE_MCP_HTTP_TOKEN`, and deletes its HTTP session on EOF.
- Explicitly expired MCP sessions can be recreated before a rejected request is replayed. Network failures, timeouts, ordinary HTTP 404 responses, and failed reinitialization never trigger automatic write replay.
- Concurrent email/password logins share one attempt. Failed logins can retry after five seconds, and managed cookies renew before expiry, with a twelve-hour fallback when no expiry is supplied.
- Native stdio processes close on EOF. Proxy shutdown and response reads are bounded, and malformed input receives a JSON-RPC error without preventing later requests.
- Failed initialized notifications clear the restored session ID before another request can use it. Already expired login cookies retain their deadlines, while unrelated cleared cookies do not force premature renewal.
- Updated the locked Hono dependency to 4.13.7 to address reported security advisories.
- Added packed-proxy and real-listener coverage alongside authentication and session recovery regressions.

### Compatibility
- The canonical MCP surface remains at 105 tools. No tool names or existing required inputs changed.
- The bridge is opt-in and requires a loopback HTTP listener and an inherited `AFFINE_MCP_HTTP_TOKEN`. See the private stdio bridge section in the deployment guide.
- Default loopback HTTP assumes a trusted host or container. Use isolation or authenticated TLS when untrusted local processes can replace the listener; loopback alone does not authenticate the server.
- Explicit cookies and bearer tokens remain caller-managed. Automatic renewal applies only to sessions established with email/password.
- Node.js 20.18.1 or newer remains required. Release validation targets AFFiNE 0.27.4.

## Version 3.6.0 (2026-09-08)

### Highlights
- Added eight native mindmap tools to create and edit hierarchies, move subtrees, choose right/left/balance layouts, switch all four native styles, and lock or unlock maps.
- Hardened authentication recovery, document creation, pagination, and collection updates against transient failures and invalid input.

### What Changed
- Native mindmaps preserve node IDs and descendants during moves, reject invalid topology and locked edits, and expose read-only discovery through `get_mindmap`.
- OAuth discovery retries after transient failures and applies a bounded request deadline. CLI diagnostics and the server now resolve bearer and cookie credentials consistently, including credentials supplied through additional headers.
- Document creation reuses stable IDs and reports partial or uncertain persistence with recovery guidance. Deleted document entries no longer prevent pagination from progressing.
- Collection rules are validated before mutation; shared collection updates preserve unrelated metadata.
- Full-note Markdown replacement is classified as destructive. Incremental editing remains available in restricted profiles.
- Expanded regression and live comprehensive coverage, including all eight native mindmap operations and E2E credential acquisition failures.

### Compatibility
- Eight tools were added, bringing the canonical MCP surface from 97 to 105 tools. No tool names or existing required inputs were removed.
- `replace_doc_with_markdown` is excluded from `core`, `authoring`, and destructive-disabled deployments. Use `full` with destructive tools enabled when full-note replacement is intended.
- Native mindmaps support shape nodes, up to 500 nodes and depth 64. Node deletion, cross-map transfer, and `up`/`down` layouts are not exposed. Perform hierarchy mutations sequentially and read them back; concurrent writers have no compare-and-swap guarantee.
- Mindmap locking is an editor lock, not an access-control boundary. The optional pinned 3.2.1 compatibility overlay is separate from this package release.
- Node.js 20.18.1 or newer remains required. Local release validation targets AFFiNE 0.27.4.

## Version 3.5.1 (2026-09-07)

### Highlights
- `append_block` now warns when a table is created without cell content and explains how to fill it with `tableData`, `tableCellDeltas`, or `update_table_cell`.
- Intentional empty-table creation continues to succeed, and tables supplied with cell content do not receive this warning.

### What Changed
- Updated locked `fast-uri` to 3.1.7 and `qs` to 6.16.0 to address reported security advisories.
- Returned the empty-table warning to callers and added integration coverage for creating an empty table and filling a cell afterwards.
- Updated locked `markdown-it` to 14.3.1, `@types/markdown-it` to 14.2.0, and `tsx` to 4.23.13.

### Compatibility
- The canonical MCP surface remains at 97 tools; existing required inputs and successful empty-table creation remain compatible.
- Node.js 20.18.1 or newer remains required.

### Validation Evidence
- Node.js 26.5.1: `npm run ci` passed (28 fast tests, 97-tool metadata, documentation, and package checks).
- `npm audit --audit-level=low` reported zero vulnerabilities.
- `AFFINE_REVISION=0.27.4 PLAYWRIGHT_BROWSER_CHANNEL=chrome npm run test:e2e` passed (24 integration tests and 17 Chrome browser tests).
- Linux/amd64 Docker build and runtime smoke passed: version 3.5.1, non-root UID 100, and healthy protected HTTP mode.

## Version 3.5.0 (2026-08-31)

### Highlights
- AFFiNE tables can now be created with cell content through `append_block` and edited one cell at a time through the new `update_table_cell` tool.
- Direct rich-text cell updates preserve inline attributes, header bold formatting, literal pipes, and dotted code text without rebuilding the table through Markdown.
- `read_doc` now exposes complete table text and delta matrices for lossless read-modify-write flows.

### What Changed
- Declared `tableData` and `tableCellDeltas` on the public `append_block` schema and added dimension checks for both matrices.
- Added zero-based row and column addressing for cell updates, including bounds, block-flavour, no-op, and missing-block safeguards.
- Preserved arbitrary rich-text delta attributes and enforced AFFiNE header-row bold formatting during direct cell writes.
- Added exact table matrices to `read_doc` block rows and kept Markdown export compatible with links, inline code, and escaped pipes.
- Added CRDT, contract, profile, Markdown, and Chromium coverage for table creation and cell editing.
- Refreshed `jose` from 6.2.9 to 6.2.10 and strengthened the container startup smoke gate.

### Compatibility
- One tool was added, bringing the canonical MCP surface from 96 to 97 tools; no tools or existing required inputs were removed.
- Existing plain-string table content remains supported, and rich-text delta arrays are additive.
- Node.js 20.18.1 or newer remains required.
- Release behavior is validated against AFFiNE 0.27.4.

### Validation Evidence
- Node.js 26.5.1: clean `npm ci && npm run ci` (28 fast tests; 97-tool metadata, documentation, and package checks)
- `npm audit --audit-level=low` with zero vulnerabilities
- `AFFINE_REVISION=0.27.4 npm run test:comprehensive` (16 focused integrations; 112/112 comprehensive checks)
- `AFFINE_REVISION=0.27.4 npm run test:e2e` (24 integration tests; 17 Playwright tests)
- Packed-tarball install, CLI, and 97-tool discovery smoke
- `npm publish --dry-run --access public --ignore-scripts`
- Linux/amd64 Docker build, version check, non-root UID check, protected health endpoint, and authenticated startup smoke

## Version 3.4.1 (2026-08-27)

### Highlights
- Strict divider validation now evaluates the same canonical rich-text content that block creation would use, preventing non-empty internal delta content from being silently discarded.
- The published container now starts correctly with the documented argument-free `docker run` command and required bearer token, and is covered by a real healthcheck smoke test.

### What Changed
- Removed the redundant internal delta input alongside `AppendBlockInput.text`.
- Markdown operations now pass formatting-preserving deltas through the canonical text input whenever deltas are available.
- Existing rich-text import and divider validation paths cover the unified contract without adding a second public input.
- Reset the Node base image command so the MCP HTTP server starts by default, while preserving explicit CLI commands such as `--version`.
- Extended Docker PR validation from build, version, and UID checks to an authenticated, healthy default-start container check.

### Compatibility
- The canonical MCP surface remains at 96 tools; no public input or output contract changed.
- Plain-string and formatting-preserving delta inputs remain supported through `append_block.text` and `update_block.text`.
- Node.js 20.18.1 or newer remains required.
- Release behavior is validated against AFFiNE 0.27.4.

### Validation Evidence
- Node.js 20.20.2, 22.23.2, 24.20.0, and 26.7.0: clean `npm ci && npm run ci`
- `npm audit --audit-level=low` with zero vulnerabilities
- `AFFINE_REVISION=0.27.4 npm run test:comprehensive` (16 focused integrations; 111/111 comprehensive checks)
- `AFFINE_REVISION=0.27.4 npm run test:e2e` (24 integration tests; 17 Playwright tests)
- Isolated database UI row integration coverage
- Packed-tarball install, CLI, and 96-tool discovery smoke on Node.js 20 and 26
- `npm publish --dry-run --access public --ignore-scripts`
- Linux/amd64 Docker build, version check, non-root UID check, and healthcheck smoke

## Version 3.4.0 (2026-08-27)

### Highlights
- Block creation and editing now preserve arbitrary AFFiNE inline text attributes, including colors and highlights, through a lossless delta input and output path.
- Upstream HTTP response handling now enforces a 16 MiB body limit and keeps request deadlines active until each body is fully consumed.
- Empty workspace and profile updates fail before mutation, while ignored-only surface updates avoid unnecessary CRDT pushes.
- CI now validates every supported even-numbered Node.js release from 20 through 26.

### What Changed
- Formatting-preserving block text
  - `append_block.text` and `update_block.text` accept either a plain string or a delta array with arbitrary inline attributes.
  - `read_doc` and block-editing receipts return canonical `deltas` alongside flattened `text`.
  - Empty delta content is normalized consistently when validating divider blocks.
  - String inputs and existing response fields remain compatible.
- HTTP response safety
  - GraphQL, authentication, readiness, CLI, blob-upload, and workspace-creation paths share one bounded response reader.
  - Slow or oversized response bodies fail predictably instead of bypassing the request deadline or consuming unbounded memory.
  - Diagnostic response bodies are cancelled when their content is not needed.
- Mutation handling
  - `update_workspace` and `update_profile` require at least one meaningful field.
  - Surface and edgeless updates that contain only ignored elements do not send unchanged Yjs state.
  - AFFiNE document and workspace identifiers use the shared cryptographically secure generator.
- Runtime validation
  - CI covers Node.js 20, 22, 24, and 26.
  - Node.js type definitions are aligned with the minimum supported runtime.

### Compatibility
- The canonical MCP surface remains at 96 tools; no tools or existing required inputs were removed.
- Plain-string block text remains supported, and delta arrays are an additive input and output path.
- Node.js 20.18.1 or newer remains required.
- Release behavior is validated against AFFiNE 0.27.4.

### Validation Evidence
- Node.js 20.20.2, 22.23.2, 24.20.0, and 26.7.0: clean `npm ci && npm run ci`
- `npm audit --audit-level=low` with zero vulnerabilities
- `AFFINE_REVISION=0.27.4 npm run test:comprehensive` (16 focused integrations; 111/111 comprehensive checks)
- `AFFINE_REVISION=0.27.4 npm run test:e2e` (24 integration tests; 17 Playwright tests)
- Isolated database UI row integration coverage
- Packed-tarball install, CLI, and 96-tool discovery smoke on Node.js 20 and 26
- `npm publish --dry-run --access public --ignore-scripts`
- Linux/amd64 Docker build, version check, non-root UID check, and healthcheck smoke

## Version 3.3.0 (2026-08-24)

### Highlights
- Added recoverable document trash and restore operations that preserve content and verify the resulting AFFiNE workspace metadata.
- Added block-level update and move operations that retain block IDs while editing, converting, reordering, or reparenting supported text blocks.
- Added database title-column support and strengthened rich-text cell handling across AFFiNE's stored database view representations.
- Improved HTTP session errors, Markdown output fidelity, and import-loss reporting.

### What Changed
- Document lifecycle
  - Added idempotent `trash_doc` and `restore_doc` tools with retry classification and read-back verification.
  - Keeps permanent `delete_doc` separate for callers that explicitly require irreversible deletion.
- Block editing
  - Added `update_block` for partial text, todo-state, list-style, and compatible text-block type updates.
  - Added `move_block` for same-parent reordering and cross-parent moves with root and cycle protection.
  - `read_doc` now includes hierarchy-derived `parentId` values, and `delete_block` returns reconstructable deleted-block snapshots.
- Database compatibility
  - Added `title` to the supported database column types and rejects attempts to create a second title column.
  - Synchronizes column mutations across Y.Map, Y.Array, and legacy stored view representations.
  - Preserves valid rich-text Yjs deltas in cell reads and updates and rejects malformed delta payloads before mutation.
- Runtime and Markdown behavior
  - Unknown HTTP session IDs return an explicit `404 Session not found` response.
  - Markdown output preserves ordinary punctuation, ampersands, and unknown entity-like text without unnecessary escaping.
  - Fidelity analysis reports known Markdown import losses separately from export behavior.
- Dependencies
  - Refreshed the locked `jose` release from 6.2.8 to 6.2.9.

### Compatibility
- Four tools were added, bringing the canonical MCP surface from 92 to 96 tools; no tools were removed.
- No existing required inputs were changed, and existing text and structured result paths remain available.
- Node.js 20.18.1 or newer remains required.
- Release behavior is validated against AFFiNE 0.27.4.

### Validation Evidence
- Node.js 20.18.1 and 24: clean `npm run ci`
- `npm audit --audit-level=low`
- `AFFINE_REVISION=0.27.4 npm run test:comprehensive`
- `AFFINE_REVISION=0.27.4 npm run test:e2e`
- Packed-tarball install, CLI, and 96-tool discovery smoke
- `npm publish --dry-run --access public --ignore-scripts`
- Linux/amd64 Docker build, version check, non-root UID check, and healthcheck smoke

## Version 3.2.2 (2026-08-18)

### Highlights
- Tool discovery now works with clients that accept JSON Schema 2020-12 but reject schemas declaring the draft-07 dialect.
- Container health checks now use IPv4 loopback, avoiding false unhealthy states when `localhost` resolves to IPv6.
- Runtime, development, browser-test, and container-publish dependencies were refreshed.

### What Changed
- MCP schema compatibility
  - Removes the SDK-injected draft-07 `$schema` marker from advertised input and output schemas.
  - Preserves the existing tool names, parameters, output structures, and 92-tool canonical surface.
  - Fails closed at startup if an incompatible MCP SDK change prevents schema normalization.
- Container reliability
  - Probes `127.0.0.1` in the Docker `HEALTHCHECK`, matching the server's IPv4 listener.
- Dependencies
  - Raised `undici` from `^6.28.0` to `^7.29.0`.
  - Refreshed locked `jose`, `yjs`, Node.js types, `tsx`, and Playwright releases.
  - Updated the Docker login action from `4.5.2` to `4.6.0`.

### Compatibility
- No tools were added or removed, and no existing input or output contract changed.
- Node.js 20.18.1 or newer is required.
- Docker deployments keep the same HTTP port and health endpoint.

### Validation Evidence
- Node.js 20.18.1 and 24.19.0: clean `npm ci && npm run ci` (27/27 fast tests on each runtime)
- `npm audit --audit-level=low` (zero vulnerabilities)
- Node.js 20.18.1: `npm run test:e2e` (21/21 integration tests; 14/14 Playwright tests)
- Packed-tarball install, CLI, and 92-tool discovery smoke
- `npm publish --dry-run --access public --ignore-scripts`
- Linux/amd64 Docker build, version check, non-root UID check, and IPv4 healthcheck smoke

## Version 3.2.1 (2026-08-06)

### Highlights
- Scripted session-cookie login now reads secrets from stdin instead of exposing them in shell history or process listings.
- Explicit workspace selections are verified against the authenticated account before the CLI saves them.
- Ordinary workspace members can paginate documents even when AFFiNE denies access to the primary GraphQL document connection.

### Security Migration
- `affine-mcp login --cookie <value>` is no longer accepted. Automation must pass the cookie through `--cookie-stdin` instead.
- Existing saved cookie configurations and interactive login remain compatible; only command-line cookie ingestion changed.
- Piped cookie input requires `--force` when it replaces existing credentials, preventing an overwrite prompt from consuming the secret.

### What Changed
- CLI authentication
  - Added `--cookie-stdin` for hidden or piped session-cookie input.
  - Rejects legacy `--cookie` and `--cookie=<value>` arguments without echoing their values.
  - Validates `--workspace-id` for cookie, compatible-token, and email/password login paths.
- Document discovery
  - Falls back to bounded workspace metadata pagination when ordinary members cannot query the primary document connection.
  - Preserves workspace-scoped cursors, pagination bounds, and acknowledged-deletion filtering in fallback results.
- Regression coverage
  - Covers legacy-cookie redaction, non-TTY stdin isolation, overwrite protection, inaccessible workspace rejection, and deletion-aware fallback pagination.

### Compatibility
- The canonical MCP tool surface remains at 92 tools with no input or output contract removals.
- Scripts that passed a cookie in `--cookie` must migrate to `--cookie-stdin`.
- Existing saved credentials, interactive login, and Node.js 20-or-newer support remain unchanged.

### Validation Evidence
- Node.js 20 and 24: clean `npm ci && npm run ci`
- `npm audit --audit-level=low` (zero vulnerabilities)
- `AFFINE_REVISION=0.27.3 npm run test:comprehensive` (15/15 focused tests; 107/107 regression checks)
- `AFFINE_REVISION=0.27.3 npm run test:e2e` (21/21 integration tests; 14/14 Playwright tests)
- Packed-tarball smoke on Node.js 20 and 24
- `npm publish --dry-run --access public --ignore-scripts`
- Linux/amd64 Docker build and non-root runtime smoke

## Version 3.2.0 (2026-08-04)

### Highlights
- All 92 canonical tools now declare MCP output schemas, allowing ChatGPT and other clients to validate structured results and plan safer follow-up calls.
- Runtime dependency minimums and transitive locks were refreshed to clear the current security advisories.
- Release validation now exercises document publish and revoke deterministically against AFFiNE 0.27.3 without waiting for the upstream new-account sharing delay.

### What Changed
- Structured MCP results
  - Added object-shaped `outputSchema` metadata to every canonical tool.
  - Aligned document, frame, list, and fallible receipt schemas with actual runtime results.
  - Added metadata, round-trip, and success/failure contract coverage.
- Dependencies and security
  - Raised `@modelcontextprotocol/sdk` to `^1.30.0` and `undici` to `^6.28.0`.
  - Refreshed locked `@hono/node-server`, `fast-uri`, `hono`, `ip-address`, and `socket.io-parser` versions.
  - `npm audit --audit-level=low` reports zero vulnerabilities.
- Release validation
  - Configures only the isolated comprehensive-test AFFiNE instance with a zero new-account share delay.
  - Adds 30-second bounds to the isolated sign-in and GraphQL configuration requests.

### Compatibility
- No tools were removed and no existing input is required to change.
- Node.js 20 or newer remains required.
- Text content remains available alongside the structured result contracts.

### Validation Evidence
- Node.js 20 and 24: `npm ci && npm run ci`
- `npm audit --audit-level=low`
- `AFFINE_REVISION=0.27.3 npm run test:comprehensive` (15/15 focused tests; 107/107 regression checks)
- `AFFINE_REVISION=0.27.3 npm run test:e2e` (21/21 integration tests; 14/14 Playwright tests)
- Packed-tarball smoke on Node.js 20 and 24
- `npm publish --dry-run --access public --ignore-scripts`

## Version 3.1.0 (2026-07-27)

### Highlights
- Workspace discovery now returns best-effort profile names, avatar references, direct URLs, and explicit profile status without changing the existing top-level result shape.
- Self-hosted email/password authentication is more reliable on AFFiNE 0.27.3 because environment credentials override stale saved authentication and every HTTP path sends the required client-version header.
- Document deletion now recognizes AFFiNE 0.27.3 success acknowledgements and hides only confirmed deletions while upstream indexes converge.

### What Changed
- Workspace discovery
  - `list_workspaces` and `get_workspace` enrich GraphQL results with profile metadata when available.
  - `list_workspaces` accepts `includeProfile: false` for a faster GraphQL-only response.
  - Profile lookup failures are isolated per workspace instead of failing the entire result.
- Authentication and compatibility
  - Added `AFFINE_CLIENT_VERSION` with a default of `0.26.0` and send `x-affine-version` on sign-in, GraphQL, REST, CLI, and readiness requests.
  - `AFFINE_WS_CLIENT_VERSION` now falls back to `AFFINE_CLIENT_VERSION`, while explicit case-insensitive header overrides replace the default without duplicate values.
  - Environment authentication is resolved as one credential group, preventing saved tokens, cookies, or authentication headers from masking client-provided email/password credentials.
  - MCP Inspector setup guidance now explains how to load a named Claude Desktop server configuration.
- Document lifecycle
  - `delete_doc` accepts top-level and nested success acknowledgements returned by current AFFiNE servers.
  - Successfully acknowledged deletions are filtered from stale document listings without hiding unrelated orphan documents.
  - Acknowledged deletion tombstones expire after ten minutes and retain at most 10,000 entries.
- Workspace URLs
  - Newly created workspaces use the same canonical AFFiNE origin resolver as workspace discovery, including deployments with custom GraphQL paths.
- Dependencies and security
  - Updated `jose` from 6.2.3 to 6.2.4.
  - Refreshed locked HTTP and URI parser dependencies and cleared the current high-severity `fast-uri` audit finding.

### Compatibility
- No tools were removed and no existing input is required to change.
- Node.js 20 or newer remains required.
- Operators can override `AFFINE_CLIENT_VERSION` when an AFFiNE deployment requires a newer minimum client version.

### Validation Evidence
- `npm run ci`
- `npm audit --audit-level=high`
- `npm run test:comprehensive`
- `AFFINE_REVISION=0.27.3 npm run test:e2e`
- package smoke test and `npm publish --dry-run --access public --ignore-scripts`

## Version 3.0.1 (2026-07-21)

### Highlights
- Markdown import and export now preserve AFFiNE inline LinkedPage references, allowing linked-page relationships to round-trip safely through Markdown.

### What Changed
- Valid `[label](LinkedPage:<docId>)` links import as native inline references instead of broken URL links.
- Exported native references serialize back to the same `LinkedPage:` Markdown scheme.
- Standalone LinkedPage links remain paragraphs rather than being converted into invalid bookmark blocks.
- Added fast regression coverage for parsing, rendering, compatibility, and round-trip behavior.

### Validation Evidence
- `npm run ci`
- `npm run test:e2e`
- `npm run pack:check`

## Version 3.0.0 (2026-07-20)

### Highlights
- Updated the server for AFFiNE 0.27+ authentication and removed the obsolete personal-access-token tool family.
- Raised the minimum runtime to Node.js 20 and expanded CI coverage across the supported runtime range.
- Made tool failures, structured receipts, notification pagination, document moves, and destructive mutations fail closed with stable machine-readable contracts.
- Hardened Markdown import/export, external URL handling, blob uploads, HTTP exposure, OAuth service-account policy, and destructive live tests.
- Unified runtime, CLI, Docker, and HTTP configuration under one strict `environment > saved config > defaults` resolver.

### Breaking Changes and Migration
- The public surface is now 92 tools. `list_access_tokens`, `generate_access_token`, and `revoke_access_token` were removed because AFFiNE 0.27 removed the legacy GraphQL API behind them.
- For current self-hosted AFFiNE, configure `AFFINE_EMAIL` with `AFFINE_PASSWORD` or use `AFFINE_COOKIE`. For AFFiNE Cloud, use a Cookie request header from a signed-in browser session.
- `AFFINE_API_TOKEN` remains supported only when the target deployment accepts a compatible GraphQL bearer token.
- `affine-mcp login` now saves the authenticated session cookie and accepts an existing session through `--cookie`.
- Node.js 20 or newer is required.
- Permanent document, workspace, and blob cleanup operations require exact identifier confirmation, and several mutation and notification responses now use stricter structured contracts.

### What Changed
- Authentication and OAuth
  - Email/password authentication is process-scoped and single-flight across concurrent MCP sessions.
  - OAuth mode accepts email/password, session-cookie, or compatible bearer-token backend service credentials while keeping MCP caller identity separate.
  - OAuth deployments default to `read_only`; write-capable profiles require `AFFINE_OAUTH_ALLOW_SERVICE_WRITES=true`.
- Mutation and result safety
  - Tool errors now set MCP `isError: true` and include stable codes, retryability, and machine-readable context.
  - Document moves validate both ends, prevent cycles, preserve destination-first ordering, and report partial outcomes.
  - Document, workspace, blob, notification, and Markdown mutations no longer return success-shaped results for rejected or partial operations.
- Content and input hardening
  - Markdown export preserves supported rich-text attributes and escapes untrusted structure, destinations, frontmatter, fences, and table content.
  - URL-bearing blocks reject unsafe schemes, parser differentials, embedded credentials, and provider-host lookalikes before writing AFFiNE state.
  - Blob uploads enforce explicit binary encoding, decoded-size, timeout, response-size, and HTTP-status contracts.
  - Pagination, search, history, tree depth, destructive confirmation, and random identifier inputs now fail closed at their boundaries.
- Runtime and operations
  - CLI diagnostics and generated client snippets use the exact runtime configuration, including custom GraphQL paths and non-token credentials.
  - Document listing degrades unavailable AFFiNE `public` metadata to `null` with a warning instead of failing the entire result.
  - `/readyz` verifies the configured AFFiNE GraphQL endpoint and OAuth discovery when enabled.
  - HTTP runtime limits, shutdown behavior, CORS, remote bind policy, and bearer-token transport rules are validated strictly.
  - Docker E2E runs use isolated Compose projects, private generated credentials, scoped cleanup, and collision-resistant resource names.
- Release and dependency maintenance
  - Added manifest-driven test classification, package-smoke validation, release metadata and ancestry verification, and safe PR-route enforcement.
  - Updated GitHub Actions setup-node usage and refreshed locked TypeScript, Node.js type, and `tsx` development dependencies.

### Validation Evidence
- Release sanity gate:
  - `npm run ci`
- Security audit:
  - `npm audit --audit-level=high`
- Package smoke and publish dry run:
  - `npm pack`
  - `npm run test:package-smoke -- --tarball <tarball>`
  - `npm publish --dry-run --access public`
- Docker-backed end-to-end validation:
  - `npm run test:e2e`
  - `npm run test:comprehensive`

## Version 2.5.0 (2026-07-06)

### Highlights
- Added Glama server metadata so MCP directories can discover the server with explicit maintainer metadata.
- Added MCP tool behavior annotations for read-only, destructive, idempotent, and external-world behavior.
- Improved tool descriptions and parameter schemas for safer client-side tool selection.
- Included `SECURITY.md` and `glama.json` in the published npm package.
- Refreshed runtime and development dependencies.

### What Changed
- `glama.json`, `package.json`
  - Added Glama server metadata and shipped it in the npm package.
  - Included `SECURITY.md` in the published package files.
- `src/index.ts`, `src/toolSurface.ts`
  - Added default MCP annotations to registered tools.
  - Classifies read-only tools, destructive tools, idempotent reads, and tools that interact with the external AFFiNE workspace.
- `src/tools/accessTokens.ts`, `src/tools/auth.ts`, `src/tools/blobStorage.ts`, `src/tools/comments.ts`, `src/tools/docs.ts`, `src/tools/notifications.ts`, `src/tools/organize.ts`, `src/tools/user.ts`
  - Improved tool descriptions and parameter schemas for auth, access token, blob, comment, document, notification, organize, tag, and user workflows.
- `README.md`, `docs/configuration-and-deployment.md`
  - Refreshed MCP SDK badge and HTTP deployment hardening guidance.
  - Clarified auth-protected probes, unauthenticated health probes, CORS, TLS, and production settings.
- `tests/test-tool-filtering.mjs`
  - Added coverage that verifies MCP annotations are exposed through `tools/list`.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `CHANGELOG.md`, `RELEASE_NOTES.md`, `README.md`, `docs/configuration-and-deployment.md`
  - Bumped release metadata to `2.5.0`.
- `package.json`, `package-lock.json`
  - Updated `fractional-indexing` from `^3.2.0` to `^4.0.0`.
  - Updated locked `markdown-it` entries from `14.2.0` to `14.3.0`.
  - Updated `@types/node` from `^25.2.3` to `^26.0.1`.
  - Updated Playwright lockfile entries from `1.61.0` to `1.61.1`.
  - Updated locked `tsx` entries from `4.22.4` to `4.22.5`.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Security audit passed:
  - `npm audit --audit-level=high`
- Package dry-run passed:
  - `npm publish --dry-run --access public`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`

## Version 2.4.0 (2026-06-22)

### Highlights
- Added `delete_tag` so MCP clients can remove a workspace tag and detach it from every tagged document in one operation.
- Surfaced `inTrash` across document listing, search, tag listing, hierarchy, child, and orphan workflows.
- Expanded the canonical public tool manifest to 95 tools.
- Refreshed GitHub Actions checkout usage and Playwright lockfile entries.
- Refreshed `undici` to clear the current high-severity audit finding while preserving Node 18/20 compatibility.
- Added Docker-backed E2E coverage for workspace tag deletion.

### What Changed
- `src/tools/docs.ts`, `src/toolSurface.ts`, `tool-manifest.json`, `docs/tool-reference.md`
  - Added `delete_tag` to the public tool surface and `docs.tags` / `destructive` groups.
  - Deletes a tag by id or unambiguous name, removes the workspace tag option, strips the tag id from each page entry, and syncs affected document metadata.
  - Rejects ambiguous tag names so callers can retry with a specific tag id.
- `src/tools/docs.ts`
  - Adds `inTrash` to `list_docs`, `search_docs`, `find_doc_by_title`, `list_docs_by_tag`, `list_workspace_tree`, `get_orphan_docs`, and `list_children` responses.
  - Resolves trash state from workspace metadata using `inTrash`, `trash`, or `trashDate` fields.
- `tests/test-tag-deletion.mjs`, `tests/run-e2e.sh`, `tests/test-tool-filtering.mjs`, `package.json`
  - Added tag-deletion regression coverage and wired it into E2E validation.
  - Updated tool-surface assertions for the 95-tool public manifest.
- `.github/workflows/*.yml`, `package-lock.json`
  - Updated `actions/checkout` from `v6` to `v7`.
  - Updated Playwright lockfile entries from `1.60.0` to `1.61.0`.
  - Updated `undici` from `^8.0.2` to `^6.27.0`.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `2.4.0`.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Security audit passed:
  - `npm audit --audit-level=high`
- Package dry-run passed:
  - `npm publish --dry-run --access public`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`

## Version 2.3.0 (2026-06-17)

### Highlights
- Added sidebar icon tools for AFFiNE documents and organize folders.
- Added explorer-icon storage support for the AFFiNE 0.26+ `db$<workspaceId>$explorerIcon` workspace sub-doc.
- Improved document hierarchy tools so inline `LinkedPage` references and synced-doc embeds are treated as child relationships.
- Avoided false hierarchy children from database-row title references and stale external inline references.
- Expanded Docker-backed E2E coverage for the new sidebar icon flows.

### What Changed
- `src/tools/icons.ts`, `src/util/explorerIcon.ts`, `src/index.ts`, `src/toolSurface.ts`, `tool-manifest.json`
  - Added `update_doc_icon`, `get_doc_icon`, `update_folder_icon`, and `get_folder_icon`.
  - Added icon tools to the profile-aware tool surface and canonical 94-tool manifest.
  - Reads and writes AFFiNE sidebar icons through the explorer-icon workspace sub-doc.
- `src/tools/docs.ts`
  - Reuses a shared linked-child collector for `list_children`, `list_workspace_tree`, and `get_orphan_docs`.
  - Includes inline `LinkedPage` references and `embed_synced_doc` blocks in hierarchy calculations.
  - Skips database-row text references and filters unknown page IDs when workspace metadata is available.
- `tests/test-icons.mjs`, `tests/run-e2e.sh`, `test-comprehensive.mjs`, `tests/test-tool-filtering.mjs`
  - Added icon read/write regression coverage and wired it into E2E validation.
  - Updated tool-surface assertions for the 94-tool public manifest.
- `README.md`, `docs/tool-reference.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Documented the new icon tools and v2.3.0 release highlights.
- `package.json`, `package-lock.json`, `tool-manifest.json`
  - Bumped release metadata to `2.3.0`.
- `package-lock.json`
  - Refreshed locked entries for `form-data`, `hono`, `engine.io-client`, `ws`, and `hasown`.
  - Cleared current high-severity npm audit findings.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Security audit passed:
  - `npm audit --audit-level=high`
- Package dry-run passed:
  - `npm publish --dry-run --access public`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`

## Version 2.2.0 (2026-06-15)

### Highlights
- Added document custom-property tools for workspace-wide property definitions and per-document values.
- Added `linkedDocIds` to `read_doc` block rows so inline LinkedPage references remain visible to MCP consumers.
- Fixed MCP table row and column ordering by using valid fractional-indexing keys.
- Preserved fractional-index ordering when table data is extracted from AFFiNE docs.
- Tightened date custom-property validation to reject invalid calendar dates.
- Expanded Docker-backed regression coverage for the new document-property and linked-reference flows.

### What Changed
- `src/tools/properties.ts`, `src/index.ts`, `src/toolSurface.ts`, `tool-manifest.json`
  - Added the `list_doc_properties`, `create_custom_property`, `delete_custom_property`, `set_doc_property`, and `clear_doc_property` tools.
  - Added the `docs.properties` tool group to profile-aware registration and the canonical 90-tool manifest.
- `src/tools/docs.ts`
  - Extracts inline `LinkedPage` references from `Y.Text` delta attributes.
  - Returns those references on `read_doc` block rows through `linkedDocIds`.
  - Reuses the same extraction path for database row `linkedDocId` compatibility.
  - Uses valid fractional-indexing keys when appending table rows or columns.
  - Sorts table row and column order keys with raw code-unit comparison to preserve fractional-index ordering.
- `tests/test-doc-properties.mjs`, `tests/test-database-linked-doc.mjs`, `tests/test-read-doc-linked-refs.mjs`, `tests/run-e2e.sh`, `tests/run-comprehensive.sh`
  - Added and wired Docker-backed regressions for document custom properties, database linked-doc rows, and inline LinkedPage references in regular document blocks.
  - Added semantic invalid-date coverage and deterministic cleanup for the document custom-property regression.
- `package-lock.json`
  - Refreshed locked entries for `esbuild`, `qs`, `markdown-it`, `yjs`, `tsx`, and `@types/node`.
  - Cleared current high-severity npm audit findings.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `2.2.0`.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Security audit passed:
  - `npm audit --audit-level=high`
- Package dry-run passed:
  - `npm publish --dry-run --access public`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`

## Version 2.1.0 (2026-05-21)

### Highlights
- Added `find_doc_by_title` for fast exact-title lookup from AFFiNE workspace metadata, including duplicate-title results, timestamps, result limits, optional case-insensitive matching, and truncation reporting.
- Added `folderId` support to `create_doc` so new documents can be placed directly inside AFFiNE organize folders.
- Migrated npm publishing to GitHub Actions trusted publishing with OIDC on Node.js 24.
- Cleared npm audit findings by refreshing locked transitive dependencies.

### What Changed
- `src/tools/docs.ts`, `src/tools/organize.ts`, `tool-manifest.json`
  - Added the `find_doc_by_title` MCP tool and included it in the canonical 85-tool manifest.
  - Added folder placement support to `create_doc` through organize-tree links.
  - Added folder placement receipt fields: `folderId`, `folderLinked`, and `folderNodeId`.
  - Preserved warnings when document creation succeeds but folder placement fails.
- `.github/workflows/npm-publish.yml`
  - Switched release publishing from `NPM_TOKEN` to trusted publishing with `id-token: write`.
  - Updated the publish runner to Node.js 24 and disabled package-manager cache for the release job.
- `.github/workflows/docker.yml`, `.coderabbit.yaml`
  - Limited Docker image publication to release tags and manual dispatch.
  - Enabled CodeRabbit auto-review coverage for `develop` and `release/*`.
- `package-lock.json`
  - Refreshed vulnerable transitive dependencies including `hono`, `@hono/node-server`, `express-rate-limit`, `path-to-regexp`, `socket.io-parser`, `ws`, `ajv`, `fast-uri`, and `ip-address`.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `2.1.0`.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Security audit passed:
  - `npm audit --audit-level=high`
- Package dry-run passed:
  - `npm publish --dry-run --access public`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`

## Version 2.0.0 (2026-05-07)

### Highlights
- Added native edgeless canvas coverage for surface elements, edgeless blocks, frame ownership, connector auto-snap, and canvas inspection.
- Added least-privilege tool profiles for `full`, `read_only`, `core`, and `authoring` deployments.
- Reduced the public MCP surface to 84 canonical tools by removing redundant convenience tools that overlapped with canonical document, search, database, comment, and template flows.
- Hardened tool-surface reporting so `tools/list`, `get_capabilities`, and `tool-manifest.json` stay aligned.

### What Changed
- `src/edgeless/layout.ts`, `src/tools/docs.ts`
  - Added native BlockSuite edgeless layout helpers, surface element CRUD, edgeless block updates, frame child ownership updates, and full canvas inspection.
  - Added markdown-seeded note creation and deterministic canvas ordering for reliable round trips.
- `src/index.ts`, `src/toolSurface.ts`, `tool-manifest.json`
  - Added profile-aware tool registration and fail-closed filtering for unknown tool references.
  - Reduced the canonical public manifest to 84 tools.
  - Removed `append_paragraph`, `batch_create_docs`, `cleanup_orphan_embeds`, `create_doc_from_template`, `duplicate_doc`, `find_and_replace`, `get_doc_by_title`, `get_docs_by_tag`, `list_backlinks`, `list_unresolved_threads`, and `update_database_cell` from the public MCP surface.
- `docs/configuration-and-deployment.md`, `docs/tool-reference.md`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Documented tool profiles, updated the public tool count, and refreshed release metadata for the breaking release.
- `tests/test-tool-filtering.mjs`, `scripts/verify-tool-manifest.mjs`, `tests/test-canvas-tool-map-demo.mjs`
  - Added regression coverage for profile counts, removed public tools, manifest consistency, and edgeless canvas layout behavior.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `2.0.0`.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Focused verification passed:
  - `npm run test:tool-filtering`
  - `npm run test:cli-version`
- Focused live verification previously passed on the release candidate changes:
  - `npm run test:comprehensive`

## Version 1.13.0 (2026-04-10)

### Highlights
- Added high-level AFFiNE-native authoring workflows for semantic pages, native templates, fidelity analysis, and workspace blueprints.
- Added structured mutation receipts so MCP clients can reliably consume IDs, warnings, and follow-up handles from write operations.
- Expanded public docs into a productized landing page plus dedicated setup, deployment, workflow, and tool reference guides.
- Refreshed CI and release dependencies across GitHub Actions, Docker publishing, and runtime lockfile entries.

### What Changed
- `src/tools/docs.ts`, `src/util/mcp.ts`, `src/tools/workspaces.ts`, `src/tools/comments.ts`
  - Added structured mutation receipts and machine-readable write responses.
  - Added semantic page composition, placement-aware document creation, intent-driven database creation, native template inspection/instantiation, and capability/fidelity reporting.
  - Added unresolved-thread listing and workspace blueprint / collection-rule workflows.
  - Corrected `list_docs` tombstone handling so deleted documents no longer linger in stale GraphQL edge results during convergence.
- `src/markdown/parse.ts`, `src/markdown/types.ts`, `src/tools/docs.ts`
  - Improved markdown fidelity and preserved inline rich-text marks for paragraphs, headings, quotes, and callouts.
- `tests/test-structured-receipts.mjs`, `tests/test-semantic-page-composer.mjs`, `tests/test-create-placement.mjs`, `tests/test-database-intent.mjs`, `tests/test-capabilities-fidelity.mjs`, `tests/test-native-template-instantiation.mjs`, `tests/test-organize-tools.mjs`, `tests/test-supporting-tools.mjs`, `tests/test-doc-discovery.mjs`
  - Added focused live regressions for the new tool surface and stabilized document discovery end-to-end assertions around eventual consistency.
- `README.md`, `docs/getting-started.md`, `docs/client-setup.md`, `docs/configuration-and-deployment.md`, `docs/workflow-recipes.md`, `docs/tool-reference.md`
  - Reworked the public docs into a productized release-ready documentation set with first-class Docker coverage.
- `.github/workflows/*.yml`, `package.json`, `package-lock.json`
  - Refreshed release pipeline dependencies and workflow actions, including `actions/github-script`, `actions/checkout`, `docker/build-push-action`, `docker/metadata-action`, `docker/login-action`, `docker/setup-buildx-action`, `undici`, and `@types/node`.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `1.13.0`.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`
- Focused live verification passed:
  - `node tests/test-structured-receipts.mjs`
  - `node tests/test-semantic-page-composer.mjs`
  - `npm run test:create-placement`
  - `node tests/test-database-intent.mjs`
  - `npm run test:capabilities-fidelity`
  - `npm run test:native-template`
  - `node tests/test-organize-tools.mjs`
  - `node tests/test-supporting-tools.mjs`

## Version 1.12.0 (2026-04-09)

### Highlights
- Added linked-document support on database rows so a row can open an AFFiNE doc in center peek.
- Restored MCP CRUD compatibility for database rows created directly in the AFFiNE UI.
- Fixed self-hosted `affine:table` exports that store row, column, and cell data as flat dot-notation Y.js keys.
- Added GHCR Docker publishing on release tags, guarded so image publication only proceeds when the tagged commit is reachable from `origin/main`.

### What Changed
- `src/tools/docs.ts`
  - Added linked-doc row text encoding and decoding for `linkedDocId`.
  - Relaxed database row ownership checks so MCP accepts rows created through the AFFiNE UI.
  - Added a flat dot-notation fallback for `affine:table` extraction on self-hosted AFFiNE instances.
- `tests/test-database-linked-doc.mjs`, `tests/test-database-ui-rows.mjs`, `package.json`
  - Added live regressions for linked database rows and UI-created database rows.
  - Added the targeted `npm run test:db-ui-rows` validation entrypoint.
- `.github/workflows/docker.yml`, `Dockerfile`, `.dockerignore`, `README.md`
  - Added a multi-arch Docker build and GHCR publish workflow for release tags.
  - Documented container startup and HTTP MCP client configuration.
- `package-lock.json`
  - Refreshed locked verification dependencies for `@modelcontextprotocol/sdk` `1.29.0` and `@playwright/test` `1.59.1`.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `1.12.0`.
  - Refreshed release-facing docs for the minor release.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`
- Focused live verification passed:
  - `node tests/test-database-linked-doc.mjs`
  - `npm run test:db-ui-rows`

## Version 1.11.2 (2026-03-31)

### Highlights
- Corrected stale `list_docs` edge results so deleted documents no longer linger after `delete_doc`.
- Completed the delete/list_docs hardening started in `v1.11.1` by keeping the visible edge list aligned with workspace metadata.
- Revalidated the delete/list workflow live against AFFiNE `0.26.4`.

### What Changed
- `src/tools/docs.ts`
  - Filter out deleted documents that remain in GraphQL edges after the workspace snapshot has already dropped them.
  - Keep the visible edge list aligned with the corrected `totalCount` and `endCursor` metadata after delete-driven drift.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `1.11.2`.
  - Refreshed release-facing docs for the follow-up patch release.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Focused live verification passed:
  - `npm run test:doc-discovery`

## Version 1.11.1 (2026-03-31)

### Highlights
- Corrected stale `list_docs` metadata after `delete_doc` so callers no longer see a pre-delete `totalCount`.
- Aligned `list_docs.pageInfo.endCursor` with the returned edge list after delete-driven metadata drift.
- Added live regression coverage to keep the delete/list_docs workflow stable against AFFiNE `0.26.4`.

### What Changed
- `src/tools/docs.ts`
  - Clamp `list_docs.totalCount` downward when the workspace snapshot shows fewer pages than GraphQL reports after a deletion.
  - Align `pageInfo.endCursor` with the last returned edge cursor and recompute offset-based `hasNextPage` when the count is clamped.
- `tests/test-doc-discovery.mjs`
  - Added a live regression that creates documents, deletes one, and verifies corrected `totalCount`, deleted-doc absence, and cursor alignment.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `1.11.1`.
  - Refreshed release-facing docs for the patch release.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Focused live verification passed:
  - `npm run test:doc-discovery`

## Version 1.11.0 (2026-03-27)

### Highlights
- Added full sidebar organize workflows for collections, folders, and links inside AFFiNE workspace trees.
- Added configurable tool-surface filtering with `AFFINE_DISABLED_GROUPS` and `AFFINE_DISABLED_TOOLS`.
- Added `delete_database_row` and fixed markdown import so list items and table cells keep inline rich-text marks in AFFiNE.

### What Changed
- `src/tools/organize.ts`, `README.md`, `tests/test-organize-tools.mjs`
  - Added collection and folder management tools plus live organize-tool coverage.
- `src/index.ts`, `README.md`, `tests/test-tool-filtering.mjs`
  - Added group-level and tool-level filtering for exposed MCP tools.
- `src/tools/docs.ts`, `tests/test-database-cells.mjs`
  - Added `delete_database_row`.
  - Added live database-row deletion coverage, including repeated-delete failure handling.
- `src/tools/docs.ts`, `src/markdown/parse.ts`, `src/markdown/types.ts`, `tests/test-markdown-rich-text-import.mjs`
  - Preserved inline rich-text formatting for markdown list items and table cells during import.
  - Added live markdown-import verification against a real AFFiNE instance.
- `src/cli.ts`, `tests/test-cli-commands.mjs`, `tests/test-cli-live.mjs`
  - Added non-interactive CLI login/setup improvements and live CLI integration coverage.
- `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`
  - Bumped release metadata to `1.11.0`.
  - Refreshed release-facing documentation for the expanded toolset.
- Dependency maintenance
  - Refreshed GitHub Actions, runtime lockfile entries, and development tooling, including `actions/github-script`, `jose`, `@modelcontextprotocol/sdk`, `undici`, `yjs`, `typescript`, and `@types/node`.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`
- Focused live verification passed:
  - `npm run test:markdown-rich-text-import`
  - `npm run test:db-cells`

## Version 1.10.1 (2026-03-18)

### Highlights
- Refreshed the packaged README and release metadata so the published v1.10.x docs match the shipped toolset.
- Tightened tag-based npm publication by requiring Docker-backed E2E validation before publish.
- Kept the runtime/tool surface unchanged from `v1.10.0`; this is a documentation and release-process patch.

### What Changed
- `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`, `tool-manifest.json`, `package.json`
  - Bumped release metadata to `1.10.1`.
  - Brought the packaged README and release notes in line with the full v1.10.x toolset and validation history.
- `.github/workflows/npm-publish.yml`
  - Added Playwright browser installation and `npm run test:e2e` as a required pre-publish validation step for tag releases.
- `CONTRIBUTING.md`
  - Documented the release workflow and noted that GitHub release bodies should be sourced from the matching `RELEASE_NOTES.md` section.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`

## Version 1.10.0 (2026-03-18)

### Highlights
- Expanded document discovery and navigation with search, title lookup, backlinks, child/orphan traversal, and workspace tree tools.
- Added template, batch, cleanup, and move workflows to cover higher-volume AFFiNE document operations.
- Hardened remote HTTP deployments with optional OAuth mode, richer diagnostics, and a fix for repeated sessions using email/password authentication.

### What Changed
- `src/tools/docs.ts`
  - Added `search_docs`, `get_doc_by_title`, `get_docs_by_tag`, `list_children`, `list_backlinks`, `move_doc`, `batch_create_docs`, `cleanup_orphan_embeds`, `find_and_replace`, `create_doc_from_template`, `duplicate_doc`, and `update_doc_title`.
  - Extended Markdown-oriented workflows with `parentDocId` support and `read_doc.includeMarkdown`.
- `src/tools/workspaces.ts`
  - Added `get_orphan_docs` and `list_workspace_tree` for workspace-level discovery.
- `src/cli.ts`, `src/httpAuth.ts`, `src/httpDiagnostics.ts`, `src/oauth.ts`, `src/sse.ts`, `src/index.ts`
  - Added optional OAuth-protected HTTP mode, improved auth diagnostics and setup guidance, and fixed HTTP email/password credential reuse across new sessions.
- `src/tools/docs.ts`, `README.md`
  - Restored `list_docs` titles from workspace metadata snapshots and documented the expanded document workflow surface.
- `tests/run-e2e.sh`, `tests/test-cli-commands.mjs`, `tests/test-doc-discovery.mjs`, `tests/test-http-bearer.mjs`, `tests/test-http-email-password.mjs`, `tests/test-oauth-http.mjs`
  - Expanded end-to-end coverage for CLI UX, document discovery, and HTTP auth modes.
- `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`, `tool-manifest.json`, `package.json`
  - Bumped release metadata to `1.10.0` and refreshed public docs for the expanded toolset.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Docker-backed end-to-end validation passed:
  - `npm run test:e2e`

### Main-Branch Automation
- CI: https://github.com/DAWNCR0W/affine-mcp-server/actions/runs/23223154262
- E2E Tests: https://github.com/DAWNCR0W/affine-mcp-server/actions/runs/23223154256
- Publish to npm: https://github.com/DAWNCR0W/affine-mcp-server/actions/runs/23223154263

### Pull Requests
- Search docs: https://github.com/DAWNCR0W/affine-mcp-server/pull/72
- Parent-linked Markdown create support: https://github.com/DAWNCR0W/affine-mcp-server/pull/73
- `read_doc.includeMarkdown`: https://github.com/DAWNCR0W/affine-mcp-server/pull/74
- Move document workflow: https://github.com/DAWNCR0W/affine-mcp-server/pull/75
- Batch document creation: https://github.com/DAWNCR0W/affine-mcp-server/pull/76
- Utility/discovery tool expansion: https://github.com/DAWNCR0W/affine-mcp-server/pull/77
- Cleanup and find/replace workflows: https://github.com/DAWNCR0W/affine-mcp-server/pull/79
- Workspace tree: https://github.com/DAWNCR0W/affine-mcp-server/pull/86
- Orphan document discovery: https://github.com/DAWNCR0W/affine-mcp-server/pull/87
- Create document from template: https://github.com/DAWNCR0W/affine-mcp-server/pull/89
- `list_docs` title restoration: https://github.com/DAWNCR0W/affine-mcp-server/pull/92
- OAuth HTTP mode: https://github.com/DAWNCR0W/affine-mcp-server/pull/93
- HTTP diagnostics and search discovery improvements: https://github.com/DAWNCR0W/affine-mcp-server/pull/94
- CLI usability improvements: https://github.com/DAWNCR0W/affine-mcp-server/pull/95
- HTTP credential/session fix backported before release: https://github.com/DAWNCR0W/affine-mcp-server/pull/96

## Version 1.9.0 (2026-03-10)

### Highlights
- Added dedicated database schema discovery with `read_database_columns`, so empty AFFiNE databases are now self-describing.
- Added preset-backed `data_view` creation with kanban-oriented verification and richer exposed view metadata.
- Hardened test infrastructure with a self-bootstrapping comprehensive runner, focused supporting-tools coverage, and a more reliable end-to-end Docker pipeline.

### What Changed
- `src/tools/docs.ts`
  - Added `read_database_columns` for empty-database schema discovery.
  - Added preset-backed `data_view` creation and richer exposed view metadata for database views.
  - Added markdown callout import/export support through the document markdown pipeline.
- `tests/run-e2e.sh`, `tests/run-comprehensive.sh`
  - Isolated Docker-backed test stacks and staged startup/readiness checks for more reliable local and CI execution.
  - Seeded data-view state before Playwright so the full UI verification suite can run end to end.
- `tests/test-supporting-tools.mjs`, `tests/test-data-view.mjs`, `tests/test-markdown-roundtrip.mjs`
  - Added focused supporting-tools regression coverage.
  - Added data-view integration coverage and markdown callout round-trip coverage.
- `README.md`, `CHANGELOG.md`, `RELEASE_NOTES.md`, `tool-manifest.json`, `package.json`
  - Bumped release metadata to `1.9.0`.
  - Trimmed duplicated release history from the README and pointed readers to the dedicated release documents.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- Live environment verification passed:
  - `npm run test:e2e`
  - `npm run test:comprehensive`
  - `npm run test:supporting-tools`
  - `npm run test:data-view`
  - `npm run test:data-view-ui`
  - `npm run test:markdown-roundtrip`

## Version 1.8.0 (2026-03-09)

### Highlights
- Added database cell read/write tools for AFFiNE databases, including Kanban stage sync workflows.
- Fixed row title persistence so `add_database_row` now renders Kanban card headers correctly when `title` / `Title` is provided.
- Added CLI version commands for direct and wrapped installs: `--version`, `-v`, and `version`.

### What Changed
- `src/tools/docs.ts`
  - Added `read_database_cells` to read database rows with per-column values and optional row/column filters.
  - Added `update_database_cell` and `update_database_row` for single-cell and batch row updates across supported database column types.
  - Fixed `add_database_row` so the built-in row paragraph text stays in sync with the logical title used by AFFiNE Kanban cards.
- `src/index.ts`, `tests/test-cli-version.mjs`
  - Added early CLI version handling for `--version`, `-v`, and `version`.
  - Added wrapper-argument coverage for `affine-mcp -- --version`.
- `package.json`, `tool-manifest.json`, `README.md`
  - Bumped package metadata to `1.8.0`.
  - Updated public docs and manifest metadata for the expanded toolset and CLI version support.

### Validation Evidence
- Release sanity gate passed:
  - `npm run ci`
- CLI version regression coverage passed:
  - `npm run test:cli-version`
- Live database cell integration coverage passed against local Docker AFFiNE:
  - `. tests/generate-test-env.sh`
  - `docker compose -f docker/docker-compose.yml up -d`
  - `npm run test:db-cells`

## Version 1.7.2 (2026-03-04)

### Highlights
- Fixed tag visibility parity so tags persisted through MCP are now rendered correctly in the AFFiNE UI.
- Added dedicated MCP + Playwright regression coverage for tag visibility.
- Hardened Docker E2E startup flow with retries and diagnostics to reduce transient CI failures.

### What Changed
- `src/tools/docs.ts`
  - Aligned tag persistence to AFFiNE canonical schema (`meta.properties.tags.options`) by storing option IDs.
  - Added backward-compatible normalization for legacy string tag entries.
  - Added tag label resolution for tag-facing outputs (`read_doc`, `list_docs`, `list_tags`, `list_docs_by_tag`, markdown export).
- `tests/test-tag-visibility.mjs`, `tests/playwright/verify-tag-visibility.pw.ts`
  - Added end-to-end regression path to create/apply tags via MCP and verify real UI visibility in AFFiNE.
- `tests/run-e2e.sh`, `tests/acquire-credentials.mjs`
  - Added configurable health-check and credential-acquisition retries.
  - Added Docker diagnostics dump (`docker compose ps/logs`) on bootstrap failure for actionable CI troubleshooting.

### Validation Evidence
- Local end-to-end validation passed:
  - `bash tests/run-e2e.sh` (`6 passed` in Playwright verification)
- Release sanity gate passed:
  - `npm run ci`
- PR checks passed for the change set:
  - `validate`, `e2e`, and security checks on PR #46

## Version 1.7.1 (2026-03-03)

### Highlights
- Fixed MCP-created doc structure to match AFFiNE UI parent-link expectations.
- Fixed callout block text rendering so MCP-created callouts display content in AFFiNE UI.
- Added regression checks for document-visibility-sensitive creation paths.

### What Changed
- `src/tools/docs.ts`
  - `sys:parent` writes for MCP-created blocks were aligned to UI parity (`null`).
  - Placement context resolution now falls back to parent discovery from `sys:children` when parent fields are null.
  - Callout creation now emits a child paragraph block and stores text there for UI-compatible rendering.
- `src/tools/workspaces.ts`
  - Workspace bootstrap document blocks now use the same null-parent structure for consistency.
- `tests/test-database-creation.mjs`, `tests/test-bearer-auth.mjs`
  - Added explicit regression assertions for parent-shape parity after `create_doc`, `append_paragraph`, and `create_doc_from_markdown`.

### Validation Evidence
- Local Docker AFFiNE validation passed for one-document full block coverage:
  - Created one document and appended all currently supported MCP block types.
  - Verified the document appears in `/workspace/{workspaceId}/all`.
  - Verified direct document open path has no `Unexpected Application Error` / not-found state.
  - Verified callout marker text renders in UI after the structural fix.
- `npm run test:e2e` passed (`4 passed`) after the fix.
- `npm run test:comprehensive` passed (`calledTools: 43`, `failed: 0`).

## Version 1.7.0 (2026-02-27)

### Highlights
- Added remote-ready MCP HTTP hosting mode with Streamable HTTP protocol support on `/mcp`.
- Kept compatibility paths for older clients through legacy SSE endpoints (`/sse`, `/messages`).
- Hardened HTTP transport behavior for larger requests and broader Bearer token client compatibility.

### What Changed
- `src/index.ts`, `src/sse.ts`, `package.json`
  - Added transport switching via `MCP_TRANSPORT` with modes: `stdio` (default), `http`/`streamable`, and `sse` (legacy alias).
  - Added a dedicated HTTP startup script: `npm run start:http`.
  - Introduced a new HTTP runtime server with:
    - Streamable HTTP MCP endpoint: `/mcp`
    - Legacy SSE endpoints: `/sse`, `/messages`
    - Optional token guard via `AFFINE_MCP_HTTP_TOKEN`
    - Configurable CORS allowlist with explicit local-default behavior
    - Graceful shutdown handling for active MCP sessions.
- `src/sse.ts`
  - Applied explicit `50mb` JSON parsing on `/mcp` to handle larger tool payloads safely.
  - Updated Bearer auth parsing to accept case-insensitive scheme variants.
- `src/config.ts`, `src/ws.ts`, `src/tools/workspaces.ts`
  - Removed unused endpoint scaffolding and tightened header JSON parsing/validation.
  - Refactored WebSocket ack logic into shared timeout/error utilities.
  - Propagated workspace `avatar` into initial workspace Yjs metadata during workspace creation.
- `README.md`
  - Added remote deployment guidance (Docker/Render/Railway/VPS) and HTTP security recommendations.

### Validation Evidence
- `npm run ci` passed.
- `npm run test:e2e` passed:
  - Database creation flow passed.
  - Bearer-token MCP flow passed.
  - Playwright verification passed (`4 passed`).
- `npm run test:comprehensive` passed with:
  - `listedTools: 43`, `calledTools: 43`
  - `totalChecks: 51`, `passed: 51`, `failed: 0`, `blocked: 0`
  - Results file: `comprehensive-test-results-2026-02-27T01-17-21-949Z.json`.

## Version 1.6.0 (2026-02-24)

### Highlights
- Expanded the MCP surface from 32 to 43 tools with tag workflows, markdown roundtrip workflows, and direct database row/column editing tools.
- Added interactive CLI account setup and diagnostics commands (`login`, `status`, `logout`) with secure local config storage.
- Added Docker-based E2E verification (email/password + bearer token auth modes) and Playwright UI checks in CI.

### What Changed
- `src/tools/docs.ts`
  - Added tag operations: `list_tags`, `list_docs_by_tag`, `create_tag`, `add_tag_to_doc`, `remove_tag_from_doc`.
  - Added markdown conversion workflows: `export_doc_markdown`, `create_doc_from_markdown`, `append_markdown`, `replace_doc_with_markdown`.
  - Added database workflow tools: `add_database_column`, `add_database_row`.
  - Enriched `list_docs` output with `node.tags`.
- `src/cli.ts`, `src/config.ts`, `src/index.ts`
  - Added CLI subcommands and config-file lifecycle (`~/.config/affine-mcp/config`).
  - Switched runtime version metadata to a single `VERSION` source derived from `package.json`.
- `src/graphqlClient.ts`, `src/ws.ts`, `src/auth.ts`
  - Added stricter timeout/error handling, sanitized non-JSON response reporting, and bearer header support for WebSocket joins.
  - Added cookie/header safety guards against CR/LF injection.
- `src/tools/workspaces.ts`, `src/tools/blobStorage.ts`
  - Replaced ad-hoc `(gql as any)` access with typed `GraphQLClient` getters and consistent bearer/cookie propagation.
- `test-comprehensive.mjs`
  - Extended the integration matrix to validate tag and markdown workflows end-to-end.
- `package.json`, `package-lock.json`
  - Added dedicated test commands (`test:e2e`, `test:db-create`, `test:bearer`, `test:playwright`) and required dependencies for markdown parsing and Playwright.
- `tests/*`, `docker/*`, `.github/workflows/e2e.yml`
  - Added reproducible local+CI E2E pipeline for AFFiNE startup, MCP workflows, and UI verification.
- `.gitignore`
  - Added ignore entries for generated E2E state files and Playwright outputs.

### Validation Evidence
- `npm run ci` passed (`npm run build` + `npm run test:tool-manifest` + `npm run pack:check`).
- `npm run test:tool-manifest` reported `ok: true`, `count: 43`, `version: 1.6.0`.
- `npm pack --dry-run` produced `affine-mcp-server-1.6.0.tgz` (dry-run artifact).

## Version 1.5.0 (2026-02-13)

### Highlights
- Completed `append_block` expansion Step1~Step4 with live AFFiNE server validation.
- Added database/edgeless append support: `database`, `data_view`, `surface_ref`, `frame`, `edgeless_text`, `note`.
- Hardened validation/parent resolution rules to match AFFiNE block container constraints.

### What Changed
- `src/tools/docs.ts`
  - Expanded canonical append types and strict input validation schema.
  - Added surface auto-resolution and parent-type guardrails for page/note/surface paths.
  - Switched Step4 block payload internals to Yjs-native values to prevent runtime write failures.
  - Added `data_view -> database` safety fallback to avoid AFFiNE 0.26.x runtime crashes on raw `affine:data-view` blocks.
- `scripts/test-append-block-expansion.mjs`
  - Added Step4 integration cases and runtime placeholder chaining (`__FRAME_ID__`).
  - Increased end-to-end append verification to 30 cases.
- Runtime/manifest version metadata updated to `1.5.0`.

### Validation Evidence
- `APPEND_BLOCK_PROFILE=step1 node scripts/test-append-block-expansion.mjs` passed (10/10).
- `APPEND_BLOCK_PROFILE=step2 node scripts/test-append-block-expansion.mjs` passed (16/16).
- `APPEND_BLOCK_PROFILE=step3 node scripts/test-append-block-expansion.mjs` passed (24/24).
- `APPEND_BLOCK_PROFILE=step4 node scripts/test-append-block-expansion.mjs` passed (30/30).
- `npm run ci` passed.
- `npm run test:comprehensive` passed with 32/32 tools called and 38/38 checks passed.

## Version 1.4.0 (2026-02-13)

### Highlights
- Added `read_doc` to read actual document content (block snapshot + plain text), not only metadata.
- Added integration guides and troubleshooting for Cursor MCP setup and JSON-RPC method usage.
- Clarified local-storage workspace limitation (server APIs can access only server-backed workspaces).

### What Changed
- New tool: `read_doc` in `src/tools/docs.ts` with WebSocket snapshot parsing and block traversal.
- Tool manifest and comprehensive tests updated for 32-tool validation.
- Runtime server version metadata updated to `1.4.0`.

### Validation Evidence
- `npm run ci` passed.
- `npm run test:comprehensive` passed against a local AFFiNE server with 32/32 tools called and 38/38 checks passed.

## Version 1.3.0 (2026-02-13)

### Highlights
- Added slash-command style block insertion with `append_block` (`heading/list/todo/code/divider/quote`).
- Simplified the public MCP toolset to 31 canonical tools by removing duplicated aliases and unstable low-value tools.
- Added release quality gates: CI workflow, tool manifest parity verification, and package dry-run checks.

### What Changed
- New tool: `append_block` implemented in `/src/tools/docs.ts`, aligned with AFFiNE block model (`affine:*` + `prop:type`).
- Test hardening: `test-comprehensive.mjs` now validates runtime tools against `tool-manifest.json` and executes the new block types.
- Packaging/CI: `npm run ci`, `npm run test:tool-manifest`, `npm run pack:check`; publish workflow now runs full validation.
- Open-source readiness: added `CODE_OF_CONDUCT.md`, `CONTRIBUTING.md`, `SECURITY.md`, issue templates, and PR template.

### Validation Evidence
- `npm run ci` passed.
- `npm run test:comprehensive` passed with 31/31 tools invoked, 37/37 checks passed, blocked=0, failed=0.

## Version 1.2.2 (2025-09-18)

### Highlights
- Robust CLI wrapper (`bin/affine-mcp`) ensures Node executes the ESM entrypoint, fixing shell mis-execution that caused startup errors/timeouts in some environments.

### What Changed
- Docs: `.env` usage removed; prefer environment variables via shell or app config (Codex/Claude config examples updated).
- Maintains 1.2.1 behavior: email/password login is asynchronous by default.

### Usage Snippets
- Codex (global install):
  - `npm i -g affine-mcp-server`
  - `codex mcp add affine --env AFFINE_BASE_URL=https://your-affine-instance.com --env 'AFFINE_EMAIL=you@example.com' --env 'AFFINE_PASSWORD=secret!' -- affine-mcp`
- Codex (npx):
  - `codex mcp add affine --env AFFINE_BASE_URL=https://your-affine-instance.com --env 'AFFINE_EMAIL=you@example.com' --env 'AFFINE_PASSWORD=secret!' -- npx -y -p affine-mcp-server affine-mcp`
- Claude Desktop:
  - `{"mcpServers":{"affine":{"command":"affine-mcp","env":{"AFFINE_BASE_URL":"https://...","AFFINE_EMAIL":"you@example.com","AFFINE_PASSWORD":"secret!"}}}}`

---

## Version 1.2.1 (2025-09-17)

### Highlights
- Prevent MCP startup timeouts: email/password login now defaults to asynchronous after the stdio handshake.
- New env toggle: set `AFFINE_LOGIN_AT_START=sync` only when startup must block.
- Documentation overhaul for Codex and Claude with npm, npx, and local clone usage.

### What Changed
- Startup auth flow no longer blocks MCP initialization; handshake happens immediately.
- Cleaned up repository artifacts not needed for distribution.

### Usage Snippets
- Codex (global install):
  - `npm i -g affine-mcp-server`
  - `codex mcp add affine --env AFFINE_BASE_URL=https://your-affine-instance.com --env 'AFFINE_EMAIL=you@example.com' --env 'AFFINE_PASSWORD=secret!' -- affine-mcp`
- Codex (npx):
  - `codex mcp add affine --env AFFINE_BASE_URL=https://your-affine-instance.com --env 'AFFINE_EMAIL=you@example.com' --env 'AFFINE_PASSWORD=secret!' -- npx -y -p affine-mcp-server affine-mcp`
- Claude Desktop:
  - `{"mcpServers":{"affine":{"command":"affine-mcp","env":{"AFFINE_BASE_URL":"https://...","AFFINE_EMAIL":"you@example.com","AFFINE_PASSWORD":"secret!"}}}}`
- Local clone:
  - `git clone ... && cd affine-mcp-server && npm i && npm run build && node dist/index.js`

---

## Version 1.2.0 (2025-09-16) 🚀

### 🎉 Highlights
- Document creation, editing, and deletion via WebSocket updates
- One-line install + run from npm: `npm i -g affine-mcp-server` → `affine-mcp`

### ✨ What's New
- `create_doc` – create a new doc (page/surface/note/paragraph minimal structure)
- `append_paragraph` – append a paragraph block (simple editing example)
- `delete_doc` – delete a doc and remove it from workspace list
- Supports both prefixed/non-prefixed tool names (`affine_*` and non-prefixed)

### 🔧 Technical Improvements
- Applied NodeNext ESM resolution (stabilized relative `.js` imports)
- Improved SDK type consistency with MCP response format utilities
- Provided `bin`: `affine-mcp` (stdio only)

### 🧰 Usage (Claude / Codex)
- Claude Desktop: `command: "affine-mcp"`, `env: { AFFINE_* }`
- Codex: register MCP as a command (`affine-mcp`) and pass env (`AFFINE_*`)

### ⚠️ Notes
- Document editing syncs via WebSocket (`space:*`) events, not GraphQL
- Auth required: `AFFINE_COOKIE` recommended (or `AFFINE_API_TOKEN`, `AFFINE_EMAIL`/`AFFINE_PASSWORD`)

---

## Version 1.1.0 (2025-08-12)

### Major Achievement
- Workspace creation (with initial document) fixed and UI-accessible

### Added/Changed
- 30+ tools; simplified tool names; authentication/error handling improved

---

## Version 1.0.0 (2025-08-12)

### Initial Release
- Core AFFiNE tools + full MCP SDK 1.17.2 compatibility

---

Author: dawncr0w  
License: MIT  
Repository: https://github.com/dawncr0w/affine-mcp-server
