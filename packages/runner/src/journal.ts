import { randomBytes } from "node:crypto";
import { appendFileSync, chmodSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  redactText,
  type JournalEvent,
  type RunResult,
  type SweepPlan,
} from "../../core/src/index.ts";

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatRunTimestamp(date: Date): string {
  const year = date.getUTCFullYear();
  const month = pad2(date.getUTCMonth() + 1);
  const day = pad2(date.getUTCDate());
  const hours = pad2(date.getUTCHours());
  const minutes = pad2(date.getUTCMinutes());
  const seconds = pad2(date.getUTCSeconds());
  return `${year}${month}${day}-${hours}${minutes}${seconds}`;
}

function generateRunId(now: Date): string {
  return `${formatRunTimestamp(now)}-${randomBytes(3).toString("hex")}`;
}

function sanitizeSegment(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned || "case";
}

function writePrivateFile(filePath: string, content: string): void {
  writeFileSync(filePath, content, { encoding: "utf8", mode: 0o600 });
  chmodSync(filePath, 0o600);
}

export function sanitizeValue<T>(value: T): T {
  if (typeof value === "string") {
    return redactText(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (v !== undefined) {
        out[k] = sanitizeValue(v);
      }
    }
    return out as T;
  }
  return value;
}

export interface RunJournalOptions {
  onEvent?: (event: JournalEvent) => void;
}

export class RunJournal {
  readonly runId: string;
  readonly directory: string;
  readonly planPath: string;
  readonly eventsPath: string;
  readonly resultPath: string;
  readonly reportPath: string;

  private seq = 0;
  private readonly onEvent?: (event: JournalEvent) => void;

  constructor(plan: SweepPlan, options: RunJournalOptions = {}) {
    this.onEvent = options.onEvent;
    this.runId = generateRunId(new Date());

    const outputBase = path.resolve(plan.root, plan.config.output);
    mkdirSync(outputBase, { recursive: true, mode: 0o700 });

    this.directory = path.join(outputBase, this.runId);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    chmodSync(this.directory, 0o700);

    this.planPath = path.join(this.directory, "plan.json");
    this.eventsPath = path.join(this.directory, "events.jsonl");
    this.resultPath = path.join(this.directory, "result.json");
    this.reportPath = path.join(this.directory, "report.md");

    writePrivateFile(this.planPath, `${JSON.stringify(sanitizeValue(plan), null, 2)}\n`);
    writePrivateFile(this.eventsPath, "");
  }

  scratchDir(caseId: string, trial: number): string {
    const scratchRoot = path.join(this.directory, "scratch");
    mkdirSync(scratchRoot, { recursive: true, mode: 0o700 });
    chmodSync(scratchRoot, 0o700);

    const dir = path.join(scratchRoot, `${sanitizeSegment(caseId)}-trial-${trial}`);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    return dir;
  }

  emit(
    kind: string,
    payload: Record<string, unknown> = {},
    meta?: { caseId?: string; trial?: number },
  ): JournalEvent {
    this.seq += 1;
    const event: JournalEvent = {
      seq: this.seq,
      timestamp: new Date().toISOString(),
      kind,
      ...(meta?.caseId !== undefined ? { caseId: meta.caseId } : {}),
      ...(meta?.trial !== undefined ? { trial: meta.trial } : {}),
      payload: sanitizeValue(payload),
    };
    appendFileSync(this.eventsPath, `${JSON.stringify(event)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    this.onEvent?.(event);
    return event;
  }

  finalize(result: RunResult, markdown: string): void {
    const sanitizedResult = sanitizeValue(result);
    const sanitizedMarkdown = redactText(markdown);
    writePrivateFile(this.resultPath, `${JSON.stringify(sanitizedResult, null, 2)}\n`);
    writePrivateFile(
      this.reportPath,
      sanitizedMarkdown.endsWith("\n") ? sanitizedMarkdown : `${sanitizedMarkdown}\n`,
    );
  }
}
