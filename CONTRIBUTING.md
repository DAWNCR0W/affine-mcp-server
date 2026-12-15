# Contributing

Thanks for contributing to `affine-mcp-server`.

## Before You Start

- Use Node.js 24 from `.nvmrc` for local development. The CLI requires at least `20.18.1`.
- Python 3 is required for the real-terminal CLI regression test on macOS and Linux; it uses only the standard library. This is a test prerequisite, not a server runtime dependency.
- You need one AFFiNE instance to run end-to-end checks.
- Read the project docs first:
  - `README.md`
  - `SECURITY.md`
  - `CODE_OF_CONDUCT.md`

## Development Setup

```bash
git clone https://github.com/dawncr0w/affine-mcp-server.git
cd affine-mcp-server
npm ci
npm run build
```

Keep the README and its examples in English. Put multilingual input samples
in regression tests so contributors can exercise the behavior directly.

## Local Validation

Run these before opening a PR:

```bash
# Build, fast regression tests, metadata checks, and package sanity
npm run ci
```

`npm test` is intentionally self-contained: it verifies the tool and test-suite
manifests and runs only tests that do not require a live AFFiNE instance.

Every `tests/test-*.mjs` file must be classified in `tests/test-suites.json`.
Tests that require AFFiNE, Docker, credentials, a packaged artifact, or a browser
must not be added to the `fast` suite.

If you have a reachable AFFiNE dev server:

```bash
AFFINE_BASE_URL=http://localhost:3010 \
AFFINE_EMAIL=dev@affine.pro \
AFFINE_PASSWORD=dev \
npm run test:comprehensive
```

## Destructive Live-Test Safety

Live integration tests create, update, and delete AFFiNE resources. They are
allowed against loopback targets by default and fail closed for every other
host. The Docker-backed runners use a unique Compose project, private random
credentials, and collision-resistant resource names for each run.
The setup script reads the disposable instance's configuration, disables
request throttling and removes the new-account delay. It uses invitation quota
shadow mode on older servers and raises the separate sign-in limits on newer
ones. It checks each setting before running the suite.

Use `npm run test:live-safety` to verify the guard without contacting AFFiNE.
Never point a live test at production. If a non-loopback disposable test
instance is intentionally required, both values below must match the exact
normalized target:

```bash
export AFFINE_BASE_URL="https://disposable-affine.example.test"
export AFFINE_ALLOW_REMOTE_DESTRUCTIVE_TESTS=1
export AFFINE_REMOTE_DESTRUCTIVE_TEST_CONFIRM="DESTROY https://disposable-affine.example.test"
node tests/test-database-creation.mjs
```

Unset both opt-in variables immediately after the run. Do not store them in a
shell profile, CI environment, or repository file.

## Tool Design Rules

- Keep tool names short and action-oriented, using `snake_case`.
- Avoid aliases for the same behavior.
- Avoid adding tools that require special environment setup unless they provide clear value.
- Update `tool-manifest.json` whenever tool list changes.
- Any tool addition/removal must keep `npm run test:tool-manifest` green.
- When a block stores geometry twice (`prop:xywh` and `prop:width`/`prop:height`), document which one wins per layer and keep them consistent.
- Omitted optional parameters must preserve existing state and legacy behavior; never overwrite a stored value with a default or zero by accident.
- When AFFiNE or BlockSuite owns a value (for example the editor resizing an image), treat the stored property as authoritative over derived data.
- Cite the upstream BlockSuite file when changing block properties, and record the invariant in `docs/edgeless-canvas-cookbook.md`.

## Pull Request Guidelines

- Keep each PR focused on one logical change.
- Use a dedicated, non-protected head branch for every pull request.
- Target `develop` for normal feature, fix, refactor, documentation, and maintenance pull requests.
- Only `release/*` branches may target `main`.
- Never use `main`, `develop`, `dev`, or `master` as a pull request head, regardless of the target branch.
- To synchronize release metadata from `main` back to `develop`, create a dedicated branch such as `chore/sync-v2.6.0-to-develop` from the confirmed `main` release commit.
- Include what changed and why.
- Include validation evidence (commands and result summary).
- Update docs (`README.md`, `CHANGELOG.md`) when behavior changes.

## Release Workflow

- Prepare releases from a `release/x.y.z` branch and merge that branch into `main`.
- Keep `package.json`, `package-lock.json`, `tool-manifest.json`, `README.md`, `CHANGELOG.md`, and `RELEASE_NOTES.md` in sync before tagging.
- Use the matching version section from `RELEASE_NOTES.md` as the source for the GitHub Release body.
- Treat `npm run ci` and `npm run test:e2e` as the release validation baseline.
  CI tests both the stable AFFiNE image and a pinned beta. Use
  `AFFINE_REVISION=0.27.5-beta.6 npm run test:e2e` for the beta in a disposable local stack.
- Build the release tarball with `npm run pack:artifact`, which bundles the patched runtime dependencies in an isolated directory. Install and smoke-test that exact tarball before publishing it with lifecycle scripts disabled.
- Pull request CI also installs and smoke-tests a temporary tarball so packaging regressions fail before release.
- Pull requests build and test both amd64 and arm64 Docker images without pushing. Release jobs check the CLI version, non-root user and container health for each image digest before publishing the combined tags.

## Commit Message Style

Use conventional, readable commits:

- `feat: ...`
- `fix: ...`
- `docs: ...`
- `chore: ...`
- `refactor: ...`

## Definition of Done

Before opening or updating a pull request:

- `npm run build`
- `npm test` (fast suite)
- integration test for the touched area (for example `node tests/test-image-edgeless.mjs`)
- `npm run test:pr-route-policy`
- `docs/tool-reference.md` updated when tool behavior changes
- `docs/edgeless-canvas-cookbook.md` updated when a BlockSuite invariant changes
- `CHANGELOG.md` entry under `[Unreleased]`
- `tool-manifest.json` updated only when the tool list changes
- backward-compatibility impact stated in the pull request description

## Reporting Bugs

- Use the GitHub issue templates.
- Include reproduction steps and expected vs actual behavior.
- If security-sensitive, do not open a public issue. Follow `SECURITY.md`.
