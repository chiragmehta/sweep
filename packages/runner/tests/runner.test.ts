import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type {
  HarnessPreference,
  JournalEvent,
  SweepCase,
  SweepPlan,
} from "../../core/src/index.ts";
import type { HarnessSession } from "../../harness/src/index.ts";
import { runSweep } from "../src/index.ts";

function makeCase(overrides: Partial<SweepCase> & { id: string; name: string }): SweepCase {
  return {
    file: `/tmp/${overrides.id}.sweep.yaml`,
    relativeFile: `${overrides.id}.sweep.yaml`,
    instructions: "Run verification",
    scope: ["Run verification commands in workspace"],
    tags: [],
    evidence: [],
    guides: [],
    ...overrides,
  };
}

function makePlan(
  tmpDir: string,
  cases: SweepCase[],
  overrides?: Partial<SweepPlan["config"]>,
): SweepPlan {
  return {
    root: tmpDir,
    cwd: tmpDir,
    config: {
      harnesses: [{ name: "pi", model: "test-model" }],
      session: "isolated",
      jobs: 4,
      subagents: { max: 4 },
      output: path.join(tmpDir, ".cache/sweep"),
      limits: { timeoutMs: 30_000, turns: 10 },
      ...overrides,
    },
    cases,
    repeat: 1,
  };
}

function createMockSession(
  handler: (message: string, turnIndex: number) => string | Promise<string>,
  options?: { id?: string; preference?: HarnessPreference; onClose?: () => void },
): HarnessSession {
  let turnIndex = 0;
  return {
    id: options?.id ?? "mock-session-1",
    preference: options?.preference ?? { name: "pi", model: "test-model" },
    async start(): Promise<void> {},
    async send(message: string): Promise<string> {
      turnIndex += 1;
      return handler(message, turnIndex);
    },
    async close(): Promise<void> {
      options?.onClose?.();
    },
  };
}

test("end-to-end exec in process mode with real TerminalDriver and finish pass", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-e2e-"));
  const seenPrompts: string[] = [];
  const emittedEvents: JournalEvent[] = [];
  let sessionClosed = false;

  try {
    const plan = makePlan(tmp, [makeCase({ id: "case-1", name: "Echo Test" })]);

    const result = await runSweep(plan, {
      onEvent: (evt) => emittedEvents.push(evt),
      openSession: async () =>
        createMockSession(
          (prompt, turn) => {
            seenPrompts.push(prompt);
            if (turn === 1) {
              return JSON.stringify({
                action: "exec",
                session: "proc",
                mode: "process",
                argv: [process.execPath, "-e", "console.log('sweep-ok')"],
                waitMs: 2000,
              });
            }
            assert.match(prompt, /sweep-ok/);
            return JSON.stringify({
              action: "finish",
              assessment: "pass",
              report: "Observed sweep-ok in stdout.",
              requirements: [
                {
                  index: 1,
                  status: "satisfied",
                  explanation: "Command printed sweep-ok",
                  evidence: ["obs-1"],
                },
              ],
            });
          },
          {
            onClose: () => {
              sessionClosed = true;
            },
          },
        ),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.total, 1);
    assert.equal(result.summary.completed, 1);
    assert.equal(result.summary.passed, 1);
    assert.equal(result.cases[0]?.turns, 2);
    assert.equal(result.cases[0]?.execution, "completed");
    assert.equal(result.cases[0]?.assessment, "pass");
    assert.equal(sessionClosed, true);
    assert.equal(seenPrompts.length, 2);

    assert.ok(result.output.directory && existsSync(result.output.directory));
    assert.ok(result.output.plan && existsSync(result.output.plan));
    assert.ok(result.output.events && existsSync(result.output.events));
    assert.ok(result.output.result && existsSync(result.output.result));
    assert.ok(result.output.report && existsSync(result.output.report));

    assert.equal(statSync(result.output.directory!).mode & 0o777, 0o700);
    assert.equal(statSync(result.output.plan!).mode & 0o777, 0o600);
    assert.equal(statSync(result.output.events!).mode & 0o777, 0o600);
    assert.equal(statSync(result.output.result!).mode & 0o777, 0o600);
    assert.equal(statSync(result.output.report!).mode & 0o777, 0o600);

    const eventLines = readFileSync(result.output.events!, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as JournalEvent);
    assert.equal(eventLines.length, emittedEvents.length);
    assert.ok(eventLines.some((e) => e.kind === "action.exec"));
    assert.ok(eventLines.some((e) => e.kind === "action.finish"));

    const reportMd = readFileSync(result.output.report!, "utf8");
    assert.match(reportMd, /# Sweep Run Report/);
    assert.match(reportMd, /Observed sweep-ok in stdout\./);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("unattended ask blocks with human_intervention_required and status blocked", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-ask-"));
  try {
    const plan = makePlan(tmp, [makeCase({ id: "ask-case", name: "Needs Approval" })]);

    const result = await runSweep(plan, {
      interactive: false,
      openSession: async () =>
        createMockSession(() =>
          JSON.stringify({
            action: "ask",
            kind: "approval",
            question: "Proceed with action?",
            reason: "Sensitive step",
          }),
        ),
    });

    assert.equal(result.status, "blocked");
    assert.equal(result.summary.blocked, 1);
    assert.equal(result.cases[0]?.execution, "blocked");
    assert.equal(result.cases[0]?.assessment, "not-assessed");
    assert.equal(result.cases[0]?.error, "human_intervention_required");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("failFast skips remaining cases after a failure", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-ff-"));
  let openedCount = 0;

  try {
    const plan = makePlan(
      tmp,
      [
        makeCase({ id: "case-1", name: "First Fail" }),
        makeCase({ id: "case-2", name: "Second Skipped" }),
        makeCase({ id: "case-3", name: "Third Skipped" }),
      ],
      { jobs: 1 },
    );

    const result = await runSweep(plan, {
      failFast: true,
      openSession: async () => {
        openedCount += 1;
        return createMockSession(() =>
          JSON.stringify({
            action: "finish",
            assessment: "fail",
            report: "Check failed.",
          }),
        );
      },
    });

    assert.equal(openedCount, 1);
    assert.equal(result.status, "completed");
    assert.equal(result.summary.total, 3);
    assert.equal(result.summary.failed, 1);
    assert.equal(result.summary.skipped, 2);
    assert.equal(result.cases[0]?.execution, "completed");
    assert.equal(result.cases[0]?.assessment, "fail");
    assert.equal(result.cases[1]?.execution, "skipped");
    assert.equal(result.cases[1]?.assessment, "not-assessed");
    assert.equal(result.cases[2]?.execution, "skipped");
    assert.equal(result.cases[2]?.assessment, "not-assessed");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("shared session reuses across identical scope/guides and resets when scope changes", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-shared-"));
  let openedCount = 0;
  let closedCount = 0;

  try {
    const plan = makePlan(
      tmp,
      [
        makeCase({ id: "c1", name: "Case 1", scope: ["A"] }),
        makeCase({ id: "c2", name: "Case 2", scope: ["A"] }),
        makeCase({ id: "c3", name: "Case 3", scope: ["B"] }),
      ],
      { session: "shared" },
    );

    const result = await runSweep(plan, {
      openSession: async () => {
        openedCount += 1;
        return createMockSession(
          () => JSON.stringify({ action: "finish", assessment: "pass", report: "ok" }),
          {
            id: `shared-${openedCount}`,
            onClose: () => {
              closedCount += 1;
            },
          },
        );
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.passed, 3);
    assert.equal(openedCount, 2);
    assert.equal(closedCount, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("interactive ask delivers operator answer back to harness", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-interactive-"));
  try {
    const plan = makePlan(tmp, [makeCase({ id: "ask-int", name: "Interactive Ask" })]);

    const result = await runSweep(plan, {
      interactive: true,
      operator: async (ask, caseId) => {
        assert.equal(caseId, "ask-int");
        assert.equal(ask.question, "Use staging?");
        return "yes, use staging";
      },
      openSession: async () =>
        createMockSession((prompt, turn) => {
          if (turn === 1) {
            return JSON.stringify({
              action: "ask",
              kind: "clarification",
              question: "Use staging?",
            });
          }
          assert.match(prompt, /yes, use staging/);
          return JSON.stringify({
            action: "finish",
            assessment: "pass",
            report: "Proceeded with staging.",
          });
        }),
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.passed, 1);
    assert.equal(result.cases[0]?.turns, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("three consecutive invalid replies fail the case with diagnostic error", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-invalid-"));
  try {
    const plan = makePlan(tmp, [makeCase({ id: "bad-json", name: "Invalid Replies" })]);

    const result = await runSweep(plan, {
      openSession: async () => createMockSession(() => "not valid json"),
    });

    assert.equal(result.status, "error");
    assert.equal(result.summary.errors, 1);
    assert.equal(result.cases[0]?.execution, "error");
    assert.equal(result.cases[0]?.turns, 3);
    assert.match(result.cases[0]?.error ?? "", /3 consecutive invalid replies/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("parallel isolated execution with jobs=2 bounds concurrency and preserves CaseResult order", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-parallel-"));
  let inFlight = 0;
  let maxInFlight = 0;
  let sessionSeq = 0;
  const seenPrompts: string[] = [];

  try {
    const plan = makePlan(
      tmp,
      [
        makeCase({ id: "c1", name: "Slow First" }),
        makeCase({ id: "c2", name: "Fast Second" }),
        makeCase({ id: "c3", name: "Fast Third" }),
      ],
      {
        session: "isolated",
        jobs: 2,
        subagents: { max: 3, model: "flash" },
      },
    );

    const result = await runSweep(plan, {
      openSession: async () => {
        const idx = ++sessionSeq;
        return createMockSession(
          async (prompt) => {
            seenPrompts.push(prompt);
            inFlight += 1;
            maxInFlight = Math.max(maxInFlight, inFlight);
            try {
              const delayMs = prompt.includes("Slow First") ? 60 : 10;
              await new Promise((resolve) => setTimeout(resolve, delayMs));
              return JSON.stringify({
                action: "finish",
                assessment: "pass",
                report: `Done ${idx}`,
              });
            } finally {
              inFlight -= 1;
            }
          },
          { id: `parallel-${idx}` },
        );
      },
    });

    assert.equal(result.status, "completed");
    assert.equal(result.summary.total, 3);
    assert.equal(result.summary.passed, 3);
    assert.equal(maxInFlight, 2);
    assert.deepEqual(
      result.cases.map((c) => c.id),
      ["c1", "c2", "c3"],
    );
    assert.equal(seenPrompts.length, 3);
    for (const prompt of seenPrompts) {
      assert.ok(prompt.includes("## Sharding & Subagent Guidance"));
      assert.ok(prompt.includes("up to 3 subagents"));
      assert.ok(prompt.includes('the "flash" model'));
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("parallel isolated execution respects failFast for unscheduled trials", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-parallel-ff-"));
  let openedCount = 0;

  try {
    const plan = makePlan(
      tmp,
      [
        makeCase({ id: "c1", name: "Fail 1" }),
        makeCase({ id: "c2", name: "Fail 2" }),
        makeCase({ id: "c3", name: "Queued 3" }),
        makeCase({ id: "c4", name: "Queued 4" }),
      ],
      { session: "isolated", jobs: 2 },
    );

    const result = await runSweep(plan, {
      failFast: true,
      openSession: async () => {
        openedCount += 1;
        return createMockSession(async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          return JSON.stringify({
            action: "finish",
            assessment: "fail",
            report: "Failed.",
          });
        });
      },
    });

    assert.equal(openedCount, 2);
    assert.equal(result.summary.total, 4);
    assert.equal(result.summary.failed, 2);
    assert.equal(result.summary.skipped, 2);
    assert.deepEqual(
      result.cases.map((c) => c.execution),
      ["completed", "completed", "skipped", "skipped"],
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

function waitForAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) resolve();
    else signal.addEventListener("abort", () => resolve(), { once: true });
  });
}

function createSignalSession(
  handler: (message: string, signal: AbortSignal | undefined) => Promise<string>,
  onClose?: () => void,
): HarnessSession {
  return {
    id: "signal-session",
    preference: { name: "pi", model: "test-model" },
    async start(): Promise<void> {},
    async send(message, options): Promise<string> {
      const signal = options instanceof AbortSignal ? options : options?.signal;
      return handler(message, signal);
    },
    async close(): Promise<void> {
      onClose?.();
    },
  };
}

const ASK_REPLY = JSON.stringify({
  action: "ask",
  kind: "approval",
  question: "Proceed?",
});

test("case timeout during a pending operator ask records timeout", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-ask-timeout-"));
  try {
    const plan = makePlan(tmp, [
      makeCase({ id: "ask-timeout", name: "Ask Timeout", limits: { timeoutMs: 100 } }),
    ]);
    let operatorSignal: AbortSignal | undefined;

    const result = await runSweep(plan, {
      interactive: true,
      operator: async (_ask, _caseId, signal) => {
        operatorSignal = signal;
        await waitForAbort(signal);
        return null;
      },
      openSession: async () => createMockSession(() => ASK_REPLY),
    });

    assert.equal(operatorSignal?.aborted, true);
    assert.equal(result.status, "error");
    assert.equal(result.summary.timeout, 1);
    assert.equal(result.cases[0]?.execution, "timeout");
    assert.match(result.cases[0]?.error ?? "", /timed out after 100ms/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("run abort during a pending operator ask records cancelled", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-ask-cancel-"));
  try {
    const plan = makePlan(tmp, [makeCase({ id: "ask-cancel", name: "Ask Cancel" })]);
    const controller = new AbortController();

    const result = await runSweep(plan, {
      signal: controller.signal,
      interactive: true,
      operator: async (_ask, _caseId, signal) => {
        controller.abort(new Error("Interrupted"));
        await waitForAbort(signal);
        throw signal.reason;
      },
      openSession: async () => createMockSession(() => ASK_REPLY),
    });

    assert.equal(result.status, "cancelled");
    assert.equal(result.summary.cancelled, 1);
    assert.equal(result.cases[0]?.execution, "cancelled");
    assert.equal(result.cases[0]?.error, "cancelled");
    assert.equal(result.errors.length, 0);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("null operator answer without abort still blocks the case", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-ask-null-"));
  try {
    const plan = makePlan(tmp, [makeCase({ id: "ask-null", name: "Ask Null" })]);

    const result = await runSweep(plan, {
      interactive: true,
      operator: async (_ask, _caseId, signal) => {
        assert.equal(signal.aborted, false);
        return null;
      },
      openSession: async () => createMockSession(() => ASK_REPLY),
    });

    assert.equal(result.status, "blocked");
    assert.equal(result.cases[0]?.execution, "blocked");
    assert.equal(result.cases[0]?.error, "human_intervention_required");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("failFast cancels in-flight parallel trials and skips unstarted trials", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-ff-inflight-"));
  let closedCount = 0;
  try {
    const plan = makePlan(
      tmp,
      [
        makeCase({ id: "c1", name: "Fast Fail" }),
        makeCase({ id: "c2", name: "Slow Pending" }),
        makeCase({ id: "c3", name: "Never Started" }),
      ],
      { session: "isolated", jobs: 2 },
    );

    const result = await runSweep(plan, {
      failFast: true,
      openSession: async () =>
        createSignalSession(
          async (message, signal) => {
            if (message.includes("Fast Fail")) {
              await new Promise((resolve) => setTimeout(resolve, 10));
              return JSON.stringify({ action: "finish", assessment: "fail", report: "Failed." });
            }
            assert.ok(signal);
            await waitForAbort(signal);
            throw signal.reason;
          },
          () => {
            closedCount += 1;
          },
        ),
    });

    assert.deepEqual(
      result.cases.map((c) => [c.id, c.execution]),
      [
        ["c1", "completed"],
        ["c2", "cancelled"],
        ["c3", "skipped"],
      ],
    );
    assert.equal(result.summary.failed, 1);
    assert.equal(result.summary.cancelled, 1);
    assert.equal(result.summary.skipped, 1);
    // Fail-fast cancellations follow the failure, so the run reports the failure, not a cancellation.
    assert.equal(result.status, "completed");
    assert.equal(closedCount, 2);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("parallel worker error stops other workers before the run rejects", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-worker-error-"));
  const events: JournalEvent[] = [];
  let openedCount = 0;
  let closedCount = 0;
  try {
    const plan = makePlan(
      tmp,
      [
        makeCase({ id: "c1", name: "Broken Journal" }),
        makeCase({ id: "c2", name: "Slow Pending" }),
        makeCase({ id: "c3", name: "Never Started" }),
      ],
      { session: "isolated", jobs: 2 },
    );

    let eventsAtRejection = -1;
    await assert.rejects(
      runSweep(plan, {
        onEvent: (event) => {
          events.push(event);
          if (event.kind === "case.started" && event.caseId === "c1") {
            throw new Error("journal sink failed");
          }
        },
        openSession: async (_prefs, _cwd, signal) => {
          openedCount += 1;
          if (openedCount === 1) {
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          assert.ok(signal);
          return createSignalSession(
            async (_message, sendSignal) => {
              assert.ok(sendSignal);
              await waitForAbort(sendSignal);
              throw sendSignal.reason;
            },
            () => {
              closedCount += 1;
            },
          );
        },
      }).finally(() => {
        eventsAtRejection = events.length;
      }),
      /journal sink failed/,
    );

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(events.length, eventsAtRejection);
    assert.equal(openedCount, 2);
    assert.equal(closedCount, 2);
    assert.ok(
      events.some(
        (e) =>
          e.kind === "case.finished" && e.caseId === "c2" && e.payload["execution"] === "cancelled",
      ),
    );
    assert.ok(!events.some((e) => e.caseId === "c3"));
    assert.ok(!events.some((e) => e.kind === "run.finished"));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("run abort during a long-running exec cancels immediately without waiting for waitMs", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-runner-exec-abort-"));
  try {
    const plan = makePlan(tmp, [makeCase({ id: "exec-abort", name: "Abort Long Exec" })]);
    const controller = new AbortController();
    let turns = 0;

    const timer = setTimeout(() => {
      controller.abort(new Error("User cancelled"));
    }, 50);

    const startedAt = Date.now();
    try {
      const result = await runSweep(plan, {
        signal: controller.signal,
        openSession: async () =>
          createMockSession(() => {
            turns += 1;
            return JSON.stringify({
              action: "exec",
              mode: "process",
              argv: ["node", "-e", "setTimeout(()=>{}, 60000)"],
              waitMs: 60000,
            });
          }),
      });
      const elapsedMs = Date.now() - startedAt;

      assert.ok(elapsedMs < 2000, `Expected cancellation in < 2000ms, took ${elapsedMs}ms`);
      assert.equal(result.status, "cancelled");
      assert.equal(result.cases[0]?.execution, "cancelled");
      assert.equal(turns, 1);
    } finally {
      clearTimeout(timer);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
