import { DEFAULT_CONFIG } from "./config.ts";
import type { Action, Observation, SubagentConfig, SweepCase } from "./types.ts";

export const SCOPE_RULE =
  "Only the items in the scope are in scope. Everything else is out of scope.";

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function extractJsonObject(text: string): string {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    return trimmed;
  }
  const fenceMatches = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n```/g)];
  if (fenceMatches.length === 1 && fenceMatches[0]?.[1]) {
    return fenceMatches[0][1].trim();
  }
  throw new Error("Expected a single JSON action object (raw or inside one ```json block)");
}

export function parseAction(text: string): Action {
  const jsonText = extractJsonObject(text);
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (err) {
    throw new Error(`Invalid JSON action: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsed) || typeof parsed.action !== "string") {
    throw new Error('Action must be a JSON object with a string "action" field');
  }

  switch (parsed.action) {
    case "exec": {
      if (
        parsed.argv !== undefined &&
        (!Array.isArray(parsed.argv) ||
          parsed.argv.length === 0 ||
          !parsed.argv.every((a) => typeof a === "string"))
      ) {
        throw new Error("exec.argv must be a non-empty array of strings");
      }
      if (
        parsed.session !== undefined &&
        (typeof parsed.session !== "string" || !parsed.session.trim())
      ) {
        throw new Error("exec.session must be a non-empty string");
      }
      if (parsed.input !== undefined && typeof parsed.input !== "string") {
        throw new Error("exec.input must be a string");
      }
      if (parsed.key !== undefined && typeof parsed.key !== "string") {
        throw new Error("exec.key must be a string");
      }
      if (parsed.mode !== undefined && parsed.mode !== "pty" && parsed.mode !== "process") {
        throw new Error('exec.mode must be "pty" or "process"');
      }
      if (parsed.resize !== undefined) {
        if (
          !isRecord(parsed.resize) ||
          typeof parsed.resize.cols !== "number" ||
          typeof parsed.resize.rows !== "number" ||
          parsed.resize.cols < 10 ||
          parsed.resize.rows < 5
        ) {
          throw new Error("exec.resize must have numeric cols >= 10 and rows >= 5");
        }
      }
      if (
        parsed.waitMs !== undefined &&
        (typeof parsed.waitMs !== "number" || parsed.waitMs < 0 || parsed.waitMs > MAX_WAIT_MS)
      ) {
        throw new Error(`exec.waitMs must be a number between 0 and ${MAX_WAIT_MS}`);
      }
      return parsed as unknown as Action;
    }

    case "read": {
      if (typeof parsed.session !== "string" || !parsed.session.trim()) {
        throw new Error("read.session must be a non-empty string");
      }
      if (parsed.full !== undefined && typeof parsed.full !== "boolean") {
        throw new Error("read.full must be a boolean");
      }
      return parsed as unknown as Action;
    }

    case "ask": {
      if (
        parsed.kind !== "clarification" &&
        parsed.kind !== "approval" &&
        parsed.kind !== "manual"
      ) {
        throw new Error('ask.kind must be "clarification", "approval", or "manual"');
      }
      if (typeof parsed.question !== "string" || !parsed.question.trim()) {
        throw new Error("ask.question must be a non-empty string");
      }
      return parsed as unknown as Action;
    }

    case "finish": {
      if (
        parsed.assessment !== "pass" &&
        parsed.assessment !== "fail" &&
        parsed.assessment !== "findings" &&
        parsed.assessment !== "inconclusive"
      ) {
        throw new Error('finish.assessment must be "pass", "fail", "findings", or "inconclusive"');
      }
      if (typeof parsed.report !== "string" || !parsed.report.trim()) {
        throw new Error("finish.report must be a non-empty string");
      }
      if (parsed.findings !== undefined) {
        validateList(parsed.findings, "finish.findings", validateFinding);
      }
      if (parsed.requirements !== undefined) {
        validateList(parsed.requirements, "finish.requirements", validateRequirement);
      }
      return parsed as unknown as Action;
    }

    default:
      throw new Error(`Unknown action "${parsed.action}" (expected exec, read, ask, or finish)`);
  }
}

const MAX_WAIT_MS = 60_000;
const SEVERITIES = ["low", "medium", "high", "critical"];
const CONFIDENCES = ["low", "medium", "high"];
const REQUIREMENT_STATUSES = ["satisfied", "partial", "missing"];

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function validateList(
  value: unknown,
  field: string,
  validateItem: (item: Record<string, unknown>, field: string) => void,
): void {
  if (!Array.isArray(value)) {
    throw new Error(`${field} must be a list`);
  }
  value.forEach((item: unknown, idx) => {
    const itemField = `${field}[${idx}]`;
    if (!isRecord(item)) {
      throw new Error(`${itemField} must be an object`);
    }
    validateItem(item, itemField);
  });
}

function validateEvidence(value: unknown, field: string): void {
  if (value !== undefined && (!Array.isArray(value) || !value.every(isNonEmptyString))) {
    throw new Error(`${field}.evidence must be a list of non-empty strings`);
  }
}

function validateFinding(item: Record<string, unknown>, field: string): void {
  if (!isNonEmptyString(item.title) || !isNonEmptyString(item.impact)) {
    throw new Error(`${field} must have non-empty title and impact strings`);
  }
  if (typeof item.severity !== "string" || !SEVERITIES.includes(item.severity)) {
    throw new Error(`${field}.severity must be one of ${SEVERITIES.join(", ")}`);
  }
  if (
    item.confidence !== undefined &&
    (typeof item.confidence !== "string" || !CONFIDENCES.includes(item.confidence))
  ) {
    throw new Error(`${field}.confidence must be one of ${CONFIDENCES.join(", ")}`);
  }
  if (item.recommendation !== undefined && typeof item.recommendation !== "string") {
    throw new Error(`${field}.recommendation must be a string`);
  }
  validateEvidence(item.evidence, field);
}

function validateRequirement(item: Record<string, unknown>, field: string): void {
  if (typeof item.index !== "number" || !Number.isInteger(item.index) || item.index < 1) {
    throw new Error(`${field}.index must be a positive integer`);
  }
  if (typeof item.status !== "string" || !REQUIREMENT_STATUSES.includes(item.status)) {
    throw new Error(`${field}.status must be one of ${REQUIREMENT_STATUSES.join(", ")}`);
  }
  if (!isNonEmptyString(item.explanation)) {
    throw new Error(`${field}.explanation must be a non-empty string`);
  }
  validateEvidence(item.evidence, field);
}

export function buildInitialPrompt(
  sweepCase: SweepCase,
  scratchDir: string,
  guidance?: string,
  subagents?: SubagentConfig,
): string {
  const parts: string[] = [
    `# Sweep Investigation: ${sweepCase.name}`,
    "",
    `## Scope Rule`,
    SCOPE_RULE,
    "",
    "### Allowed Scope",
    ...sweepCase.scope.map((s) => `- ${s}`),
    `- Scratch directory (temporary files only): ${scratchDir}`,
    "",
  ];

  if (sweepCase.guides.length > 0) {
    parts.push("## Project Guides");
    for (const g of sweepCase.guides) {
      parts.push(`### ${g.relativePath}`, g.content.trim(), "");
    }
  }

  parts.push("## Instructions", sweepCase.instructions, "");

  if (sweepCase.evidence.length > 0) {
    parts.push("## Required Evidence", ...sweepCase.evidence.map((e, i) => `${i + 1}. ${e}`), "");
  }

  if (guidance) {
    parts.push("## Operator Guidance", guidance, "");
  }

  const maxSubagents = subagents?.max ?? DEFAULT_CONFIG.subagents.max;
  if (maxSubagents > 0) {
    const modelHint = subagents?.model
      ? `the "${subagents.model}" model`
      : "fast/flash/high-efficiency models";
    parts.push(
      "## Sharding & Subagent Guidance",
      "- Be comprehensive across the entire allowed scope; do not sample or skip items.",
      "- For large scopes, group or shard items intelligently so every part of the scope is covered.",
      `- When your harness supports subagents, use up to ${maxSubagents} subagents in parallel for read-only inspection shards, preferring ${modelHint}.`,
      "",
    );
  }

  parts.push(
    "## Response Protocol",
    "Reply with a single JSON object (raw or inside one ```json block) using one of these actions:",
    '- `{"action":"exec","session":"main","argv":["cmd","arg"],"mode":"pty","waitMs":500}` (or send `input`, `key`, `resize`)',
    '- `{"action":"read","session":"main"}`',
    '- `{"action":"ask","kind":"clarification|approval|manual","question":"..."}`',
    '- `{"action":"finish","assessment":"pass|fail|findings|inconclusive","report":"...","findings":[],"requirements":[]}`',
    '- Each finding: `{"title":"...","impact":"...","severity":"low|medium|high|critical"}`, optionally with `recommendation`, `confidence` (`low|medium|high`), and `evidence` (list of strings).',
    '- Each requirement: `{"index":1,"status":"satisfied|partial|missing","explanation":"..."}`, optionally with `evidence`; `index` is the Required Evidence item number.',
    `- \`waitMs\` must be between 0 and ${MAX_WAIT_MS}.`,
  );

  return parts.join("\n");
}

export function buildObservationPrompt(
  sweepCase: SweepCase,
  observation: Observation,
  note?: string,
): string {
  const parts: string[] = [
    SCOPE_RULE,
    "",
    `## Observation (${observation.id})`,
    `- Session: ${observation.session}`,
    `- State: ${observation.state}${observation.exitCode !== null ? ` (exit ${observation.exitCode})` : ""}`,
    `- Duration: ${observation.durationMs}ms`,
    ...(observation.truncated ? ["- Note: output truncated"] : []),
    "",
    "```text",
    observation.output,
    "```",
  ];
  if (note) {
    parts.push("", note);
  }
  parts.push("", "Respond with your next single JSON action.");
  return parts.join("\n");
}
