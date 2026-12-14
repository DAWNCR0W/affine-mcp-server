# AFFiNE lifecycle sync

AFFiNE protocol 2 uses server-side document lifecycle and timestamps. An AFFiNE deployment must have lifecycle sync activated before a protocol 2 client can join a workspace. The MCP server checks the upstream version and the protocol echoed by the workspace on join.

## Enable protocol 2 writes

Set these variables on the MCP server only after the AFFiNE deployment is ready for lifecycle sync.

```dotenv
AFFINE_WS_PROTOCOL_VERSION=2
AFFINE_WS_PROTOCOL_2_WRITES=true
```

The write contract is pinned to AFFiNE `0.27.5-beta.6` and `2026.12.12-canary.905`, which use the same upstream commit. The MCP server must be able to reach AFFiNE's `/info` endpoint to verify the version. `affine-mcp doctor` reports the negotiated protocol and whether lifecycle writes are available. See the [upstream release](https://github.com/toeverything/AFFiNE/releases/tag/v0.27.5-beta.6) and the [upstream client implementation](https://github.com/toeverything/AFFiNE/blob/v0.27.5-beta.6/packages/common/nbstore/src/impls/cloud/doc.ts).

## Document operations

The server checks the permission-scoped AFFiNE workspace inventory before editing existing content. It joins the target document and sends the edit with an explicit update intent. New document writes use a generated document ID and an explicit create intent. AFFiNE records the new document owner and creator. The MCP server uses the server's document timestamp with lifecycle sync, and page updates skip the timestamp mirror in the legacy workspace root.

Trash and restore use AFFiNE's native lifecycle event. Permanent deletion uses the same event with the verified physical ID from the inventory. A verified deletion requires a matching physical ID in the commit acknowledgement and removal from a fresh inventory. The receipt identifies the evidence in `absenceEvidence`. An explicit missing document produces `doc_not_found`. The pinned builds can instead refuse `Doc.Read` on that exact ID after deletion. In that case, `lifecycle_commit_and_inventory` relies on the [atomic removal and tombstone](https://github.com/toeverything/AFFiNE/blob/6de1c7336e00f563cd35607ba5f213035ed6bda2/packages/backend/native/src/runtime/backend_runtime/domain_command/lifecycle.rs#L118-L168) and [commit before acknowledgement](https://github.com/toeverything/AFFiNE/blob/6de1c7336e00f563cd35607ba5f213035ed6bda2/packages/backend/native/src/runtime/backend_runtime/domain_command/execute.rs#L359-L366). A permission error alone cannot verify deletion. Treat a missing acknowledgement, timeout, unrelated access error or still-readable snapshot as uncertain and inspect the document state before retrying. The server retains the original operation's document ID for recovery when available.

The following tools can write with protocol 2 enabled, subject to the AFFiNE account and MCP tool profile.

- Documents and lifecycle. `create_doc`, `create_doc_from_markdown`, `create_semantic_page`, `trash_doc`, `restore_doc`, `delete_doc`. Create new pages at the workspace root.
- Document content. `append_block`, `append_markdown`, `append_semantic_section`, `edit_block_text`, `move_block`, `update_block`, `update_blocks`, `patch_doc_markdown`, `replace_section`.
- Databases and tables. `compose_database_from_intent`, `add_database_column`, `add_database_row`, `add_database_rows`, `add_database_view`, `update_database_column`, `update_database_row`, `update_database_rows`, `update_database_view`, `upsert_database_rows`, `import_database_csv`, `add_table_rows`, `insert_table_column`, `update_table_cell`, `update_table_column_widths`.
- Mind maps and canvas. `create_mindmap`, `add_mindmap_node`, `reparent_mindmap_node`, `set_mindmap_layout`, `set_mindmap_lock`, `set_mindmap_style`, `update_mindmap_node`, `add_surface_element`, `add_surface_elements`, `update_surface_element`, `update_surface_elements`, `update_edgeless_block`, `update_frame_children`, `mermaid_to_canvas`, `auto_layout_canvas`.
- Recovery. `revert_doc_snapshot`, `restore_workspace_backup`.

Document revisions coordinate writes through one MCP server process. The upstream socket API does not accept a compare-and-set revision for its lifecycle or content events, so concurrent changes from independent AFFiNE clients can still affect the final document.

Configuring protocol 2 leaves lifecycle activation to the deployment owner. Workspace-root mutations such as sidebar organization and other tools that still rely on legacy metadata are unavailable through protocol 2. Authorization still follows the AFFiNE account and the configured MCP tool profile.
