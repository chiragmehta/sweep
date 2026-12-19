export type HarnessName = "pi" | "claude" | "codex" | "agy";

export interface HarnessPreference {
  name: HarnessName;
  model?: string;
  effort?: string;
  bin?: string;
}

export interface Limits {
  timeoutMs: number;
  turns: number;
}

export interface SubagentConfig {
  max: number;
  model?: string;
}

export interface SweepConfig {
  harnesses: HarnessPreference[];
  session: "isolated" | "shared";
  jobs: number;
  subagents: SubagentConfig;
  output: string;
  limits: Limits;
}

export interface GuideFile {
  path: string;
  relativePath: string;
  content: string;
}

export interface SweepCase {
  id: string;
  file: string;
  relativeFile: string;
  name: string;
  instructions: string;
  scope: string[];
  tags: string[];
  evidence: string[];
  limits?: Partial<Limits>;
  guides: GuideFile[];
}

export interface SweepPlan {
  root: string;
  cwd: string;
  config: SweepConfig;
  cases: SweepCase[];
  guidance?: string;
  repeat: number;
}

export interface ExecAction {
  action: "exec";
  session?: string;
  argv?: string[];
  input?: string;
  key?: string;
  mode?: "pty" | "process";
  resize?: { cols: number; rows: number };
  waitMs?: number;
}

export interface ReadAction {
  action: "read";
  session: string;
  full?: boolean;
}

export interface AskAction {
  action: "ask";
  kind: "clarification" | "approval" | "manual";
  question: string;
  reason?: string;
}

export interface Finding {
  title: string;
  impact: string;
  recommendation?: string;
  severity: "low" | "medium" | "high" | "critical";
  confidence?: "low" | "medium" | "high";
  evidence?: string[];
}

export interface RequirementResult {
  index: number;
  status: "satisfied" | "partial" | "missing";
  explanation: string;
  evidence?: string[];
}

export interface FinishAction {
  action: "finish";
  assessment: "pass" | "fail" | "findings" | "inconclusive";
  report: string;
  findings?: Finding[];
  requirements?: RequirementResult[];
}

export type Action = ExecAction | ReadAction | AskAction | FinishAction;

export interface Observation {
  id: string;
  session: string;
  state: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  durationMs: number;
  output: string;
  truncated: boolean;
  cols?: number;
  rows?: number;
}

export type ExecutionStatus =
  | "completed"
  | "blocked"
  | "error"
  | "timeout"
  | "cancelled"
  | "skipped";

export type AssessmentStatus = "pass" | "fail" | "findings" | "inconclusive" | "not-assessed";

export interface ActivityRecord {
  id: string;
  type: Action["action"] | "system";
  status: "ok" | "error" | "blocked";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  summary: string;
  exitCode?: number | null;
}

export interface CaseResult {
  id: string;
  file: string;
  trial: number;
  name: string;
  harness: HarnessPreference | null;
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  turns: number;
  execution: ExecutionStatus;
  assessment: AssessmentStatus;
  report: string;
  findings: Finding[];
  requirements: RequirementResult[];
  activities: ActivityRecord[];
  error?: string;
}

export interface RunSummary {
  total: number;
  completed: number;
  passed: number;
  failed: number;
  findings: number;
  blocked: number;
  errors: number;
  skipped: number;
  timeout: number;
  cancelled: number;
  inconclusive: number;
}

export interface RunResult {
  schemaVersion: 1;
  command: string;
  runId: string | null;
  status: "completed" | "blocked" | "error" | "cancelled";
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  workspace: string;
  output: {
    directory: string | null;
    plan: string | null;
    report: string | null;
    result: string | null;
    events: string | null;
  };
  summary: RunSummary;
  cases: CaseResult[];
  errors: Array<{ code: string; message: string; path: string | null }>;
  data?: unknown;
}

export interface JournalEvent {
  seq: number;
  timestamp: string;
  kind: string;
  caseId?: string;
  trial?: number;
  payload: Record<string, unknown>;
}
