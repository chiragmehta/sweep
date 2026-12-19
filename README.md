# sweep

`sweep` is a standalone TypeScript investigation runner. It keeps native AI harnesses and terminal sessions alive across turns.

## Core Concepts

- **Sweep**: A `.sweep.yaml` case file that defines the scope, instructions, required evidence, and limits.
- **Runner**: The control loop that loads configuration and cases, exchanges turns with the harness, drives commands, and writes output artifacts.
- **Harness**: A persistent AI session (`pi`, `claude`, `codex`, or `agy`) that keeps context across turns.
- **Driver**: A `pty` or `process` session manager that runs commands, sends input or keys, and captures output.

```mermaid
flowchart LR
    CLI["CLI / API"] --> Runner["Runner"]
    Config["Config"] --> Runner
    Cases["Cases / Guides"] --> Runner
    Runner <--> Harness["Persistent Harness (Pi, Claude, Codex, Agy)"]
    Runner <--> Driver["Driver (PTY / Process)"]
    Runner <--> Owner["Owner (Interactive)"]
    Runner --> Journal["Journal"]
    Journal --> Reports["Reports (Markdown / JSON)"]
```

## Install

`sweep` requires Node.js 24 or newer and at least one supported harness CLI on `PATH`.

```bash
pnpm add -g @chiragmehta/sweep --allow-build=node-pty
```

With npm, use `npm install -g @chiragmehta/sweep`. On Linux, `node-pty` compiles during install and needs `python3`, `make`, and `g++`.

## Quick Start

```bash
sweep init
sweep doctor
sweep --list
sweep sweep/example.sweep.yaml --plan
sweep sweep/example.sweep.yaml
```

`--plan` prints the resolved cases and configuration without starting a harness. See [Getting Started](docs/getting-started.md) for the full walkthrough.

## Minimal Case Example

Create a `.sweep.yaml` file. `name`, `scope`, and `instructions` are required; `tags`, `evidence`, and `limits` are optional:

```yaml
name: Check terminal menu
scope:
  - examples/terminal/menu.mjs
instructions: |
  Run `node examples/terminal/menu.mjs` in a PTY session.
  Select option 1 and option 2, then press q to quit.
  Verify that the menu responds and exits with code 0.
evidence:
  - Terminal output for options 1 and 2
  - Clean exit code 0 after q
limits:
  timeout: 5m
  turns: 20
```

## Action Protocol

The harness replies with one JSON object per turn using one of four actions:

| Action   | Purpose                                                       | Key Fields                                                                                      |
| -------- | ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `exec`   | Start a session, send input or keys, or resize the terminal.  | `session`, `argv`, `input`, `key`, `mode`, `resize`, `waitMs`                                   |
| `read`   | Read the active viewport or full scrollback of a session.     | `session`, `full`                                                                               |
| `ask`    | Pause and ask the human owner for input or approval.          | `kind` (`clarification`, `approval`, `manual`), `question`, `reason`                            |
| `finish` | Complete the case and return the final assessment and report. | `assessment` (`pass`, `fail`, `findings`, `inconclusive`), `report`, `findings`, `requirements` |

## Security Model

`sweep` gives an AI harness a real terminal in your workspace. Use it only in workspaces and with harness configurations that you trust.

- `sweep` does not sandbox the harness or the commands it runs. Commands run as your user, in the workspace, with your environment variables.
- The `codex` and `agy` adapters start without interactive approvals. See [Harness Permissions](docs/harnesses.md#harness-permissions).
- The prompt tells the harness not to modify tracked files, but `sweep` cannot enforce this rule.
- Run artifacts go to `.cache/sweep/<runId>/` with owner-only permissions. `sweep` redacts common secret patterns before it writes them, but redaction is pattern-based and can miss secrets.

## Documentation

- [Getting Started](docs/getting-started.md): install, initialize, and run a first sweep.
- [Writing Sweeps](docs/writing-sweeps.md): case fields, discovery, guides, and direct prompts.
- [Harnesses](docs/harnesses.md): adapters, fallback order, overrides, and permissions.
- [Automation](docs/automation.md): JSON output, exit codes, and CI usage.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Release notes are in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE)
