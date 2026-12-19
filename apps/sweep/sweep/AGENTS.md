# Self-Investigation Guide (`apps/sweep/sweep`)

These sweep cases test the `sweep` CLI and terminal driver inside this repository.

## Rules

- Run the local CLI with `node apps/sweep/src/main.ts` from the repository root.
- Write temporary workspaces and test files only inside the assigned scratch directory or a disposable `mkdtemp` directory.
- Do not modify tracked repository files, `package.json`, or `.cache/sweep/` state belonging to the current run.
- Do not invoke live AI harness runs inside self-investigation checks; test deterministic CLI commands (`init`, `--list`, `--plan`, `doctor`) and local scripts (`examples/terminal/menu.mjs`).
- Close all spawned PTY or background processes before calling `finish`.
