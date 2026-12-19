import { randomUUID } from "node:crypto";
import type { HarnessPreference } from "../../core/src/index.ts";
import {
  createProgressEmitter,
  firstNonEmptyString,
  isRecord,
  normalizeSendOptions,
  replyJsonRpcUnsupported,
  sendJsonRpcRequest,
  spawnJsonLineProcess,
  type HarnessSession,
  type JsonLineProcess,
  type SendOptions,
} from "./session.ts";

function formatCodexToolSummary(item: Record<string, unknown>, phase: string): string {
  const itemType = firstNonEmptyString(item.type, "tool");
  if (itemType === "commandExecution") {
    const cmd = Array.isArray(item.command)
      ? item.command.map(String).join(" ").trim()
      : firstNonEmptyString(item.command, item.cmd);
    const exitSuffix = typeof item.exitCode === "number" ? ` exit=${item.exitCode}` : "";
    return cmd ? `${cmd} (${phase}${exitSuffix})` : `command (${phase}${exitSuffix})`;
  }
  if (itemType === "mcpToolCall") {
    const server = firstNonEmptyString(item.server);
    const tool = firstNonEmptyString(item.tool, item.name, "mcpTool");
    return `${server ? `${server}/` : ""}${tool} (${phase})`;
  }
  if (itemType === "fileChange") {
    const count = Array.isArray(item.changes) ? item.changes.length : 0;
    return count > 0 ? `fileChange (${count} file(s), ${phase})` : `fileChange (${phase})`;
  }
  const label = firstNonEmptyString(item.tool, item.name, item.title, item.query, itemType);
  return `${label} (${phase})`;
}

export class CodexSession implements HarnessSession {
  readonly preference: HarnessPreference;
  readonly id: string;
  private readonly cwd: string;
  private proc: JsonLineProcess | null = null;
  private threadId: string | null = null;
  private seq = 0;

  constructor(preference: HarnessPreference, cwd: string) {
    this.preference = preference;
    this.id = `codex-${randomUUID()}`;
    this.cwd = cwd;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    const bin = this.preference.bin ?? "codex";
    const proc = spawnJsonLineProcess({ bin, args: ["app-server"], cwd: this.cwd });
    this.proc = proc;

    try {
      await proc.ready();
      await sendJsonRpcRequest(proc, ++this.seq, "initialize", {
        clientInfo: { name: "sweep", title: "Sweep", version: "0.1.0" },
        capabilities: { experimentalApi: false },
      });
      proc.writeJson({ method: "initialized" });

      const threadResult = await sendJsonRpcRequest(proc, ++this.seq, "thread/start", {
        cwd: this.cwd,
        approvalPolicy: "never",
        ephemeral: true,
        ...(this.preference.model ? { model: this.preference.model } : {}),
      });
      if (!isRecord(threadResult.thread) || typeof threadResult.thread.id !== "string") {
        throw new Error("Codex thread/start response missing thread.id");
      }
      this.threadId = threadResult.thread.id;
    } catch (err) {
      this.proc = null;
      this.threadId = null;
      await proc.close().catch(() => {});
      throw err;
    }
  }

  async send(message: string, options?: AbortSignal | SendOptions): Promise<string> {
    if (!this.proc || !this.threadId) {
      throw new Error("Codex session has not been started");
    }
    const { signal, onProgress } = normalizeSendOptions(options);
    const progress = createProgressEmitter(onProgress);
    const proc = this.proc;
    const threadId = this.threadId;
    const reqId = ++this.seq;

    return proc.runTurn<string>((ctx) => {
      let deltas = "";
      let completedText = "";
      let activeTurnId: string | null = null;

      ctx.onMessage = (msg) => {
        if (msg.id === reqId && msg.method === undefined) {
          if (isRecord(msg.error)) {
            ctx.reject(
              new Error(
                typeof msg.error.message === "string"
                  ? msg.error.message
                  : "Codex turn/start failed",
              ),
            );
            return;
          }
          if (
            isRecord(msg.result) &&
            isRecord(msg.result.turn) &&
            typeof msg.result.turn.id === "string"
          ) {
            activeTurnId = msg.result.turn.id;
          }
          return;
        }

        if (msg.id !== undefined && typeof msg.method === "string") {
          replyJsonRpcUnsupported(proc, msg);
          return;
        }

        if (msg.method === "item/agentMessage/delta" && isRecord(msg.params)) {
          if (
            (activeTurnId === null || msg.params.turnId === activeTurnId) &&
            typeof msg.params.delta === "string"
          ) {
            deltas += msg.params.delta;
            progress.delta(msg.params.delta);
          }
          return;
        }

        if (
          (msg.method === "item/started" || msg.method === "item/completed") &&
          isRecord(msg.params) &&
          isRecord(msg.params.item)
        ) {
          if (activeTurnId !== null && msg.params.turnId !== activeTurnId) {
            return;
          }
          const item = msg.params.item;
          if (item.type === "agentMessage") {
            if (msg.method === "item/completed" && typeof item.text === "string") {
              completedText = item.text;
            }
            return;
          }
          if (item.type === "userMessage") {
            return;
          }
          if (item.type === "reasoning" || item.type === "plan") {
            progress.status(firstNonEmptyString(item.text, item.summary, item.type));
            return;
          }
          const phase =
            msg.method === "item/started"
              ? "started"
              : firstNonEmptyString(item.status, "completed");
          progress.tool(formatCodexToolSummary(item, phase));
          return;
        }

        if (msg.method === "turn/completed" && isRecord(msg.params) && isRecord(msg.params.turn)) {
          const turn = msg.params.turn;
          if (activeTurnId !== null && typeof turn.id === "string" && turn.id !== activeTurnId) {
            return;
          }
          if (turn.status === "failed" || turn.status === "interrupted") {
            const errMsg =
              isRecord(turn.error) && typeof turn.error.message === "string"
                ? turn.error.message
                : `Codex turn ${String(turn.status)}`;
            ctx.reject(new Error(errMsg));
            return;
          }
          if (!completedText && Array.isArray(turn.items)) {
            for (let i = turn.items.length - 1; i >= 0; i -= 1) {
              const item = turn.items[i];
              if (isRecord(item) && item.type === "agentMessage" && typeof item.text === "string") {
                completedText = item.text;
                break;
              }
            }
          }
          progress.flush();
          ctx.resolve(completedText || deltas);
          return;
        }

        if (msg.method === "error" && isRecord(msg.params) && msg.params.willRetry !== true) {
          const errMsg =
            isRecord(msg.params.error) && typeof msg.params.error.message === "string"
              ? msg.params.error.message
              : typeof msg.params.message === "string"
                ? msg.params.message
                : "Codex turn error";
          ctx.reject(new Error(errMsg));
        }
      };

      proc.writeJson({
        id: reqId,
        method: "turn/start",
        params: {
          threadId,
          input: [{ type: "text", text: message, text_elements: [] }],
          ...(this.preference.model ? { model: this.preference.model } : {}),
          ...(this.preference.effort ? { effort: this.preference.effort } : {}),
        },
      });
    }, signal);
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.threadId = null;
    if (proc) {
      await proc.close();
    }
  }
}

export function createCodexSession(preference: HarnessPreference, cwd: string): HarnessSession {
  return new CodexSession(preference, cwd);
}
