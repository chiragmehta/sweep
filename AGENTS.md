# AGENTS.md

This repository contains `sweep`, a standalone TypeScript investigation runner. It publishes one npm package, `@chiragmehta/sweep`, built with `tsc` into `dist/`.

## Source Layout

The `packages/*` and `apps/*` folders are source modules of the single package, not separate workspace packages. They import each other through relative `.ts` paths.

- `apps/sweep`: CLI entrypoint (`apps/sweep/src/main.ts`, `apps/sweep/src/cli.ts`), run history (`apps/sweep/src/history.ts`), public API (`apps/sweep/src/index.ts`), self-investigation cases (`apps/sweep/sweep/`), and CLI tests.
- `packages/core`: Configuration loader (`sweep.config.yaml`), case and `AGENTS.md` discovery, action protocol, secret redaction, and shared types.
- `packages/harness`: Persistent AI harness adapters (`pi` RPC, `claude` stream-json, `codex` app-server, `agy` ACP), live progress events, binary probe, and ordered harness selector.
- `packages/terminal`: PTY (`node-pty`) and child-process session driver plus named key resolver.
- `packages/runner`: Case turn loop, parallel trials (`jobs`), operator `ask` handling, run journal writer, and Markdown report renderer.
- `config/defaults.yaml`: Reference copy of the built-in default configuration.
- `examples/`: Example `.sweep.yaml` cases and `examples/terminal/menu.mjs`.

## Commands

Run these commands from the repository root:

- `pnpm install`: Install dependencies.
- `pnpm run check`: Run `pnpm run typecheck` (`tsc -p tsconfig.json`, no emit) and `pnpm run test` (`node --test`).
- `pnpm run build`: Compile `dist/` with `tsc -p tsconfig.build.json`.
- `pnpm run pack:check`: Show the package contents without publishing.
- `pnpm sweep --list`: List discovered `.sweep.yaml` cases without running them.
- `pnpm sweep doctor`: Probe configured AI harnesses (`pi`, `claude`, `codex`, `agy`).

## Conventions

- **Runtime:** Require Node.js `>=24.0.0` and pnpm `>=11.0.0`. Execute `.ts` files directly with Node.js native type stripping.
- **TypeScript:** Extend `tools/config/tsconfig.base.json` with `strict: true`, `module: "NodeNext"`, `rewriteRelativeImportExtensions: true`, and `erasableSyntaxOnly: true`. Do not use `enum`, parameter properties, or runtime `namespace` blocks. Import local files with explicit `.ts` extensions.
- **Tests:** Use `node:test` and `node:assert/strict`. Do not add external test frameworks.
- **Standalone design:** Keep `sweep` self-contained. Do not couple it to a consuming project or add dependencies on external agent frameworks.
- **Safety:** Do not run live harness cases during automated checks unless a user asks for a live run. Do not modify tracked repository files during sweep investigations; write temporary files only inside the run scratch directory or a disposable temp directory.
