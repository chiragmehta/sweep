# Harnesses

`sweep` delegates reasoning to native AI CLIs through persistent process adapters in `packages/harness`. Each harness stays alive across turns during a trial so it keeps full conversation context.

## Supported Persistent Harnesses

| Name     | Default Binary | Transport / Mode                                                                                                                 | Model and Effort                                                                   |
| -------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `pi`     | `pi`           | JSON-line RPC (`--mode rpc --no-session -np -ns -ne -nc --no-mcp`)                                                               | `--model <model>`, `--thinking <effort>`                                           |
| `claude` | `claude`       | Stream JSON (`-p --input-format stream-json --output-format stream-json --verbose`)                                              | `--model <model>`, `--effort <effort>`                                             |
| `codex`  | `codex`        | JSON-RPC app-server (`app-server`, `initialize`, `thread/start` with `approvalPolicy: "never"`, `ephemeral: true`, `turn/start`) | `model`, `effort` in `turn/start`                                                  |
| `agy`    | `agy`          | ACP JSON-RPC 2.0 (`acp --dangerously-skip-permissions`, `initialize`, `session/new`, `session/prompt`)                           | `session/set_model`; an `effort` value fails startup because ACP has no equivalent |

## Harness Permissions

`sweep` does not sandbox harnesses. Each harness runs as your user, inherits your environment, and can run commands in the workspace:

- `codex` starts threads with `approvalPolicy: "never"`, so it does not stop for approval.
- `agy` starts with `--dangerously-skip-permissions` and rejects any remaining `session/request_permission` request with `cancelled`.
- `pi` and `claude` use the permission settings of your local installation.

Run `sweep` only in workspaces and with harness configurations that you trust. The scope rule in the prompt asks the harness not to modify tracked files, but `sweep` cannot enforce it.

## Session Reuse Modes

Configure session lifetime in `sweep.config.yaml` (`session`) or on the CLI (`--session`):

- `isolated` (default): Opens a new harness session for every trial and closes it when the trial ends.
- `shared`: Reuses one harness session across consecutive trials when `scope` and inherited `AGENTS.md` guides match. If the next trial has different guides or scope, or if a session becomes unhealthy, `sweep` closes the shared session and opens a new one.

## Ordered Fallback in `sweep.config.yaml`

The built-in defaults probe harnesses in this order (`config/defaults.yaml` is a reference copy, and `sweep init` writes the same values to `sweep.config.yaml`):

```yaml
harnesses:
  - name: pi
  - name: claude
  - name: codex
  - name: agy
```

Each entry in `harnesses` can be a harness name string or an object with `name`, optional `model`, and optional `effort`:

```yaml
harnesses:
  - name: codex
    model: gpt-5
    effort: medium
  - name: claude
    model: sonnet
  - name: pi
  - name: agy
```

When `sweep` opens a session, it checks each entry in order by running `<bin> --version` (3-second timeout). It starts the first available harness whose session initializes without error within 60 seconds. If every candidate fails, the trial ends with `execution: "error"` and lists each failed attempt.

### Config Inheritance

`sweep` loads one configuration for each run. It merges `sweep.config.yaml` files from the workspace root down to the selection directory (the directory of a single selected file, the single selected directory, or the invocation directory when you select zero or several paths). If the invocation directory is inside the workspace root but not on that path, `sweep` then merges its `sweep.config.yaml`. A file passed via `--config-file <path>` applies last. A `sweep.config.yaml` outside the workspace root is never read. Configuration files below the selection directory do not apply: to use `apps/x/sweep.config.yaml`, select `apps/x` or a case inside it.

## Environment and CLI Overrides

### Environment Variables

- `SWEEP_HARNESS`: Forces a single harness (`pi`, `claude`, `codex`, or `agy`), replacing the fallback list in `sweep.config.yaml`. Invalid names fail configuration loading.
- `SWEEP_MODEL`: Sets `model` on the harness chosen by `SWEEP_HARNESS`, or updates the `model` of the first harness in the configured list when `SWEEP_HARNESS` is unset.

Example:

```bash
SWEEP_HARNESS=claude SWEEP_MODEL=sonnet pnpm sweep examples/review
```

### Precedence Order

1. CLI flags (`--harness`, `--model`, `--effort`, `--bin`, `--jobs` / `-j`, `--subagents`, `--subagent-model`) — highest priority
2. Environment variables (`SWEEP_HARNESS`, `SWEEP_MODEL`)
3. `--config-file <path>`
4. Directory `sweep.config.yaml` files (root to selection directory, then the invocation directory)
5. Built-in defaults

Note: `--bin <path>` overrides the executable path and requires an explicit `--harness <name>`. `--harness <name>` keeps the `model` and `effort` already configured for that harness (from files or `SWEEP_HARNESS`/`SWEEP_MODEL`) unless `--model` or `--effort` replaces them. `--jobs` (`-j`) overrides `jobs`, `--subagents` overrides `subagents.max`, and `--subagent-model` overrides `subagents.model`.
