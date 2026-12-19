# Contributing

Thank you for your help with `sweep`.

## Requirements

- Node.js `24.0.0` or newer
- pnpm `11.0.0` or newer
- A C++ toolchain for the `node-pty` native build when no prebuilt binary is available for your platform

## Set Up

```bash
pnpm install
pnpm run check
```

`pnpm run check` type-checks all sources and tests and runs the `node:test` suites. The terminal tests start real PTY sessions, so run them in a normal terminal, not in a restricted sandbox.

Run the CLI from source with `pnpm sweep`. Build the published output with `pnpm run build`, and inspect the package contents with `pnpm run pack:check`.

## Rules

- Follow [AGENTS.md](AGENTS.md) for the TypeScript and test conventions.
- Use `node:test` and `node:assert/strict`. Do not add test frameworks.
- Add or update a test for each behavior change.
- Do not run live harness cases in automated tests. Use the mock harnesses in `packages/harness/tests/`.
- Update the documentation in `docs/` and `README.md` when you change user-visible behavior, and add an entry to `CHANGELOG.md` under `Unreleased`.

## Pull Requests

Keep each pull request to one change. Before you open it, make sure that `pnpm run check` passes.
