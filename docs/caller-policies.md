# OAuth caller policies

Set `AFFINE_CALLER_POLICIES_JSON` on an OAuth HTTP deployment to admit specific OAuth subjects and limit which AFFiNE tools and resources each subject can use.

```sh
export AFFINE_CALLER_POLICIES_JSON='[
  {
    "subject": "example-oidc-subject",
    "tools": ["get_capabilities", "get_doc", "read_doc"],
    "workspaces": ["example-workspace"],
    "documents": ["example-workspace/example-document"]
  }
]'
```

Use the exact, case-sensitive `sub` issued for the MCP resource by the configured OAuth issuer. Each subject appears once and has at least one of `tools`, `workspaces`, or `documents`. Each provided field contains a non-empty list. A document entry uses `workspaceId/docId`. A plain document ID is resolved using the only caller-allowed workspace, or the deployment's default workspace. Calls with an omitted workspace still use the deployment default.

Caller rules apply together with the deployment tool profile, disabled tools, and deployment-wide allowlists. A caller rule can only remove access. With a document list, the server admits document-scoped tools and checks the workspace and document on every invocation. Identifiers and tool names must be explicit. The server rejects invalid rules at startup.

When the setting is present, tokens with an unlisted or missing subject receive HTTP 403. A Streamable HTTP or legacy SSE session belongs to its initializing subject. Requests for that session must present a valid token for the same subject. A refreshed token with the same subject can continue the session. Session binding also applies without a caller policy. If the issuer omits the subject and the server allows such tokens, the session requires the original token. Start a new session when that token changes.

The configured AFFiNE service account remains the upstream identity for every caller. Use a service credential whose AFFiNE permissions match the deployment's intended access.
