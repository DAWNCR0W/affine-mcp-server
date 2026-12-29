<div align="center">

# AFFiNE MCP Server

**Search, edit and back up AFFiNE workspaces from your MCP client.**

Find text in pages, database cells and Edgeless canvases. Preview a Markdown
patch, sync rows by external key or turn a diagram into editable shapes.
Connect to AFFiNE Cloud or a self-hosted instance.

[![Release version](https://img.shields.io/badge/version-3.22.1-blue)](https://github.com/DAWNCR0W/affine-mcp-server/releases)
[![CI](https://github.com/DAWNCR0W/affine-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/DAWNCR0W/affine-mcp-server/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

[Quick start](#quick-start) · [Search](#search-with-or-without-an-index) · [Workflows](#tool-surface) · [Docker and HTTP](#docker-and-http) · [Tool reference](docs/tool-reference.md)

</div>

## Quick Start

Use Node.js **24** for the local CLI (minimum **20.18.1**) and a server-backed
AFFiNE workspace. Browser-local workspaces are inaccessible to this server.

> **Upgrading from 3.22.0?** See the [3.22.1 release notes](RELEASE_NOTES.md#version-3221-2026-12-29)
> if listing document properties or previewing a repair failed after repeated edits.

### 1. Install and sign in

```bash
npm install -g affine-mcp-server
affine-mcp --version
affine-mcp login
```

For **AFFiNE Cloud**, use the Cookie request header from a signed-in browser session.
For **self-hosted AFFiNE**, use email and password or a signed-in session cookie.
The CLI saves the selected workspace locally. [First-run setup](docs/getting-started.md#path-a-saved-config-with-interactive-login)

<details>
<summary>Other login and workspace options</summary>

The CLI stores credentials in `$XDG_CONFIG_HOME/affine-mcp/config` when `XDG_CONFIG_HOME`
is set, or in `~/.config/affine-mcp/config` otherwise, with mode `600`.
Pressing Enter at the URL prompt reuses the configured or saved URL.
Enter `q` or send end-of-file to cancel without writing a new config.

To check the published CLI version without a global install, run
`npm exec --yes --package=affine-mcp-server -- affine-mcp --version`.

Use `affine-mcp login --save-credentials` with email and password for automatic
session renewal. Use a dedicated AFFiNE account with the access it needs.
For a trusted self-hosted plain HTTP endpoint, set `AFFINE_ALLOW_INSECURE_HTTP=true`
for login and the server.

Pass a session cookie on stdin to keep it out of command-line arguments.

```bash
affine-mcp login --url https://app.affine.pro --cookie-stdin --workspace-id your-workspace-id --force
```

List or switch workspaces using your saved login.

```bash
affine-mcp workspaces
affine-mcp workspace your-workspace-id
```

</details>

### 2. Register the server with your client

**Codex CLI**

```bash
codex mcp add affine -- affine-mcp
```

**Claude Code and other JSON clients**

Add this entry to your MCP configuration (for example, `.mcp.json` for Claude Code).

```json
{
  "mcpServers": {
    "affine": {
      "command": "affine-mcp"
    }
  }
}
```

Restart or reconnect your MCP client after registering the server. [Client setup for Claude Code, Claude Desktop, Codex CLI, and Cursor](docs/client-setup.md)

### 3. Verify the connection

```bash
affine-mcp status
affine-mcp doctor
```

For a read-only first check, ask your client to list the first five pages in
the selected workspace. If a tool is missing, check `tools/list` and the active
[profile](#control-what-clients-see). See [connection diagnostics](#verify-your-setup).

## Choose an AFFiNE connection

| `AFFINE_MCP_MODE` | Credentials | With the full profile |
| --- | --- | --- |
| `extended` (default) | Your AFFiNE account | 143 tools for search, reading, writing and maintenance |
| `native` | A workspace key issued by AFFiNE's official MCP service | `native_capabilities`, `native_search` and `native_read_document` |
| `hybrid` | Both, configured separately | All 146 tools, with native reads under the workspace key and extended operations under the account |

For a new installation, [guided setup](docs/setup.md) combines login,
workspace selection and client configuration. Start with `knowledge` for
reading and search, or `essentials` for a small editing toolkit. Apply the
printed snippet and reconnect the client.

```bash
affine-mcp setup --mode extended --profile essentials --client codex
affine-mcp doctor
```

Extended tools use the account session. Native calls always use the
[official workspace key](docs/native-mcp.md). A hosted client's bearer
token or OAuth login authenticates the client to this MCP server separately.

## Search with or without an index

Call `search_workspace` in extended or hybrid mode. With a default workspace,
the following is a complete input.

```json
{"query":"release checklist","limit":10}
```

The default `auto` mode tries AFFiNE's keyword index. If a search provider
is unavailable, as on some self-hosted 0.27.4 installations, the server can
discover pages, check access and search their current text. A successful empty
index result stays empty. Access, authentication and network failures do not
trigger a broader search.

| Need | What to use |
| --- | --- |
| Find a recent edit before reindexing | Use `mode: "local"` to check current page text, including [multilingual text and spacing variations](docs/workspace-search.md#text-and-locations). |
| Prefer exact matches, then related passages | `mode: "hybrid"` ranks locally. This search option works in an extended deployment without an official key. |
| Limit the search to known pages | Supply 1–20 permitted `docIds`. This defaults to a literal scan. Set `mode: "local"` or `"hybrid"` explicitly for ranked matches. |
| Require the server index | `mode: "indexed"` reports an unavailable index without falling back to document downloads. |
| Use only the official MCP credential | `native_search` can check Markdown for supplied `docIds` when the provider is unavailable. Without IDs it cannot enumerate the workspace in this case. |

**Check coverage before concluding there are no matches.** Local discovery
examines up to 100 candidate documents per page. When `coverage.nextCursor`
is present, repeat the same request in the same session with that value in
`cursor`, even if there were no hits. Check `status`, `coverage` and `warnings`
for skipped or truncated content. Local matching reads from AFFiNE and keeps
its optional SQLite index in memory. It does not search file contents.

If your server restricts access to specific documents, supply permitted
`docIds` on every request, including continuations.

[Search modes and limits](docs/workspace-search.md) · [Semantic search in selected pages](docs/semantic-search.md) · [Official search fallback](docs/native-mcp.md#search-without-a-provider)

## Tool Surface

| Workflow | Start here |
| --- | --- |
| Edit a page | Find the block with `find_blocks`, [preview a patch](docs/markdown-patch.md) and pass its `revision` as `expectedRevision` to `patch_doc_markdown`. Check the result with `verify_doc_changes`. |
| Read a large database | Start `read_database_cells` or `export_database_csv` with `offset: 0`. Follow [the next page](docs/database-sync.md#read-or-export-in-pages) with `nextOffset` and the original `pageRevision`. |
| Maintain a database | [Preview upserts or CSV imports](docs/database-sync.md) by external key. Apply with `dryRun: false` and the preview revision. Use `spreadsheetEscaped: true` when reimporting this server's CSV exports. |
| Plan on a canvas | [Convert Mermaid to native elements](docs/mermaid.md), [arrange existing elements](docs/diagrams.md) or build a mind map. |
| Organize a workspace | [Audit duplicates and backlinks](docs/workspace-audit.md), including bookmarks and database link cells. Review the candidates before changing tags, collections or page placement. |
| Migrate data | Use `prepare_external_import` on caller-supplied [documents](docs/integration-documents.md) or [rows](docs/integration-rows.md). Review warnings before writing. |
| Recover content | [Snapshot a page](docs/snapshots.md) for a temporary revert, or [back up selected pages and blobs](docs/workspace-backup.md) with a readable Markdown copy of table cells. Restore creates new pages and remaps links within the selection. |
| Collaborate | [Read comments, check notifications and handle attachments](docs/tool-reference.md). |

A single server process [coordinates writes per workspace](docs/configuration-and-deployment.md#concurrent-writes).
On `STALE_DOCUMENT_REVISION`, read and preview again. Other processes and
AFFiNE editors can still write concurrently. For repeated jobs, enable
[operation receipts](docs/operations.md) and use one ID per intended write.
Check an interrupted write before retrying.

When migrating records, review the warnings from `prepare_external_import`.
Incomplete GitHub labels and Notion relations are omitted so a partial list
cannot replace the complete set stored in an existing row.

Before a Markdown migration, run `export_with_fidelity_report`. Markdown
stores image and attachment links without the files. Reimporting those links
into a new page cannot restore the original attachments. Protect native
backup bundles like the original documents.

### Try a canvas

> Create an edgeless canvas called Release plan. Add Draft, Review, and Ship, then connect them in that order.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-release-plan-dark.png">
  <img src="docs/assets/readme-release-plan-light.png" alt="Release plan canvas with arrows connecting Draft, Review, and Ship" width="760">
</picture>

Use the `canvas` or `full` profile for this example. The illustration renders the shapes and connectors saved by `add_surface_elements` and read back with `get_edgeless_canvas`. [Edgeless canvas cookbook](docs/edgeless-canvas-cookbook.md)

## Docker and HTTP

| Setup | Where the server runs | Guide |
| --- | --- | --- |
| Local stdio | The MCP client starts the CLI on your machine | [Quick start](#quick-start) |
| Docker | A container exposes an authenticated HTTP endpoint | [Docker setup](docs/getting-started.md#path-c-run-from-the-docker-image) |
| Hosted HTTP | Your server serves remote MCP clients over HTTPS | [HTTP mode and OAuth](docs/configuration-and-deployment.md#http-mode-1) |

<details>
<summary>Run a local Docker example</summary>

This self-hosted AFFiNE example publishes the MCP port on loopback. First export
`AFFINE_EMAIL`, `AFFINE_PASSWORD` and a strong, unique `AFFINE_MCP_HTTP_TOKEN`
from your secret manager. Replace the example AFFiNE URL and set the same
MCP token in the client in place of `your-strong-secret`.

```bash
docker run -d \
  -p 127.0.0.1:3000:3000 \
  -e MCP_TRANSPORT=http \
  -e AFFINE_BASE_URL=https://your-affine-instance.com \
  -e AFFINE_EMAIL -e AFFINE_PASSWORD \
  -e AFFINE_MCP_AUTH_MODE=bearer \
  -e AFFINE_MCP_HTTP_TOKEN \
  ghcr.io/dawncr0w/affine-mcp-server:3.22.1
```

Register the HTTP endpoint in a client that accepts an MCP server JSON config.

```json
{
  "mcpServers": {
    "affine": {
      "type": "http",
      "url": "http://127.0.0.1:3000/mcp",
      "headers": {
        "Authorization": "Bearer your-strong-secret"
      }
    }
  }
}
```

Use `/healthz` and `/readyz` for deployment probes. Short-lived Streamable HTTP
clients should send `DELETE /mcp` with their `Mcp-Session-Id` and authorization
headers when finished to release their session. [Docker and health checks](docs/configuration-and-deployment.md#docker) · [HTTP session limits](docs/configuration-and-deployment.md#runtime-limits-and-shutdown)

</details>

If an HTTP server already runs on the same host as a stdio client, connect through
the [private stdio bridge](docs/configuration-and-deployment.md#private-stdio-bridge-for-a-local-http-listener) to reuse it.
The bridge forwards progress as it arrives and returns the matching result even
if the HTTP listener keeps the event stream open.

## Compatibility Matrix

| Component | Supported setup |
| --- | --- |
| Node.js | 20.18.1 minimum, with CI on release lines 20, 22, 24, and 26 |
| AFFiNE Cloud | Signed-in browser session cookie for the external GraphQL connection |
| Self-hosted AFFiNE | Email/password or session cookie. Compatible GraphQL bearer tokens work on deployments that still accept them. |
| Official MCP adapters | Enable MCP for the target workspace and supply its own read-only key in native or hybrid mode. |
| MCP clients | Claude Code, Claude Desktop, Codex CLI, Cursor, and other clients that support stdio or Streamable HTTP |

Realtime sync uses legacy joins on AFFiNE 0.27.4 and batch joins starting with
0.27.5-beta.3. CI runs the end-to-end suite against the pinned AFFiNE `0.27.4` image
and `0.27.5-beta.6` and records the resolved versions. Lifecycle-enabled
workspaces require the protocol-2 override. Writes require a separate
[explicit opt-in on verified servers](docs/protocol2.md). [Realtime compatibility and overrides](docs/configuration-and-deployment.md#websocket-compatibility)

## Control what clients see

Profiles reduce the tools advertised by the active connection. Set
`AFFINE_TOOL_PROFILE` or choose a [setup profile](docs/setup.md).

| Profile | Use it for |
| --- | --- |
| `knowledge`, `read_only` | Focused retrieval or broader inspection and export. OAuth defaults to `read_only`. |
| `essentials`, `core`, `authoring` | Focused page edits, everyday workspace tasks or broader authoring. |
| `project`, `canvas` | Database and project work or visual editing. |
| `automation`, `migration` | Scripted workflows or moving content between systems. |
| `full`, `compact` | All tools for the connection or a shorter list that favors batch operations. Both can include writes. A fresh non-OAuth server defaults to `full` without a saved profile. |

Use [access policies](docs/access-policy.md) to restrict tools, workspaces
or documents, including per-caller rules for OAuth. You can also disable
[groups or individual tools](docs/configuration-and-deployment.md#use-a-tool-profile).
Check `tools/list` for the actual surface. Where enabled, `get_capabilities`
accepts `{"view":"summary"}` for the active profile and counts. The
[manifest](tool-manifest.json) lists all canonical names.

### Keep responses focused

Use compact or outline reads, selective section reads, bounded exports, and
minimal write receipts to keep large documents and edits manageable.

| Need | Example |
| --- | --- |
| Find a heading's block ID | `find_blocks` with `{"docId":"project-notes","query":"Decisions","type":"heading","limit":10}` |
| Read that section in outline form | `read_doc` with `{"docId":"project-notes","view":"outline","section":"heading-block-id"}` |
| Continue a long page | Pass the last returned content block ID as `afterBlockId` with a `limit`. Compare revisions before combining pages. |
| Write several rows together | `update_database_rows` with one `rows` array for all intended edits |
| Align an image on a page | `update_block` with `{"docId":"project-notes","blockId":"image-id","textAlign":"left"}`. [Block alignment](docs/tool-reference.md#block-alignment) |
| Attach a file to a database row | `upload_blob`, then `append_block` with `type: "attachment"` in the database document. Pass the same `sourceId` and file name to the cell. [Attachment workflow](docs/tool-reference.md#database-blocks) |

[Response size controls and revision checks](docs/tool-reference.md#response-size-controls)

If an incomplete workspace snapshot blocks `read_doc`, operators can enable
[content-only reads](docs/tool-reference.md#incomplete-workspace-snapshots)
with `AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT=true`. These results omit tags and
cannot supply a revision for editing. Block edits stop before saving if the
workspace root or page snapshot fails validation.

## Documentation Map

| Guide | Use it to |
| --- | --- |
| [Getting started](docs/getting-started.md) | Sign in and verify your first connection |
| [Client setup](docs/client-setup.md) | Configure your MCP client |
| [Configuration and deployment](docs/configuration-and-deployment.md) | Choose auth, limit tool access, or host the server |
| [Workflow recipes](docs/workflow-recipes.md) | Find complete tool sequences for common tasks |
| [Tool reference](docs/tool-reference.md) | Look up tool behavior, parameters, and output |
| [Edgeless canvas cookbook](docs/edgeless-canvas-cookbook.md) | Build a canvas from working layout examples |

## Verify Your Setup

| Command | Use it to |
| --- | --- |
| `affine-mcp status --json` | Read the effective connection status in JSON |
| `affine-mcp doctor` | Diagnose setup and connectivity problems |
| `affine-mcp repair-doc-properties --workspace-id ID` | [Preview a repair](docs/tool-reference.md#repair-incomplete-document-properties) for incomplete pre-3.8.4 property history |
| `affine-mcp workspaces [--json]` | See accessible workspaces and the saved default |
| `affine-mcp show-config` | Inspect effective settings with secrets redacted |
| `affine-mcp config-path` | Locate the saved config |
| `affine-mcp snippet codex` | Print a registration command that uses the saved login |

You can use `--version`, `--help`, `config-path` and `show-config` offline.
Run `affine-mcp help <command>` to see its options. For example,
`affine-mcp --help doctor` and `affine-mcp doctor --help` both show the diagnostic options.

Snippets for `claude`, `cursor`, or `all` are also available. Add `--env` only when you want
an explicit environment snapshot that can include credentials.
Settings that support saved config resolve in the order environment, saved
config, then defaults. Saved credentials, headers and the GraphQL path apply
only to their saved AFFiNE base URL. When changing servers, provide matching
credentials or log in again. HTTP limits and WebSocket overrides use environment variables only.
[Snippet options](docs/client-setup.md#advanced-explicit-environment-snapshot) · [Environment and advanced connection settings](docs/configuration-and-deployment.md#configuration-precedence) · [First-run troubleshooting](docs/getting-started.md#common-first-run-failures)

## Security and Scope

- Use a dedicated, least-privilege AFFiNE account for unattended deployments. OAuth clients share the configured upstream identity.
- Protect hosted MCP endpoints with HTTPS and authentication. Send bearer tokens in the authorization header. In OAuth mode, a write-capable profile requires `AFFINE_OAUTH_ALLOW_SERVICE_WRITES=true`.
- Keep passwords and session cookies out of source control. For GUI clients, put both `affine-mcp` and `node` on the client's `PATH`. [GUI troubleshooting](docs/client-setup.md#gui-client-path-troubleshooting)
- Use `trash_doc` for recoverable cleanup. Some AFFiNE versions acknowledge `delete_doc` while retaining the body. Use `contentAbsenceVerified` to confirm permanent deletion. [Deletion contract](docs/tool-reference.md#documents)

[Deployment checklist](docs/configuration-and-deployment.md#deployment-checklist) · [Security reporting](SECURITY.md)

## Development

```bash
git clone --branch develop https://github.com/DAWNCR0W/affine-mcp-server.git
cd affine-mcp-server
npm ci
npm run ci
```

Run `node bin/affine-mcp --version` to check the build. To try this checkout
without replacing a global installation, run `node bin/affine-mcp setup`
and register the absolute path to this checkout's `bin/affine-mcp` in place
of the bare command in the printed snippet. For Codex CLI on macOS or Linux,
run this from the project root.

```bash
codex mcp add affine-dev -- node "$PWD/bin/affine-mcp"
```

Use `npm run test:docs` for documentation checks, `npm run test:comprehensive` for the Docker-backed tool
suite, or `npm run test:e2e` for the API and browser suites. Live tests require
a disposable AFFiNE instance. [Contributor guide](CONTRIBUTING.md)

## Release Notes

[Changelog](CHANGELOG.md) · [Release notes](RELEASE_NOTES.md) · [GitHub Releases](https://github.com/DAWNCR0W/affine-mcp-server/releases)

## License

[MIT License](LICENSE)

## Support

[Report an issue](https://github.com/DAWNCR0W/affine-mcp-server/issues) · [AFFiNE documentation](https://docs.affine.pro) · [Glama listing](https://glama.ai/mcp/servers/@DAWNCR0W/affine-mcp-server)

## Acknowledgments

Built for [AFFiNE](https://affine.pro) with the [Model Context Protocol](https://modelcontextprotocol.io) and its [TypeScript SDK](https://github.com/modelcontextprotocol/typescript-sdk).
