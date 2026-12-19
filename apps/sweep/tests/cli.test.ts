import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { RunResult, SweepPlan } from "../../../packages/core/src/index.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const MAIN_PATH = path.join(REPO_ROOT, "apps/sweep/src/main.ts");

interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCliProcess(args: string[], cwd = REPO_ROOT): Promise<SpawnResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [MAIN_PATH, ...args], {
      cwd,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

function parseSingleJsonEnvelope(stdout: string): RunResult {
  const parsed = JSON.parse(stdout) as RunResult;
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(typeof parsed.command, "string");
  assert.ok(parsed.startedAt);
  assert.ok(parsed.finishedAt);
  assert.equal(typeof parsed.durationMs, "number");
  assert.ok(parsed.output);
  assert.ok(parsed.summary);
  assert.ok(Array.isArray(parsed.cases));
  assert.ok(Array.isArray(parsed.errors));
  return parsed;
}

test("--list --json discovers the 4 example cases in examples/ with valid JSON and empty stderr", async () => {
  const res = await runCliProcess(["examples", "--list", "--json"]);
  assert.equal(res.code, 0);
  assert.equal(res.stderr, "");

  const envelope = parseSingleJsonEnvelope(res.stdout);
  assert.equal(envelope.command, "list");
  assert.equal(envelope.status, "completed");
  assert.equal(envelope.errors.length, 0);

  const data = envelope.data as {
    cases: Array<{
      id: string;
      relativeFile: string;
      name: string;
      scope: string[];
      guides: string[];
    }>;
  };
  assert.equal(data.cases.length, 4);
  assert.deepEqual(
    data.cases.map((c) => c.relativeFile),
    [
      "examples/browser/application-flow.sweep.yaml",
      "examples/interactive/owner.sweep.yaml",
      "examples/review/documents.sweep.yaml",
      "examples/terminal/terminal-example.sweep.yaml",
    ],
  );
});

test("--plan --json returns the resolved plan with guides, scope, and config", async () => {
  const res = await runCliProcess(["examples", "--plan", "--json"]);
  assert.equal(res.code, 0);
  assert.equal(res.stderr, "");

  const envelope = parseSingleJsonEnvelope(res.stdout);
  assert.equal(envelope.command, "plan");
  assert.equal(envelope.status, "completed");

  const plan = envelope.data as SweepPlan;
  assert.equal(plan.root, REPO_ROOT);
  assert.equal(plan.repeat, 1);
  assert.ok(Array.isArray(plan.config.harnesses) && plan.config.harnesses.length > 0);
  assert.equal(plan.config.session, "isolated");
  assert.equal(plan.cases.length, 4);
  for (const sweepCase of plan.cases) {
    assert.ok(Array.isArray(sweepCase.scope) && sweepCase.scope.length > 0);
    assert.ok(Array.isArray(sweepCase.guides));
  }
});

test("doctor --json returns the harness probe matrix with exit code 0", async () => {
  const res = await runCliProcess(["doctor", "--json"]);
  assert.equal(res.code, 0);
  assert.equal(res.stderr, "");

  const envelope = parseSingleJsonEnvelope(res.stdout);
  assert.equal(envelope.command, "doctor");
  assert.equal(envelope.status, "completed");

  const data = envelope.data as {
    harnesses: Array<{ name: string; available: boolean; bin: string; version: string | null }>;
    availableCount: number;
    totalCount: number;
  };
  assert.deepEqual(
    data.harnesses.map((h) => h.name),
    ["pi", "claude", "codex", "agy"],
  );
  assert.equal(data.totalCount, 4);
  for (const probe of data.harnesses) {
    assert.equal(typeof probe.available, "boolean");
    assert.equal(typeof probe.bin, "string");
  }
});

test("init --json creates starter files and does not overwrite existing files on second run", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-cli-init-"));
  try {
    const first = await runCliProcess(["init", "--json"], tmp);
    assert.equal(first.code, 0);
    assert.equal(first.stderr, "");

    const firstEnvelope = parseSingleJsonEnvelope(first.stdout);
    assert.equal(firstEnvelope.command, "init");
    assert.equal(firstEnvelope.status, "completed");
    assert.deepEqual(firstEnvelope.data, {
      created: ["sweep.config.yaml", "sweep/example.sweep.yaml"],
      skipped: [],
    });

    const configPath = path.join(tmp, "sweep.config.yaml");
    const examplePath = path.join(tmp, "sweep", "example.sweep.yaml");
    assert.equal(
      readFileSync(configPath, "utf8"),
      readFileSync(path.join(REPO_ROOT, "config/defaults.yaml"), "utf8"),
    );
    assert.ok(existsSync(examplePath));

    const customConfig = "session: shared\n";
    const customExample = "name: Custom\nscope: README.md\ninstructions: Keep me\n";
    writeFileSync(configPath, customConfig, "utf8");
    writeFileSync(examplePath, customExample, "utf8");

    const second = await runCliProcess(["init", "--json"], tmp);
    assert.equal(second.code, 0);
    assert.equal(second.stderr, "");

    const secondEnvelope = parseSingleJsonEnvelope(second.stdout);
    assert.equal(secondEnvelope.command, "init");
    assert.equal(secondEnvelope.status, "completed");
    assert.deepEqual(secondEnvelope.data, {
      created: [],
      skipped: ["sweep.config.yaml", "sweep/example.sweep.yaml"],
    });

    assert.equal(readFileSync(configPath, "utf8"), customConfig);
    assert.equal(readFileSync(examplePath, "utf8"), customExample);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("invalid flag with --json returns exit code 2 and a valid JSON error envelope with empty stderr", async () => {
  const res = await runCliProcess(["--unknown-flag", "--json"]);
  assert.equal(res.code, 2);
  assert.equal(res.stderr, "");

  const envelope = parseSingleJsonEnvelope(res.stdout);
  assert.equal(envelope.status, "error");
  assert.ok(envelope.errors.length > 0);
  assert.equal(envelope.errors[0]?.code, "INVALID_ARGUMENT");
});

test("--last-failed --list --json selects only failed cases from the newest matching result.json and returns 0 cases when none failed", async () => {
  const tmpOut = mkdtempSync(path.join(os.tmpdir(), "sweep-cli-last-failed-"));
  try {
    // Empty output dir: no prior runs -> 0 cases
    const noRunsRes = await runCliProcess([
      "--last-failed",
      "--list",
      "--json",
      "--output",
      tmpOut,
    ]);
    assert.equal(noRunsRes.code, 0);
    assert.equal(noRunsRes.stderr, "");
    const noRunsEnv = parseSingleJsonEnvelope(noRunsRes.stdout);
    assert.equal(noRunsEnv.command, "list");
    assert.equal(noRunsEnv.status, "completed");
    assert.deepEqual((noRunsEnv.data as { cases: unknown[] }).cases, []);

    const makeResult = (
      finishedAt: string,
      workspace: string,
      cases: Array<{ id: string; execution: string; assessment: string }>,
    ) => ({
      schemaVersion: 1,
      command: "run",
      runId: "test-run",
      status: "completed",
      startedAt: finishedAt,
      finishedAt,
      durationMs: 100,
      workspace,
      output: { directory: null, plan: null, report: null, result: null, events: null },
      summary: {
        total: cases.length,
        completed: cases.length,
        passed: 0,
        failed: 0,
        findings: 0,
        blocked: 0,
        errors: 0,
        skipped: 0,
        timeout: 0,
        cancelled: 0,
        inconclusive: 0,
      },
      cases,
      errors: [],
    });

    const olderDir = path.join(tmpOut, "20261218-090000-older");
    mkdirSync(olderDir, { recursive: true });
    writeFileSync(
      path.join(olderDir, "result.json"),
      JSON.stringify(
        makeResult("2026-12-18T09:00:00.000Z", REPO_ROOT, [
          { id: "examples/interactive/owner", execution: "completed", assessment: "fail" },
        ]),
      ),
      "utf8",
    );

    const newerDir = path.join(tmpOut, "20261218-100000-newer");
    mkdirSync(newerDir, { recursive: true });
    writeFileSync(
      path.join(newerDir, "result.json"),
      JSON.stringify(
        makeResult("2026-12-18T10:00:00.000Z", REPO_ROOT, [
          { id: "examples/interactive/owner", execution: "completed", assessment: "pass" },
          { id: "examples/review/documents", execution: "completed", assessment: "findings" },
          { id: "examples/terminal/terminal-example", execution: "completed", assessment: "fail" },
        ]),
      ),
      "utf8",
    );

    // Newer run from a different workspace should be ignored
    const otherWorkspaceDir = path.join(tmpOut, "20261218-103000-other");
    mkdirSync(otherWorkspaceDir, { recursive: true });
    writeFileSync(
      path.join(otherWorkspaceDir, "result.json"),
      JSON.stringify(
        makeResult("2026-12-18T10:30:00.000Z", path.join(tmpOut, "other-workspace"), [
          { id: "examples/interactive/owner", execution: "error", assessment: "not-assessed" },
        ]),
      ),
      "utf8",
    );

    const filteredRes = await runCliProcess([
      "--last-failed",
      "--list",
      "--json",
      "--output",
      tmpOut,
    ]);
    assert.equal(filteredRes.code, 0);
    assert.equal(filteredRes.stderr, "");
    const filteredEnv = parseSingleJsonEnvelope(filteredRes.stdout);
    assert.equal(filteredEnv.command, "list");
    assert.equal(filteredEnv.status, "completed");
    const filteredCases = (filteredEnv.data as { cases: Array<{ id: string }> }).cases;
    assert.deepEqual(
      filteredCases.map((c) => c.id),
      ["examples/terminal/terminal-example"],
    );

    // Newest run where all cases passed -> 0 cases for both --list and run
    const cleanDir = path.join(tmpOut, "20261218-110000-clean");
    mkdirSync(cleanDir, { recursive: true });
    writeFileSync(
      path.join(cleanDir, "result.json"),
      JSON.stringify(
        makeResult("2026-12-18T11:00:00.000Z", REPO_ROOT, [
          { id: "examples/interactive/owner", execution: "completed", assessment: "pass" },
          { id: "examples/review/documents", execution: "completed", assessment: "pass" },
          { id: "examples/terminal/terminal-example", execution: "completed", assessment: "pass" },
        ]),
      ),
      "utf8",
    );

    const cleanListRes = await runCliProcess([
      "--last-failed",
      "--list",
      "--json",
      "--output",
      tmpOut,
    ]);
    assert.equal(cleanListRes.code, 0);
    assert.equal(cleanListRes.stderr, "");
    const cleanListEnv = parseSingleJsonEnvelope(cleanListRes.stdout);
    assert.equal(cleanListEnv.command, "list");
    assert.equal(cleanListEnv.status, "completed");
    assert.deepEqual((cleanListEnv.data as { cases: unknown[] }).cases, []);

    const cleanRunRes = await runCliProcess(["--last-failed", "--json", "--output", tmpOut]);
    assert.equal(cleanRunRes.code, 0);
    assert.equal(cleanRunRes.stderr, "");
    const cleanRunEnv = parseSingleJsonEnvelope(cleanRunRes.stdout);
    assert.equal(cleanRunEnv.command, "run");
    assert.equal(cleanRunEnv.status, "completed");
    assert.equal(cleanRunEnv.summary.total, 0);
    assert.deepEqual(cleanRunEnv.cases, []);
  } finally {
    rmSync(tmpOut, { recursive: true, force: true });
  }
});

test("--jobs, --subagents, and --subagent-model override plan config and reject invalid values", async () => {
  const planRes = await runCliProcess([
    "examples",
    "--plan",
    "--json",
    "-j",
    "2",
    "--subagents",
    "6",
    "--subagent-model",
    "gemini-2.5-flash",
  ]);
  assert.equal(planRes.code, 0);
  assert.equal(planRes.stderr, "");
  const planEnv = parseSingleJsonEnvelope(planRes.stdout);
  const plan = planEnv.data as SweepPlan;
  assert.equal(plan.config.jobs, 2);
  assert.deepEqual(plan.config.subagents, { max: 6, model: "gemini-2.5-flash" });

  for (const badArgs of [
    ["examples", "--plan", "--json", "--jobs", "0"],
    ["examples", "--plan", "--json", "--jobs", "17"],
    ["examples", "--plan", "--json", "--subagents", "17"],
    ["examples", "--plan", "--json", "--subagent-model", "  "],
  ]) {
    const errRes = await runCliProcess(badArgs);
    assert.equal(errRes.code, 2);
    const errEnv = parseSingleJsonEnvelope(errRes.stdout);
    assert.equal(errEnv.errors[0]?.code, "INVALID_ARGUMENT");
  }
});

test("SIGINT during a --json run writes one cancelled JSON document and nothing on stderr", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-cli-sigint-"));
  try {
    // A fake Pi harness that answers --version and never finishes a turn.
    const fakePi = path.join(tmp, "fake-pi.mjs");
    writeFileSync(
      fakePi,
      `#!/usr/bin/env node\nif (process.argv.includes("--version")) { console.log("fake 0"); process.exit(0); }\nprocess.stdin.resume();\n`,
      { mode: 0o755 },
    );
    writeFileSync(
      path.join(tmp, "hang.sweep.yaml"),
      "name: Hang\ninstructions: Wait.\nscope: Nothing.\n",
    );
    const child = spawn(
      process.execPath,
      [
        MAIN_PATH,
        "--root",
        tmp,
        path.join(tmp, "hang.sweep.yaml"),
        "--harness",
        "pi",
        "--bin",
        fakePi,
        "--json",
        "--output",
        path.join(tmp, "out"),
      ],
      { cwd: tmp, stdio: ["ignore", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    // Wait until the run has started its case, then interrupt once.
    const outDir = path.join(tmp, "out");
    const deadline = Date.now() + 10_000;
    while (!existsSync(outDir) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
    child.kill("SIGINT");
    const code = await new Promise<number | null>((resolve) => child.once("close", resolve));

    assert.equal(code, 130);
    assert.equal(stderr, "");
    const envelope = parseSingleJsonEnvelope(stdout);
    assert.equal(envelope.status, "cancelled");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
