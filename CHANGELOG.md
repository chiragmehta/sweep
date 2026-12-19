# Changelog

All notable changes to this project are recorded in this file. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0]

### Added

- First public release of the `sweep` CLI as `@chiragmehta/sweep`.
- `sweep init` and `sweep doctor` subcommands for workspace setup and harness probing.
- Persistent harness adapters for `pi`, `claude`, `codex`, and `agy`, with ordered fallback and a 60-second startup timeout.
- PTY and process terminal drivers with named keys, scrollback reads, and process-group cleanup.
- `.sweep.yaml` case discovery, ancestor `AGENTS.md` inheritance, direct Markdown prompts, and strict configuration validation.
- Execution planning (`--plan`), failed-case re-runs (`--last-failed`), parallel isolated trials (`--jobs` / `-j`), and configurable `subagents` sharding guidance (`subagents.max`, `subagents.model`, `--subagents`, `--subagent-model`).
- Run journals, JSON results, Markdown reports, and secret redaction for run artifacts.
