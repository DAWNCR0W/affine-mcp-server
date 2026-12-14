<div align="center">

# AFFiNE MCP Server

**Connect your AI client to AFFiNE workspaces.**

Search and edit documents, update databases, and build edgeless canvases with MCP.

[![Release version](https://img.shields.io/badge/version-3.18.0-blue)](https://github.com/DAWNCR0W/affine-mcp-server/releases)
[![CI](https://github.com/DAWNCR0W/affine-mcp-server/actions/workflows/ci.yml/badge.svg)](https://github.com/DAWNCR0W/affine-mcp-server/actions/workflows/ci.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-yellow)](LICENSE)

[Quick start](#quick-start) · [Docker and HTTP](#choose-your-path) · [Tool reference](docs/tool-reference.md) · [Troubleshooting](#verify-your-setup)

</div>

## Quick Start

Use **Node.js 24** for the local CLI. The minimum supported version is **20.18.1**. The server connects to AFFiNE Cloud or a self-hosted AFFiNE instance.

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

**Claude Code**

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

Once connected, ask your client to list the AFFiNE workspaces it can access.

### Try a canvas

> Create an edgeless canvas called Release plan. Add Draft, Review, and Ship, then connect them in that order.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/readme-release-plan-dark.png">
  <img src="docs/assets/readme-release-plan-light.png" alt="Release plan canvas with arrows connecting Draft, Review, and Ship" width="760">
</picture>

The illustration renders the shapes and connectors saved by `add_surface_elements` and read back with `get_edgeless_canvas`. [Edgeless canvas cookbook](docs/edgeless-canvas-cookbook.md)

## Overview

The MCP server uses the workspace permissions of the configured AFFiNE account
and returns structured results that a client can use in its next tool call.

<details>
<summary>How requests reach AFFiNE</summary>

```mermaid
flowchart LR
    client["MCP client"] -->|"stdio or HTTP"| server["AFFiNE MCP Server"]
    server -->|"GraphQL, REST, WebSocket"| affine["AFFiNE Cloud or self-hosted"]
```

</details>

With one server process, writes are coordinated per workspace. Pass the revision
from a document read as `expectedRevision` to reject edits based on stale
content. [Concurrent writes](docs/configuration-and-deployment.md#concurrent-writes)

## Choose Your Path

| Setup | Where the server runs | Guide |
| --- | --- | --- |
| Local stdio | The MCP client starts the CLI on your machine | [Quick start](#quick-start) |
| Docker | A container exposes an authenticated HTTP endpoint | [Docker setup](docs/getting-started.md#path-c-run-from-the-docker-image) |
| Hosted HTTP | Your server serves remote MCP clients over HTTPS | [HTTP mode and OAuth](docs/configuration-and-deployment.md#http-mode) |

<details>
<summary>Run a local Docker example</summary>

This self-hosted AFFiNE example publishes the MCP port on loopback. Replace the
AFFiNE credentials and use a strong, unique MCP bearer token.

```bash
docker run -d \
  -p 127.0.0.1:3000:3000 \
  -e MCP_TRANSPORT=http \
  -e AFFINE_BASE_URL=https://your-affine-instance.com \
  -e AFFINE_EMAIL=you@example.com \
  -e AFFINE_PASSWORD=your-password \
  -e AFFINE_MCP_AUTH_MODE=bearer \
  -e AFFINE_MCP_HTTP_TOKEN=your-strong-secret \
  ghcr.io/dawncr0w/affine-mcp-server:3.18.0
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

## Compatibility Matrix

| Component | Supported setup |
| --- | --- |
| Node.js | 20.18.1 minimum, with CI on release lines 20, 22, 24, and 26 |
| AFFiNE Cloud | Signed-in browser session cookie for the external GraphQL connection |
| Self-hosted AFFiNE | Email/password or session cookie. Compatible GraphQL bearer tokens work on deployments that still accept them. |
| MCP clients | Claude Code, Claude Desktop, Codex CLI, Cursor, and other clients that support stdio or Streamable HTTP |

Realtime sync uses legacy joins on AFFiNE 0.27.4 and batch joins starting with
0.27.5-beta.3. CI runs the end-to-end suite against the pinned AFFiNE `0.27.4` image
and `0.27.5-beta.6` and records the resolved versions. Lifecycle-enabled
workspaces require the protocol-2 override. Writes require a separate
[explicit opt-in on verified servers](docs/protocol2.md). [Realtime compatibility and overrides](docs/configuration-and-deployment.md#websocket-compatibility)

## Tool Surface

For ongoing workspace maintenance, [audit broken references and duplicate pages](docs/workspace-audit.md), [rank matching passages locally](docs/semantic-search.md), or [back up and restore selected pages and blobs](docs/workspace-backup.md). Restore creates new pages and remaps links within the selection. The bundle contains private document data, so store it with the same protections as the originals.

Use `prepare_external_import` with [document exports](docs/integration-documents.md) from Obsidian, Notion, Google Docs or Confluence, or [record exports](docs/integration-rows.md) from GitHub, Sheets, Jira or Notion. It converts caller-provided data locally. Review the warnings and preview the destination changes before writing.

For repeated writes, enable [operation receipts](docs/operations.md). Use a new operation ID for each intended write and check the original receipt after an interrupted request. [Temporary snapshots](docs/snapshots.md) support an explicit, revision-checked revert within a running server.

- [Patch selected text blocks](docs/markdown-patch.md) without replacing the surrounding page.
- [Sync a database by external key](docs/database-sync.md) from records or CSV. Review changes before applying them.
- [Create editable diagrams and arrange existing elements](docs/diagrams.md) with [supported Mermaid syntax](docs/mermaid.md).

| Workflow | What you can do |
| --- | --- |
| Documents | Find, read, tag, move, publish, and export pages. Create native blocks from Markdown, compose pages from sections, or instantiate native templates. |
| Databases | Compose tables from intent, query and edit rows, and update columns, select options, and view settings. |
| Edgeless canvas | Arrange frames, notes, and images. Add shapes and connectors, then read back geometry and ownership. |
| Workspace organization | Browse linked documents, manage collections and custom properties, and create workspace blueprints. |
| Collaboration | Read and manage comments, check notifications, and work with blob attachments. |

The [edgeless cookbook](docs/edgeless-canvas-cookbook.md) shows a canvas assembled
from frames, connectors, and native notes. See the [tool reference](docs/tool-reference.md)
for supported operations and exact arguments.

Use `export_with_fidelity_report` before a Markdown migration. Markdown stores
image references without the files. A new document imports these links as
bookmarks. Replacing content in the original document can reuse its native
images. Markdown cannot restore attachment blocks or their metadata from links.

### Control what clients see

| Profile | Surface |
| --- | --- |
| `full` | Complete tool surface. Default outside OAuth mode. |
| `authoring` | Writing and editing tools for content authors. |
| `core` | Everyday workspace discovery, document editing, tags, and database tasks. |
| `read_only` | Discovery, reading, inspection, and exports. Default in OAuth mode. |
| `compact` | Full permissions with five single-item tools hidden in favor of batch calls. |

For clients with a small context window, start with `AFFINE_TOOL_PROFILE=core`.
For a smaller tool list, use `affine-mcp setup` and choose `essentials`, `knowledge`, `project`, `canvas`, `automation`, or `migration`. See [guided setup](docs/setup.md). [Workspace search](docs/workspace-search.md) automatically searches readable documents when the AFFiNE index is unavailable. Use local or hybrid search without a search provider or document IDs. [Official MCP integration](docs/native-mcp.md) uses a separate workspace key. [Access policies](docs/access-policy.md) restrict what each server can expose.

Use `read_only` for inspection and export. The `compact` profile keeps write access.

Set `AFFINE_TOOL_PROFILE` and limit individual operations further with
`AFFINE_DISABLED_GROUPS` or `AFFINE_DISABLED_TOOLS`. [Profile reference and migration examples](docs/configuration-and-deployment.md#use-a-tool-profile)

Use `tools/list` to inspect the tools a client can call. `get_capabilities`
reports feature support and the currently enabled tool names. The
[tool manifest](tool-manifest.json) lists the canonical names. Pass
`{"view":"summary"}` for the active profile and tool counts.

### Keep responses focused

Use compact or outline reads, selective section reads, bounded exports, and
minimal write receipts to keep large documents and edits manageable.

| Need | Example |
| --- | --- |
| Find a heading's block ID | `find_blocks` with `{"docId":"project-notes","query":"Decisions","type":"heading","limit":10}` |
| Read that section in outline form | `read_doc` with `{"docId":"project-notes","view":"outline","section":"heading-block-id"}` |
| Write several rows together | `update_database_rows` with one `rows` array for all intended edits |
| Attach a file to a database row | `upload_blob`, then `append_block` with `type: "attachment"` in the database document. Pass the same `sourceId` and file name to the cell. [Attachment workflow](docs/tool-reference.md#database-blocks) |

[Response size controls and revision checks](docs/tool-reference.md#response-size-controls)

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
| `affine-mcp workspaces [--json]` | See accessible workspaces and the saved default |
| `affine-mcp show-config` | Inspect effective settings with secrets redacted |
| `affine-mcp config-path` | Locate the saved config |
| `affine-mcp snippet codex` | Print a registration command that uses the saved login |

Use `affine-mcp help <command>` for subcommand options. Snippets for
`claude`, `cursor`, or `all` are also available. Add `--env` only when you want
an explicit environment snapshot that can include credentials.
Settings that support saved config resolve in the order environment, saved
config, then defaults. Saved credentials, headers and the GraphQL path apply
only to their saved AFFiNE base URL. When changing servers, provide matching
credentials or log in again. HTTP limits and WebSocket overrides use environment variables only.
[Snippet options](docs/client-setup.md#advanced-explicit-environment-snapshot) · [Environment and advanced connection settings](docs/configuration-and-deployment.md#configuration-precedence) · [First-run troubleshooting](docs/getting-started.md#common-first-run-failures)

## Security and Scope

- Use a dedicated, least-privilege AFFiNE account for unattended deployments. This server accesses server-backed workspaces. Browser-local workspaces stay in the browser.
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

Run the built server with `node dist/index.js`. Use `npm run test:docs` for
documentation checks, `npm run test:comprehensive` for the Docker-backed tool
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
