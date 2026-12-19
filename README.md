# sweep

`sweep` is a CLI for **agentic auditing**. Define plain-language investigations and audits, and `sweep` runs them with persistent AI agents in isolated, observable environments.

## Install

`sweep` requires Node.js 24 or newer and at least one supported AI CLI on `PATH` (`pi`, `claude`, `codex`, or `agy`).

```bash
pnpm add -g @chiragmehta/sweep --allow-build=node-pty
```

With npm, run `npm install -g @chiragmehta/sweep`. On Linux, `node-pty` needs `python3`, `make`, and `g++`.

## Quick Start

```bash
sweep init                              # Create sweep.config.yaml and sweep/example.sweep.yaml
sweep doctor                            # Check available AI harnesses
sweep --list                            # List discovered .sweep.yaml cases
sweep sweep/example.sweep.yaml --plan   # Preview the resolved plan without running an agent
sweep sweep/example.sweep.yaml          # Run the audit and write reports to .cache/sweep/<runId>/
```

From a clone of this repository, run `pnpm install` and `pnpm run check`, then use `pnpm sweep` instead of `sweep`.

## How It Works

```text
                     +<--------> Harness (pi, claude, codex, agy)
                     |
.sweep.yaml ---> [ Runner ] <--> Driver  (pty, process)
                     |
                     +---------> Output  (report.md, result.json, events.jsonl)
```

- **Sweep**: A `.sweep.yaml` file (plus any ancestor `AGENTS.md` guides) that defines the audit scope and instructions.
- **Runner**: The control loop that loads cases, exchanges turns with the harness, runs actions, and writes reports.
- **Harness**: A persistent AI agent session (`pi`, `claude`, `codex`, or `agy`) that keeps context across turns.
- **Driver**: A `pty` or `process` session manager that runs commands, sends input or keys, and captures output.

## Minimal Case

Create a `.sweep.yaml` file. Only `name`, `scope`, and `instructions` are required; `tags`, `evidence`, and `limits` are optional.

```yaml
name: Audit terminal menu
scope:
  - examples/terminal/menu.mjs
instructions: |
  Start `node examples/terminal/menu.mjs` in a pty session.
  Select options 1 and 2, then press q to quit.
  Pass if each option responds and the process exits with code 0.
```

## Action Protocol

On each turn, the harness replies with one JSON action:

| Action   | Purpose                                                 | Key Fields                                                                                      |
| -------- | ------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `exec`   | Start a command, send input or keys, or resize a PTY.   | `session`, `argv`, `input`, `key`, `mode`, `resize`, `waitMs`                                   |
| `read`   | Read the active viewport or full scrollback output.     | `session`, `full`                                                                               |
| `ask`    | Pause and ask the operator (`--interactive`) for input. | `kind` (`clarification`, `approval`, `manual`), `question`, `reason`                            |
| `finish` | End the case and record the assessment and findings.    | `assessment` (`pass`, `fail`, `findings`, `inconclusive`), `report`, `findings`, `requirements` |

## Security

Run `sweep` only in workspaces that you trust:

- By default, each trial gets an isolated AI session, terminal session, and scratch directory, but `sweep` does not sandbox processes.
- Commands run as your user in the workspace. `codex` and `agy` run without interactive permission prompts (see [Harness Permissions](docs/harnesses.md#harness-permissions)).
- Artifacts go to `.cache/sweep/<runId>/` with owner-only permissions and pattern-based secret redaction.

## Documentation

- [Getting Started](docs/getting-started.md): install, initialize, and inspect output artifacts.
- [Writing Sweeps](docs/writing-sweeps.md): `.sweep.yaml` fields, `AGENTS.md` guides, and `sweep prompt`.
- [Harnesses](docs/harnesses.md): adapters, fallback order, session modes, and permissions.
- [Automation](docs/automation.md): `--json` output, exit codes, parallel trials, and CI usage.
- [Contributing](CONTRIBUTING.md) and [Changelog](CHANGELOG.md).

## License

[MIT](LICENSE)
