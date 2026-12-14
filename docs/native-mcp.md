# Connect to the official AFFiNE MCP endpoint

AFFiNE's official MCP can search document and canvas text and read a document's
Markdown. Use the integration for native search results alongside this
server's database, document, and canvas tools, or run only its official read
and search adapters. [AFFiNE MCP guide](https://affine.pro/mcp)

## Choose a mode

| Mode | Tool access | AFFiNE credentials |
| --- | --- | --- |
| extended (default) | This project's tools | GraphQL and realtime credentials |
| native | Official MCP discovery, read, and search | A workspace MCP credential |
| hybrid | This project's tools plus official MCP discovery, read, and search | Both credentials configured independently |

In the target workspace, open **Settings → Integrations → MCP Server**. Create
a read-only credential and set the following environment variables through
your MCP client's secret configuration or your service's secret manager.

| Variable | Value |
| --- | --- |
| AFFINE_MCP_MODE | native or hybrid |
| AFFINE_BASE_URL | The base URL of your AFFiNE instance |
| AFFINE_WORKSPACE_ID | The workspace that issued the credential |
| AFFINE_NATIVE_MCP_TOKEN | The official workspace credential starting with aff_mcp_v1. |

The server sends the official credential only to
POST /api/workspaces/{workspaceId}/mcp at the configured AFFiNE base URL.
The credential is used independently from the GraphQL token, session cookie,
and any HTTP or OAuth credentials clients use to reach this server. Use
HTTPS for remote instances. The adapter blocks redirects and limits each
operation to 15 seconds and each response to 2 MiB.

## Use the native tools

- **native_capabilities** lists the supported official read and search tools
  discovered from the instance. Official tools outside that set are ignored.
- **native_search** accepts a query, optional docIds, and a limit from 1 to 20.
  Results contain excerpts, document IDs, visibility, available page or canvas
  locators, the retrieval mode, and any degradation reason. The adapter
  rejects results containing hits outside an explicit docIds allowlist.
- **native_read_document** accepts a docId and returns the official Markdown
  for that document. Use a docId returned by native_search.

Any workspaceId passed to these tools must match the configured workspace.
Official reads and searches use the permissions of the account that issued
the credential. Run a separately configured server for a different workspace
or access boundary. The native adapters do not forward mutation tools. Hybrid
mode gives access to the separate write tools under their own configured
credentials and policy.

If the endpoint is unavailable, verify that your AFFiNE version includes
official MCP and that AI features are enabled on the instance. A rejected
credential may be expired, revoked, or scoped to another workspace. If search
returns no matches or a degraded mode, check the instance's indexing and
search providers. A native tool call always uses the official endpoint. Use
this project's tools explicitly for metadata search or native block editing.

## Search without a provider

If official search reports `SEARCH_UNAVAILABLE` or returns document prefixes in scoped mode, `native_search` checks the supplied documents through official Markdown reads under the same workspace credential. Only literal matches appear in `hits`. The result reports `retrievalMode: scoped`, `degradedReason: SEARCH_UNAVAILABLE`, `coverage` and `warnings`. The title is empty if the read does not supply a verified title. Check skipped documents and limits before treating an empty result as complete.

This fallback reads up to 20 distinct IDs and one million UTF-16 code units in the original 15-second operation budget. Its scope is the returned Markdown. Without IDs the official endpoint cannot enumerate a workspace without a search provider. The tool returns `native_mcp_search_unavailable`. For workspace-wide retrieval, call [search_workspace](workspace-search.md) in an extended or hybrid deployment. The server never switches credentials on a native call.
