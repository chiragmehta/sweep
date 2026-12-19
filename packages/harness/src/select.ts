import type { HarnessPreference } from "../../core/src/index.ts";
import { createAgySession } from "./agy.ts";
import { createClaudeSession } from "./claude.ts";
import { createCodexSession } from "./codex.ts";
import { createPiSession } from "./pi.ts";
import { probeHarness } from "./probe.ts";
import type { HarnessSession } from "./session.ts";

const HARNESS_START_TIMEOUT_MS = 60_000;

async function raceAbort<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  timeoutMs?: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stop = new Promise<never>((_, reject) => {
    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        reject(new Error(`startup timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    }
    if (signal) {
      onAbort = () => reject(signal.reason);
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([work, stop]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

export function createHarnessSession(preference: HarnessPreference, cwd: string): HarnessSession {
  switch (preference.name) {
    case "pi":
      return createPiSession(preference, cwd);
    case "claude":
      return createClaudeSession(preference, cwd);
    case "codex":
      return createCodexSession(preference, cwd);
    case "agy":
      return createAgySession(preference, cwd);
  }
}

export async function openHarnessSession(
  preferences: HarnessPreference[],
  cwd: string,
  startTimeoutMs = HARNESS_START_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<HarnessSession> {
  if (preferences.length === 0) {
    throw new Error("No harness preferences provided");
  }

  const attempts: string[] = [];

  for (const pref of preferences) {
    signal?.throwIfAborted();
    const probe = await raceAbort(probeHarness(pref), signal);
    if (!probe.available) {
      attempts.push(`${pref.name} (${probe.bin}): unavailable (${probe.reason ?? "probe failed"})`);
      continue;
    }

    const session = createHarnessSession(pref, cwd);
    try {
      await raceAbort(session.start(), signal, startTimeoutMs);
      return session;
    } catch (err) {
      await session.close().catch(() => {});
      signal?.throwIfAborted();
      const detail = err instanceof Error ? err.message : String(err);
      attempts.push(`${pref.name} (${probe.bin}): start failed (${detail})`);
    }
  }

  throw new Error(`No available harness could be started. Tried:\n- ${attempts.join("\n- ")}`);
}
