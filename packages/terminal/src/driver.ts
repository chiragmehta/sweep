import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import {
  redactText,
  type ExecAction,
  type Observation,
  type ReadAction,
} from "../../core/src/index.ts";
import xterm, { type Terminal as XtermTerminal } from "@xterm/headless";
import pty, { type IDisposable, type IPty } from "node-pty";
import { resolveKey } from "./keys.ts";

const DEFAULT_SESSION = "main";
const DEFAULT_COLS = 100;
const DEFAULT_ROWS = 30;
const DEFAULT_WAIT_MS = 300;
const MAX_OUTPUT_BYTES = 32 * 1024;
const MAX_PROCESS_BUFFER_BYTES = 512 * 1024;
const KILL_GRACE_MS = 300;
const STOP_POLL_MS = 20;
const PEM_SCAN_TAIL_CHARS = 64;
const PEM_BEGIN = /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g;
const PEM_END = /-----END (?:[A-Z]+ )*PRIVATE KEY-----/g;
const PEM_MASK = "[REDACTED_PRIVATE_KEY]";

const SIGNAL_NAMES = new Map<number, string>(
  Object.entries(os.constants.signals).map(([name, num]) => [num, name]),
);

let spawnHelperChecked = false;

/**
 * node-pty prebuilds on macOS/Linux can unpack spawn-helper without execute
 * permissions; ensure it is executable once before spawning a PTY.
 */
function ensureSpawnHelperExecutable(): void {
  if (spawnHelperChecked || process.platform === "win32") {
    return;
  }
  spawnHelperChecked = true;
  try {
    const require = createRequire(import.meta.url);
    const entry = require.resolve("node-pty");
    const packageRoot = path.resolve(path.dirname(entry), "..");
    const helperPath = path.join(
      packageRoot,
      "prebuilds",
      `${process.platform}-${process.arch}`,
      "spawn-helper",
    );
    if (existsSync(helperPath) && (statSync(helperPath).mode & 0o111) === 0) {
      chmodSync(helperPath, 0o755);
    }
  } catch {
    // Ignore permission or resolution failures and let pty.spawn report any error.
  }
}

function formatSignal(signalNumber: number | undefined): string | null {
  if (signalNumber === undefined || signalNumber <= 0) {
    return null;
  }
  return SIGNAL_NAMES.get(signalNumber) ?? `SIG${signalNumber}`;
}

function buildEnv(extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) {
      env[k] = v;
    }
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      env[k] = v;
    }
  }
  return env;
}

function formatOutput(raw: string): { output: string; truncated: boolean } {
  const redacted = redactText(raw);
  const buf = Buffer.from(redacted, "utf8");
  if (buf.length <= MAX_OUTPUT_BYTES) {
    return { output: redacted, truncated: false };
  }
  let start = buf.length - MAX_OUTPUT_BYTES;
  while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
    start += 1;
  }
  return {
    output: buf.subarray(start).toString("utf8"),
    truncated: true,
  };
}

function lastMatchIndex(text: string, pattern: RegExp): number {
  let index = -1;
  for (const match of text.matchAll(pattern)) {
    index = match.index;
  }
  return index;
}

/** Returns whether a PEM private key block is open after `text`. */
function pemOpenAfter(text: string, openBefore: boolean): boolean {
  const begin = lastMatchIndex(text, PEM_BEGIN);
  const end = lastMatchIndex(text, PEM_END);
  if (begin > end) {
    return true;
  }
  return end >= 0 ? false : openBefore;
}

/**
 * Assigns a PEM private key block id to each line inside a block (BEGIN line
 * through END line, or through the last line when no END follows), and -1 to
 * other lines.
 */
function pemBlockIds(lines: string[], openAtStart: boolean): number[] {
  const ids: number[] = [];
  let open = openAtStart;
  let blockId = openAtStart ? 0 : -1;
  for (const line of lines) {
    const startsBlock = !open && lastMatchIndex(line, PEM_BEGIN) >= 0;
    if (startsBlock) {
      blockId += 1;
    }
    ids.push(open || startsBlock ? blockId : -1);
    open = pemOpenAfter(line, open);
  }
  return ids;
}

/** Replaces each PEM private key block in `text` with one mask line. */
function maskPemBlocks(text: string, openAtStart: boolean): string {
  const lines = text.split("\n");
  const ids = pemBlockIds(lines, openAtStart);
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const id = ids[i]!;
    if (id < 0) {
      out.push(lines[i]!);
    } else if (ids[i - 1] !== id) {
      out.push(PEM_MASK);
    }
  }
  return out.join("\n");
}

function flushTerminal(terminal: XtermTerminal): Promise<void> {
  return new Promise((resolve) => {
    terminal.write("", resolve);
  });
}

/**
 * Reads the full buffer or the viewport. PEM private key blocks are located
 * over the full scrollback before the viewport is sliced, so a key body stays
 * masked after its BEGIN line scrolls out of view.
 */
function readXtermBuffer(terminal: XtermTerminal, full: boolean): string {
  const buffer = terminal.buffer.active;
  const startY = full ? 0 : buffer.baseY;
  const endY = full ? buffer.length : Math.min(buffer.length, buffer.baseY + terminal.rows);

  const rowTexts: string[] = [];
  const rowLine: number[] = [];
  const logicalLines: string[] = [];
  for (let y = 0; y < buffer.length; y++) {
    const line = buffer.getLine(y);
    const isFollowedByWrap = buffer.getLine(y + 1)?.isWrapped === true;
    const text = line?.translateToString(!isFollowedByWrap) ?? "";
    rowTexts.push(text);
    if (line?.isWrapped === true && logicalLines.length > 0) {
      logicalLines[logicalLines.length - 1] += text;
    } else {
      logicalLines.push(text);
    }
    rowLine.push(logicalLines.length - 1);
  }
  const blockIds = pemBlockIds(logicalLines, false);

  const lines: string[] = [];
  let lastBlockId = -1;
  for (let y = startY; y < endY; y++) {
    const blockId = blockIds[rowLine[y]!]!;
    const startsLine = y === startY || rowLine[y] !== rowLine[y - 1];
    if (blockId >= 0) {
      if (blockId !== lastBlockId) {
        lines.push(PEM_MASK);
        lastBlockId = blockId;
      }
    } else if (startsLine) {
      lines.push(rowTexts[y]!);
    } else {
      lines[lines.length - 1] += rowTexts[y]!;
    }
  }

  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines.join("\n");
}

function waitWithExit(
  exitPromise: Promise<void>,
  waitMs: number,
  signal?: AbortSignal,
): Promise<void> {
  if (waitMs <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, waitMs);
    signal?.addEventListener("abort", done, { once: true });
    void exitPromise.then(done, done);
  });
}

function sessionPid(session: SessionState): number | undefined {
  return session.mode === "pty" ? session.pty.pid : session.child.pid;
}

/**
 * Signals the process group that the session owns. Process sessions spawn
 * detached and node-pty children call setsid, so the leader pid is the group
 * id. Background children stay in the group after the leader exits. Returns
 * false when the group has no members left.
 */
function signalOwnedGroup(session: SessionState, signal: NodeJS.Signals | 0): boolean {
  const pid = sessionPid(session);
  if (pid === undefined || process.platform === "win32") {
    return false;
  }
  try {
    process.kill(-pid, signal);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ESRCH") {
      return false;
    }
    // Darwin can transiently report EPERM while an exiting group member is torn down.
    if (code === "EPERM") {
      return signal === 0;
    }
    throw err;
  }
}

function isSessionAlive(session: SessionState): boolean {
  return session.state === "running" || signalOwnedGroup(session, 0);
}

/** Signals the owned group, or the leader when no group signal is possible. */
function signalSession(session: SessionState, signal: NodeJS.Signals): void {
  if (signalOwnedGroup(session, signal) || session.state !== "running") {
    return;
  }
  try {
    if (session.mode === "pty") {
      session.pty.kill(signal);
    } else {
      session.child.kill(signal);
    }
  } catch {
    // The leader exited after the state check.
  }
}

async function waitForStop(session: SessionState, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isSessionAlive(session)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      return;
    }
    const pollMs = Math.min(STOP_POLL_MS, remaining);
    if (session.state === "running") {
      await waitWithExit(session.exitPromise, pollMs);
    } else {
      await delay(pollMs);
    }
  }
}

/** Stops the leader and every process left in its owned group. */
async function terminateSession(session: SessionState): Promise<void> {
  if (!isSessionAlive(session)) {
    return;
  }
  signalSession(session, "SIGTERM");
  await waitForStop(session, KILL_GRACE_MS);
  if (isSessionAlive(session)) {
    signalSession(session, "SIGKILL");
    await waitForStop(session, KILL_GRACE_MS);
  }
}

interface PtySession {
  mode: "pty";
  name: string;
  pty: IPty;
  terminal: XtermTerminal;
  cols: number;
  rows: number;
  state: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  disposed: boolean;
  disposables: IDisposable[];
  exitPromise: Promise<void>;
  resolveExit: () => void;
}

interface ProcessSession {
  mode: "process";
  name: string;
  child: ChildProcess;
  chunks: Buffer[];
  totalBytes: number;
  /** Whether a PEM private key block is open where the retained chunks start. */
  pemOpen: boolean;
  /** Last characters of trimmed output, to find markers split across trims. */
  pemScanTail: string;
  state: "running" | "exited";
  exitCode: number | null;
  signal: string | null;
  spawnError: Error | null;
  stdinError: Error | null;
  exitPromise: Promise<void>;
  resolveExit: () => void;
}

export type SessionState = PtySession | ProcessSession;

export interface TerminalDriverOptions {
  cwd: string;
  env?: Record<string, string>;
}

export class TerminalDriver {
  private readonly cwd: string;
  private readonly env: Record<string, string>;
  private readonly sessions = new Map<string, SessionState>();
  private observationSeq = 0;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(options: TerminalDriverOptions) {
    this.cwd = options.cwd;
    this.env = buildEnv(options.env);
  }

  async exec(action: ExecAction, signal?: AbortSignal): Promise<Observation> {
    if (this.closed) {
      throw new Error("TerminalDriver is closed");
    }

    const startedAt = Date.now();
    const sessionName = action.session?.trim() || DEFAULT_SESSION;
    let session = this.sessions.get(sessionName);

    if (action.argv !== undefined) {
      if (action.argv.length === 0 || !action.argv[0]) {
        throw new Error("exec.argv must be a non-empty array of strings");
      }
      if (session && session.state === "running") {
        throw new Error(
          `Session "${sessionName}" is already running; omit argv to interact with it`,
        );
      }
      if (session) {
        await this.closeSession(session);
        this.sessions.delete(sessionName);
      }
      session = this.spawnSession(sessionName, action);
      this.sessions.set(sessionName, session);
    } else {
      if (!session) {
        throw new Error(`Session "${sessionName}" does not exist`);
      }
      if (action.resize) {
        if (session.mode === "pty") {
          this.resizePtySession(session, action.resize.cols, action.resize.rows);
        }
      }
    }

    if (action.input !== undefined) {
      this.writeToSession(session, action.input);
    }

    if (action.key !== undefined) {
      const sequence = resolveKey(action.key);
      this.writeToSession(session, sequence);
    }

    if (session.state === "running") {
      const waitMs = action.waitMs ?? DEFAULT_WAIT_MS;
      await waitWithExit(session.exitPromise, waitMs, signal);
    }

    if (session.mode === "process" && session.spawnError) {
      throw session.spawnError;
    }

    if (session.mode === "process" && session.stdinError) {
      const error = session.stdinError;
      session.stdinError = null;
      throw new Error(`Process session "${session.name}" stdin write failed: ${error.message}`);
    }

    return this.buildObservation(session, false, Date.now() - startedAt, signal);
  }

  async read(action: ReadAction, signal?: AbortSignal): Promise<Observation> {
    const startedAt = Date.now();
    const sessionName = action.session?.trim() || DEFAULT_SESSION;
    const session = this.sessions.get(sessionName);
    if (!session) {
      throw new Error(`Session "${sessionName}" does not exist`);
    }
    return this.buildObservation(session, action.full ?? false, Date.now() - startedAt, signal);
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.closePromise = this.closeAllSessions();
    return this.closePromise;
  }

  private spawnSession(sessionName: string, action: ExecAction): SessionState {
    const mode = action.mode ?? "pty";
    const argv = action.argv!;
    const cmd = argv[0]!;
    const args = argv.slice(1);

    if (mode === "process") {
      return this.spawnProcessSession(sessionName, cmd, args);
    }
    const cols = action.resize?.cols ?? DEFAULT_COLS;
    const rows = action.resize?.rows ?? DEFAULT_ROWS;
    this.validateDimensions(cols, rows);
    return this.spawnPtySession(sessionName, cmd, args, cols, rows);
  }

  private spawnPtySession(
    name: string,
    cmd: string,
    args: string[],
    cols: number,
    rows: number,
  ): PtySession {
    ensureSpawnHelperExecutable();

    const terminal = new xterm.Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: 2000,
    });

    let ptyProcess: IPty;
    try {
      ptyProcess = pty.spawn(cmd, args, {
        name: this.env.TERM || "xterm-256color",
        cols,
        rows,
        cwd: this.cwd,
        env: this.env,
        encoding: "utf8",
      });
    } catch (err) {
      terminal.dispose();
      throw err;
    }

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const session: PtySession = {
      mode: "pty",
      name,
      pty: ptyProcess,
      terminal,
      cols,
      rows,
      state: "running",
      exitCode: null,
      signal: null,
      disposed: false,
      disposables: [],
      exitPromise,
      resolveExit,
    };

    const dataDisposable = ptyProcess.onData((data) => {
      if (!session.disposed) {
        session.terminal.write(data);
      }
    });

    const exitDisposable = ptyProcess.onExit((event) => {
      session.state = "exited";
      session.signal = formatSignal(event.signal);
      session.exitCode = session.signal !== null ? null : event.exitCode;
      session.resolveExit();
    });

    session.disposables.push(dataDisposable, exitDisposable);
    return session;
  }

  private spawnProcessSession(name: string, cmd: string, args: string[]): ProcessSession {
    const child = spawn(cmd, args, {
      cwd: this.cwd,
      env: this.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
    });

    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
      resolveExit = resolve;
    });

    const session: ProcessSession = {
      mode: "process",
      name,
      child,
      chunks: [],
      totalBytes: 0,
      pemOpen: false,
      pemScanTail: "",
      state: "running",
      exitCode: null,
      signal: null,
      spawnError: null,
      stdinError: null,
      exitPromise,
      resolveExit,
    };

    const appendChunk = (chunk: Buffer) => {
      session.chunks.push(chunk);
      session.totalBytes += chunk.length;
      const removed: Buffer[] = [];
      while (session.totalBytes > MAX_PROCESS_BUFFER_BYTES && session.chunks.length > 1) {
        const dropped = session.chunks.shift()!;
        session.totalBytes -= dropped.length;
        removed.push(dropped);
      }
      if (removed.length === 0) {
        return;
      }
      // Start the retained output at a line boundary so no PEM marker is cut.
      const head = session.chunks[0]!;
      const newline = head.indexOf(0x0a);
      if (newline >= 0) {
        removed.push(head.subarray(0, newline + 1));
        session.chunks[0] = head.subarray(newline + 1);
        session.totalBytes -= newline + 1;
      }
      const scanText = session.pemScanTail + Buffer.concat(removed).toString("latin1");
      session.pemOpen = pemOpenAfter(scanText, session.pemOpen);
      session.pemScanTail = scanText.slice(-PEM_SCAN_TAIL_CHARS);
    };

    child.stdin?.on("error", (err) => {
      session.stdinError = err;
    });
    child.stdout?.on("data", appendChunk);
    child.stderr?.on("data", appendChunk);

    let exitSettled = false;
    const markExited = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (exitSettled) {
        return;
      }
      exitSettled = true;
      session.state = "exited";
      session.exitCode = code;
      session.signal = signal;
      session.resolveExit();
    };

    child.on("error", (err) => {
      session.spawnError = err;
      if (!exitSettled) {
        exitSettled = true;
        session.state = "exited";
        session.resolveExit();
      }
    });

    child.on("exit", (code, signal) => {
      markExited(code, signal);
    });

    child.on("close", (code, signal) => {
      // Fallback only if neither exit nor error settled the session state.
      markExited(code, signal);
    });

    return session;
  }

  private validateDimensions(cols: number, rows: number): void {
    if (!Number.isInteger(cols) || cols < 1 || !Number.isInteger(rows) || rows < 1) {
      throw new Error(`Invalid terminal dimensions: cols=${cols}, rows=${rows}`);
    }
  }

  private resizePtySession(session: PtySession, cols: number, rows: number): void {
    this.validateDimensions(cols, rows);
    if (session.state === "running") {
      session.pty.resize(cols, rows);
    }
    if (!session.disposed) {
      session.terminal.resize(cols, rows);
    }
    session.cols = cols;
    session.rows = rows;
  }

  private writeToSession(session: SessionState, data: string): void {
    if (session.state !== "running") {
      throw new Error(`Cannot write to exited session "${session.name}"`);
    }
    if (session.mode === "pty") {
      session.pty.write(data);
      return;
    }
    const stdin = session.child.stdin;
    if (!stdin || stdin.destroyed || session.stdinError) {
      throw new Error(`Process session "${session.name}" stdin is not writable`);
    }
    stdin.write(data);
  }

  private async buildObservation(
    session: SessionState,
    full: boolean,
    durationMs: number,
    signal?: AbortSignal,
  ): Promise<Observation> {
    let rawOutput: string;
    if (session.mode === "pty") {
      if (!session.disposed && !signal?.aborted) {
        await flushTerminal(session.terminal);
      }
      rawOutput = readXtermBuffer(session.terminal, full);
    } else {
      rawOutput = maskPemBlocks(Buffer.concat(session.chunks).toString("utf8"), session.pemOpen);
    }

    const { output, truncated } = formatOutput(rawOutput);
    const observation: Observation = {
      id: `obs-${++this.observationSeq}`,
      session: session.name,
      state: session.state,
      exitCode: session.exitCode,
      signal: session.signal,
      durationMs,
      output,
      truncated,
    };

    if (session.mode === "pty") {
      observation.cols = session.cols;
      observation.rows = session.rows;
    }

    return observation;
  }

  private disposeSessionResources(session: SessionState): void {
    if (session.mode !== "pty") {
      return;
    }
    for (const disposable of session.disposables) {
      disposable.dispose();
    }
    session.disposables.length = 0;
    if (!session.disposed) {
      session.disposed = true;
      session.terminal.dispose();
    }
  }

  private async closeSession(session: SessionState): Promise<void> {
    await terminateSession(session);
    this.disposeSessionResources(session);
  }

  private async closeAllSessions(): Promise<void> {
    const entries = [...this.sessions.values()];
    await Promise.all(entries.map((session) => this.closeSession(session)));
  }
}

export function createTerminalDriver(options: TerminalDriverOptions): TerminalDriver {
  return new TerminalDriver(options);
}
