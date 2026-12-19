# Automation

Use `sweep` in CI pipelines, scheduled cron jobs, and local verification scripts with deterministic JSON output and explicit exit codes.

## Unattended Execution with `--json`

Pass `--json` to emit exactly one `RunResult` JSON document (`schemaVersion: 1`) on `stdout` and nothing on `stderr`, including for errors and interrupts. Use `pnpm -s sweep` (or the `sweep` binary directly): without `-s`, pnpm writes its own banner to `stderr` when the command exits with a nonzero code.

```bash
pnpm -s sweep examples/review --json > sweep-result.json
```

In unattended runs, do not pass `--interactive`. If a case emits an `ask` action without an interactive operator, `sweep` immediately marks the case `execution: "blocked"` and `assessment: "not-assessed"`, records the blocker, and exits with code `3`.

## Exit Codes

| Code  | Meaning       | Trigger Condition                                                                                  |
| ----- | ------------- | -------------------------------------------------------------------------------------------------- |
| `0`   | Success       | Run finished with no failures, errors, blocks, or disqualifying findings.                          |
| `1`   | Test Failure  | One or more cases reported `fail`, `inconclusive`, or `findings` when `--fail-on-findings` is set. |
| `2`   | Invalid Input | Invalid CLI flag, missing path, no matching cases, or invalid YAML/configuration.                  |
| `3`   | Blocked       | Run status is `blocked` or `summary.blocked > 0` (for example, unanswered `ask` action).           |
| `4`   | Runtime Error | Unhandled runtime error, harness startup failure, or case `timeout`.                               |
| `130` | Interrupted   | Process received `SIGINT` or `SIGTERM` (`status: "cancelled"`).                                    |

## Automation Flags

- `--fail-fast`: Stops scheduling new cases and trials after any case finishes with assessment `fail` or execution `blocked`, `error`, or `timeout`. An `inconclusive` assessment does not stop the run. In-flight parallel trials become `cancelled`, and unstarted trials become `skipped`.
- `--fail-on-findings`: Exits with code `1` when `summary.findings > 0`. Without this flag, `findings` cases exit `0` unless another failure occurred.
- `--jobs <1-16>`, `-j <1-16>`: Runs up to the specified number of `isolated` trials concurrently (default: `4`). In `shared` session mode, trials run sequentially.
- `--output <dir>`: Writes run artifacts (`plan.json`, `events.jsonl`, `result.json`, `report.md`) to `<dir>/<runId>/` instead of `.cache/sweep/<runId>/`. Sweep resolves `<dir>` from the current working directory. `--last-failed` reads only the configured output directory, so pass the same `--output` again to use the result of such a run.
- `--repeat <1-10>`: Runs each case multiple times to detect flaky behavior.

## GitHub Actions Example

```yaml
name: Sweep Checks
on:
  pull_request:
  schedule:
    - cron: "0 6 * * *"

permissions:
  contents: read

jobs:
  sweep:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v7
      - uses: pnpm/action-setup@v6
        with:
          version: 12
      - uses: actions/setup-node@v7
        with:
          node-version: 24
          cache: pnpm
      - run: pnpm install --frozen-lockfile
      - run: pnpm run check
      - name: Probe harnesses
        run: pnpm -s sweep doctor --json
      - name: Run review sweeps
        run: pnpm -s sweep examples/review --json --fail-fast --fail-on-findings --output .cache/ci-sweep
      - name: Upload sweep artifacts
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: sweep-reports
          path: .cache/ci-sweep
```

## Cron Example

Run a scheduled sweep and capture both the JSON envelope and exit status:

```bash
#!/usr/bin/env bash
set -u

cd /path/to/repo || exit 2
pnpm -s sweep examples/review --json --fail-fast --fail-on-findings > /tmp/sweep-latest.json
status=$?

if [ "$status" -ne 0 ]; then
  echo "Sweep exited with status $status" >&2
fi
exit "$status"
```

## Re-running Failed Cases (`--last-failed`)

Use `--last-failed` to intersect your selection with cases that failed, were inconclusive, or did not complete in the newest `result.json` for the current workspace:

```bash
pnpm sweep --last-failed --fail-fast
```

If no prior run exists or no cases failed, `--last-failed` exits cleanly with `0` cases selected instead of running the full suite.
