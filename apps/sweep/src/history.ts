import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { RunResult } from "../../../packages/core/src/index.ts";

interface CandidateRun {
  dirName: string;
  finishedAtMs: number;
  result: RunResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMatchingRunResult(parsed: unknown, resolvedWorkspace: string): parsed is RunResult {
  if (!isRecord(parsed)) return false;
  if (parsed.schemaVersion !== 1) return false;
  if (typeof parsed.workspace !== "string") return false;
  if (path.resolve(parsed.workspace) !== resolvedWorkspace) return false;
  if (!Array.isArray(parsed.cases)) return false;
  return true;
}

function parseTimestampMs(value: unknown): number {
  if (typeof value !== "string" || !value.trim()) return Number.NaN;
  return Date.parse(value);
}

export function findLastFailedCaseIds(outputDir: string, workspaceRoot: string): string[] {
  const resolvedWorkspace = path.resolve(workspaceRoot);
  const resolvedOutputDir = path.resolve(resolvedWorkspace, outputDir);

  if (!existsSync(resolvedOutputDir)) {
    return [];
  }

  let entries;
  try {
    if (!statSync(resolvedOutputDir).isDirectory()) {
      return [];
    }
    entries = readdirSync(resolvedOutputDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const candidates: CandidateRun[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) {
      if (!entry.isSymbolicLink()) continue;
      try {
        if (!statSync(path.join(resolvedOutputDir, entry.name)).isDirectory()) continue;
      } catch {
        continue;
      }
    }

    const resultPath = path.join(resolvedOutputDir, entry.name, "result.json");
    if (!existsSync(resultPath)) continue;

    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(resultPath, "utf8"));
    } catch {
      continue;
    }

    if (!isMatchingRunResult(parsed, resolvedWorkspace)) {
      continue;
    }

    candidates.push({
      dirName: entry.name,
      finishedAtMs: parseTimestampMs(parsed.finishedAt),
      result: parsed,
    });
  }

  if (candidates.length === 0) {
    return [];
  }

  candidates.sort((a, b) => {
    const aValid = Number.isFinite(a.finishedAtMs);
    const bValid = Number.isFinite(b.finishedAtMs);
    if (aValid && bValid && a.finishedAtMs !== b.finishedAtMs) {
      return b.finishedAtMs - a.finishedAtMs;
    }
    if (aValid !== bValid) {
      return bValid ? 1 : -1;
    }
    return b.dirName.localeCompare(a.dirName);
  });

  const newest = candidates[0]!.result;
  const failedIds = new Set<string>();

  for (const item of newest.cases) {
    if (!isRecord(item) || typeof item.id !== "string" || !item.id) {
      continue;
    }
    if (
      item.execution !== "completed" ||
      item.assessment === "fail" ||
      item.assessment === "inconclusive"
    ) {
      failedIds.add(item.id);
    }
  }

  return Array.from(failedIds);
}
