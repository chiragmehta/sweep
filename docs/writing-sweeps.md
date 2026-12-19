# Writing Sweeps

A sweep case is a `.sweep.yaml` file that defines what an agent must check, which items are in scope, what evidence to collect, and which limits apply.

## Minimal `.sweep.yaml` Schema

Every `.sweep.yaml` file must be a YAML mapping of 256 KiB or less with no duplicate keys or unknown fields.

### Required Fields

- `name` (string): Short, descriptive title for the case.
- `scope` (string or list of strings): Allowed files, directories, commands, or URLs. Sweep gives the agent this rule in every prompt: _"Only the items in the scope are in scope. Everything else is out of scope."_ Sweep does not enforce the rule on commands or paths.
- `instructions` (string): Step-by-step tasks and pass/fail criteria for the agent.

### Optional Fields

- `tags` (list of strings): Labels used for filtering with `--tag <tag>` or `-g` / `--grep <pattern>`.
- `evidence` (list of strings): Specific observations or artifacts the agent must collect before finishing.
- `limits` (mapping):
  - `timeout`: Duration string (`1s` to `1h`, using whole `s`, `m`, or `h`, such as `5m` or `120s`) or integer milliseconds (`1000` to `3600000`). Default: `30m`.
  - `turns`: Integer between `1` and `500`. Default: `100`.

### Example

```yaml
name: Interactive terminal menu check
scope:
  - examples/terminal/menu.mjs
tags:
  - example
  - terminal
instructions: |
  Start `node examples/terminal/menu.mjs` in a `pty` session.
  Send `1`, `2`, an invalid key, and `q`.
  Verify each response and confirm exit code 0.
evidence:
  - Menu output for options 1, 2, and invalid input
  - Exit status 0 after sending q
limits:
  timeout: 3m
  turns: 20
```

## Case Discovery and Filtering

When you run `sweep [paths...]`, `sweep` walks the target paths in natural sort order and loads all `*.sweep.yaml` files. Without a path, it walks the `--root` directory when you give one, and otherwise the current working directory. Each target path must be inside the workspace root, and a file target must be a `.sweep.yaml` case. It skips `.git`, `node_modules`, `.cache`, `.temp`, `.tmp`, `dist`, `.plans`, and symbolic links.

Filter cases on the CLI:

- `--grep <pattern>` (`-g`): Case-insensitive match against relative path, `name`, or `tags`.
- `--tag <tag>`: Case-insensitive exact tag match (repeatable; all specified tags must match).
- `--repeat <1-10>`: Run each matched case 1 to 10 times.

## Ancestor `AGENTS.md` Inheritance

For every `.sweep.yaml` file (and every direct `sweep prompt` file), `sweep` walks from the workspace root down to the directory that contains the case file.

- Each `AGENTS.md` file along that path (up to 128 KiB per file) is included in order under `## Project Guides` in the initial prompt.
- Place repository-wide rules in `<root>/AGENTS.md` and subdirectory-specific rules in `<dir>/AGENTS.md` (for example, `apps/sweep/sweep/AGENTS.md`).
- In `session: shared` mode, `sweep` compares each case's `scope` and inherited `AGENTS.md` guides and starts a fresh harness session when either changes.

## Direct Markdown Prompts (`sweep prompt`)

Use `sweep prompt` to run an existing Markdown prompt file without writing a `.sweep.yaml` wrapper:

```bash
pnpm sweep prompt path/to/check.md --scope src/ --scope README.md
```

Rules for `sweep prompt`:

- You must pass exactly one `.md` file path.
- You must pass at least one `--scope <text>` option (`--scope` is valid only with `prompt`).
- Optional `--guidance <text>` injects operator guidance. If the Markdown file contains `$@`, `sweep` replaces every `$@` with the guidance text; otherwise, `sweep` appends a `Guidance:` section.
- Ancestor `AGENTS.md` files from the workspace root down to the Markdown file's directory are inherited automatically.
