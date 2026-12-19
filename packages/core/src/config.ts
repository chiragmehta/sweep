import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type {
  HarnessName,
  HarnessPreference,
  Limits,
  SubagentConfig,
  SweepConfig,
} from "./types.ts";

const VALID_HARNESSES = new Set<HarnessName>(["pi", "claude", "codex", "agy"]);

export const DEFAULT_CONFIG: SweepConfig = {
  harnesses: [{ name: "pi" }, { name: "claude" }, { name: "codex" }, { name: "agy" }],
  session: "isolated",
  jobs: 4,
  subagents: { max: 4 },
  output: ".cache/sweep",
  limits: {
    timeoutMs: 30 * 60 * 1000,
    turns: 100,
  },
};

export function parseDurationMs(value: unknown, field = "limits.timeout"): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1000 && value <= 3_600_000) {
    return Math.floor(value);
  }
  if (typeof value !== "string") {
    throw new Error(`${field} must be a duration string like "30m" or "120s"`);
  }
  const match = /^(\d+)(s|m|h)$/.exec(value.trim());
  if (!match) {
    throw new Error(`${field} has invalid duration "${value}" (use whole s, m, or h)`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const multiplier = unit === "s" ? 1000 : unit === "m" ? 60_000 : 3_600_000;
  const ms = amount * multiplier;
  if (ms < 1000 || ms > 3_600_000) {
    throw new Error(`${field} must be between 1s and 1h`);
  }
  return ms;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function assertKnownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) {
      throw new Error(`${field}: unknown key "${key}"`);
    }
  }
}

function parseHarnesses(raw: unknown, source: string): HarnessPreference[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error(`${source}: harnesses must be a non-empty list`);
  }
  return raw.map((entry, idx) => {
    if (typeof entry === "string") {
      if (!VALID_HARNESSES.has(entry as HarnessName)) {
        throw new Error(`${source}: harnesses[${idx}] unknown harness "${entry}"`);
      }
      return { name: entry as HarnessName };
    }
    if (
      !isRecord(entry) ||
      typeof entry.name !== "string" ||
      !VALID_HARNESSES.has(entry.name as HarnessName)
    ) {
      throw new Error(`${source}: harnesses[${idx}].name must be one of pi, claude, codex, agy`);
    }
    assertKnownKeys(entry, ["name", "model", "effort"], `${source}: harnesses[${idx}]`);
    const pref: HarnessPreference = { name: entry.name as HarnessName };
    if (entry.model !== undefined) {
      if (typeof entry.model !== "string" || !entry.model.trim()) {
        throw new Error(`${source}: harnesses[${idx}].model must be a non-empty string`);
      }
      pref.model = entry.model.trim();
    }
    if (entry.effort !== undefined) {
      if (typeof entry.effort !== "string" || !entry.effort.trim()) {
        throw new Error(`${source}: harnesses[${idx}].effort must be a non-empty string`);
      }
      pref.effort = entry.effort.trim();
    }
    return pref;
  });
}

interface PartialSweepConfig {
  harnesses?: HarnessPreference[];
  session?: "isolated" | "shared";
  jobs?: number;
  subagents?: Partial<SubagentConfig>;
  output?: string;
  limits?: Partial<Limits>;
}

function parseBoundedInteger(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${field} must be an integer between ${min} and ${max}`);
  }
  return value;
}

function parsePartialConfig(raw: unknown, source: string, baseDir: string): PartialSweepConfig {
  if (raw === null || raw === undefined) return {};
  if (!isRecord(raw)) {
    throw new Error(`${source}: config must be a YAML mapping`);
  }
  assertKnownKeys(
    raw,
    ["harnesses", "session", "jobs", "subagents", "output", "limits"],
    `${source}: config`,
  );
  const out: PartialSweepConfig = {};
  if (raw.harnesses !== undefined) {
    out.harnesses = parseHarnesses(raw.harnesses, source);
  }
  if (raw.session !== undefined) {
    if (raw.session !== "isolated" && raw.session !== "shared") {
      throw new Error(`${source}: session must be "isolated" or "shared"`);
    }
    out.session = raw.session;
  }
  if (raw.jobs !== undefined) {
    out.jobs = parseBoundedInteger(raw.jobs, 1, 16, `${source}: jobs`);
  }
  if (raw.subagents !== undefined) {
    if (!isRecord(raw.subagents)) {
      throw new Error(`${source}: subagents must be a mapping`);
    }
    assertKnownKeys(raw.subagents, ["max", "model"], `${source}: subagents`);
    const subagents: Partial<SubagentConfig> = {};
    if (raw.subagents.max !== undefined) {
      subagents.max = parseBoundedInteger(raw.subagents.max, 0, 16, `${source}: subagents.max`);
    }
    if (raw.subagents.model !== undefined) {
      if (typeof raw.subagents.model !== "string" || !raw.subagents.model.trim()) {
        throw new Error(`${source}: subagents.model must be a non-empty string`);
      }
      subagents.model = raw.subagents.model.trim();
    }
    out.subagents = subagents;
  }
  if (raw.output !== undefined) {
    if (typeof raw.output !== "string" || !raw.output.trim()) {
      throw new Error(`${source}: output must be a non-empty path`);
    }
    out.output = path.resolve(baseDir, raw.output.trim());
  }
  if (raw.limits !== undefined) {
    if (!isRecord(raw.limits)) {
      throw new Error(`${source}: limits must be a mapping`);
    }
    assertKnownKeys(raw.limits, ["timeout", "turns"], `${source}: limits`);
    const limits: Partial<Limits> = {};
    if (raw.limits.timeout !== undefined) {
      limits.timeoutMs = parseDurationMs(raw.limits.timeout, `${source}: limits.timeout`);
    }
    if (raw.limits.turns !== undefined) {
      limits.turns = parseBoundedInteger(raw.limits.turns, 1, 500, `${source}: limits.turns`);
    }
    out.limits = limits;
  }
  return out;
}

function readConfigFile(filePath: string): PartialSweepConfig {
  const text = readFileSync(filePath, "utf8");
  const parsed: unknown = parseYaml(text, { uniqueKeys: true });
  return parsePartialConfig(parsed, filePath, path.dirname(filePath));
}

export interface ConfigOverrides {
  configFile?: string;
  harness?: HarnessName;
  model?: string;
  effort?: string;
  bin?: string;
  session?: "isolated" | "shared";
  jobs?: number;
  subagents?: number;
  subagentModel?: string;
  output?: string;
}

function isInside(root: string, dir: string): boolean {
  const rel = path.relative(root, dir);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
}

function ancestorChain(root: string, dir: string): string[] {
  const base = path.resolve(root);
  const dirs = [base];
  const target = path.resolve(dir);
  if (!isInside(base, target)) return dirs;
  let cur = base;
  for (const seg of path.relative(base, target).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, seg);
    dirs.push(cur);
  }
  return dirs;
}

export function loadConfig(
  cwd: string,
  root: string,
  targetDir: string,
  overrides: ConfigOverrides = {},
): SweepConfig {
  let config: SweepConfig = {
    harnesses: DEFAULT_CONFIG.harnesses.map((h) => ({ ...h })),
    session: DEFAULT_CONFIG.session,
    jobs: DEFAULT_CONFIG.jobs,
    subagents: { ...DEFAULT_CONFIG.subagents },
    output: path.resolve(root, DEFAULT_CONFIG.output),
    limits: { ...DEFAULT_CONFIG.limits },
  };

  // Merge sweep.config.yaml from root down to targetDir, then the invocation
  // directory when it is inside root but outside that chain.
  const dirs = [...ancestorChain(root, targetDir)];
  const cwdDir = path.resolve(cwd);
  if (isInside(root, cwdDir) && !dirs.includes(cwdDir)) {
    dirs.push(cwdDir);
  }

  for (const dir of dirs) {
    const candidate = path.join(dir, "sweep.config.yaml");
    if (existsSync(candidate)) {
      config = mergeConfig(config, readConfigFile(candidate));
    }
  }

  if (overrides.configFile) {
    const abs = path.resolve(cwd, overrides.configFile);
    config = mergeConfig(config, readConfigFile(abs));
  }

  // Env overrides (below explicit CLI)
  const fileHarnesses = config.harnesses;
  const envHarness = process.env.SWEEP_HARNESS?.trim();
  const envModel = process.env.SWEEP_MODEL?.trim();
  if (envHarness) {
    if (!VALID_HARNESSES.has(envHarness as HarnessName)) {
      throw new Error(`SWEEP_HARNESS has unknown harness "${envHarness}"`);
    }
    const existing = fileHarnesses.find((h) => h.name === envHarness);
    const model = envModel ?? existing?.model;
    const effort = existing?.effort;
    config.harnesses = [
      {
        name: envHarness as HarnessName,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
      },
    ];
  } else if (envModel && config.harnesses[0]) {
    config.harnesses[0] = { ...config.harnesses[0], model: envModel };
  }

  // Explicit CLI overrides
  if (overrides.harness) {
    // Keep the model and effort already configured for this harness unless the CLI replaces them.
    const existing =
      config.harnesses.find((h) => h.name === overrides.harness) ??
      fileHarnesses.find((h) => h.name === overrides.harness);
    const model = overrides.model ?? existing?.model;
    const effort = overrides.effort ?? existing?.effort;
    config.harnesses = [
      {
        name: overrides.harness,
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(overrides.bin ? { bin: overrides.bin } : {}),
      },
    ];
  } else if (overrides.model || overrides.effort || overrides.bin) {
    if (overrides.bin && !overrides.harness) {
      throw new Error("--bin requires an explicit --harness");
    }
    config.harnesses = config.harnesses.map((h, i) =>
      i === 0
        ? {
            ...h,
            ...(overrides.model ? { model: overrides.model } : {}),
            ...(overrides.effort ? { effort: overrides.effort } : {}),
          }
        : h,
    );
  }

  if (overrides.session) config.session = overrides.session;
  if (overrides.jobs !== undefined) {
    config.jobs = parseBoundedInteger(overrides.jobs, 1, 16, "jobs");
  }
  if (overrides.subagents !== undefined) {
    config.subagents = {
      ...config.subagents,
      max: parseBoundedInteger(overrides.subagents, 0, 16, "subagents"),
    };
  }
  if (overrides.subagentModel !== undefined) {
    const trimmed = overrides.subagentModel.trim();
    if (!trimmed) {
      throw new Error("subagentModel must be a non-empty string");
    }
    config.subagents = { ...config.subagents, model: trimmed };
  }
  if (overrides.output) config.output = path.resolve(cwd, overrides.output);

  return config;
}

function mergeConfig(base: SweepConfig, patch: PartialSweepConfig): SweepConfig {
  return {
    harnesses: patch.harnesses ?? base.harnesses,
    session: patch.session ?? base.session,
    jobs: patch.jobs ?? base.jobs,
    subagents: patch.subagents ? { ...base.subagents, ...patch.subagents } : base.subagents,
    output: patch.output ?? base.output,
    limits: patch.limits ? { ...base.limits, ...patch.limits } : base.limits,
  };
}
