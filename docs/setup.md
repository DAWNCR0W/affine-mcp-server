# Guided setup

Run `affine-mcp setup` after installing the CLI. Choose which AFFiNE connection to use, pick the tools your client needs, and copy the registration command or JSON for Codex CLI, Claude, or Cursor. Restart the client after applying the snippet so it reloads the saved settings.

| Mode | Use it for | Credentials |
| --- | --- | --- |
| `extended` | AFFiNE tools for reading, authoring, databases, and canvas | An AFFiNE account session or supported account authentication |
| `native` | Workspace MCP capabilities, document reading, and search through AFFiNE's workspace MCP endpoint | A workspace MCP token for the selected workspace |
| `hybrid` | Extended tools and workspace MCP reads and search in the same client | Both credential types |

Use `extended` when you are unsure. The `essentials` profile has 15 tools for common reading, editing, and looking up write receipts. Connection mode and access policies can reduce the effective tool list. Choose `knowledge` for retrieving and organizing information, `project` for structured project work, `canvas` for visual editing, `migration` for moving content, or `automation` for a broad scripted workflow. Native and hybrid setup default to `knowledge` so the native tools remain visible. Use `--profile full` in hybrid mode when you need the extended writing tools as well.

```bash
affine-mcp setup --mode extended --profile project --client codex
affine-mcp doctor
```

For native mode, enable workspace MCP on the AFFiNE instance and create a read-only workspace MCP token. Supply the URL and workspace ID that issued the token. Enter the token at the hidden prompt when setup asks for it. The CLI saves credentials in its local config file with mode `600`.

```bash
affine-mcp setup --mode native --client claude --url https://affine.example.com --workspace-id your-workspace-id
```

## Environment-based setup

Set `AFFINE_BASE_URL` and `AFFINE_WORKSPACE_ID` and supply the mode's credentials from the environment. For native or hybrid mode, set `AFFINE_NATIVE_MCP_TOKEN` from your secret source. `--use-env` runs without prompts, validates the effective connection, and saves the mode and profile. If you omit the mode and profile, setup reuses the saved choices unless an environment setting overrides them. Changing modes selects a compatible default profile unless you specify one. Supply the same environment credentials to any MCP client launched separately. Setup snippets use the command `affine-mcp` and omit credentials.

```bash
affine-mcp setup --mode native --client cursor --use-env
affine-mcp doctor --json
```

## Connection diagnostics

`doctor` reports the active MCP mode. For extended and hybrid mode, it checks account authentication and the selected workspace's realtime capability. Native and hybrid mode also check the workspace MCP endpoint and its supported read or search tools. Renew expired account credentials with `affine-mcp login`, renew an expired workspace MCP token in AFFiNE, and restart the client after updating credentials. If the client has its own environment settings, update them there too.

[Client setup](client-setup.md) · [Configuration and deployment](configuration-and-deployment.md)
