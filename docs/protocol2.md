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

Trash and restore use AFFiNE's native lifecycle event. Permanent deletion uses the same event with the verified physical ID from the inventory. Treat a missing write acknowledgement as uncertain and read the document state before retrying. The server retains the original operation's document ID for recovery when available.

Document revisions coordinate writes through one MCP server process. The upstream socket API does not accept a compare-and-set revision for its lifecycle or content events, so concurrent changes from independent AFFiNE clients can still affect the final document.

Configuring protocol 2 leaves lifecycle activation to the deployment owner. Workspace-root mutations such as sidebar organization and other tools that still rely on legacy metadata are unavailable through protocol 2. Authorization still follows the AFFiNE account and the configured MCP tool profile.
