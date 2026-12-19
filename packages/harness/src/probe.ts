import { execFile } from "node:child_process";
import type { HarnessName, HarnessPreference } from "../../core/src/index.ts";

export interface ProbeResult {
  name: HarnessName;
  available: boolean;
  bin: string;
  version: string | null;
  reason?: string;
}

const PROBE_TIMEOUT_MS = 3000;

function firstLine(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return null;
}

export function probeHarness(pref: HarnessPreference): Promise<ProbeResult> {
  const bin = pref.bin ?? pref.name;

  return new Promise((resolve) => {
    execFile(
      bin,
      ["--version"],
      { timeout: PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 },
      (err, stdout, stderr) => {
        if (!err) {
          const version = firstLine(stdout) ?? firstLine(stderr);
          resolve({
            name: pref.name,
            available: true,
            bin,
            version,
          });
          return;
        }

        const errWithMeta = err as NodeJS.ErrnoException & { killed?: boolean };
        let reason: string;
        if (errWithMeta.code === "ENOENT") {
          reason = `Binary "${bin}" not found`;
        } else if (errWithMeta.code === "EACCES") {
          reason = `Binary "${bin}" is not executable`;
        } else if (errWithMeta.killed || errWithMeta.code === "ETIMEDOUT") {
          reason = `Version check timed out after ${PROBE_TIMEOUT_MS}ms`;
        } else {
          reason = firstLine(stderr) ?? err.message;
        }

        resolve({
          name: pref.name,
          available: false,
          bin,
          version: null,
          reason,
        });
      },
    );
  });
}

export function probeAll(prefs: HarnessPreference[]): Promise<ProbeResult[]> {
  return Promise.all(prefs.map((pref) => probeHarness(pref)));
}
