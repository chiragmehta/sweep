# Getting Started

This guide explains how to install `sweep`, check available AI harnesses, run your first investigation, and read the output reports.

## Prerequisites

- Node.js `24.0.0` or newer
- At least one supported AI harness CLI installed on `PATH`: `pi`, `claude`, `codex`, or `agy`
- On Linux, a C++ toolchain (`python3`, `make`, `g++`) so that the `node-pty` dependency can compile

## Install

Install the published package globally. pnpm does not run dependency build scripts unless you allow them, and `node-pty` needs its build script:

```bash
pnpm add -g @chiragmehta/sweep --allow-build=node-pty
sweep --help
```

With npm, use `npm install -g @chiragmehta/sweep`.

The examples below use `pnpm sweep` from a clone of this repository. With a global install, use `sweep` instead.

## Develop from a Clone

Contributors need pnpm `11.0.0` or newer. Install dependencies and run the checks from the repository root:

```bash
pnpm install
pnpm run check
```

`pnpm run check` type-checks the TypeScript sources and runs the unit and CLI test suites. `pnpm sweep` runs the CLI from source.

## Initialize a Workspace

Run `sweep init` in a project directory to create a starter configuration and example case:

```bash
pnpm sweep init --root /path/to/project
```

`sweep init` creates two files if they do not exist:

- `sweep.config.yaml`: Default harness fallback list, `isolated` session mode, `jobs: 4`, `subagents` (`max: 4`), `.cache/sweep` output path, and run limits (`timeout: 30m`, `turns: 100`).
- `sweep/example.sweep.yaml`: Minimal read-only workspace check.

Running `sweep init` again skips existing files and does not overwrite them.

## Check Available Harnesses

Run `sweep doctor` to verify which AI harness binaries are installed and executable:

```bash
pnpm sweep doctor
pnpm sweep doctor --json
```

`sweep doctor` runs `<bin> --version` with a 3-second timeout for each harness in your configuration and prints availability and version details.

## Run Your First Sweep

1. List discovered cases:

   ```bash
   pnpm sweep --list
   ```

2. Inspect the resolved plan without calling a harness:

   ```bash
   pnpm sweep examples/terminal --plan
   ```

3. Run a case:

   ```bash
   pnpm sweep examples/terminal/terminal-example.sweep.yaml
   ```

4. Add `--interactive` when a case uses `ask` actions and you want to answer prompts from your terminal:

   ```bash
   pnpm sweep examples/interactive/owner.sweep.yaml --interactive
   ```

## Read Reports in `.cache/sweep/`

By default, each run writes artifacts to `.cache/sweep/<runId>/` under the workspace root (for example, `.cache/sweep/20261218-224500-a1b2c3/`). Sweep creates the directory with `0700` permissions, sets file permissions to `0600`, and redacts common secret patterns before writing.

Each run directory contains:

- `plan.json`: Resolved configuration, selected cases, inherited `AGENTS.md` guides, and repeat count.
- `events.jsonl`: Line-delimited JSON event log (`run.started`, `case.started`, `action.exec`, `action.read`, `action.ask`, `action.ask.answered`, `action.ask.blocked`, `action.finish`, `turn.started`, `turn.parse_error`, `case.finished`, `run.finished`).
- `result.json`: Machine-readable `RunResult` (`schemaVersion: 1`) with summary counts, case execution/assessment states, findings, and requirement statuses.
- `report.md`: Human-readable Markdown summary with per-case reports, findings, and requirement results.
- `scratch/`: Isolated temporary directory per case and trial (`<caseId>-trial-<n>`, where Sweep replaces each run of characters other than letters, digits, `.`, `_`, and `-` in the case ID with `_`).

For automated runs, pass `--json` to print the `RunResult` object directly to `stdout`.
