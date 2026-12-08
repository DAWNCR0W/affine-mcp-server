# Security Policy

## Supported Versions

We support security fixes for the latest release line.

| Version | Supported |
| ------- | --------- |
| latest  | yes       |
| older   | no        |

## Reporting a Vulnerability

Please do not report security vulnerabilities in public GitHub issues.

Use GitHub private vulnerability reporting (preferred).

Please include:

- Affected version
- Reproduction steps or PoC
- Impact assessment
- Any suggested mitigation

## Response Targets

- Initial acknowledgement: within 72 hours
- Triage decision: within 7 days
- Fix timeline: depends on severity and complexity

We will coordinate disclosure and credit reporters unless they prefer anonymity.

## npm dependency overrides

Published packages starting with v3.17.2 bundle the MCP SDK and Socket.IO
client with patched versions of [cross-spawn](https://github.com/advisories/GHSA-w3gc-668g-rf8f)
and [ws](https://github.com/advisories/GHSA-37g9-w4hg-h9qr). The bundle applies
to regular npm installs and `npx --package=affine-mcp-server affine-mcp`.
Source and Docker builds use the patched versions from the repository lockfile.

For older AFFiNE MCP releases, merge these overrides into the consumer project's
root `package.json` and run `npm install` to refresh the lockfile. These entries
apply to `cross-spawn` under `@modelcontextprotocol/sdk` and `ws` under
`engine.io-client`. Run `npm ls cross-spawn ws` to check the versions in your
project and identify any copies installed through other dependencies.

```json
{
  "overrides": {
    "@modelcontextprotocol/sdk": {
      "cross-spawn": "7.1.2"
    },
    "engine.io-client": {
      "ws": "8.23.1"
    }
  }
}
```

Keep the `ws` override until a published Engine.IO client includes the [upstream dependency update](https://github.com/socketio/socket.io/commit/19a6932ebcfa7932c92f76975c283b8723fbc0a3).

## Deployment Hardening

- Remote AFFiNE destinations must use HTTPS. Plain HTTP requires the explicit
  `AFFINE_ALLOW_INSECURE_HTTP=true` opt-in and should only be used on a trusted
  private network.
- Bearer-mode HTTP MCP listeners on non-loopback interfaces require
  `AFFINE_MCP_HTTP_TOKEN` unless the unsafe
  `AFFINE_MCP_HTTP_ALLOW_UNAUTHENTICATED=true` escape hatch is explicitly set.
- Send MCP bearer tokens in the `Authorization` header. Query-string token
  authentication is disabled by default because URLs can leak through logs,
  browser history, and monitoring systems.
