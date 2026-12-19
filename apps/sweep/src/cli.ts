import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  discoverCases,
  loadConfig,
  makeDirectPromptCase,
  resolveRoot,
  type AskAction,
  type ConfigOverrides,
  type HarnessName,
  type JournalEvent,
  type RunResult,
  type RunSummary,
  type SweepCase,
  type SweepPlan,
} from "../../../packages/core/src/index.ts";
import { probeAll, type ProbeResult } from "../../../packages/harness/src/index.ts";
import {
  runSweep,
  sanitizeValue,
  type OperatorHandler,
} from "../../../packages/runner/src/index.ts";
import { findLastFailedCaseIds } from "./history.ts";

type CommandName = "run" | "prompt" | "doctor" | "init";

const VALID_HARNESSES = new Set<HarnessName>(["pi", "claude", "codex", "agy"]);

const DEFAULT_SWEEP_CONFIG_YAML = `harnesses:
  - name: pi
  - name: claude
  - name: codex
  - name: agy
session: isolated
jobs: 4
subagents:
  max: 4
output: .cache/sweep
limits:
  timeout: 30m
  turns: 100
`;

const DEFAULT_EXAMPLE_SWEEP_YAML = `name: Example workspace check
scope:
  - README.md
tags:
  - example
instructions: |
  Inspect the workspace using read-only commands and verify that README.md exists.
  Finish with pass if readable, or fail with details if missing.
evidence:
  - Output confirming README.md is present and readable
limits:
  timeout: 5m
  turns: 10
`;

const HELP_TEXT = `Usage: sweep [command] [options] [paths...]

Commands:
  run [paths...]         Run discovered .sweep.yaml cases (default)
  prompt <file.md>       Run a markdown prompt file (requires --scope)
  doctor                 Probe configured AI harnesses
  init                   Create starter sweep.config.yaml and sweep/example.sweep.yaml

Options:
  --root <dir>           Workspace root directory
  --list                 List matching cases without running
  --plan                 Show resolved execution plan without running
  --last-failed          Run only cases that failed or did not complete in the last run
  -g, --grep <pattern>   Filter cases by path, name, or tag
  --tag <tag>            Filter cases by tag (repeatable)
  --config-file <path>   Load an additional YAML config file
  --harness <name>       Harness override (pi, claude, codex, agy)
  --model <model>        Model for --harness, or for the first configured harness
  --effort <effort>      Effort for --harness, or for the first configured harness
  --bin <path>           Binary path override (requires --harness)
  --session <mode>       Session mode (isolated | shared)
  -j, --jobs <1-16>      Maximum concurrent isolated trials (default: 4)
  --subagents <0-16>     Max recommended subagents per case (0 disables, default: 4)
  --subagent-model <id>  Recommended model for harness subagents
  --scope <text>         Allowed scope for prompt command (repeatable)
  --guidance <text>      Additional operator guidance
  --output <dir>         Output directory for run artifacts
  --repeat <1-10>        Number of trials per case (default: 1)
  --interactive          Prompt on ask actions when stdin is a TTY (ignored with --json)
  --fail-fast            Stop scheduling new cases after a failure or error
  --fail-on-findings     Exit with code 1 when findings are reported
  --json                 Emit a single RunResult JSON document on stdout
  -h, --help             Show this help message

Exit codes:
  0    Success
  1    Failed, inconclusive, or findings with --fail-on-findings
  2    Invalid input or configuration
  3    Blocked (prerequisites or human intervention required)
  4    Runtime, harness, or timeout error
  130  Interrupted
`;

class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly path: string | null;

  constructor(code: string, message: string, exitCode: number, filePath: string | null = null) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.path = filePath;
  }
}

function createEmptySummary(): RunSummary {
  return {
    total: 0,
    completed: 0,
    passed: 0,
    failed: 0,
    findings: 0,
    blocked: 0,
    errors: 0,
    skipped: 0,
    timeout: 0,
    cancelled: 0,
    inconclusive: 0,
  };
}

function buildEnvelope(params: {
  command: string;
  status: RunResult["status"];
  startedAtMs: number;
  workspace: string;
  errors?: Array<{ code: string; message: string; path: string | null }>;
  data?: unknown;
}): RunResult {
  const finishedAtMs = Date.now();
  return sanitizeValue({
    schemaVersion: 1 as const,
    command: params.command,
    runId: null,
    status: params.status,
    startedAt: new Date(params.startedAtMs).toISOString(),
    finishedAt: new Date(finishedAtMs).toISOString(),
    durationMs: Math.max(0, finishedAtMs - params.startedAtMs),
    workspace: params.workspace,
    output: {
      directory: null,
      plan: null,
      report: null,
      result: null,
      events: null,
    },
    summary: createEmptySummary(),
    cases: [],
    errors: params.errors ?? [],
    ...(params.data !== undefined ? { data: params.data } : {}),
  });
}

function detectJsonMode(argv: string[]): boolean {
  const terminatorIdx = argv.indexOf("--");
  const flagSlice = terminatorIdx === -1 ? argv : argv.slice(0, terminatorIdx);
  return flagSlice.includes("--json");
}

function requireNonEmpty(value: string | undefined, flag: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed) {
    throw new CliError("INVALID_ARGUMENT", `${flag} must be a non-empty value`, 2);
  }
  return trimmed;
}

function parseBoundedInt(
  value: string | undefined,
  flag: string,
  min: number,
  max: number,
): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `${flag} must be an integer between ${min} and ${max}`,
      2,
    );
  }
  const n = Number(trimmed);
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new CliError(
      "INVALID_ARGUMENT",
      `${flag} must be an integer between ${min} and ${max}`,
      2,
    );
  }
  return n;
}

function resolveCommandAndArgs(positionals: string[]): {
  command: CommandName;
  rest: string[];
} {
  const first = positionals[0];
  if (first === "run" || first === "prompt" || first === "doctor" || first === "init") {
    return { command: first, rest: positionals.slice(1) };
  }
  return { command: "run", rest: positionals };
}

function createFileExclusive(filePath: string, content: string): boolean {
  mkdirSync(path.dirname(filePath), { recursive: true });
  try {
    writeFileSync(filePath, content, { encoding: "utf8", flag: "wx" });
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") {
      return false;
    }
    throw err;
  }
}

function writeJsonStdout(result: RunResult): void {
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

function formatListHuman(cases: SweepCase[], root: string): string {
  if (cases.length === 0) {
    return `No sweep cases found in ${root}.\n`;
  }
  const lines = [`Found ${cases.length} sweep case(s) in ${root}:`];
  for (const c of cases) {
    const tags = c.tags.length > 0 ? ` [${c.tags.join(", ")}]` : "";
    lines.push(`  - ${c.relativeFile}: ${c.name}${tags}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatPlanHuman(plan: SweepPlan): string {
  const harnesses = plan.config.harnesses
    .map((h) => {
      const details = [
        h.model ? `model=${h.model}` : "",
        h.effort ? `effort=${h.effort}` : "",
        h.bin ? `bin=${h.bin}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      return details ? `${h.name}(${details})` : h.name;
    })
    .join(", ");

  const subagentText =
    plan.config.subagents.max === 0
      ? "disabled (max=0)"
      : `max=${plan.config.subagents.max}${plan.config.subagents.model ? `, model=${plan.config.subagents.model}` : ""}`;

  const lines: string[] = [
    `Workspace: ${plan.root}`,
    `Harnesses: ${harnesses}`,
    `Session:   ${plan.config.session}`,
    `Jobs:      ${plan.config.jobs}`,
    `Subagents: ${subagentText}`,
    `Output:    ${plan.config.output}`,
    `Limits:    timeout=${plan.config.limits.timeoutMs}ms, turns=${plan.config.limits.turns}`,
    `Repeat:    ${plan.repeat}`,
  ];
  if (plan.guidance) {
    lines.push(`Guidance:  ${plan.guidance}`);
  }
  lines.push(`Cases (${plan.cases.length}):`);
  for (const c of plan.cases) {
    const guides = c.guides.length > 0 ? c.guides.map((g) => g.relativePath).join(", ") : "none";
    lines.push(`  - ${c.relativeFile} (${c.name})`);
    lines.push(`      scope: ${c.scope.join("; ")}`);
    lines.push(`      guides: ${guides}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatDoctorHuman(probes: ProbeResult[], root: string): string {
  const lines = [`Harness capability matrix (${root}):`];
  for (const probe of probes) {
    const status = probe.available ? "available" : "unavailable";
    const detail = probe.available ? (probe.version ?? "ok") : (probe.reason ?? "unavailable");
    lines.push(`  - ${probe.name.padEnd(7)} ${status.padEnd(12)} bin=${probe.bin}  ${detail}`);
  }
  return `${lines.join("\n")}\n`;
}

function formatInitHuman(created: string[], skipped: string[], root: string): string {
  const lines = [`Initialized sweep workspace in ${root}:`];
  for (const rel of created) {
    lines.push(`  created: ${rel}`);
  }
  for (const rel of skipped) {
    lines.push(`  exists:  ${rel} (skipped)`);
  }
  return `${lines.join("\n")}\n`;
}

function formatProgressEvent(event: JournalEvent): string | null {
  const p = event.payload;
  const casePrefix = event.caseId ? `${event.caseId}#${event.trial ?? 1}` : "run";

  switch (event.kind) {
    case "run.started":
      return `[sweep] starting ${String(p.cases)} case(s), repeat=${String(p.repeat)}, session=${String(p.sessionMode)}`;
    case "case.started": {
      const harness = p.harness as { name?: string } | undefined;
      return `[case] ${casePrefix} started (harness=${harness?.name ?? "unknown"})`;
    }
    case "action.exec": {
      if (p.status === "error") {
        return `  [turn ${String(p.turn)}] exec error: ${String(p.error)}`;
      }
      const argv = Array.isArray(p.argv) ? p.argv.join(" ") : "";
      const exitStr =
        p.exitCode !== null && p.exitCode !== undefined ? ` exit=${String(p.exitCode)}` : "";
      return `  [turn ${String(p.turn)}] exec [${String(p.session)}]${argv ? ` ${argv}` : ""} (${String(p.state)}${exitStr})`;
    }
    case "action.read":
      if (p.status === "error") {
        return `  [turn ${String(p.turn)}] read error: ${String(p.error)}`;
      }
      return `  [turn ${String(p.turn)}] read [${String(p.session)}] (${String(p.state)})`;
    case "action.ask":
      return `  [turn ${String(p.turn)}] ask (${String(p.kind)}): ${String(p.question)}`;
    case "turn.parse_error":
      return `  [turn ${String(p.turn)}] invalid action (${String(p.attempt)}): ${String(p.error)}`;
    case "action.finish":
      return `  [turn ${String(p.turn)}] finish (${String(p.assessment)})`;
    case "harness.progress": {
      const summary = typeof p.summary === "string" ? p.summary.trim() : "";
      if (!summary) return null;
      return `  [progress] ${summary}`;
    }
    case "case.finished": {
      const suffix = p.error ? ` error=${String(p.error)}` : "";
      return `[case] ${casePrefix} -> ${String(p.execution)}/${String(p.assessment)}${suffix}`;
    }
    default:
      return null;
  }
}

function formatRunSummaryHuman(result: RunResult): string {
  const s = result.summary;
  const lines = [
    "",
    `Run ${result.runId ?? "-"} finished: status=${result.status}, duration=${result.durationMs}ms`,
    `Summary: total=${s.total}, passed=${s.passed}, failed=${s.failed}, findings=${s.findings}, blocked=${s.blocked}, errors=${s.errors}, timeout=${s.timeout}, inconclusive=${s.inconclusive}, skipped=${s.skipped}, cancelled=${s.cancelled}`,
  ];
  for (const c of result.cases) {
    const err = c.error ? ` (${c.error})` : "";
    lines.push(`  - ${c.id}#${c.trial}: ${c.execution}/${c.assessment} [${c.turns} turn(s)]${err}`);
  }
  if (result.output.report) {
    lines.push(`Report: ${result.output.report}`);
  }
  if (result.output.result) {
    lines.push(`Result: ${result.output.result}`);
  }
  return `${lines.join("\n")}\n`;
}

function createInteractiveOperator(signal: AbortSignal, onInterrupt: () => void): OperatorHandler {
  // Parallel cases share one terminal, so prompts run one at a time.
  let queue: Promise<unknown> = Promise.resolve();
  const askOnce = async (
    ask: AskAction,
    caseId: string,
    trialSignal?: AbortSignal,
  ): Promise<string | null> => {
    // Stop waiting when the run is interrupted or the case times out.
    const askSignal = trialSignal ? AbortSignal.any([signal, trialSignal]) : signal;
    if (askSignal.aborted) {
      return null;
    }
    const rl = createInterface({
      input: process.stdin,
      output: process.stderr,
    });
    // A TTY readline captures Ctrl+C itself; forward it to the run's interrupt handler.
    rl.on("SIGINT", onInterrupt);
    try {
      process.stderr.write(`\n[${caseId}] Operator ${ask.kind} requested:\n`);
      process.stderr.write(`  Question: ${ask.question}\n`);
      if (ask.reason) {
        process.stderr.write(`  Reason:   ${ask.reason}\n`);
      }
      const answer = await rl.question("  Response (leave empty to decline): ", {
        signal: askSignal,
      });
      const trimmed = answer.trim();
      return trimmed.length > 0 ? trimmed : null;
    } catch {
      return null;
    } finally {
      rl.close();
    }
  };
  return (ask, caseId, trialSignal?: AbortSignal) => {
    const answer = queue.then(() => askOnce(ask, caseId, trialSignal));
    queue = answer.catch(() => {});
    return answer;
  };
}

function exitCodeForRunResult(
  result: RunResult,
  failOnFindings: boolean,
  interrupted: boolean,
): number {
  if (interrupted || result.status === "cancelled") {
    return 130;
  }
  if (result.status === "error" || result.summary.errors > 0 || result.summary.timeout > 0) {
    return 4;
  }
  if (result.status === "blocked" || result.summary.blocked > 0) {
    return 3;
  }
  if (
    result.summary.failed > 0 ||
    result.summary.inconclusive > 0 ||
    (failOnFindings && result.summary.findings > 0)
  ) {
    return 1;
  }
  return 0;
}

function resolveTargetDirForConfig(cwd: string, paths: string[]): string {
  if (paths.length !== 1) return cwd;
  const resolved = path.resolve(cwd, paths[0]!);
  if (existsSync(resolved)) {
    try {
      if (statSync(resolved).isFile()) {
        return path.dirname(resolved);
      }
    } catch {
      return cwd;
    }
  }
  return resolved;
}

export async function runCli(argv: string[], cwd = process.cwd()): Promise<number> {
  const startedAtMs = Date.now();
  const jsonMode = detectJsonMode(argv);
  let activeCommand = "run";
  let activeWorkspace = path.resolve(cwd);

  try {
    const parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        root: { type: "string" },
        list: { type: "boolean", default: false },
        plan: { type: "boolean", default: false },
        "last-failed": { type: "boolean", default: false },
        grep: { type: "string", short: "g" },
        tag: { type: "string", multiple: true },
        "config-file": { type: "string" },
        harness: { type: "string" },
        model: { type: "string" },
        effort: { type: "string" },
        bin: { type: "string" },
        session: { type: "string" },
        jobs: { type: "string", short: "j" },
        subagents: { type: "string" },
        "subagent-model": { type: "string" },
        guidance: { type: "string" },
        scope: { type: "string", multiple: true },
        output: { type: "string" },
        repeat: { type: "string" },
        interactive: { type: "boolean", default: false },
        "fail-fast": { type: "boolean", default: false },
        "fail-on-findings": { type: "boolean", default: false },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });

    const values = parsed.values;
    const { command, rest } = resolveCommandAndArgs(parsed.positionals);
    activeCommand = values.help ? "help" : command;

    if (values.help) {
      if (jsonMode) {
        const helpWorkspace = values.root ? path.resolve(cwd, values.root) : resolveRoot(cwd);
        writeJsonStdout(
          buildEnvelope({
            command: "help",
            status: "completed",
            startedAtMs,
            workspace: helpWorkspace,
            data: {
              usage: HELP_TEXT,
              commands: ["run", "prompt", "doctor", "init"],
            },
          }),
        );
      } else {
        process.stdout.write(HELP_TEXT);
      }
      return 0;
    }

    const explicitRoot = requireNonEmpty(values.root, "--root");
    const grep = requireNonEmpty(values.grep, "--grep");
    const configFile = requireNonEmpty(values["config-file"], "--config-file");
    const harnessRaw = requireNonEmpty(values.harness, "--harness");
    const model = requireNonEmpty(values.model, "--model");
    const effort = requireNonEmpty(values.effort, "--effort");
    const bin = requireNonEmpty(values.bin, "--bin");
    const sessionRaw = requireNonEmpty(values.session, "--session");
    const jobs = parseBoundedInt(values.jobs, "--jobs", 1, 16);
    const subagents = parseBoundedInt(values.subagents, "--subagents", 0, 16);
    const subagentModel = requireNonEmpty(values["subagent-model"], "--subagent-model");
    const guidance = requireNonEmpty(values.guidance, "--guidance");
    const output = requireNonEmpty(values.output, "--output");
    const repeat = parseBoundedInt(values.repeat, "--repeat", 1, 10) ?? 1;

    const tags = (values.tag ?? []).map((t) => requireNonEmpty(t, "--tag")!);
    const scopes = (values.scope ?? []).map((s) => requireNonEmpty(s, "--scope")!);

    if (harnessRaw && !VALID_HARNESSES.has(harnessRaw as HarnessName)) {
      throw new CliError(
        "INVALID_ARGUMENT",
        `--harness must be one of pi, claude, codex, agy (got "${harnessRaw}")`,
        2,
      );
    }

    if (sessionRaw && sessionRaw !== "isolated" && sessionRaw !== "shared") {
      throw new CliError(
        "INVALID_ARGUMENT",
        `--session must be "isolated" or "shared" (got "${sessionRaw}")`,
        2,
      );
    }

    if (values.list && values.plan) {
      throw new CliError("INVALID_ARGUMENT", "--list and --plan cannot be used together", 2);
    }

    if (values.list && command !== "run") {
      throw new CliError("INVALID_ARGUMENT", `--list is only supported with run`, 2);
    }

    if (values["last-failed"] && command !== "run") {
      throw new CliError("INVALID_ARGUMENT", `--last-failed is only supported with run`, 2);
    }

    if (values.plan && (command === "doctor" || command === "init")) {
      throw new CliError("INVALID_ARGUMENT", `--plan is not supported with ${command}`, 2);
    }

    if (scopes.length > 0 && command !== "prompt") {
      throw new CliError(
        "INVALID_ARGUMENT",
        "--scope is only supported with the prompt command",
        2,
      );
    }

    const root = resolveRoot(cwd, explicitRoot);
    activeWorkspace = root;

    if (command !== "init" && !existsSync(root)) {
      throw new CliError("INVALID_ROOT", `Workspace root not found: ${root}`, 2, root);
    }

    const overrides: ConfigOverrides = {
      ...(configFile ? { configFile } : {}),
      ...(harnessRaw ? { harness: harnessRaw as HarnessName } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(bin ? { bin } : {}),
      ...(sessionRaw ? { session: sessionRaw as "isolated" | "shared" } : {}),
      ...(jobs !== undefined ? { jobs } : {}),
      ...(subagents !== undefined ? { subagents } : {}),
      ...(subagentModel ? { subagentModel } : {}),
      ...(output ? { output } : {}),
    };

    if (command === "init") {
      if (rest.length > 0) {
        throw new CliError("INVALID_ARGUMENT", `init does not accept positional arguments`, 2);
      }
      mkdirSync(root, { recursive: true });
      const configPath = path.join(root, "sweep.config.yaml");
      const examplePath = path.join(root, "sweep", "example.sweep.yaml");

      const created: string[] = [];
      const skipped: string[] = [];

      if (createFileExclusive(configPath, DEFAULT_SWEEP_CONFIG_YAML)) {
        created.push("sweep.config.yaml");
      } else {
        skipped.push("sweep.config.yaml");
      }

      if (createFileExclusive(examplePath, DEFAULT_EXAMPLE_SWEEP_YAML)) {
        created.push("sweep/example.sweep.yaml");
      } else {
        skipped.push("sweep/example.sweep.yaml");
      }

      if (jsonMode) {
        writeJsonStdout(
          buildEnvelope({
            command: "init",
            status: "completed",
            startedAtMs,
            workspace: root,
            data: { created, skipped },
          }),
        );
      } else {
        process.stdout.write(formatInitHuman(created, skipped, root));
      }
      return 0;
    }

    if (command === "doctor") {
      if (rest.length > 0) {
        throw new CliError("INVALID_ARGUMENT", `doctor does not accept positional arguments`, 2);
      }
      let config;
      try {
        config = loadConfig(cwd, root, cwd, overrides);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError("INVALID_CONFIG", msg, 2);
      }
      const probes = await probeAll(config.harnesses);
      if (jsonMode) {
        writeJsonStdout(
          buildEnvelope({
            command: "doctor",
            status: "completed",
            startedAtMs,
            workspace: root,
            data: {
              harnesses: probes,
              availableCount: probes.filter((p) => p.available).length,
              totalCount: probes.length,
            },
          }),
        );
      } else {
        process.stdout.write(formatDoctorHuman(probes, root));
      }
      return 0;
    }

    let plan: SweepPlan;

    if (command === "prompt") {
      if (rest.length !== 1) {
        throw new CliError(
          "INVALID_ARGUMENT",
          rest.length === 0
            ? "prompt requires a markdown file path: sweep prompt <file.md> --scope <text>"
            : "prompt accepts exactly one markdown file path",
          2,
        );
      }
      if (scopes.length === 0) {
        throw new CliError(
          "INVALID_ARGUMENT",
          "prompt requires at least one --scope <text> option",
          2,
        );
      }
      const promptFile = path.resolve(cwd, rest[0]!);
      if (!promptFile.endsWith(".md")) {
        throw new CliError("INVALID_ARGUMENT", `prompt requires a .md file: ${promptFile}`, 2);
      }
      if (!existsSync(promptFile) || !statSync(promptFile).isFile()) {
        throw new CliError("INVALID_INPUT", `Prompt file not found: ${promptFile}`, 2, promptFile);
      }

      try {
        const config = loadConfig(cwd, root, path.dirname(promptFile), overrides);
        const sweepCase = makeDirectPromptCase(promptFile, root, scopes, guidance);
        plan = {
          root,
          cwd: path.resolve(cwd),
          config,
          cases: [sweepCase],
          ...(guidance ? { guidance } : {}),
          repeat,
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError("INVALID_CONFIG", msg, 2, promptFile);
      }
    } else {
      const targets = rest.length === 0 && explicitRoot ? [root] : rest;
      const targetDir = resolveTargetDirForConfig(cwd, targets);
      let cases: SweepCase[];
      let config;
      try {
        config = loadConfig(cwd, root, targetDir, overrides);
        cases = discoverCases(root, cwd, targets, {
          ...(grep ? { grep } : {}),
          ...(tags.length > 0 ? { tags } : {}),
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new CliError("INVALID_INPUT", msg, 2);
      }

      if (values["last-failed"]) {
        const failedIds = new Set(findLastFailedCaseIds(config.output, root));
        cases = cases.filter((c) => failedIds.has(c.id));
      }

      if (values.list) {
        activeCommand = "list";
        if (jsonMode) {
          writeJsonStdout(
            buildEnvelope({
              command: "list",
              status: "completed",
              startedAtMs,
              workspace: root,
              data: {
                cases: cases.map((c) => ({
                  id: c.id,
                  name: c.name,
                  file: c.file,
                  relativeFile: c.relativeFile,
                  scope: c.scope,
                  tags: c.tags,
                  evidence: c.evidence,
                  limits: c.limits ?? null,
                  guides: c.guides.map((g) => g.relativePath),
                })),
              },
            }),
          );
        } else {
          process.stdout.write(formatListHuman(cases, root));
        }
        return 0;
      }

      plan = {
        root,
        cwd: path.resolve(cwd),
        config,
        cases,
        ...(guidance ? { guidance } : {}),
        repeat,
      };
    }

    if (values.plan) {
      activeCommand = "plan";
      if (jsonMode) {
        writeJsonStdout(
          buildEnvelope({
            command: "plan",
            status: "completed",
            startedAtMs,
            workspace: root,
            data: plan,
          }),
        );
      } else {
        process.stdout.write(formatPlanHuman(plan));
      }
      return 0;
    }

    if (plan.cases.length === 0) {
      if (values["last-failed"]) {
        const emptyResult = buildEnvelope({
          command: "run",
          status: "completed",
          startedAtMs,
          workspace: root,
        });
        if (jsonMode) {
          writeJsonStdout(emptyResult);
        } else {
          process.stdout.write(formatRunSummaryHuman(emptyResult));
        }
        return 0;
      }
      throw new CliError("NO_CASES_FOUND", `No matching .sweep.yaml cases found in ${root}`, 2);
    }

    const abortController = new AbortController();
    let interrupted = false;
    const onSignal = (): void => {
      if (interrupted) {
        if (jsonMode) {
          // Keep the contract of exactly one JSON document and no stderr output.
          writeJsonStdout(
            buildEnvelope({
              command: "run",
              status: "cancelled",
              startedAtMs,
              workspace: root,
              errors: [
                {
                  code: "INTERRUPTED",
                  message: "Interrupted again; exited without cleanup",
                  path: null,
                },
              ],
            }),
          );
        } else {
          process.stderr.write("\nInterrupted again; exiting without cleanup.\n");
        }
        process.exit(130);
      }
      interrupted = true;
      if (!jsonMode) {
        process.stderr.write("\nInterrupted; stopping cases. Press Ctrl+C again to force exit.\n");
      }
      abortController.abort(new Error("Interrupted"));
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    const interactiveEnabled = Boolean(values.interactive && process.stdin.isTTY && !jsonMode);

    let result: RunResult;
    try {
      result = await runSweep(plan, {
        signal: abortController.signal,
        interactive: interactiveEnabled,
        failFast: values["fail-fast"],
        ...(interactiveEnabled
          ? { operator: createInteractiveOperator(abortController.signal, onSignal) }
          : {}),
        ...(!jsonMode
          ? {
              onEvent: (event: JournalEvent) => {
                const line = formatProgressEvent(event);
                if (line) {
                  process.stderr.write(`${line}\n`);
                }
              },
            }
          : {}),
      });
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }

    if (jsonMode) {
      writeJsonStdout(result);
    } else {
      process.stdout.write(formatRunSummaryHuman(result));
    }

    return exitCodeForRunResult(result, Boolean(values["fail-on-findings"]), interrupted);
  } catch (err) {
    let code = "RUNTIME_ERROR";
    let exitCode = 4;
    let filePath: string | null = null;
    const message = err instanceof Error ? err.message : String(err);

    if (err instanceof CliError) {
      code = err.code;
      exitCode = err.exitCode;
      filePath = err.path;
    } else if (
      err instanceof Error &&
      typeof (err as NodeJS.ErrnoException).code === "string" &&
      (err as NodeJS.ErrnoException).code!.startsWith("ERR_PARSE_ARGS_")
    ) {
      code = "INVALID_ARGUMENT";
      exitCode = 2;
    }

    if (jsonMode) {
      writeJsonStdout(
        buildEnvelope({
          command: activeCommand,
          status: "error",
          startedAtMs,
          workspace: activeWorkspace,
          errors: [{ code, message, path: filePath }],
        }),
      );
    } else {
      process.stderr.write(`Error: ${message}\n`);
    }

    return exitCode;
  }
}
