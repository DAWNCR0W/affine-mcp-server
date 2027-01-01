# Configuration and Deployment

This guide covers configuration precedence, environment variables, auth strategy, Docker, HTTP mode, and least-privilege deployment patterns.

## Configuration precedence

The server resolves configuration in this order:

1. Environment variables
2. Saved config file at `$XDG_CONFIG_HOME/affine-mcp/config` when `XDG_CONFIG_HOME` is set, otherwise `~/.config/affine-mcp/config`
3. Built-in defaults

This precedence applies to the settings loaded by `loadConfig`. Those settings
can be supplied as environment variables or saved as `KEY=value` lines in the
config file. Some consumers intentionally read environment variables directly
at process start; the tables below label those environment-only flags. An
environment-only flag never comes from the saved config, even when its name
looks like a core setting. Environment values override saved values for
`loadConfig` keys, and the CLI diagnostics report the source selected for each
resolved core option.

Authentication credentials are resolved as one source-scoped group. If the
environment provides any of `AFFINE_API_TOKEN`, `AFFINE_COOKIE`,
`AFFINE_EMAIL`, or `AFFINE_PASSWORD`, saved authentication credentials are not
mixed into that environment configuration. An `Authorization` or `Cookie`
entry in an environment-provided `AFFINE_HEADERS_JSON` also selects the
environment authentication group. Non-authentication headers from saved
configuration remain available when no environment `AFFINE_HEADERS_JSON`
replaces them.

Auth priority within the active configuration:

1. `AFFINE_API_TOKEN`
2. `AFFINE_COOKIE`
3. A Bearer `Authorization` header in `AFFINE_HEADERS_JSON`
4. A `Cookie` header in `AFFINE_HEADERS_JSON`
5. `AFFINE_EMAIL` and `AFFINE_PASSWORD`

This priority is applied only within the selected environment or saved-config
group. For example, environment email/password credentials take precedence
over an older saved API token or session cookie.

Saved credentials, custom headers and the saved GraphQL path are scoped to
the saved AFFiNE base URL. An environment override that selects a different
server needs its own credentials. Run `login` for the new endpoint before
switching workspaces there.

Header names are case-insensitive. The MCP runtime, `status`, `doctor`, and `show-config` use the same resolution, including header-only credentials. Diagnostic output redacts credential values.

Email/password authentication is process-scoped. Concurrent HTTP MCP sessions
share one sign-in attempt and the resulting cookie. In the default `async`
mode, the server starts authentication once the transport is ready. Backend
operations wait for authentication to finish. A failed login is returned to
every waiting operation. A later request can start a fresh sign-in attempt after
a five-second cooldown. The server refreshes password-based sessions before
cookie expiry. Set credentials from the deployment again when an explicitly
configured token or cookie expires.

Bearer and cookie credentials are mutually exclusive on outbound requests.
Explicit `sign_in` replaces the current client credential with its session
cookie, while setting a bearer credential removes any cookie header.

### Diagnostic scope

`affine-mcp doctor` checks the resolved configuration and effective tool
filters. Extended and hybrid mode verify account authentication, GraphQL, and
the selected workspace's membership and realtime root access when a default
workspace is configured. Native and hybrid mode also check the official AFFiNE
workspace MCP endpoint and discover its tools. For HTTP deployments, `doctor`
checks HTTP exposure and checks issuer discovery and signing-key reachability
when OAuth is enabled. Runtime-only proxy, WebSocket and HTTP settings are
validated by the components that use them.

## Environment variables

### Core configuration (`loadConfig` and saved config)

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `AFFINE_BASE_URL` | No | `http://localhost:3010` | Base URL for AFFiNE Cloud or self-hosted AFFiNE; remote destinations must use HTTPS |
| `AFFINE_ALLOW_INSECURE_HTTP` | No | `false` | Explicitly allow a remote plain-HTTP AFFiNE URL on a trusted private network only |
| `AFFINE_GRAPHQL_PATH` | No | `/graphql` | Override only if your AFFiNE deployment uses a custom GraphQL path |
| `AFFINE_HEADERS_JSON` | No | none | JSON object of additional string headers sent to AFFiNE; built-in token/cookie auth takes priority |
| `AFFINE_WORKSPACE_ID` | No | unset | Sets the default workspace used when a tool call omits `workspaceId`; login may save a selected workspace, and an explicit per-call `workspaceId` can override it |
| `AFFINE_LOGIN_AT_START` | No | `async` | For email/password mode, `sync` requires a successful login before the transport starts. OAuth always uses `async`; native mode uses the workspace MCP key. |

### Environment-only process controls

These values are read directly from the process environment and are not read
from the saved config file:

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `AFFINE_CLIENT_VERSION` | No | `0.26.0` | AFFiNE web-client version sent as the `x-affine-version` header on GraphQL/REST requests. Servers that gate on client version reject sign-in with `403 UNSUPPORTED_CLIENT_VERSION` when it is too low; raise this if your deployment pins a higher minimum. Also used as the fallback override for `AFFINE_WS_CLIENT_VERSION`; an explicit value below `0.27.5-0` is rejected by batch servers |
| `XDG_CONFIG_HOME` | No | `~/.config` | Changes the parent directory used for the saved `affine-mcp/config` file |

### Blob upload and download safeguards

These controls are environment-only and are not read from the saved config file.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `AFFINE_BLOB_UPLOAD_MAX_BYTES` | No | `26214400` (25 MiB) | Maximum decoded payload size accepted by `upload_blob` |
| `AFFINE_BLOB_UPLOAD_TIMEOUT_MS` | No | `30000` | Maximum time allowed for upload authentication and the multipart request |
| `AFFINE_BLOB_UPLOAD_RESPONSE_MAX_BYTES` | No | `1048576` (1 MiB) | Maximum AFFiNE response body size read after an upload |
| `AFFINE_BLOB_UPLOAD_FILE_ROOTS` | No | unset (disabled) | Absolute directories, separated by the platform path delimiter (`:` on Linux/macOS, `;` on Windows), from which `upload_blob` may read files passed as `filePath`. Each entry must be an existing directory at startup |
| `AFFINE_BLOB_DOWNLOAD_MAX_BYTES` | No | `26214400` (25 MiB) | Largest `maxBytes` accepted by `get_blob`. When set, it is also the default of calls with `outputPath` or `metadataOnly`, which do not return the content |
| `AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS` | No | `30000` | Maximum time allowed for download authentication and the complete response |
| `AFFINE_BLOB_DOWNLOAD_FILE_ROOTS` | No | unset (disabled) | Absolute directories, separated by the platform path delimiter, into which `get_blob` may save blobs passed an `outputPath`. Each entry must be an existing directory at startup |

`upload_blob` treats content as UTF-8 by default and preserves it exactly, including leading and trailing whitespace. Binary callers must pass `encoding: "base64"`; Base64 input is validated for canonical padding before it is decoded. ASCII whitespace inside explicit Base64 input is ignored.

`upload_blob` can also read a file from the server host with `filePath` instead of `content`, so binary files do not have to pass through the client as Base64. This is disabled until `AFFINE_BLOB_UPLOAD_FILE_ROOTS` is set. The path must be absolute; it is resolved with `realpath`, so symlinks and `..` segments cannot leave the allowed directories, and it must name a regular file no larger than `AFFINE_BLOB_UPLOAD_MAX_BYTES`. The file is streamed to AFFiNE without Base64 decoding. `filename` defaults to the file's basename and `contentType` to a guess from common extensions.

Every client that can call `upload_blob` can read any file under the configured roots and store it in a workspace it can write to. In HTTP mode that includes remote clients, so point the roots at dedicated upload directories, never at a home directory or `/`.

On Linux the opened file is checked against the roots through `/proc/self/fd`, so swapping a path component during the upload cannot redirect it. Other platforms, and Linux without `/proc`, fall back to an inode comparison that a local user with write access to a directory inside a root can race. Keep the roots and their parent directories writable only by trusted users. This is an administrative trust requirement, not a sandbox for hostile local writers. Keep uploaded files unchanged until the call finishes: growth is excluded at the checked length and truncation fails the request.

`get_blob` can save a blob to a file on the server host with `outputPath`, for example to assemble a PDF from photos stored in AFFiNE, instead of returning the bytes to the client. This is disabled until `AFFINE_BLOB_DOWNLOAD_FILE_ROOTS` is set:

```bash
AFFINE_BLOB_DOWNLOAD_FILE_ROOTS=/srv/affine-mcp/downloads
```

```json
{ "workspaceId": "<workspace-id>", "key": "affine://blob/<key>", "outputPath": "/srv/affine-mcp/downloads/trip/photo-1.jpg" }
```

The result holds only `{ workspaceId, key, contentType, size, sha256, path }`. Use an absolute path without `..` segments. Symlinks must resolve to an existing target inside a configured root. Missing parent directories are created inside the root. An existing directory, or a path ending in a separator, receives a file named after the blob key. Keys containing a path separator need an explicit file name. The body streams to disk under the same `maxBytes` limit as inline reads. By default the server creates the file exclusively. With `overwrite: true`, it replaces the file after downloading to a temporary file in the same directory. A failed download removes the file it created and leaves an existing file unchanged.

File output requires the `full` or `compact` tool profile. Disabling the `write`, `destructive`, or `blobs.write` group also disables `outputPath`. OAuth deployments additionally require `AFFINE_OAUTH_ALLOW_SERVICE_WRITES=true`. These restrictions preserve inline reads wherever `get_blob` is available. The tool advertises `readOnlyHint: false` and `destructiveHint: true` only when file output is enabled.

When enabled, any client with access to `get_blob`, including remote HTTP clients, can save blobs it can read under the download roots and replace files there with `overwrite`. On POSIX, files are created with mode `0600` and new directories with mode `0700`. On Windows, restrict access using directory ACLs. Use dedicated output roots that other services do not read as code or configuration. Give write access to the roots and their parent directories only to trusted local users. Concurrent calls for the same destination are serialized within one server process.

### Upstream response safeguards

GraphQL, sign-in, workspace creation, and readiness requests keep their timeout
active until the complete response body is consumed and limit responses to
16 MiB. `upload_blob` uses the separately configurable timeout and response
limit above.

`get_blob` limits downloaded content to 10 MiB by default; its `maxBytes` argument
can lower that limit or raise it to at most 25 MiB. `AFFINE_BLOB_DOWNLOAD_MAX_BYTES`
replaces that maximum. Inline calls then default to 10 MiB or the configured
maximum, whichever is smaller, and calls with `outputPath` or `metadataOnly` to
the configured maximum. Authentication and download share a 30-second
deadline, or `AFFINE_BLOB_DOWNLOAD_TIMEOUT_MS`. It accepts blob keys, not arbitrary download URLs,
and follows at most one storage redirect issued by the configured AFFiNE
server. Trust that server and its configured object storage destinations.
Credentials and custom AFFiNE headers are never forwarded across origins.
Redirect URLs with embedded credentials, HTTPS-to-HTTP downgrades, and
cross-origin plain HTTP (except between loopback servers) are rejected.

### Authentication

| Variable | Use when | Notes |
| --- | --- | --- |
| `AFFINE_API_TOKEN` | A legacy or compatible AFFiNE deployment accepts GraphQL bearer tokens | AFFiNE 0.27+ removed the legacy personal-access-token API; this server cannot generate one |
| `AFFINE_COOKIE` | Reuse browser-authenticated state, including AFFiNE Cloud | Copy the complete Cookie request header only from a trusted local browser session |
| `AFFINE_EMAIL` | Self-hosted email/password sign-in | Recommended for current self-hosted AFFiNE; must be paired with `AFFINE_PASSWORD` |
| `AFFINE_PASSWORD` | Self-hosted email/password sign-in | Use a dedicated least-privilege account for unattended deployments |

### Official MCP and saved preferences

| Variable | Purpose |
| --- | --- |
| `AFFINE_MCP_MODE` | Select extended (default), native, or hybrid. The environment overrides the saved [setup](setup.md) mode. |
| `AFFINE_NATIVE_MCP_TOKEN` | Separate workspace credential for [official MCP](native-mcp.md) requests in native and hybrid modes. |

When the token variable is absent, the saved key is used only if the normalized AFFiNE base URL and workspace ID both match the saved configuration. Changing either requires a matching credential. Keep explicit `--env` snippets private because they can include credentials.

### Tool filtering

The profile can be saved by setup. Environment overrides and the remaining controls below are configured at launch.

| Variable | Purpose |
| --- | --- |
| `AFFINE_TOOL_PROFILE` | Override the [setup](setup.md) profile. Choose full, compact, read_only, core, authoring, essentials, knowledge, project, canvas, automation, or migration. |
| `AFFINE_ALLOWED_WORKSPACES` | Optional comma-separated workspace IDs. See [access policy](access-policy.md). |
| `AFFINE_ALLOWED_DOCUMENTS` | Comma-separated `workspaceId/docId` pairs. A bare document ID uses the sole allowed workspace or the configured default workspace. Hides unscoped operations. |
| `AFFINE_ALLOWED_TOOLS` | Comma-separated tool names, further restricted by profile and denied groups. |
| `AFFINE_SEMANTIC_OLLAMA_URL` | Optional loopback Ollama URL for [semantic search](semantic-search.md). Used only when explicitly requested. |
| `AFFINE_SEMANTIC_OLLAMA_MODEL` | Local embedding model served by that Ollama instance. |
| `AFFINE_OPERATION_DIR` | Absolute private directory for [durable operation receipts](operations.md). Required for operation IDs and status lookups. |
| `AFFINE_CALLER_POLICIES_JSON` | Optional [per-subject restrictions](caller-policies.md) for verified HTTP OAuth callers. |
| `AFFINE_WS_PROTOCOL_2_WRITES` | Opt in to verified lifecycle writes on a compatible deployment. |
| `AFFINE_DISABLED_GROUPS` | Environment-only comma-separated tool groups to disable |
| `AFFINE_DISABLED_TOOLS` | Environment-only exact canonical tool names to disable |

### HTTP mode

These HTTP mode settings are `loadConfig` keys and can be supplied in the
saved config file. The environment-only HTTP and runtime controls are listed in
the separate environment-only controls table immediately below. This includes
the transport, HTTP bind/auth/origin values, and all OAuth settings shown here.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `MCP_TRANSPORT` | No | `stdio` | Set to `http`; `streamable` and legacy `sse` are accepted aliases |
| `PORT` | No | `3000` | Commonly injected by container platforms |
| `AFFINE_MCP_AUTH_MODE` | No | `bearer` | `bearer` or `oauth` |
| `AFFINE_MCP_HTTP_HOST` | No | `127.0.0.1` | Use `0.0.0.0` in containers; non-loopback bearer listeners require authentication |
| `AFFINE_MCP_HTTP_ALLOWED_ORIGINS` | No | none | Comma-separated list for browser clients |
| `AFFINE_MCP_HTTP_ALLOW_ALL_ORIGINS` | No | `false` | Testing only; rejected in OAuth mode |
| `AFFINE_MCP_HTTP_TOKEN` | Required for non-loopback bearer mode | none | Shared bearer token for `/mcp`, `/sse`, and `/messages` |
| `AFFINE_MCP_PUBLIC_BASE_URL` | Required in OAuth mode | none | Public base URL for this MCP server |
| `AFFINE_OAUTH_ISSUER_URL` | Required in OAuth mode | none | OAuth issuer discovery URL |
| `AFFINE_OAUTH_SCOPES` | No | `mcp` | Scopes advertised for OAuth-protected access |
| `AFFINE_OAUTH_CLOCK_SKEW_SECONDS` | No | `60` | Positive integer tolerance for OAuth token timestamps |
| `AFFINE_OAUTH_ALLOW_SERVICE_WRITES` | No | `false` | Explicitly acknowledge write-capable tools using the shared AFFiNE service identity |

The following HTTP, proxy, and runtime controls are environment-only. They are
read when the HTTP server, proxy, or WebSocket client starts and are not read
from the saved config file:

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `AFFINE_MCP_HTTP_PROXY_URL` | No | `http://127.0.0.1:${PORT:-3000}/mcp` | Loopback Streamable HTTP endpoint used by `affine-mcp-http-proxy` |
| `AFFINE_MCP_HTTP_PROXY_TIMEOUT_MS` | No | `60000` | Complete proxy response deadline, including its body; integer from `100` to `300000` |
| `AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED` | No | `false` | Unsafe opt-in for an unauthenticated non-loopback bearer listener |
| `AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN` | No | `false` | Deprecated compatibility mode for `?token=` clients; prefer the `Authorization` header |
| `AFFINE_MCP_HTTP_BODY_LIMIT` | No | `4mb` | Maximum JSON request body size; accepts bytes, `kb`, or `mb` from `1kb` through `64mb` |
| `AFFINE_MCP_HTTP_MAX_SESSIONS` | No | `32` | Maximum combined Streamable HTTP and legacy SSE sessions, including pending initialization |
| `AFFINE_MCP_HTTP_SESSION_IDLE_TIMEOUT_MS` | No | `1800000` (30 minutes) | Close sessions that receive no MCP activity for this duration in milliseconds |
| `AFFINE_MCP_HTTP_SHUTDOWN_TIMEOUT_MS` | No | `10000` | Deadline before remaining HTTP connections are forcibly closed |

### WebSocket compatibility

These controls are environment-only and are not read from the saved config file.

| Variable | Required | Default | Notes |
| --- | --- | --- | --- |
| `AFFINE_READ_DOC_ALLOW_INCOMPLETE_ROOT` | No | `false` | Set to `true` to allow [content-only reads](tool-reference.md#incomplete-workspace-snapshots) of complete pages when the workspace root has pending Yjs updates. |
| `AFFINE_WS_JOIN_MODE` | No | `auto` | Environment-only `auto`, `legacy`, or `batch`. Auto uses batch for `0.27.5-beta.3` and later beta releases, stable `0.27.5+`, and date-form canaries from `2026.11.25` onward. Older `0.27.5` prereleases fail with `sync_version_unsupported`. Date-form canaries before `2026.9.8` use legacy; intermediate dates and missing, invalid, or unreachable metadata fall back to legacy with an override hint on timeout. Force batch only for a known beta.3-compatible server when a proxy hides `/info`. |
| `AFFINE_WS_PROTOCOL_VERSION` | No | `1` | Environment-only batch sync protocol `1` or `2`. Protocol 1 matches the 0.27.5-beta.3 web client and requires an inactive workspace lifecycle. Protocol 2 requires lifecycle activation. It defaults to read-only. See [verified lifecycle writes](protocol2.md) for explicit opt-in and version requirements. No migration is activated automatically. |
| `AFFINE_WS_CLIENT_VERSION` | No | `AFFINE_CLIENT_VERSION` (else batch `0.27.5`, legacy `0.26.0`) | Environment-only AFFiNE web-client version sent on join. This overrides `AFFINE_CLIENT_VERSION`; batch servers require `>=0.27.5-0`. Raising the version alone does not change the join mode. |
| `AFFINE_WS_INFO_TIMEOUT_MS` | No | `2000` | Environment-only milliseconds allowed for one `/info` compatibility probe, including its response body. A probe that runs out of time counts as unavailable metadata and selects legacy. |
| `AFFINE_WS_CONNECT_TIMEOUT_MS` | No | `10000` | Environment-only milliseconds to wait for a workspace socket connection, after optional discovery (at most `AFFINE_WS_INFO_TIMEOUT_MS`) |
| `AFFINE_WS_ACK_TIMEOUT_MS` | No | `10000` | Environment-only milliseconds to wait for a workspace socket acknowledgement. Automatic registration reads share this budget across all attempts and delays. |

Use whole milliseconds from 1 to 2,147,483,647 for the three WebSocket timeout
settings above. Invalid values fall back to the documented defaults. If the
compatibility string is missing or unrecognized, the result stays cached for
five seconds. The next connection after expiry triggers a new discovery request.

Discovery requests use the same resolved upstream Cookie/Bearer credentials as the socket, only at the server origin, with redirects blocked. Inbound MCP HTTP/OAuth client credentials are never used for discovery. Concurrent probes share one request per origin and upstream credential identity. Recognized versions stay cached for 60 seconds. Each process caches up to 100 decisions. Each probe, including its response body, has a separate `AFFINE_WS_INFO_TIMEOUT_MS` budget (2 seconds by default, enough for a fresh TLS round trip through a CDN), so a healthy legacy socket does not wait for the full connection timeout and a stalled `/info` costs at most one budget per cache period. Discovery responses over 64 KiB follow the same unavailable-metadata fallback.

Batch joins subscribe to the workspace root and each document before reads, in batches of up to 100 entries. Subscriptions are scoped to the socket and reset after disconnect or `NOT_IN_SPACE`. On a batch document read that returns `NOT_IN_SPACE`, the client renews the subscription and retries the read once within the original timeout. It never replays a write for this error. Short-lived tool sockets do not reconnect automatically. Protocol-1 pushes send `intent: create` for both new documents and existing-document updates, matching AFFiNE's legacy upsert semantics.

A join timeout names the event, client version, and protocol. Check `/info` visibility and `AFFINE_WS_JOIN_MODE` before increasing the timeout. `sync_version_rejected` means the join was not accepted (check the client-version requirement); `sync_version_unsupported` means the server advertises an unverified pre-beta.3 batch generation; beta.2 is not supported. `sync_protocol_mismatch` means the server omitted or echoed another protocol. The batch override explicitly assumes the beta.3 contract and does not enable beta.2 support. `WORKSPACE_SYNC_UNAVAILABLE` means the selected protocol does not match workspace lifecycle activation. Confirm the server state before changing `AFFINE_WS_PROTOCOL_VERSION`.

## Auth strategy matrix

| Environment | Recommended auth | Why |
| --- | --- | --- |
| AFFiNE Cloud + stdio | Browser session cookie or saved config from `affine-mcp login` | Cloud programmatic sign-in is blocked by Cloudflare |
| AFFiNE Cloud + HTTP | Browser session cookie plus bearer or OAuth at the MCP layer | MCP caller auth and AFFiNE backend auth remain separate |
| Self-hosted + stdio | Email/password or a session cookie | Supported by current AFFiNE without the removed token API |
| Self-hosted + HTTP | Dedicated-account email/password or a session cookie | Suitable for shared backend service identity deployments |

Important note for AFFiNE Cloud:

- Programmatic email/password sign-in to `/api/auth/sign-in` is not supported because Cloudflare blocks those requests
- AFFiNE's built-in MCP credentials authenticate its own workspace-scoped MCP endpoint and are not interchangeable with this external server's GraphQL credentials

## Docker

Prebuilt images are published to GHCR:

- `ghcr.io/dawncr0w/affine-mcp-server:latest`
- `ghcr.io/dawncr0w/affine-mcp-server:3.22.1`

Example:

```bash
docker run -d \
  -p 3000:3000 \
  -e MCP_TRANSPORT=http \
  -e AFFINE_BASE_URL=https://your-affine-instance.com \
  -e AFFINE_EMAIL=you@example.com \
  -e AFFINE_PASSWORD=your-password \
  -e AFFINE_MCP_AUTH_MODE=bearer \
  -e AFFINE_MCP_HTTP_TOKEN=your-strong-secret \
  ghcr.io/dawncr0w/affine-mcp-server:3.22.1
```

Health endpoints:

- `/healthz`
- `/readyz`

## HTTP mode

HTTP mode exposes:

- `/mcp` - Streamable HTTP MCP endpoint protected by the configured MCP auth mode
- `/sse` - SSE endpoint for older-compatible clients protected by the configured MCP auth mode
- `/messages` - message endpoint for older-compatible clients protected by the configured MCP auth mode
- `/healthz` - unauthenticated process liveness probe for trusted platform checks
- `/readyz` - unauthenticated readiness probe. Extended mode probes the configured AFFiNE GraphQL endpoint. Native mode discovers official workspace MCP tools. Hybrid mode checks both. Probes use their configured endpoints and block redirects.

`/readyz` also checks issuer discovery and signing keys in OAuth mode. It
returns `503` with the failing component (`oauth`, `affine-graphql`, or
`affine-mcp`). Keep both diagnostic routes private to your load balancer or
trusted monitoring network.

OAuth HTTP sessions with a verified `sub` accept refreshed tokens for the
same subject. Without `sub`, the original verified token identifies the
session. A new token needs a new session. A configured caller map requires
`sub` on every token.

### Runtime limits and shutdown

Across stdio and HTTP transports, each tool call accepts at most 20,000 nested
object members and array elements in total. This input-cost ceiling is checked
before tool-schema validation and handler execution, including fields a tool
would otherwise ignore. Calls above the ceiling are rejected without running
the tool; split large batches or rich-text payloads into smaller calls. This
ceiling supplements the HTTP body-size limit and does not replace each tool's
own row, element, or table-size limits.

The HTTP transport limits JSON request bodies and the number of active sessions
to prevent accidental resource exhaustion. Both Streamable HTTP and legacy SSE
sessions, including pending initialization, count toward
`AFFINE_MCP_HTTP_MAX_SESSIONS` (default `32`). New sessions receive a
`503` response with `Retry-After` and JSON-RPC error `-32002` when the limit is
reached. The message reports occupied slots against the configured maximum,
with separate established and initializing session counts. Established sessions
include idle sessions; this is a session limit, not a concurrent request limit.
Existing session traffic refreshes its idle deadline, and inactive sessions are closed after
`AFFINE_MCP_HTTP_SESSION_IDLE_TIMEOUT_MS` (default `1800000`, or 30 minutes).

For short-lived Streamable HTTP clients such as cron jobs, send `DELETE /mcp`
with the session's `Mcp-Session-Id` and authentication headers when work finishes,
including error cleanup. Closing the client process or an HTTP connection alone
does not terminate its server-side session. Legacy SSE sessions are released
when their SSE connection closes.

If capacity errors occur, check that clients terminate or reuse their sessions
and that the idle timeout matches their usage. Long idle timeouts allow abandoned
sessions to accumulate. Increase `AFFINE_MCP_HTTP_MAX_SESSIONS` only when the
expected concurrent session count and available memory justify it; a higher cap
does not replace client cleanup.

On `SIGINT` or `SIGTERM`, the server stops accepting connections and closes MCP
transports concurrently. If a connection prevents graceful shutdown beyond
`AFFINE_MCP_HTTP_SHUTDOWN_TIMEOUT_MS`, the remaining HTTP connections are
forcibly closed. Invalid runtime limit values and listen errors fail startup
instead of leaving a partially running process.

### Concurrent writes

Run one HTTP MCP server and point every writing client at that listener. Clients
that require stdio can each run the existing `affine-mcp-http-proxy` bridge; see
[client setup](client-setup.md#reuse-a-local-http-listener-from-stdio-clients).
All sessions in that server share a FIFO queue per AFFiNE workspace. The queue
covers the entire tool operation, including loading snapshots, validation,
workspace metadata changes, and persistence. `read_doc` and `get_doc_revision`
use the same queue so their revisions follow earlier coordinated writes. Different
workspaces can run concurrently.

This boundary is one MCP server process. Separate full stdio servers, multiple
HTTP replicas, and the native AFFiNE editor do not share this queue. Route all
coordinated writers through one listener; session affinity alone is insufficient
when writers for a workspace can reach different replicas. Yjs still merges
external updates, but the upstream push API provides no compare-and-swap or
cross-process isolation. Composite operations are serialized, not database
transactions: existing partial/uncertain-write responses still apply.

For edits derived from a previous read, pass the revision from `read_doc` or
`get_doc_revision` as `expectedRevision` on a document content mutation, such as block, table,
database, mindmap, title, Markdown, or document deletion tools. Supported tools
advertise the optional field in `tools/list`:

```json
{
  "name": "update_block",
  "arguments": {
    "workspaceId": "workspace-id",
    "docId": "document-id",
    "blockId": "paragraph-id",
    "text": "Revised text",
    "expectedRevision": "<64-character revision returned by read_doc>"
  }
}
```

The comparison occurs inside the workspace queue before the tool runs. A
mismatch returns `isError: true`, code `STALE_DOCUMENT_REVISION`, and
`retryable: false`, with the expected/current revision in `details`. Read again
and reconcile the edit before resubmitting. The token covers the primary
document's full Yjs state, including deletions, and its presence in the workspace
document registry. Removing that entry invalidates old tokens even if AFFiNE
retains the deleted content snapshot. The token does not cover workspace
tags, folders, collections, or other documents touched by a composite tool.
Workspace metadata, comments, custom properties, publication, and document
hierarchy tools are still serialized but do not advertise this content token.
It is a content precondition within the shared server, not upstream CAS.
Without `expectedRevision`, explicit replacements apply in queue order and a
later replacement can intentionally supersede earlier text. A missing document
has `revision: null` and cannot satisfy a supplied revision.

Successful document-content mutations return `revision`, including no-op
mutations. The token is computed from the input Yjs snapshot plus the deltas
that AFFiNE acknowledged. An external edit that merges after the snapshot was
loaded can make the returned token stale immediately. Reuse a string token as
`expectedRevision`. `update_doc_title` can return `revision: null` when the
page-content snapshot is unavailable. Verify the page title and call
`get_doc_revision` once the page is readable. Successful `deleted` and
`already_absent` results from `delete_doc` return `revision: null`. Partial
results and errors omit `revision`, including when content absence is verified
but metadata removal fails.

When AFFiNE does not confirm a content save, the tool returns
`write_ack_uncertain` with `retryable: false` and no revision. If content was
saved but its workspace timestamp could not be confirmed, the tool returns
`workspace_page_updated_date_failed` and no revision. In either case, inspect
the affected document before continuing; do not treat the missing token as a
successful revision.

The queue permits at most 100 waiting calls per workspace and waits at most
60 seconds before execution starts. Queue overflow or timeout reports a
structured error without invoking the tool. Cancellation removes a waiting
call; an already executing call retains its slot until it settles, even if its
caller disconnects. If an active request loses its response, read back before
retrying because persistence may already have succeeded.

### Bearer mode

```bash
export MCP_TRANSPORT=http
export AFFINE_MCP_AUTH_MODE=bearer
export AFFINE_BASE_URL="https://your-self-hosted-affine.example.com"
export AFFINE_EMAIL="service-account@example.com"
export AFFINE_PASSWORD="your-service-account-password"
export AFFINE_MCP_HTTP_HOST="0.0.0.0"
export AFFINE_MCP_HTTP_TOKEN="your-super-secret-token"
export PORT=3000

npm run start:http
```

### Private stdio bridge for a local HTTP listener

When a managed host already runs the HTTP transport, use
`affine-mcp-http-proxy` for a local stdio client instead of starting another
full MCP server process. The bridge forwards one stdio session to the existing
loopback `/mcp` listener and sends `DELETE /mcp` when stdin closes.

For an event stream, the bridge forwards progress notifications immediately.
The client can also answer a server request such as `ping` while a tool runs.
Once the matching result or error arrives, the bridge closes that response
stream and starts the next queued request. The same 16 MiB response limit and
`AFFINE_MCP_HTTP_PROXY_TIMEOUT_MS` deadline cover the entire exchange, including
progress events. A heartbeat does not reset the deadline.

It requires `AFFINE_MCP_HTTP_TOKEN` in its inherited environment. Keep that
token in the host/container environment: do not put it in a command line or
copy it to the client. `AFFINE_MCP_HTTP_PROXY_URL` defaults to
`http://127.0.0.1:${PORT:-3000}/mcp` and accepts loopback URLs only.

The default HTTP connection assumes a trusted host or container where untrusted
processes cannot replace the listener or claim its port. Loopback limits network
reachability; it does not authenticate the listener to the bridge. On a shared
host with untrusted processes, use an `https://` loopback endpoint with a trusted
certificate and an authenticated TLS terminator, or isolate the bridge and
listener together. Do not disable TLS certificate verification.

The bridge can replay a request when the listener explicitly rejects its
expired session ID before dispatch. After an ambiguous network failure or
timeout, it returns an error so the caller can check the outcome of the
original operation before trying again.

```bash
affine-mcp-http-proxy
```

Use bearer mode when:

- the client can inject a shared secret header
- you want the simplest remote deployment
- you do not need OAuth discovery and token validation

Bearer tokens must be sent with `Authorization: Bearer <token>`. Query-string
tokens are rejected by default because URLs can be retained in access logs,
browser history, and monitoring systems. Legacy clients can temporarily opt in
with `AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN=true`, but this mode is deprecated.

In bearer mode, a non-loopback listener such as `0.0.0.0`, `::`, a LAN address,
or a hostname requires `AFFINE_MCP_HTTP_TOKEN`. Startup fails when the token is
missing. `AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED=true` is an explicit unsafe
escape hatch for isolated private networks and must not be used on an
internet-reachable listener. Loopback listeners remain available without MCP
authentication for local development.

### OAuth mode

```bash
export MCP_TRANSPORT=http
export AFFINE_MCP_AUTH_MODE=oauth
export AFFINE_BASE_URL="https://your-self-hosted-affine.example.com"
export AFFINE_EMAIL="service-account@example.com"
export AFFINE_PASSWORD="your-service-account-password"
export AFFINE_MCP_HTTP_HOST="0.0.0.0"
export AFFINE_MCP_PUBLIC_BASE_URL="https://mcp.yourdomain.com"
export AFFINE_OAUTH_ISSUER_URL="https://auth.yourdomain.com"
export AFFINE_OAUTH_SCOPES="mcp"
export PORT=3000

npm run start:http
```

OAuth mode behavior:

- exposes `/.well-known/oauth-protected-resource`
- returns `401` + `WWW-Authenticate` challenge for unauthenticated `/mcp` requests
- disables `AFFINE_MCP_HTTP_TOKEN` and `?token=`
- does not register `sign_in`
- uses the configured backend service identity for every caller. Extended and hybrid modes require an AFFiNE account credential (email/password, session cookie, or compatible bearer token). Native and hybrid modes require a workspace MCP key.
- defaults `AFFINE_TOOL_PROFILE` to `read_only` when no profile is configured
- refuses any write-capable tool surface unless `AFFINE_OAUTH_ALLOW_SERVICE_WRITES=true` is also set

To allow service-account writes, configure both controls explicitly:

```bash
export AFFINE_TOOL_PROFILE="authoring"
export AFFINE_OAUTH_ALLOW_SERVICE_WRITES="true"
```

The enabled write tools use the deployment's AFFiNE account. Configure
[per-subject caller policies](caller-policies.md) to limit which tools, workspaces,
and documents a verified caller can use. Deploy separate AFFiNE credentials
when jobs require separate upstream identities.

## Least-privilege tool exposure

### Use a tool profile

Profiles are the easiest way to reduce the MCP tool surface without listing every tool by name.

Example:

```json
{
  "AFFINE_TOOL_PROFILE": "core"
}
```

The connection mode sets the upper bound on available tools. The default `extended` mode excludes official MCP calls. Choose `hybrid` to expose both sets, or `native` with the `knowledge` profile to use the official reads alone. See [setup](setup.md).

| Focused profile | Intended workflow |
| --- | --- |
| `essentials` | Search, inspect and patch selected document blocks, and look up write receipts |
| `knowledge` | Read, search and audit documents without granting writes |
| `project` | Manage databases, import keyed rows, and discuss tasks |
| `canvas` | Create and arrange native diagrams and mindmaps |
| `automation` | Run repeatable document and database changes with receipts |
| `migration` | Prepare external exports, transfer selected native pages and verify backups |

Existing profiles remain available.

- `full`: expose the complete public tool surface; this is the default outside OAuth mode
- `compact`: expose the capabilities and permissions of `full`, using the batch tools for the single-item calls documented below
- `read_only`: expose discovery, reading, export, fidelity, and inspection tools. Bearer and stdio deployments can also expose `sign_in`.
- `core`: expose everyday workspace and document discovery, authoring, tags, database row and schema edits, and reversible trash and restore. Permanent deletion and administrative tools require a different profile.
- `authoring`: expose non-destructive creation and editing tools, including semantic pages, native templates, database composition, and edgeless canvas authoring; omits admin, cleanup, destructive, and experimental organize tools

Set `AFFINE_TOOL_PROFILE=compact` once callers use these batch requests. Keep `workspaceId`, `docId`, and any `expectedRevision` at the top level. You can keep using the single-item names in any existing profile that exposes them.

| Single-item tool | Batch request | Single-item result |
| --- | --- | --- |
| `add_surface_element` | `add_surface_elements` with the element fields in `elements[0]` | The ID, type, and ignored fields are in `elements[0]`. `added` is a count. |
| `update_surface_element` | `update_surface_elements` with the element ID and changes in `updates[0]` | The ID, type, and changed or ignored fields are in `updates[0]`. `updated` is a count. |
| `add_database_row` | `add_database_rows` with `cells` and optional `linkedDocId` in `rows[0]` | The new row ID is `rowBlockIds[0]`. |
| `update_database_row` | `update_database_rows` with `rowBlockId`, `cells` and optional `linkedDocId` in `rows[0]`. Keep `createOption` at the top level. | The updated row ID is `rowBlockIds[0]`. `return: "minimal"` retains the row IDs and revision. |
| `update_block` | `update_blocks` with the block ID and changes in `updates[0]` | The block and its previous snapshot are in `results[0]`. Use `return: "after"` to omit previous snapshots, or `"minimal"` for block IDs and revision. |

`replace_doc_with_markdown` is available in `full` and `compact` with the `destructive` group enabled. It removes the existing main-note content. Use `append_markdown` or `update_blocks` for incremental edits.

Profile, group, and tool names are validated at startup. An unknown value stops the server instead of falling back to a broader tool surface. This prevents a configuration typo from silently enabling tools that an operator intended to hide.

### Disable whole groups

Starting with 3.17.0, disabling `docs.table` also hides `update_table_cell` and `update_table_column_widths`. Disabling `docs.edgeless` alone leaves generic `delete_block` available, including for edgeless block IDs. To retain the previous restriction, add `delete_block` to `AFFINE_DISABLED_TOOLS`.

Example:

```json
{
  "AFFINE_DISABLED_GROUPS": "comments,history,blobs,users"
}
```

Current group names:

- `workspaces`
- `workspaces.read`
- `workspaces.write`
- `docs`
- `docs.read`
- `docs.write`
- `docs.markdown`
- `docs.tags`
- `docs.properties`
- `docs.tree`
- `docs.export`
- `docs.semantic`
- `docs.template`
- `docs.database`
- `docs.table`
- `docs.edgeless`
- `docs.surface`
- `docs.intent`
- `docs.share`
- `comments`
- `comments.read`
- `comments.write`
- `history`
- `history.read`
- `organize`
- `organize.read`
- `organize.write`
- `organize.collections`
- `organize.folders`
- `users`
- `users.read`
- `users.write`
- `users.auth`
- `blobs`
- `blobs.read`
- `blobs.write`
- `notifications`
- `notifications.read`
- `notifications.write`
- `native`
- `operations`
- `portability`
- `admin`
- `auth`
- `cleanup`
- `destructive`
- `experimental`
- `read`
- `write`

### Disable specific tools

Example:

```json
{
  "AFFINE_DISABLED_TOOLS": "delete_workspace,delete_doc"
}
```

Use tool-level filtering when you want a mostly complete tool surface but need to remove specific destructive or administrative operations.

Every registered tool must also be present in the canonical tool surface and `tool-manifest.json`. The server refuses to start when a tool is registered without that metadata, including when the `full` profile is selected.

## Deployment checklist

Before exposing the server remotely, confirm:

- `AFFINE_BASE_URL` is reachable from the MCP host
- the configured AFFiNE backend credentials work through `affine-mcp status` or an equivalent health path
- `MCP_TRANSPORT=http` is set
- `AFFINE_MCP_AUTH_MODE` is correct for your client model
- `AFFINE_MCP_HTTP_HOST=0.0.0.0` is set in containerized deployments
- HTTPS or TLS termination is in front of any non-local HTTP deployment
- bearer mode uses a long random `AFFINE_MCP_HTTP_TOKEN`, or OAuth is configured for multi-user access
- clients send bearer credentials in the `Authorization` header rather than the URL
- `AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED` and `AFFINE_MCP_HTTP_ALLOW_QUERY_TOKEN` are not enabled
- `AFFINE_MCP_HTTP_ALLOWED_ORIGINS` is set for browser-based clients
- `AFFINE_MCP_HTTP_ALLOW_ALL_ORIGINS` is not enabled outside local testing
- `/healthz` and `/readyz` are wired into your platform checks
- destructive tools are filtered if your deployment should be read-only or constrained

## Troubleshooting pointers

- Cloudflare / sign-in failures: use a signed-in browser session cookie
- Startup timeouts: avoid `AFFINE_LOGIN_AT_START=sync` unless required
- Missing tools: confirm filtering variables are not removing them
- Browser CORS failures: verify `AFFINE_MCP_HTTP_ALLOWED_ORIGINS`
- OAuth failures: verify issuer discovery metadata and JWKS availability
- Custom GraphQL deployments: run `affine-mcp show-config --json` and confirm `graphqlEndpoint`, then run `affine-mcp doctor --json`
- `doctor` also checks selected-workspace membership, realtime root access, effective tool filters, rejects an unprotected non-loopback HTTP bind, and validates OAuth transport, discovery metadata, and JWKS reachability
- Invalid transport, port, origin, or boolean values now fail at startup instead of silently falling back
- Remote plain-HTTP AFFiNE URL rejected: use HTTPS, or set `AFFINE_ALLOW_INSECURE_HTTP=true` only for a trusted private network
- Non-loopback bearer listener rejected: set `AFFINE_MCP_HTTP_TOKEN` or configure OAuth

### Yjs write payloads

Mutations send the Yjs updates captured from the operation's local transactions,
including deletion-only changes. They do not replay the document's accumulated
historical delete set on each write. Workspace `updatedDate`, properties, icons,
folders, and page content use this same delta strategy. New document creation
still sends an initial snapshot. This reduces repeated broadcast payloads; it
does not compact historical data already stored by AFFiNE or change CRDT conflict
resolution. Initial document loads can therefore still be large.
