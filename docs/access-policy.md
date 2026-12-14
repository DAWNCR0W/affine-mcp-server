# AFFiNE access policy

Set these environment variables on the MCP server to restrict the MCP calls it
can make with its configured AFFiNE credentials. Each setting is optional.
When set, it is a comma-separated allowlist of exact, case-sensitive values.
Empty entries and unrecognized tool names fail configuration validation. The
allowlists apply in addition to the tool profile and disabled tool settings.

| Variable | Value | Effect |
| --- | --- | --- |
| `AFFINE_ALLOWED_WORKSPACES` | Workspace IDs | Every request that reads or writes workspace data must resolve to a permitted workspace. Account-wide discovery, account changes, and operations with unscoped IDs are disabled. |
| `AFFINE_ALLOWED_DOCUMENTS` | `workspaceId/docId` pairs | Restricts direct document access and explicit document references. Operations that enumerate the workspace or create documents are disabled. |
| `AFFINE_ALLOWED_TOOLS` | Canonical tool names from `tool-manifest.json` | Exposes only the listed tools that also pass the remaining restrictions. |

An omitted request workspace uses `AFFINE_WORKSPACE_ID` or the saved default.
A short document ID in `AFFINE_ALLOWED_DOCUMENTS` is interpreted in the single
allowed workspace, or in the configured default workspace. Use qualified pairs
for multiple workspaces. A document allowlist never authorizes a workspace
excluded by `AFFINE_ALLOWED_WORKSPACES`. Missing request scope and denied values
return a generic access error without revealing the permitted IDs.

```sh
export AFFINE_WORKSPACE_ID='team-workspace'
export AFFINE_ALLOWED_WORKSPACES='team-workspace'
export AFFINE_ALLOWED_DOCUMENTS='team-workspace/handbook,team-workspace/runbook'
export AFFINE_ALLOWED_TOOLS='get_capabilities,read_doc,search_workspace,export_doc_markdown'
```

For a document-scoped deployment, `search_workspace` requires explicit
permitted `docIds`. The default is a bounded scan. Local and hybrid search also stay within those IDs. Workspace discovery and unscoped index queries are disabled.
`native_search` also requires explicit permitted `docIds` and an official
credential for the configured default workspace. The native client rejects
a search response if the upstream returns any document outside the requested
list. `list_children`, collection discovery and other broader tools are
disabled because their results can contain documents beyond the input ID. The
legacy blob endpoint authorizes reads at the workspace level, so
`get_blob` is unavailable with a document allowlist. A document can already
contain links or text about other documents. The policy does not rewrite that
stored content.

Document-scoped tools include preview, patch and verify, dataset upserts and CSV
import/export, Mermaid and automatic canvas layout, and temporary snapshots.
A snapshot belongs to the document and authenticated connection that created it.
Operation status currently accepts only an operation ID, so it remains hidden
when workspace or document filters are active.

Document mutation tools with explicit references validate the supplied document
IDs, linked-document row targets, internal document links, and links parsed from
Markdown and database imports. Block placements still refer to blocks inside their target document.
Opaque embeds with HTML, design payloads, or an explicit iframe URL are
unavailable under document scope. Direct `append_block` calls also reject raw
image and attachment keys because the keys have workspace scope. Callers
cannot use future unclassified tools to expand the scope.

The audit and semantic search tools require explicit permitted `docIds` when
the connection is document-scoped. Semantic search always requires selected
documents. Backup includes referenced blobs and requires explicit document IDs.
A document allowlist disables it. A restore creates new pages,
so it is unavailable with a document allowlist. An actual restore requires
`dryRun: false` and `confirmWorkspaceId` matching the selected workspace.

Backup validation and external import preparation work entirely with data
supplied by the caller. They do not read local files or call AFFiNE. A valid
backup still requires separate authorization to restore it.

Use AFFiNE credentials with the permissions needed for the job. These filters
narrow MCP operations and cannot grant AFFiNE permissions. Client OAuth
authentication is separate from the AFFiNE identity that performs writes.
Deploy separate upstream identities where users or jobs need separate upstream
permissions. Scope local file reads and writes independently using the blob path
settings.

See [configuration and deployment](configuration-and-deployment.md) for
transport and credential setup.

### Scope by OAuth caller

Hosted HTTP servers using OAuth can also set
`AFFINE_CALLER_POLICIES_JSON` to an array of rules. Each rule names one
verified OAuth `sub` and has at least one nonempty list. The fields
`workspaces`, `documents`, and `tools` follow the same rules as their
server-wide counterparts.

```json
[
  {
    "subject": "handbook-agent",
    "workspaces": ["team-workspace"],
    "documents": ["team-workspace/handbook"],
    "tools": ["read_doc", "search_workspace"]
  }
]
```

The caller must pass both the server-wide and per-caller policy. A token without
a listed subject cannot open or use an MCP session when this setting is
configured. Reusing another subject's session ID cannot carry their tool
permissions into the current session. AFFiNE still sees the deployment's
configured upstream identity.
