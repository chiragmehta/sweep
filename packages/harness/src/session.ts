import { spawn, type ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import { redactText, type HarnessPreference } from "../../core/src/index.ts";

export interface HarnessProgressEvent {
  kind: "tool" | "status" | "delta";
  summary: string;
}

export interface SendOptions {
  signal?: AbortSignal;
  onProgress?: (event: HarnessProgressEvent) => void;
}

export interface HarnessSession {
  readonly preference: HarnessPreference;
  readonly id: string;
  start(): Promise<void>;
  send(message: string, options?: AbortSignal | SendOptions): Promise<string>;
  close(): Promise<void>;
}

const DEFAULT_PROGRESS_THROTTLE_MS = 2000;
const PROGRESS_MILESTONE_MIN_MS = 500;
const PROGRESS_SUMMARY_MAX_CHARS = 160;
const PROGRESS_HOLD_MAX_CHARS = 1024;
const PROGRESS_OVERFLOW_TAIL_CHARS = 64;
const PRIVATE_KEY_TAIL_CHARS = 64;
const PRIVATE_KEY_BEGIN_RE = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g;
const PRIVATE_KEY_END_RE = /-----END (?:[A-Z]+ )*PRIVATE KEY-----/g;
// Text at the end of the emittable part that can continue into a secret in the next chunk.
const INCOMPLETE_SECRET_TAILS: RegExp[] = [
  /Bearer\s*$/,
  /\b[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)[A-Z0-9_]*=(?:"[^"\n]*|'[^'\n]*)?\s*$/,
  /(?<=^|\s)-{1,5}(?:B(?:E(?:G(?:I(?:N(?: [A-Z ]*-{0,4})?)?)?)?)?)?$/,
];

export function normalizeSendOptions(options?: AbortSignal | SendOptions): SendOptions {
  if (!options) {
    return {};
  }
  if (
    options instanceof AbortSignal ||
    ("aborted" in options &&
      typeof options.aborted === "boolean" &&
      !("signal" in options) &&
      !("onProgress" in options))
  ) {
    return { signal: options as AbortSignal };
  }
  return options as SendOptions;
}

export function sanitizeProgressSummary(summary: string): string {
  return summary.replace(/\s+/g, " ").trim().slice(0, PROGRESS_SUMMARY_MAX_CHARS);
}

export function firstNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    }
  }
  return "";
}

export interface ProgressEmitter {
  tool(summary: string): void;
  status(summary: string): void;
  delta(chunk: string): void;
  statusDelta(chunk: string, prefix?: string): void;
  /** Emits held text once at turn end. Later calls on this emitter do nothing. */
  flush(): void;
}

interface OpenPrivateKey {
  start: number;
  markerEnd: number;
}

/** Finds the last private key BEGIN marker that has no END marker after it. */
function findOpenPrivateKey(text: string): OpenPrivateKey | null {
  let last: RegExpExecArray | null = null;
  for (const match of text.matchAll(PRIVATE_KEY_BEGIN_RE)) {
    last = match;
  }
  if (!last) return null;
  const markerEnd = last.index + last[0].length;
  if (text.slice(markerEnd).search(PRIVATE_KEY_END_RE) >= 0) return null;
  return { start: last.index, markerEnd };
}

/** Returns how many leading chars of `buf` can be emitted without splitting a word or secret. */
function safeEmitLength(buf: string, openKey: OpenPrivateKey | null): number {
  const lastSpace = buf.search(/\s\S*$/);
  let end = /\s$/.test(buf) ? buf.length : lastSpace + 1;
  if (openKey) {
    end = Math.min(end, openKey.start);
  } else {
    for (const match of buf.matchAll(PRIVATE_KEY_END_RE)) {
      const markerEnd = match.index + match[0].length;
      if (match.index < end && end < markerEnd) {
        end = markerEnd;
      }
    }
  }
  let changed = true;
  while (changed && end > 0) {
    changed = false;
    const head = buf.slice(0, end);
    for (const pattern of INCOMPLETE_SECRET_TAILS) {
      const match = pattern.exec(head);
      if (match && match.index < end) {
        end = match.index;
        changed = true;
        break;
      }
    }
  }
  if (end === 0 && !openKey && buf.length > PROGRESS_HOLD_MAX_CHARS) {
    return buf.length - PROGRESS_OVERFLOW_TAIL_CHARS;
  }
  return end;
}

export function createProgressEmitter(
  onProgress?: (event: HarnessProgressEvent) => void,
  throttleMs = DEFAULT_PROGRESS_THROTTLE_MS,
): ProgressEmitter {
  if (!onProgress) {
    const noop = (): void => {};
    return { tool: noop, status: noop, delta: noop, statusDelta: noop, flush: noop };
  }

  let lastStatus = "";
  let lastStatusAt = 0;
  let finished = false;

  const emit = (event: HarnessProgressEvent): void => {
    if (finished) return;
    try {
      onProgress(event);
    } catch {
      // Progress is best-effort; a failing consumer must not break the turn.
    }
  };

  const makeChunkEmitter = (
    kind: HarnessProgressEvent["kind"],
  ): { push: (chunk: string, prefix?: string) => void; flush: () => void } => {
    let buf = "";
    let lastPrefix = "";
    // Start the throttle window at turn start so short replies arrive whole via flush().
    let lastEmitAt = Date.now();

    const summarize = (text: string): string =>
      sanitizeProgressSummary(redactText(lastPrefix ? `${lastPrefix}${text}` : text));

    const push = (chunk: string, prefix = ""): void => {
      if (!chunk || finished) return;
      buf += chunk;
      lastPrefix = prefix;
      const openKey = findOpenPrivateKey(buf);
      if (openKey) {
        // Keep only the BEGIN marker and a short tail to detect the END marker.
        buf =
          buf.slice(0, openKey.markerEnd) +
          buf.slice(openKey.markerEnd).slice(-PRIVATE_KEY_TAIL_CHARS);
      }
      const now = Date.now();
      const elapsed = now - lastEmitAt;
      const hasNewline = chunk.includes("\n");
      if (
        elapsed < throttleMs &&
        !(
          (hasNewline || buf.length >= PROGRESS_SUMMARY_MAX_CHARS) &&
          elapsed >= PROGRESS_MILESTONE_MIN_MS
        )
      ) {
        return;
      }
      const length = safeEmitLength(buf, openKey);
      if (length === 0) {
        return;
      }
      const summary = summarize(buf.slice(0, length));
      buf = buf.slice(length);
      if (!summary) {
        return;
      }
      lastEmitAt = now;
      emit({ kind, summary });
    };

    const flush = (): void => {
      const summary = summarize(buf);
      buf = "";
      if (summary) {
        emit({ kind, summary });
      }
    };

    return { push, flush };
  };

  const deltaEmitter = makeChunkEmitter("delta");
  const statusDeltaEmitter = makeChunkEmitter("status");

  return {
    tool(summary: string): void {
      const cleaned = sanitizeProgressSummary(redactText(summary));
      if (cleaned) {
        emit({ kind: "tool", summary: cleaned });
      }
    },
    status(summary: string): void {
      const cleaned = sanitizeProgressSummary(redactText(summary));
      if (!cleaned) return;
      const now = Date.now();
      if (cleaned === lastStatus && now - lastStatusAt < throttleMs) {
        return;
      }
      lastStatus = cleaned;
      lastStatusAt = now;
      emit({ kind: "status", summary: cleaned });
    },
    delta(chunk: string): void {
      deltaEmitter.push(chunk);
    },
    statusDelta(chunk: string, prefix = ""): void {
      statusDeltaEmitter.push(chunk, prefix);
    },
    flush(): void {
      if (finished) return;
      deltaEmitter.flush();
      statusDeltaEmitter.flush();
      finished = true;
    },
  };
}

export interface SpawnJsonLineOptions {
  bin: string;
  args: string[];
  cwd: string;
  env?: NodeJS.ProcessEnv;
  stderrMaxBytes?: number;
  stdoutMaxLineChars?: number;
  shutdownTimeoutMs?: number;
}

export interface TurnContext<T> {
  onMessage: (msg: Record<string, unknown>) => void;
  resolve: (value: T) => void;
  reject: (err: Error) => void;
}

export interface JsonLineProcess {
  readonly pid: number | undefined;
  ready(): Promise<void>;
  writeJson(payload: unknown): void;
  stderrTail(): string;
  runTurn<T>(setup: (ctx: TurnContext<T>) => void, signal?: AbortSignal): Promise<T>;
  close(): Promise<void>;
}

interface ActiveTurn {
  onMessage: (msg: Record<string, unknown>) => void;
  reject: (err: Error) => void;
}

const DEFAULT_STDERR_MAX_BYTES = 8192;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 1500;
const DEFAULT_STDOUT_MAX_LINE_CHARS = 16 * 1024 * 1024;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function extractTextContent(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    if (isRecord(content) && typeof content.text === "string") {
      return content.text;
    }
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (isRecord(item) && typeof item.text === "string") {
      if (item.type === undefined || item.type === "text") {
        parts.push(item.text);
      }
    }
  }
  return parts.join("");
}

function toAbortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  if (reason instanceof Error) {
    return reason;
  }
  const err = new Error(typeof reason === "string" && reason ? reason : "Operation aborted");
  err.name = "AbortError";
  return err;
}

export function spawnJsonLineProcess(options: SpawnJsonLineOptions): JsonLineProcess {
  const stderrMaxBytes = options.stderrMaxBytes ?? DEFAULT_STDERR_MAX_BYTES;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS;
  const stdoutMaxLineChars = options.stdoutMaxLineChars ?? DEFAULT_STDOUT_MAX_LINE_CHARS;

  const child: ChildProcessByStdio<Writable, Readable, Readable> = spawn(
    options.bin,
    options.args,
    {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    },
  );

  let spawned = false;
  let exited = false;
  let closed = false;
  let exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null = null;
  let spawnError: Error | null = null;
  let closePromise: Promise<void> | null = null;
  let activeTurn: ActiveTurn | null = null;
  let stderrBuf = "";
  let stdoutBuf = "";
  const stdoutDecoder = new StringDecoder("utf8");
  const stderrDecoder = new StringDecoder("utf8");

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let readySettled = false;
  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const settleReady = (err?: Error): void => {
    if (readySettled) return;
    readySettled = true;
    if (err) {
      rejectReady(err);
    } else {
      resolveReady();
    }
  };

  const appendStderr = (chunk: string): void => {
    stderrBuf += chunk;
    if (stderrBuf.length > stderrMaxBytes) {
      stderrBuf = stderrBuf.slice(stderrBuf.length - stderrMaxBytes);
    }
  };

  const formatExitError = (prefix: string): Error => {
    const tail = stderrBuf.trim();
    const detail = exitInfo
      ? `code=${String(exitInfo.code)} signal=${String(exitInfo.signal)}`
      : spawnError
        ? spawnError.message
        : "unknown exit";
    return new Error(tail ? `${prefix} (${detail}): ${tail}` : `${prefix} (${detail})`);
  };

  const rejectActiveTurn = (err: Error): void => {
    if (activeTurn) {
      const turn = activeTurn;
      activeTurn = null;
      turn.reject(err);
    }
  };

  const dispatchLine = (rawLine: string): void => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (isRecord(parsed) && activeTurn) {
      activeTurn.onMessage(parsed);
    }
  };

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuf += stdoutDecoder.write(chunk);
    let newlineIdx = stdoutBuf.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = stdoutBuf.slice(0, newlineIdx);
      stdoutBuf = stdoutBuf.slice(newlineIdx + 1);
      dispatchLine(line);
      newlineIdx = stdoutBuf.indexOf("\n");
    }
    if (stdoutBuf.length > stdoutMaxLineChars) {
      stdoutBuf = "";
      rejectActiveTurn(
        new Error(
          `Process "${options.bin}" wrote a stdout line over ${stdoutMaxLineChars} characters`,
        ),
      );
    }
  });

  child.stdout.on("end", () => {
    stdoutBuf += stdoutDecoder.end();
    if (stdoutBuf.length > 0) {
      dispatchLine(stdoutBuf);
      stdoutBuf = "";
    }
  });

  child.stderr.on("data", (chunk: Buffer) => {
    appendStderr(stderrDecoder.write(chunk));
  });

  child.stderr.on("end", () => {
    const rest = stderrDecoder.end();
    if (rest) appendStderr(rest);
  });

  child.stdin.on("error", () => {
    // Broken pipe errors are surfaced through exit/turn rejection.
  });

  child.once("spawn", () => {
    spawned = true;
    settleReady();
  });

  child.once("error", (err: Error) => {
    spawnError = err;
    exited = true;
    settleReady(err);
    rejectActiveTurn(err);
  });

  child.once("exit", (code, signal) => {
    exited = true;
    exitInfo = { code, signal };
    if (!spawned) {
      settleReady(formatExitError(`Process "${options.bin}" exited before startup`));
    }
  });

  // "close" fires after stdout drains, so replies written just before exit are dispatched first.
  child.once("close", () => {
    rejectActiveTurn(formatExitError(`Process "${options.bin}" exited unexpectedly`));
  });

  return {
    get pid(): number | undefined {
      return child.pid;
    },

    ready(): Promise<void> {
      return readyPromise;
    },

    writeJson(payload: unknown): void {
      if (closed || exited) {
        throw formatExitError(`Cannot write to closed process "${options.bin}"`);
      }
      child.stdin.write(`${JSON.stringify(payload)}\n`);
    },

    stderrTail(): string {
      return stderrBuf.trim();
    },

    runTurn<T>(setup: (ctx: TurnContext<T>) => void, signal?: AbortSignal): Promise<T> {
      if (signal?.aborted) {
        return Promise.reject(toAbortError(signal));
      }
      if (closed || exited) {
        return Promise.reject(formatExitError(`Process "${options.bin}" is not running`));
      }
      if (activeTurn) {
        return Promise.reject(new Error(`Process "${options.bin}" already has an active turn`));
      }

      return new Promise<T>((resolve, reject) => {
        let settled = false;

        const cleanup = (): void => {
          if (signal) {
            signal.removeEventListener("abort", onAbort);
          }
          if (activeTurn?.reject === fail) {
            activeTurn = null;
          }
        };

        const succeed = (value: T): void => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(value);
        };

        const fail = (err: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };

        const onAbort = (): void => {
          fail(toAbortError(signal!));
        };

        const ctx: TurnContext<T> = {
          onMessage: () => {},
          resolve: succeed,
          reject: fail,
        };

        activeTurn = {
          onMessage: (msg) => ctx.onMessage(msg),
          reject: fail,
        };

        if (signal) {
          signal.addEventListener("abort", onAbort, { once: true });
        }

        try {
          setup(ctx);
        } catch (err) {
          fail(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },

    close(): Promise<void> {
      if (closePromise) {
        return closePromise;
      }
      closed = true;
      rejectActiveTurn(new Error(`Process "${options.bin}" closed`));

      closePromise = new Promise<void>((resolve) => {
        if (exited) {
          resolve();
          return;
        }

        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const finish = (): void => {
          child.off("close", finish);
          child.off("exit", finish);
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          resolve();
        };

        child.once("close", finish);
        child.once("exit", finish);

        try {
          child.stdin.end();
        } catch {
          // Ignore stdin close errors during shutdown.
        }

        const sendSignal = (sig: NodeJS.Signals): boolean => {
          const pid = child.pid;
          if (process.platform !== "win32" && pid !== undefined && pid > 0) {
            try {
              process.kill(-pid, sig);
              return true;
            } catch {
              // Fall back to child.kill(sig) if process-group signaling fails.
            }
          }
          try {
            return child.kill(sig);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ESRCH") {
              return false;
            }
            throw err;
          }
        };

        try {
          if (!sendSignal("SIGTERM")) {
            finish();
            return;
          }
        } catch {
          finish();
          return;
        }

        killTimer = setTimeout(() => {
          if (!exited) {
            try {
              if (!sendSignal("SIGKILL")) {
                finish();
              }
            } catch {
              finish();
            }
          }
        }, shutdownTimeoutMs);
        killTimer.unref();
      });

      return closePromise;
    },
  };
}

export function replyJsonRpcUnsupported(
  proc: JsonLineProcess,
  msg: Record<string, unknown>,
  jsonrpc?: "2.0",
): void {
  if (msg.id === undefined || typeof msg.method !== "string") return;
  try {
    proc.writeJson({
      ...(jsonrpc ? { jsonrpc } : {}),
      id: msg.id,
      error: { code: -32601, message: `Unsupported server request: ${msg.method}` },
    });
  } catch {
    // Ignore write failures if process is already closing.
  }
}

export function sendJsonRpcRequest(
  proc: JsonLineProcess,
  id: number | string,
  method: string,
  params: unknown,
  options?: { jsonrpc?: "2.0"; signal?: AbortSignal },
): Promise<Record<string, unknown>> {
  return proc.runTurn<Record<string, unknown>>((ctx) => {
    ctx.onMessage = (msg) => {
      if (msg.id === id && msg.method === undefined) {
        if (isRecord(msg.error)) {
          const message =
            typeof msg.error.message === "string" ? msg.error.message : `JSON-RPC ${method} failed`;
          ctx.reject(Object.assign(new Error(message), { code: msg.error.code }));
          return;
        }
        ctx.resolve(isRecord(msg.result) ? msg.result : {});
        return;
      }
      replyJsonRpcUnsupported(proc, msg, options?.jsonrpc);
    };
    proc.writeJson({
      ...(options?.jsonrpc ? { jsonrpc: options.jsonrpc } : {}),
      id,
      method,
      params,
    });
  }, options?.signal);
}
