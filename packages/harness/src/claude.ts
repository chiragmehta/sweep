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

export class ClaudeSession implements HarnessSession {
  readonly preference: HarnessPreference;
  readonly id: string;
  private readonly cwd: string;
  private proc: JsonLineProcess | null = null;

  constructor(preference: HarnessPreference, cwd: string) {
    this.preference = preference;
    this.id = `claude-${randomUUID()}`;
    this.cwd = cwd;
  }

  async start(): Promise<void> {
    if (this.proc) return;
    const bin = this.preference.bin ?? "claude";
    const args = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
    ];
    if (this.preference.model) {
      args.push("--model", this.preference.model);
    }
    if (this.preference.effort) {
      args.push("--effort", this.preference.effort);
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
      throw new Error("Claude session has not been started");
    }
    const { signal, onProgress } = normalizeSendOptions(options);
    const progress = createProgressEmitter(onProgress);
    const proc = this.proc;

    return proc.runTurn<string>((ctx) => {
      let assistantText = "";

      ctx.onMessage = (msg) => {
        if (msg.type === "system") {
          const detail = firstNonEmptyString(
            msg.description,
            msg.message,
            msg.status,
            msg.subtype,
            "system",
          );
          progress.status(
            typeof msg.subtype === "string" && msg.subtype && detail !== msg.subtype
              ? `${msg.subtype}: ${detail}`
              : detail,
          );
          return;
        }

        if (msg.type === "stream_event") {
          const ev = isRecord(msg.event) ? msg.event : null;
          if (ev) {
            if (ev.type === "content_block_delta" && isRecord(ev.delta)) {
              if (ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
                progress.delta(ev.delta.text);
              } else if (
                ev.delta.type === "thinking_delta" &&
                typeof ev.delta.thinking === "string"
              ) {
                progress.statusDelta(ev.delta.thinking, "thinking: ");
              }
            } else if (ev.type === "content_block_start" && isRecord(ev.content_block)) {
              if (ev.content_block.type === "tool_use") {
                progress.tool(firstNonEmptyString(ev.content_block.name, "tool"));
              } else if (ev.content_block.type === "thinking") {
                progress.status("thinking");
              }
            } else if (typeof ev.type === "string" && ev.type) {
              progress.status(ev.type);
            }
          } else {
            progress.status(firstNonEmptyString(msg.subtype, "stream"));
          }
          return;
        }

        if (msg.type === "assistant" && isRecord(msg.message)) {
          const content = msg.message.content;
          if (Array.isArray(content)) {
            for (const block of content) {
              if (!isRecord(block)) continue;
              if (block.type === "tool_use") {
                progress.tool(firstNonEmptyString(block.name, "tool"));
              } else if (block.type === "thinking" && typeof block.thinking === "string") {
                progress.statusDelta(block.thinking, "thinking: ");
              }
            }
          }
          const text = extractTextContent(content);
          if (text) {
            assistantText = text;
            progress.delta(text);
          }
          return;
        }

        if (msg.type === "result") {
          const isError =
            msg.is_error === true ||
            (typeof msg.subtype === "string" && msg.subtype.startsWith("error"));
          if (isError) {
            const errDetail =
              typeof msg.result === "string" && msg.result
                ? msg.result
                : typeof msg.error === "string" && msg.error
                  ? msg.error
                  : Array.isArray(msg.errors) && msg.errors.length > 0
                    ? msg.errors.map(String).join("; ")
                    : "Claude turn failed";
            ctx.reject(new Error(errDetail));
            return;
          }
          const resultText = typeof msg.result === "string" ? msg.result : assistantText;
          progress.flush();
          ctx.resolve(resultText);
        }
      };

      proc.writeJson({
        type: "user",
        message: { role: "user", content: message },
      });
    }, signal);
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    if (proc) {
      await proc.close();
    }
  }
}

export function createClaudeSession(preference: HarnessPreference, cwd: string): HarnessSession {
  return new ClaudeSession(preference, cwd);
}
