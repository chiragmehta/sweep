import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { assertKnownKeys, parseDurationMs } from "./config.ts";
import type { GuideFile, Limits, SweepCase } from "./types.ts";

const IGNORED_DIRS = new Set([".git", "node_modules", ".cache", ".temp", ".tmp", "dist", ".plans"]);

const MAX_YAML_BYTES = 256 * 1024;
const MAX_GUIDE_BYTES = 128 * 1024;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function resolveRoot(cwd: string, explicitRoot?: string): string {
  if (explicitRoot) {
    return path.resolve(cwd, explicitRoot);
  }
  let cur = path.resolve(cwd);
  while (true) {
    if (existsSync(path.join(cur, ".git"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  // Non-git: check for sweep.config.yaml
  cur = path.resolve(cwd);
  while (true) {
    if (existsSync(path.join(cur, "sweep.config.yaml"))) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(cwd);
}

export function collectGuides(root: string, caseFile: string): GuideFile[] {
  const dir = path.dirname(path.resolve(caseFile));
  const rel = path.relative(root, dir);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return [];

  const dirs: string[] = [root];
  if (rel) {
    let cur = root;
    for (const seg of rel.split(path.sep)) {
      cur = path.join(cur, seg);
      dirs.push(cur);
    }
  }

  const guides: GuideFile[] = [];
  for (const d of dirs) {
    const candidate = path.join(d, "AGENTS.md");
    if (!existsSync(candidate)) continue;
    const st = statSync(candidate);
    if (!st.isFile()) continue;
    if (st.size > MAX_GUIDE_BYTES) {
      throw new Error(`Guide exceeds 128 KiB limit: ${candidate}`);
    }
    guides.push({
      path: candidate,
      relativePath: path.relative(root, candidate).replaceAll(path.sep, "/"),
      content: readFileSync(candidate, "utf8"),
    });
  }
  return guides;
}

export function loadCase(filePath: string, root: string): SweepCase {
  const abs = path.resolve(filePath);
  const st = statSync(abs);
  if (!st.isFile()) throw new Error(`Not a regular file: ${abs}`);
  if (st.size > MAX_YAML_BYTES) throw new Error(`Case file exceeds 256 KiB: ${abs}`);

  const rawText = readFileSync(abs, "utf8");
  if (rawText.includes("\0")) throw new Error(`Case file contains NUL byte: ${abs}`);

  const parsed: unknown = parseYaml(rawText, { uniqueKeys: true });
  if (!isRecord(parsed)) {
    throw new Error(`${abs}: sweep case must be a YAML mapping`);
  }

  const allowed = new Set(["name", "instructions", "scope", "tags", "evidence", "limits"]);
  for (const key of Object.keys(parsed)) {
    if (!allowed.has(key)) {
      throw new Error(`${abs}: unknown case field "${key}"`);
    }
  }

  if (typeof parsed.name !== "string" || !parsed.name.trim()) {
    throw new Error(`${abs}: "name" must be a non-empty string`);
  }
  if (typeof parsed.instructions !== "string" || !parsed.instructions.trim()) {
    throw new Error(`${abs}: "instructions" must be a non-empty string`);
  }

  let scope: string[];
  if (typeof parsed.scope === "string" && parsed.scope.trim()) {
    scope = [parsed.scope.trim()];
  } else if (
    Array.isArray(parsed.scope) &&
    parsed.scope.length > 0 &&
    parsed.scope.every((s) => typeof s === "string" && s.trim().length > 0)
  ) {
    scope = parsed.scope.map((s: string) => s.trim());
  } else {
    throw new Error(`${abs}: "scope" must be a non-empty string or list of non-empty strings`);
  }

  const tags: string[] = [];
  if (parsed.tags !== undefined) {
    if (
      !Array.isArray(parsed.tags) ||
      !parsed.tags.every((t) => typeof t === "string" && t.trim())
    ) {
      throw new Error(`${abs}: "tags" must be a list of non-empty strings`);
    }
    tags.push(...parsed.tags.map((t: string) => t.trim()));
  }

  const evidence: string[] = [];
  if (parsed.evidence !== undefined) {
    if (
      !Array.isArray(parsed.evidence) ||
      !parsed.evidence.every((e) => typeof e === "string" && e.trim())
    ) {
      throw new Error(`${abs}: "evidence" must be a list of non-empty strings`);
    }
    evidence.push(...parsed.evidence.map((e: string) => e.trim()));
  }

  let limits: Partial<Limits> | undefined;
  if (parsed.limits !== undefined) {
    if (!isRecord(parsed.limits)) {
      throw new Error(`${abs}: "limits" must be a mapping`);
    }
    assertKnownKeys(parsed.limits, ["timeout", "turns"], `${abs}: limits`);
    limits = {};
    if (parsed.limits.timeout !== undefined) {
      limits.timeoutMs = parseDurationMs(parsed.limits.timeout, `${abs}: limits.timeout`);
    }
    if (parsed.limits.turns !== undefined) {
      if (
        typeof parsed.limits.turns !== "number" ||
        !Number.isInteger(parsed.limits.turns) ||
        parsed.limits.turns < 1 ||
        parsed.limits.turns > 500
      ) {
        throw new Error(`${abs}: limits.turns must be an integer between 1 and 500`);
      }
      limits.turns = parsed.limits.turns;
    }
  }

  const relativeFile = path.relative(root, abs).replaceAll(path.sep, "/");
  const id = relativeFile.replace(/\.sweep\.yaml$/, "");

  return {
    id,
    file: abs,
    relativeFile,
    name: parsed.name.trim(),
    instructions: parsed.instructions.trim(),
    scope,
    tags,
    evidence,
    ...(limits ? { limits } : {}),
    guides: collectGuides(root, abs),
  };
}

export function makeDirectPromptCase(
  filePath: string,
  root: string,
  scope: string[],
  guidance?: string,
): SweepCase {
  const abs = path.resolve(filePath);
  if (statSync(abs).size > MAX_YAML_BYTES) throw new Error(`Prompt file exceeds 256 KiB: ${abs}`);
  const raw = readFileSync(abs, "utf8");
  if (raw.includes("\0")) throw new Error(`Prompt file contains NUL byte: ${abs}`);
  const instructions = guidance
    ? raw.includes("$@")
      ? raw.replaceAll("$@", () => guidance)
      : `${raw.trim()}\n\nGuidance:\n${guidance}`
    : raw.trim();
  const relativeFile = path.relative(root, abs).replaceAll(path.sep, "/");
  return {
    id: relativeFile.replace(/\.md$/, ""),
    file: abs,
    relativeFile,
    name: path.basename(abs, ".md"),
    instructions,
    scope,
    tags: [],
    evidence: [],
    guides: collectGuides(root, abs),
  };
}

function naturalCompare(a: string, b: string): number {
  const re = /(\d+|\D+)/g;
  const pa = a.match(re) ?? [a];
  const pb = b.match(re) ?? [b];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const sa = pa[i]!;
    const sb = pb[i]!;
    if (sa === sb) continue;
    const na = /^\d+$/.test(sa) ? Number(sa) : NaN;
    const nb = /^\d+$/.test(sb) ? Number(sb) : NaN;
    if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) {
      return na - nb;
    }
    return sa < sb ? -1 : 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

function walkSweepFiles(target: string, found: Set<string>): void {
  const st = statSync(target);
  if (st.isFile()) {
    if (!target.endsWith(".sweep.yaml")) {
      throw new Error(`Selection file is not a .sweep.yaml case: ${target}`);
    }
    found.add(path.resolve(target));
    return;
  }
  if (!st.isDirectory()) return;
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkSweepFiles(path.join(target, entry.name), found);
    } else if (entry.isFile() && entry.name.endsWith(".sweep.yaml")) {
      found.add(path.resolve(target, entry.name));
    }
  }
}

export interface DiscoveryFilters {
  grep?: string;
  tags?: string[];
}

export function discoverCases(
  root: string,
  cwd: string,
  targets: string[],
  filters: DiscoveryFilters = {},
): SweepCase[] {
  const roots = targets.length > 0 ? targets.map((t) => path.resolve(cwd, t)) : [cwd];
  const files = new Set<string>();
  for (const t of roots) {
    if (!existsSync(t)) {
      throw new Error(`Selection path not found: ${t}`);
    }
    const rel = path.relative(root, t);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Selection path is outside the workspace root ${root}: ${t}`);
    }
    walkSweepFiles(t, files);
  }

  const sorted = [...files].sort((a, b) =>
    naturalCompare(path.relative(root, a), path.relative(root, b)),
  );

  let cases = sorted.map((f) => loadCase(f, root));

  if (filters.grep) {
    const needle = filters.grep.toLowerCase();
    cases = cases.filter(
      (c) =>
        c.relativeFile.toLowerCase().includes(needle) ||
        c.name.toLowerCase().includes(needle) ||
        c.tags.some((t) => t.toLowerCase().includes(needle)),
    );
  }

  if (filters.tags && filters.tags.length > 0) {
    const required = filters.tags.map((t) => t.toLowerCase());
    cases = cases.filter((c) => {
      const caseTags = new Set(c.tags.map((t) => t.toLowerCase()));
      return required.every((r) => caseTags.has(r));
    });
  }

  return cases;
}
