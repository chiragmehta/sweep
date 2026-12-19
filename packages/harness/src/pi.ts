import { randomUUID } from "node:crypto";
import type { HarnessPreference } from "../../core/src/index.ts";
import {
  createProgressEmitter,
  extractTextContent,
  firstNonEmptyString,
  isRecord,
  normalizeSendOptions,
  spawnJsonLineProcess,
  type HarnessSession,
  type JsonLineProcess,
  type SendOptions,
} from "./session.ts";

export class PiSession implements HarnessSession {
  readonly preference: HarnessPreference;
  readonly id: string;
  private readonly cwd: string;
  private proc: JsonLineProcess | null = null;
  private seq = 0;

  constructor(preference: HarnessPreference, cwd: string) {
    this.preference = preference;
    this.id = `pi-${randomUUID()}`;
    this.cwd = cwd;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    const bin = this.preference.bin ?? "pi";
    const args = ["--mode", "rpc", "--no-session", "-np", "-ns", "-ne", "-nc", "--no-mcp"];
    if (this.preference.model) {
      args.push("--model", this.preference.model);
    }
    if (this.preference.effort) {
      args.push("--thinking", this.preference.effort);
    }
    const proc = spawnJsonLineProcess({ bin, args, cwd: this.cwd });
    this.proc = proc;
    try {
      await proc.ready();
    } catch (err) {
      this.proc = null;
      await proc.close().catch(() => {});
      throw err;
    }
  }

  async send(message: string, options?: AbortSignal | SendOptions): Promise<string> {
    if (!this.proc) {
      throw new Error("Pi session has not been started");
    }
    const { signal, onProgress } = normalizeSendOptions(options);
    const progress = createProgressEmitter(onProgress);
    const proc = this.proc;
    const reqId = String(++this.seq);

    const onAbort = (): void => {
      try {
        proc.writeJson({ type: "abort" });
      } catch {
        // Best-effort abort notification.
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return await proc.runTurn<string>((ctx) => {
        let latestText = "";
        let lastError = "";
        const deltas: string[] = [];

        ctx.onMessage = (msg) => {
          if (msg.type === "response" && msg.id === reqId) {
            if (msg.success === false) {
              ctx.reject(
                new Error(typeof msg.error === "string" ? msg.error : "Pi prompt command failed"),
              );
              return;
            }
            if (isRecord(msg.data) && msg.data.disposition === "handled") {
              progress.flush();
              ctx.resolve(latestText);
            }
            return;
          }

          if (msg.type === "turn_start") {
            progress.status("turn started");
            return;
          }

          if (msg.type === "turn_end") {
            progress.status("turn ended");
            return;
          }

          if (msg.type === "tool_execution_start") {
            const toolName = firstNonEmptyString(msg.toolName, msg.name, "tool");
            progress.tool(`${toolName} (started)`);
            return;
          }

          if (msg.type === "tool_execution_end") {
            const toolName = firstNonEmptyString(msg.toolName, msg.name, "tool");
            progress.tool(`${toolName} (${msg.isError === true ? "error" : "done"})`);
            return;
          }

          if (msg.type === "message_update" && isRecord(msg.assistantMessageEvent)) {
            const ev = msg.assistantMessageEvent;
            if (ev.type === "text_delta" && typeof ev.delta === "string") {
              deltas.push(ev.delta);
              progress.delta(ev.delta);
            } else if (ev.type === "thinking_delta" && typeof ev.delta === "string") {
              progress.statusDelta(ev.delta, "thinking: ");
            } else if (ev.type === "thinking_start") {
              progress.status("thinking");
            }
            return;
          }

          if (msg.type === "message_end" && isRecord(msg.message)) {
            if (msg.message.role === "assistant") {
              const text = extractTextContent(msg.message.content);
              if (text) {
                latestText = text;
              }
              if (
                (msg.message.stopReason === "error" || msg.message.stopReason === "aborted") &&
                typeof msg.message.errorMessage === "string" &&
                msg.message.errorMessage
              ) {
                lastError = msg.message.errorMessage;
              }
            }
            return;
          }

          if (msg.type === "agent_end") {
            if (msg.willRetry === true) {
              return;
            }
            if (!latestText && Array.isArray(msg.messages)) {
              for (let i = msg.messages.length - 1; i >= 0; i -= 1) {
                const candidate = msg.messages[i];
                if (isRecord(candidate) && candidate.role === "assistant") {
                  const text = extractTextContent(candidate.content);
                  if (text) {
                    latestText = text;
                    break;
                  }
                }
              }
            }
            const resolved = latestText || deltas.join("");
            if (!resolved && lastError) {
              ctx.reject(new Error(lastError));
              return;
            }
            progress.flush();
            ctx.resolve(resolved);
          }
        };

        proc.writeJson({ id: reqId, type: "prompt", message });
      }, signal);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      await proc.close();
    }
  }
}

export function createPiSession(preference: HarnessPreference, cwd: string): HarnessSession {
  return new PiSession(preference, cwd);
}
