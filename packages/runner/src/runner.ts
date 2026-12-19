import { setMaxListeners } from "node:events";
import {
  type CaseResult,
  type HarnessPreference,
  type RunResult,
  type RunSummary,
  type SweepCase,
  type SweepPlan,
} from "../../core/src/index.ts";
import { openHarnessSession, type HarnessSession } from "../../harness/src/index.ts";
import { RunJournal, sanitizeValue } from "./journal.ts";
import { renderMarkdownReport } from "./report.ts";
import { errorMessage, runTrial, type RunError, type RunOptions } from "./trial.ts";

export type { OperatorHandler, RunOptions } from "./trial.ts";

interface SharedSessionState {
  session: HarnessSession;
  key: string;
}

interface TrialSpec {
  index: number;
  sweepCase: SweepCase;
  trial: number;
}

function buildOpenErrorCaseResult(
  sweepCase: SweepCase,
  trial: number,
  message: string,
): CaseResult {
  const now = new Date().toISOString();
  return sanitizeValue({
    id: sweepCase.id,
    file: sweepCase.relativeFile || sweepCase.file,
    trial,
    name: sweepCase.name,
    harness: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    turns: 0,
    execution: "error",
    assessment: "not-assessed",
    report: "",
    findings: [],
    requirements: [],
    activities: [],
    error: message,
  });
}

function sessionCompatibilityKey(sweepCase: SweepCase): string {
  return JSON.stringify({
    scope: sweepCase.scope,
    guides: sweepCase.guides.map((g) => ({
      relativePath: g.relativePath,
      content: g.content,
    })),
  });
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

function computeSummary(cases: CaseResult[]): RunSummary {
  const summary = createEmptySummary();
  summary.total = cases.length;

  for (const c of cases) {
    switch (c.execution) {
      case "completed":
        summary.completed += 1;
        if (c.assessment === "pass") summary.passed += 1;
        else if (c.assessment === "fail") summary.failed += 1;
        else if (c.assessment === "findings") summary.findings += 1;
        else if (c.assessment === "inconclusive") summary.inconclusive += 1;
        break;
      case "blocked":
        summary.blocked += 1;
        break;
      case "error":
        summary.errors += 1;
        break;
      case "skipped":
        summary.skipped += 1;
        break;
      case "timeout":
        summary.timeout += 1;
        break;
      case "cancelled":
        summary.cancelled += 1;
        break;
    }
  }

  return summary;
}

function determineRunStatus(summary: RunSummary, aborted: boolean): RunResult["status"] {
  if (aborted) {
    return "cancelled";
  }
  if (summary.errors > 0 || summary.timeout > 0) {
    return "error";
  }
  if (summary.blocked > 0) {
    return "blocked";
  }
  // Trials cancelled by fail-fast follow the failure that stopped the run, so they do not change the status.
  return "completed";
}

function shouldTriggerFailFast(c: CaseResult): boolean {
  return (
    c.execution === "error" ||
    c.execution === "timeout" ||
    c.execution === "blocked" ||
    c.assessment === "fail"
  );
}

function buildUnrunCaseResult(
  sweepCase: SweepCase,
  trial: number,
  execution: "skipped" | "cancelled",
  report: string,
  error?: string,
): CaseResult {
  const now = new Date().toISOString();
  return {
    id: sweepCase.id,
    file: sweepCase.relativeFile || sweepCase.file,
    trial,
    name: sweepCase.name,
    harness: null,
    startedAt: now,
    finishedAt: now,
    durationMs: 0,
    turns: 0,
    execution,
    assessment: "not-assessed",
    report,
    findings: [],
    requirements: [],
    activities: [],
    ...(error !== undefined ? { error } : {}),
  };
}

export async function runSweep(plan: SweepPlan, options: RunOptions = {}): Promise<RunResult> {
  const runStartedAt = new Date().toISOString();
  const runStartedMs = Date.now();
  const openSession =
    options.openSession ??
    ((prefs: HarnessPreference[], cwd: string, signal?: AbortSignal) =>
      openHarnessSession(prefs, cwd, undefined, signal));
  const repeat = Math.max(1, Math.floor(plan.repeat));

  const trials: TrialSpec[] = [];
  for (const sweepCase of plan.cases) {
    for (let trial = 1; trial <= repeat; trial++) {
      trials.push({ index: trials.length, sweepCase, trial });
    }
  }

  const workerCount =
    plan.config.session === "isolated" && plan.config.jobs > 1 && trials.length > 1
      ? Math.min(plan.config.jobs, trials.length)
      : 1;

  const journal = new RunJournal(plan, { onEvent: options.onEvent });
  const runErrors: RunError[] = [];
  const orderedResults: Array<CaseResult | undefined> = Array.from({ length: trials.length });

  // Stops in-flight trials on run abort, fail-fast, or a worker error.
  const stopController = new AbortController();
  setMaxListeners(0, stopController.signal);
  const onExternalAbort = (): void => {
    stopController.abort(options.signal?.reason);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      onExternalAbort();
    } else {
      options.signal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }
  const trialOptions: RunOptions = { ...options, signal: stopController.signal };

  journal.emit("run.started", {
    workspace: plan.root,
    cases: plan.cases.length,
    repeat,
    sessionMode: plan.config.session,
    jobs: workerCount,
  });

  let shared: SharedSessionState | null = null;
  let failFastTriggered = false;

  const triggerFailFast = (): void => {
    failFastTriggered = true;
    stopController.abort(new Error("Stopped by fail-fast after prior failure"));
  };

  const closeSharedSession = async (): Promise<void> => {
    if (!shared) return;
    const toClose = shared.session;
    shared = null;
    await toClose.close().catch(() => {});
  };

  const checkPreRunSkipOrCancel = (spec: TrialSpec): CaseResult | null => {
    if (options.signal?.aborted) {
      const cancelledCase = buildUnrunCaseResult(
        spec.sweepCase,
        spec.trial,
        "cancelled",
        "Run cancelled.",
        "cancelled",
      );
      journal.emit(
        "case.finished",
        { execution: "cancelled", assessment: "not-assessed", error: "cancelled" },
        { caseId: spec.sweepCase.id, trial: spec.trial },
      );
      return cancelledCase;
    }

    if (failFastTriggered) {
      const skippedCase = buildUnrunCaseResult(
        spec.sweepCase,
        spec.trial,
        "skipped",
        "Skipped due to fail-fast after prior failure.",
      );
      journal.emit(
        "case.finished",
        { execution: "skipped", assessment: "not-assessed" },
        { caseId: spec.sweepCase.id, trial: spec.trial },
      );
      return skippedCase;
    }

    return null;
  };

  const handleOpenFailure = (spec: TrialSpec, err: unknown): CaseResult => {
    if (stopController.signal.aborted) {
      const cancelledCase = buildUnrunCaseResult(
        spec.sweepCase,
        spec.trial,
        "cancelled",
        "Run stopped while the harness was starting.",
        "cancelled",
      );
      journal.emit(
        "case.finished",
        { execution: "cancelled", assessment: "not-assessed", error: "cancelled" },
        { caseId: spec.sweepCase.id, trial: spec.trial },
      );
      return cancelledCase;
    }
    const msg = errorMessage(err);
    runErrors.push({
      code: "HARNESS_OPEN_ERROR",
      message: msg,
      path: spec.sweepCase.file,
    });
    const failedCase = buildOpenErrorCaseResult(spec.sweepCase, spec.trial, msg);
    journal.emit(
      "case.finished",
      { execution: "error", assessment: "not-assessed", error: msg },
      { caseId: spec.sweepCase.id, trial: spec.trial },
    );
    if (options.failFast) {
      triggerFailFast();
    }
    return failedCase;
  };

  const executeIsolatedTrial = async (spec: TrialSpec): Promise<CaseResult> => {
    const unrun = checkPreRunSkipOrCancel(spec);
    if (unrun) return unrun;

    let session: HarnessSession;
    try {
      session = await openSession(plan.config.harnesses, plan.root, stopController.signal);
    } catch (err) {
      return handleOpenFailure(spec, err);
    }

    try {
      const outcome = await runTrial(
        spec.sweepCase,
        spec.trial,
        plan,
        journal,
        trialOptions,
        session,
        runErrors,
      );
      if (options.failFast && shouldTriggerFailFast(outcome.result)) {
        triggerFailFast();
      }
      return outcome.result;
    } finally {
      await session.close().catch(() => {});
    }
  };

  try {
    if (plan.config.session === "shared") {
      for (const spec of trials) {
        const unrun = checkPreRunSkipOrCancel(spec);
        if (unrun) {
          orderedResults[spec.index] = unrun;
          continue;
        }

        let session: HarnessSession;
        try {
          const key = sessionCompatibilityKey(spec.sweepCase);
          if (shared && shared.key !== key) {
            await closeSharedSession();
          }
          if (!shared) {
            const opened = await openSession(
              plan.config.harnesses,
              plan.root,
              stopController.signal,
            );
            shared = { session: opened, key };
          }
          session = shared.session;
        } catch (err) {
          orderedResults[spec.index] = handleOpenFailure(spec, err);
          continue;
        }

        const outcome = await runTrial(
          spec.sweepCase,
          spec.trial,
          plan,
          journal,
          trialOptions,
          session,
          runErrors,
        );
        orderedResults[spec.index] = outcome.result;

        if (!outcome.sessionHealthy) {
          await closeSharedSession();
        }

        if (options.failFast && shouldTriggerFailFast(outcome.result)) {
          triggerFailFast();
        }
      }
    } else if (workerCount > 1) {
      let nextIndex = 0;
      let workerFailed = false;
      let workerError: unknown;
      const runWorker = async (): Promise<void> => {
        try {
          while (!workerFailed && nextIndex < trials.length) {
            const spec = trials[nextIndex++]!;
            orderedResults[spec.index] = await executeIsolatedTrial(spec);
          }
        } catch (err) {
          if (!workerFailed) {
            workerFailed = true;
            workerError = err;
          }
          stopController.abort(err);
        }
      };
      // Workers never reject, so all of them settle before the run continues.
      await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
      if (workerFailed) {
        throw workerError;
      }
    } else {
      for (const spec of trials) {
        orderedResults[spec.index] = await executeIsolatedTrial(spec);
      }
    }
  } finally {
    if (options.signal) {
      options.signal.removeEventListener("abort", onExternalAbort);
    }
    await closeSharedSession();
  }

  const caseResults = orderedResults as CaseResult[];

  const finishedAt = new Date().toISOString();
  const durationMs = Date.now() - runStartedMs;
  const summary = computeSummary(caseResults);
  const status = determineRunStatus(summary, options.signal?.aborted === true);

  const result: RunResult = sanitizeValue({
    schemaVersion: 1,
    command: "run",
    runId: journal.runId,
    status,
    startedAt: runStartedAt,
    finishedAt,
    durationMs,
    workspace: plan.root,
    output: {
      directory: journal.directory,
      plan: journal.planPath,
      report: journal.reportPath,
      result: journal.resultPath,
      events: journal.eventsPath,
    },
    summary,
    cases: caseResults,
    errors: runErrors,
  });

  const markdown = renderMarkdownReport(result);
  journal.emit("run.finished", {
    status: result.status,
    durationMs: result.durationMs,
    summary: result.summary,
  });
  journal.finalize(result, markdown);

  return result;
}
