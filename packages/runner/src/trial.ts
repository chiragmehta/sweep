import {
  buildInitialPrompt,
  buildObservationPrompt,
  parseAction,
  redactText,
  SCOPE_RULE,
  type ActivityRecord,
  type AskAction,
  type AssessmentStatus,
  type CaseResult,
  type ExecAction,
  type ExecutionStatus,
  type Finding,
  type HarnessPreference,
  type JournalEvent,
  type Observation,
  type ReadAction,
  type RequirementResult,
  type SweepCase,
  type SweepPlan,
} from "../../core/src/index.ts";
import type { HarnessSession } from "../../harness/src/index.ts";
import { createTerminalDriver, type TerminalDriver } from "../../terminal/src/index.ts";
import { RunJournal, sanitizeValue } from "./journal.ts";

const MAX_CONSECUTIVE_INVALID = 3;

export type OperatorHandler = (
  ask: AskAction,
  caseId: string,
  signal: AbortSignal,
) => Promise<string | null>;

export interface RunOptions {
  signal?: AbortSignal;
  interactive?: boolean;
  failFast?: boolean;
  onEvent?: (event: JournalEvent) => void;
  operator?: OperatorHandler;
  openSession?: (
    prefs: HarnessPreference[],
    cwd: string,
    signal?: AbortSignal,
  ) => Promise<HarnessSession>;
}

export interface RunError {
  code: string;
  message: string;
  path: string | null;
}

export interface TrialOutcome {
  result: CaseResult;
  sessionHealthy: boolean;
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function summarizeExec(action: ExecAction, obs: Observation): string {
  const session = action.session?.trim() || obs.session;
  const op = action.argv
    ? action.argv.join(" ")
    : action.key
      ? `key=${action.key}`
      : action.resize
        ? `resize=${action.resize.cols}x${action.resize.rows}`
        : "input";
  const exitSuffix = obs.exitCode !== null ? ` exit=${obs.exitCode}` : "";
  return `exec [${session}] ${op} (${obs.state}${exitSuffix})`;
}

function summarizeRead(action: ReadAction, obs: Observation): string {
  const exitSuffix = obs.exitCode !== null ? ` exit=${obs.exitCode}` : "";
  return `read [${action.session}]${action.full ? " (full)" : ""} (${obs.state}${exitSuffix})`;
}

function buildInvalidActionPrompt(parseError: string): string {
  return [
    SCOPE_RULE,
    "",
    "## Invalid Action",
    `Your previous reply could not be parsed as a valid action: ${parseError}`,
    "Reply with a single JSON object (raw or inside one ```json block) using action exec, read, ask, or finish.",
  ].join("\n");
}

function buildToolErrorPrompt(actionType: "exec" | "read", message: string): string {
  return [
    SCOPE_RULE,
    "",
    `## Terminal Error (${actionType})`,
    message,
    "",
    "Respond with your next single JSON action.",
  ].join("\n");
}

function buildOperatorAnswerPrompt(ask: AskAction, answer: string): string {
  return [
    SCOPE_RULE,
    "",
    `## Operator Response (${ask.kind})`,
    `Question: ${ask.question}`,
    `Answer: ${answer}`,
    "",
    "Respond with your next single JSON action.",
  ].join("\n");
}

export async function runTrial(
  sweepCase: SweepCase,
  trial: number,
  plan: SweepPlan,
  journal: RunJournal,
  options: RunOptions,
  session: HarnessSession,
  runErrors: RunError[],
): Promise<TrialOutcome> {
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const meta = { caseId: sweepCase.id, trial };

  const maxTurns = sweepCase.limits?.turns ?? plan.config.limits.turns;
  const timeoutMs = sweepCase.limits?.timeoutMs ?? plan.config.limits.timeoutMs;
  const deadlineMs = startedMs + timeoutMs;

  const scratch = journal.scratchDir(sweepCase.id, trial);
  const driver: TerminalDriver = createTerminalDriver({ cwd: plan.root });

  const activities: ActivityRecord[] = [];
  let findings: Finding[] = [];
  let requirements: RequirementResult[] = [];
  let report = "";
  let execution: ExecutionStatus = "error";
  let assessment: AssessmentStatus = "not-assessed";
  let caseError: string | undefined;
  let turns = 0;
  let consecutiveInvalid = 0;
  let sessionHealthy = true;

  const trialAbort = new AbortController();
  let timedOut = false;
  let cancelled = false;

  const onParentAbort = (): void => {
    cancelled = true;
    trialAbort.abort(options.signal?.reason);
  };
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  const markInterrupted = (): void => {
    assessment = "not-assessed";
    sessionHealthy = false;
    if (cancelled) {
      execution = "cancelled";
      caseError = "cancelled";
    } else {
      execution = "timeout";
      caseError = `Case timed out after ${timeoutMs}ms`;
    }
  };

  try {
    if (options.signal) {
      if (options.signal.aborted) {
        cancelled = true;
        trialAbort.abort(options.signal.reason);
      } else {
        options.signal.addEventListener("abort", onParentAbort, { once: true });
      }
    }

    timeoutTimer = setTimeout(() => {
      timedOut = true;
      trialAbort.abort(new Error(`Case timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    timeoutTimer.unref?.();

    journal.emit(
      "case.started",
      {
        name: sweepCase.name,
        file: sweepCase.relativeFile || sweepCase.file,
        harness: session.preference,
        scratchDir: scratch,
        maxTurns,
        timeoutMs,
      },
      meta,
    );

    let prompt = buildInitialPrompt(sweepCase, scratch, plan.guidance, plan.config.subagents);
    let done = false;

    while (!done) {
      if (cancelled || timedOut || Date.now() >= deadlineMs) {
        markInterrupted();
        break;
      }

      if (turns >= maxTurns) {
        execution = "error";
        assessment = "not-assessed";
        caseError = `Exceeded maximum turns (${maxTurns})`;
        sessionHealthy = false;
        runErrors.push({
          code: "MAX_TURNS_EXCEEDED",
          message: caseError,
          path: sweepCase.file,
        });
        break;
      }

      turns += 1;
      journal.emit("turn.started", { turn: turns }, meta);

      let reply: string;
      try {
        reply = await session.send(prompt, {
          signal: trialAbort.signal,
          onProgress: (ev) => {
            journal.emit(
              "harness.progress",
              {
                harness: session.preference.name,
                kind: ev.kind,
                summary: ev.summary,
              },
              meta,
            );
          },
        });
      } catch (err) {
        sessionHealthy = false;
        if (trialAbort.signal.aborted) {
          markInterrupted();
        } else {
          const msg = errorMessage(err);
          execution = "error";
          assessment = "not-assessed";
          caseError = msg;
          runErrors.push({
            code: "HARNESS_ERROR",
            message: msg,
            path: sweepCase.file,
          });
        }
        break;
      }

      let parsedAction;
      try {
        parsedAction = parseAction(reply);
        consecutiveInvalid = 0;
      } catch (err) {
        consecutiveInvalid += 1;
        const parseErr = errorMessage(err);
        const nowIso = new Date().toISOString();
        activities.push({
          id: `invalid-${turns}`,
          type: "system",
          status: "error",
          startedAt: nowIso,
          finishedAt: nowIso,
          durationMs: 0,
          summary: `Invalid action (${consecutiveInvalid}/${MAX_CONSECUTIVE_INVALID}): ${parseErr}`,
        });
        journal.emit(
          "turn.parse_error",
          { turn: turns, attempt: consecutiveInvalid, error: parseErr },
          meta,
        );

        if (consecutiveInvalid >= MAX_CONSECUTIVE_INVALID) {
          sessionHealthy = false;
          execution = "error";
          assessment = "not-assessed";
          caseError = `Exceeded ${MAX_CONSECUTIVE_INVALID} consecutive invalid replies: ${parseErr}`;
          runErrors.push({
            code: "INVALID_ACTION_LIMIT",
            message: caseError,
            path: sweepCase.file,
          });
          break;
        }

        prompt = buildInvalidActionPrompt(parseErr);
        continue;
      }

      switch (parsedAction.action) {
        case "exec": {
          const actStartedAt = new Date().toISOString();
          const actStartMs = Date.now();
          try {
            const obs = await driver.exec(parsedAction, trialAbort.signal);
            const actFinishedAt = new Date().toISOString();
            activities.push({
              id: obs.id,
              type: "exec",
              status: "ok",
              startedAt: actStartedAt,
              finishedAt: actFinishedAt,
              durationMs: obs.durationMs,
              summary: summarizeExec(parsedAction, obs),
              exitCode: obs.exitCode,
            });
            journal.emit(
              "action.exec",
              {
                turn: turns,
                observationId: obs.id,
                session: obs.session,
                argv: parsedAction.argv,
                mode: parsedAction.mode ?? "pty",
                state: obs.state,
                exitCode: obs.exitCode,
                durationMs: obs.durationMs,
                truncated: obs.truncated,
                output: obs.output,
              },
              meta,
            );
            if (trialAbort.signal.aborted) {
              markInterrupted();
              done = true;
              break;
            }
            prompt = buildObservationPrompt(sweepCase, obs);
          } catch (err) {
            const msg = errorMessage(err);
            const actDuration = Date.now() - actStartMs;
            activities.push({
              id: `exec-err-${turns}`,
              type: "exec",
              status: "error",
              startedAt: actStartedAt,
              finishedAt: new Date().toISOString(),
              durationMs: actDuration,
              summary: `exec error: ${msg}`,
            });
            journal.emit(
              "action.exec",
              {
                turn: turns,
                status: "error",
                session: parsedAction.session ?? "main",
                error: msg,
              },
              meta,
            );
            if (trialAbort.signal.aborted) {
              markInterrupted();
              done = true;
              break;
            }
            prompt = buildToolErrorPrompt("exec", msg);
          }
          break;
        }

        case "read": {
          const actStartedAt = new Date().toISOString();
          const actStartMs = Date.now();
          try {
            const obs = await driver.read(parsedAction, trialAbort.signal);
            const actFinishedAt = new Date().toISOString();
            activities.push({
              id: obs.id,
              type: "read",
              status: "ok",
              startedAt: actStartedAt,
              finishedAt: actFinishedAt,
              durationMs: obs.durationMs,
              summary: summarizeRead(parsedAction, obs),
              exitCode: obs.exitCode,
            });
            journal.emit(
              "action.read",
              {
                turn: turns,
                observationId: obs.id,
                session: obs.session,
                full: parsedAction.full ?? false,
                state: obs.state,
                exitCode: obs.exitCode,
                durationMs: obs.durationMs,
                truncated: obs.truncated,
                output: obs.output,
              },
              meta,
            );
            if (trialAbort.signal.aborted) {
              markInterrupted();
              done = true;
              break;
            }
            prompt = buildObservationPrompt(sweepCase, obs);
          } catch (err) {
            const msg = errorMessage(err);
            const actDuration = Date.now() - actStartMs;
            activities.push({
              id: `read-err-${turns}`,
              type: "read",
              status: "error",
              startedAt: actStartedAt,
              finishedAt: new Date().toISOString(),
              durationMs: actDuration,
              summary: `read error: ${msg}`,
            });
            journal.emit(
              "action.read",
              {
                turn: turns,
                status: "error",
                session: parsedAction.session,
                error: msg,
              },
              meta,
            );
            if (trialAbort.signal.aborted) {
              markInterrupted();
              done = true;
              break;
            }
            prompt = buildToolErrorPrompt("read", msg);
          }
          break;
        }

        case "ask": {
          const actStartedAt = new Date().toISOString();
          const actStartMs = Date.now();
          if (options.interactive && options.operator) {
            journal.emit(
              "action.ask",
              {
                turn: turns,
                kind: parsedAction.kind,
                question: parsedAction.question,
                reason: parsedAction.reason,
                interactive: true,
              },
              meta,
            );
            try {
              const answer = await options.operator(parsedAction, sweepCase.id, trialAbort.signal);
              const actFinishedAt = new Date().toISOString();
              const actDuration = Date.now() - actStartMs;
              if (trialAbort.signal.aborted) {
                markInterrupted();
                activities.push({
                  id: `ask-${turns}`,
                  type: "ask",
                  status: "error",
                  startedAt: actStartedAt,
                  finishedAt: actFinishedAt,
                  durationMs: actDuration,
                  summary: `Operator ask interrupted (${execution}): ${parsedAction.question}`,
                });
                done = true;
              } else if (answer === null) {
                activities.push({
                  id: `ask-${turns}`,
                  type: "ask",
                  status: "blocked",
                  startedAt: actStartedAt,
                  finishedAt: actFinishedAt,
                  durationMs: actDuration,
                  summary: `Operator declined ask (${parsedAction.kind}): ${parsedAction.question}`,
                });
                journal.emit(
                  "action.ask.blocked",
                  { turn: turns, reason: "human_intervention_required" },
                  meta,
                );
                execution = "blocked";
                assessment = "not-assessed";
                caseError = "human_intervention_required";
                report = parsedAction.reason
                  ? `${parsedAction.question}\n\nReason: ${parsedAction.reason}`
                  : parsedAction.question;
                sessionHealthy = false;
                done = true;
              } else {
                activities.push({
                  id: `ask-${turns}`,
                  type: "ask",
                  status: "ok",
                  startedAt: actStartedAt,
                  finishedAt: actFinishedAt,
                  durationMs: actDuration,
                  summary: `Operator answered ask (${parsedAction.kind}): ${parsedAction.question}`,
                });
                journal.emit("action.ask.answered", { turn: turns, kind: parsedAction.kind }, meta);
                prompt = buildOperatorAnswerPrompt(parsedAction, answer);
              }
            } catch (err) {
              const msg = errorMessage(err);
              const actDuration = Date.now() - actStartMs;
              const interrupted = trialAbort.signal.aborted;
              if (interrupted) {
                markInterrupted();
              } else {
                execution = "error";
                assessment = "not-assessed";
                caseError = msg;
                sessionHealthy = false;
                runErrors.push({
                  code: "OPERATOR_ERROR",
                  message: msg,
                  path: sweepCase.file,
                });
              }
              activities.push({
                id: `ask-${turns}`,
                type: "ask",
                status: "error",
                startedAt: actStartedAt,
                finishedAt: new Date().toISOString(),
                durationMs: actDuration,
                summary: interrupted
                  ? `Operator ask interrupted (${execution}): ${parsedAction.question}`
                  : `Operator handler error: ${msg}`,
              });
              done = true;
            }
          } else {
            const actFinishedAt = new Date().toISOString();
            activities.push({
              id: `ask-${turns}`,
              type: "ask",
              status: "blocked",
              startedAt: actStartedAt,
              finishedAt: actFinishedAt,
              durationMs: 0,
              summary: `Blocked on unattended ask (${parsedAction.kind}): ${parsedAction.question}`,
            });
            journal.emit(
              "action.ask",
              {
                turn: turns,
                kind: parsedAction.kind,
                question: parsedAction.question,
                reason: parsedAction.reason,
                interactive: false,
                error: "human_intervention_required",
              },
              meta,
            );
            execution = "blocked";
            assessment = "not-assessed";
            caseError = "human_intervention_required";
            report = parsedAction.reason
              ? `${parsedAction.question}\n\nReason: ${parsedAction.reason}`
              : parsedAction.question;
            sessionHealthy = false;
            done = true;
          }
          break;
        }

        case "finish": {
          const nowIso = new Date().toISOString();
          findings = Array.isArray(parsedAction.findings)
            ? sanitizeValue(parsedAction.findings)
            : [];
          requirements = Array.isArray(parsedAction.requirements)
            ? sanitizeValue(parsedAction.requirements)
            : [];
          report = redactText(parsedAction.report);
          assessment = parsedAction.assessment;
          execution = "completed";
          activities.push({
            id: `finish-${turns}`,
            type: "finish",
            status: "ok",
            startedAt: nowIso,
            finishedAt: nowIso,
            durationMs: 0,
            summary: `Finished with assessment "${parsedAction.assessment}"`,
          });
          journal.emit(
            "action.finish",
            {
              turn: turns,
              assessment: parsedAction.assessment,
              findingsCount: findings.length,
              requirementsCount: requirements.length,
            },
            meta,
          );
          done = true;
          break;
        }
      }
    }
  } finally {
    clearTimeout(timeoutTimer);
    if (options.signal) {
      options.signal.removeEventListener("abort", onParentAbort);
    }
    await driver.close().catch(() => {});
  }

  const finishedAt = new Date().toISOString();
  const durationMs = Date.now() - startedMs;

  const result: CaseResult = sanitizeValue({
    id: sweepCase.id,
    file: sweepCase.relativeFile || sweepCase.file,
    trial,
    name: sweepCase.name,
    harness: session.preference,
    startedAt,
    finishedAt,
    durationMs,
    turns,
    execution,
    assessment,
    report,
    findings,
    requirements,
    activities,
    ...(caseError !== undefined ? { error: caseError } : {}),
  });

  journal.emit(
    "case.finished",
    {
      execution: result.execution,
      assessment: result.assessment,
      turns: result.turns,
      durationMs: result.durationMs,
      ...(result.error !== undefined ? { error: result.error } : {}),
    },
    meta,
  );

  return { result, sessionHealthy };
}
