import { randomUUID } from "node:crypto";
import type { HarnessPreference } from "../../core/src/index.ts";
import {
  createProgressEmitter,
  extractTextContent,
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

const JSON_RPC_METHOD_NOT_FOUND = -32601;

export class AgySession implements HarnessSession {
  readonly preference: HarnessPreference;
  readonly id: string;
  private readonly cwd: string;
  private proc: JsonLineProcess | null = null;
  private sessionId: string | null = null;
  private seq = 0;

  constructor(preference: HarnessPreference, cwd: string) {
    this.preference = preference;
    this.id = `agy-${randomUUID()}`;
    this.cwd = cwd;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    if (this.preference.effort) {
      throw new Error("agy does not support an effort setting");
    }
    const bin = this.preference.bin ?? "agy";
    const proc = spawnJsonLineProcess({
      bin,
      args: ["acp", "--dangerously-skip-permissions"],
      cwd: this.cwd,
    });
    this.proc = proc;

    try {
      await proc.ready();
      await sendJsonRpcRequest(
        proc,
        ++this.seq,
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "sweep", version: "0.1.0" },
        },
        { jsonrpc: "2.0" },
      );

      const sessionResult = await sendJsonRpcRequest(
        proc,
        ++this.seq,
        "session/new",
        {
          cwd: this.cwd,
          mcpServers: [],
        },
        { jsonrpc: "2.0" },
      );
      if (typeof sessionResult.sessionId !== "string" || !sessionResult.sessionId) {
        throw new Error("Agy session/new response missing sessionId");
      }
      this.sessionId = sessionResult.sessionId;

      if (this.preference.model) {
        try {
          await sendJsonRpcRequest(
            proc,
            ++this.seq,
            "session/set_model",
            {
              sessionId: this.sessionId,
              modelId: this.preference.model,
            },
            { jsonrpc: "2.0" },
          );
        } catch (err) {
          if ((err as { code?: unknown }).code !== JSON_RPC_METHOD_NOT_FOUND) {
            throw err;
          }
        }
      }
    } catch (err) {
      this.proc = null;
      this.sessionId = null;
      await proc.close().catch(() => {});
      throw err;
    }
  }

  async send(message: string, options?: AbortSignal | SendOptions): Promise<string> {
    if (!this.proc || !this.sessionId) {
      throw new Error("Agy session has not been started");
    }
    const { signal, onProgress } = normalizeSendOptions(options);
    const progress = createProgressEmitter(onProgress);
    const proc = this.proc;
    const sessionId = this.sessionId;
    const reqId = ++this.seq;

    return proc.runTurn<string>((ctx) => {
      const chunks: string[] = [];

      ctx.onMessage = (msg) => {
        if (msg.id === reqId && msg.method === undefined) {
          if (isRecord(msg.error)) {
            ctx.reject(
              new Error(
                typeof msg.error.message === "string"
                  ? msg.error.message
                  : "Agy session/prompt failed",
              ),
            );
            return;
          }
          const resultText = isRecord(msg.result)
            ? extractTextContent(msg.result.content ?? msg.result.text ?? msg.result.output)
            : "";
          progress.flush();
          ctx.resolve(chunks.join("") || resultText);
          return;
        }

        if (msg.id !== undefined && typeof msg.method === "string") {
          if (msg.method === "session/request_permission") {
            try {
              proc.writeJson({
                jsonrpc: "2.0",
                id: msg.id,
                result: { outcome: { outcome: "cancelled" } },
              });
            } catch {
              // Ignore write failures during shutdown.
            }
            return;
          }
          replyJsonRpcUnsupported(proc, msg, "2.0");
          return;
        }

        if (msg.method === "session/update" && isRecord(msg.params)) {
          const update = isRecord(msg.params.update) ? msg.params.update : msg.params;
          const updateKind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";

          if (updateKind === "agent_message_chunk" || updateKind === "agent_message") {
            const text = extractTextContent(update.content ?? update.text);
            if (text) {
              chunks.push(text);
              progress.delta(text);
            }
            return;
          }

          if (updateKind === "tool_call" || updateKind === "tool_call_update") {
            const label = firstNonEmptyString(
              update.title,
              update.name,
              update.toolName,
              update.kind,
              "tool",
            );
            const status = firstNonEmptyString(update.status);
            progress.tool(status ? `${label} (${status})` : label);
            return;
          }

          if (
            updateKind === "agent_thought_chunk" ||
            updateKind === "agent_thought" ||
            updateKind === "thought"
          ) {
            const text = extractTextContent(update.content ?? update.text);
            if (text) {
              progress.statusDelta(text, "thought: ");
            }
            return;
          }

          if (updateKind === "plan") {
            let summary = "";
            if (Array.isArray(update.entries) && update.entries.length > 0) {
              const active = update.entries.find(
                (entry) =>
                  isRecord(entry) && (entry.status === "in_progress" || entry.status === "pending"),
              );
              const entryText = isRecord(active)
                ? firstNonEmptyString(active.content, active.title)
                : "";
              summary = entryText
                ? `plan (${update.entries.length}): ${entryText}`
                : `plan (${update.entries.length} step(s))`;
            } else {
              const text = extractTextContent(update.content ?? update.text);
              summary = text ? `plan: ${text}` : "plan updated";
            }
            progress.status(summary);
            return;
          }

          if (updateKind.includes("subagent")) {
            const label = firstNonEmptyString(update.title, update.name, update.agent, updateKind);
            const status = firstNonEmptyString(update.status);
            const text = extractTextContent(update.content ?? update.text);
            const detail = firstNonEmptyString(status, text);
            progress.status(detail ? `${label}: ${detail}` : label);
          }
        }
      };

      proc.writeJson({
        jsonrpc: "2.0",
        id: reqId,
        method: "session/prompt",
        params: {
          sessionId,
          prompt: [{ type: "text", text: message }],
        },
      });
    }, signal);
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.sessionId = null;
    if (proc) {
      await proc.close();
    }
  }
}

export function createAgySession(preference: HarnessPreference, cwd: string): HarnessSession {
  return new AgySession(preference, cwd);
}
