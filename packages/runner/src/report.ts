import {
  redactText,
  type CaseResult,
  type Finding,
  type RequirementResult,
  type RunResult,
} from "../../core/src/index.ts";

function formatDuration(durationMs: number): string {
  if (durationMs < 1000) {
    return `${durationMs}ms`;
  }
  const seconds = (durationMs / 1000).toFixed(2);
  return `${seconds}s`;
}

function formatHarness(c: CaseResult): string {
  if (!c.harness) return "none";
  const parts: string[] = [c.harness.name];
  if (c.harness.model) parts.push(`model=${c.harness.model}`);
  if (c.harness.effort) parts.push(`effort=${c.harness.effort}`);
  return parts.join(" ");
}

function renderFinding(finding: Finding | string, idx: number): string[] {
  if (typeof finding === "string") {
    return [`#### ${idx + 1}. Finding`, "", finding, ""];
  }
  const raw = finding as unknown as Record<string, unknown>;
  const severity =
    typeof finding.severity === "string" && finding.severity.trim()
      ? finding.severity.trim().toUpperCase()
      : "INFO";
  const title =
    typeof finding.title === "string" && finding.title.trim()
      ? finding.title.trim()
      : "Untitled finding";
  const impact =
    typeof finding.impact === "string" && finding.impact.trim()
      ? finding.impact.trim()
      : typeof raw.description === "string" && raw.description.trim()
        ? raw.description.trim()
        : "";
  const confidence =
    typeof finding.confidence === "string" && finding.confidence.trim()
      ? ` / confidence: ${finding.confidence.trim()}`
      : "";
  const lines = [`#### ${idx + 1}. [${severity}${confidence}] ${title}`, ""];
  if (impact) {
    lines.push(`- **Impact:** ${impact}`);
  }
  if (typeof finding.recommendation === "string" && finding.recommendation.trim()) {
    lines.push(`- **Recommendation:** ${finding.recommendation.trim()}`);
  }
  if (Array.isArray(finding.evidence) && finding.evidence.length > 0) {
    lines.push("- **Evidence:**");
    for (const item of finding.evidence) {
      lines.push(`  - ${String(item)}`);
    }
  }
  lines.push("");
  return lines;
}

function renderRequirement(req: RequirementResult): string[] {
  const status = typeof req.status === "string" ? req.status : "unknown";
  const index = typeof req.index === "number" ? req.index : 0;
  const explanation = typeof req.explanation === "string" ? req.explanation : "";
  const lines = [`- **[${status}] #${index}:** ${explanation}`];
  if (Array.isArray(req.evidence) && req.evidence.length > 0) {
    lines.push(`  - Evidence: ${req.evidence.map(String).join("; ")}`);
  }
  return lines;
}

function renderCaseSection(c: CaseResult): string[] {
  const lines: string[] = [
    `### ${c.name} (\`${c.id}\`, trial ${c.trial})`,
    "",
    `- **File:** \`${c.file}\``,
    `- **Harness:** ${formatHarness(c)}`,
    `- **Execution:** \`${c.execution}\``,
    `- **Assessment:** \`${c.assessment}\``,
    `- **Duration:** ${formatDuration(c.durationMs)}`,
    `- **Turns:** ${c.turns}`,
  ];

  if (c.error) {
    lines.push(`- **Error:** ${c.error}`);
  }
  lines.push("");

  if (c.report.trim()) {
    lines.push("#### Report", "", c.report.trim(), "");
  }

  if (c.findings.length > 0) {
    lines.push("#### Findings", "");
    for (let i = 0; i < c.findings.length; i++) {
      lines.push(...renderFinding(c.findings[i]!, i));
    }
  }

  if (c.requirements.length > 0) {
    lines.push("#### Requirements", "");
    for (const req of c.requirements) {
      lines.push(...renderRequirement(req));
    }
    lines.push("");
  }

  return lines;
}

export function renderMarkdownReport(result: RunResult): string {
  const s = result.summary;
  const lines: string[] = [
    "# Sweep Run Report",
    "",
    `- **Run ID:** ${result.runId ?? "none"}`,
    `- **Status:** \`${result.status}\``,
    `- **Workspace:** \`${result.workspace}\``,
    `- **Started:** ${result.startedAt}`,
    `- **Finished:** ${result.finishedAt}`,
    `- **Duration:** ${formatDuration(result.durationMs)}`,
    "",
    "## Summary",
    "",
    "| Metric | Count |",
    "| --- | ---: |",
    `| Total | ${s.total} |`,
    `| Completed | ${s.completed} |`,
    `| Passed | ${s.passed} |`,
    `| Failed | ${s.failed} |`,
    `| Findings | ${s.findings} |`,
    `| Blocked | ${s.blocked} |`,
    `| Errors | ${s.errors} |`,
    `| Skipped | ${s.skipped} |`,
    `| Timeout | ${s.timeout} |`,
    `| Cancelled | ${s.cancelled} |`,
    `| Inconclusive | ${s.inconclusive} |`,
    "",
  ];

  if (result.errors.length > 0) {
    lines.push("## Run Errors", "");
    for (const err of result.errors) {
      const target = err.path ? ` (${err.path})` : "";
      lines.push(`- **${err.code}**${target}: ${err.message}`);
    }
    lines.push("");
  }

  lines.push("## Cases", "");
  if (result.cases.length === 0) {
    lines.push("No cases were executed.", "");
  } else {
    for (const c of result.cases) {
      lines.push(...renderCaseSection(c));
    }
  }

  return redactText(lines.join("\n"));
}
