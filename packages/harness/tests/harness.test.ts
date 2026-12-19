import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  createAgySession,
  createClaudeSession,
  createCodexSession,
  createPiSession,
  openHarnessSession,
  probeAll,
  sendJsonRpcRequest,
  spawnJsonLineProcess,
  type HarnessProgressEvent,
} from "../src/index.ts";

function writeMockScript(dir: string, name: string, source: string): string {
  const filePath = path.join(dir, name);
  writeFileSync(filePath, `#!/usr/bin/env node\n${source}`, "utf8");
  chmodSync(filePath, 0o755);
  return filePath;
}

async function withTempDir(prefix: string, fn: (tmp: string) => Promise<void>): Promise<void> {
  const tmp = mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    await fn(tmp);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const MOCK_PI_SOURCE = `
const args = process.argv.slice(2);
if (args.includes("--version")) {
  process.stdout.write("1.2.3-mock\\n");
  process.exit(0);
}

let buf = "";
let turn = 0;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "prompt") {
      turn += 1;
      process.stdout.write(JSON.stringify({
        id: msg.id,
        type: "response",
        command: "prompt",
        success: true,
        data: { disposition: "started" },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_start" }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: JSON.stringify({ pid: process.pid, turn, args, echo: msg.message }) }],
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end", messages: [], willRetry: false }) + "\\n");
    }
  }
});
`;

test("PiSession maintains one persistent process across two turns", () =>
  withTempDir("sweep-harness-pi-", async (tmp) => {
    const bin = writeMockScript(tmp, "mock-pi.mjs", MOCK_PI_SOURCE);
    const session = createPiSession({ name: "pi", bin, model: "mock/model", effort: "high" }, tmp);

    await session.start();
    try {
      const raw1 = await session.send("first\\u2028prompt");
      const raw2 = await session.send("second prompt");

      const res1 = JSON.parse(raw1) as { pid: number; turn: number; args: string[]; echo: string };
      const res2 = JSON.parse(raw2) as { pid: number; turn: number; args: string[]; echo: string };

      assert.equal(res1.pid, res2.pid);
      assert.equal(res1.turn, 1);
      assert.equal(res2.turn, 2);
      assert.equal(res1.echo, "first\\u2028prompt");
      assert.equal(res2.echo, "second prompt");
      assert.deepEqual(res1.args, [
        "--mode",
        "rpc",
        "--no-session",
        "-np",
        "-ns",
        "-ne",
        "-nc",
        "--no-mcp",
        "--model",
        "mock/model",
        "--thinking",
        "high",
      ]);
    } finally {
      await session.close();
    }
  }));

test("openHarnessSession falls back past missing binary to first working candidate", () =>
  withTempDir("sweep-harness-select-", async (tmp) => {
    const bin = writeMockScript(tmp, "mock-pi.mjs", MOCK_PI_SOURCE);
    const missingBin = path.join(tmp, "does-not-exist");

    const session = await openHarnessSession(
      [
        { name: "claude", bin: missingBin },
        { name: "pi", bin },
      ],
      tmp,
    );

    try {
      assert.equal(session.preference.name, "pi");
      const raw = await session.send("hello fallback");
      const res = JSON.parse(raw) as { turn: number; echo: string };
      assert.equal(res.turn, 1);
      assert.equal(res.echo, "hello fallback");
    } finally {
      await session.close();
    }

    await assert.rejects(
      () =>
        openHarnessSession(
          [
            { name: "pi", bin: missingBin },
            { name: "codex", bin: path.join(tmp, "also-missing") },
          ],
          tmp,
        ),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /pi \(/);
        assert.match(err.message, /codex \(/);
        return true;
      },
    );
  }));

test("openHarnessSession times out a hung startup and falls back to the next candidate", () =>
  withTempDir("sweep-harness-timeout-", async (tmp) => {
    const hungBin = writeMockScript(
      tmp,
      "mock-hung.mjs",
      `if (process.argv.includes("--version")) { console.log("0.0.0"); process.exit(0); }
setInterval(() => {}, 1000);`,
    );
    const piBin = writeMockScript(tmp, "mock-pi.mjs", MOCK_PI_SOURCE);

    const session = await openHarnessSession(
      [
        { name: "codex", bin: hungBin },
        { name: "pi", bin: piBin },
      ],
      tmp,
      300,
    );
    try {
      assert.equal(session.preference.name, "pi");
    } finally {
      await session.close();
    }

    await assert.rejects(
      openHarnessSession([{ name: "codex", bin: hungBin }], tmp, 300),
      /codex \(.*\): start failed \(startup timed out after 300ms\)/,
    );
  }));

test("JSON line process dispatches a reply written just before exit and caps stdout lines", () =>
  withTempDir("sweep-jsonl-", async (tmp) => {
    const replyThenExit = writeMockScript(
      tmp,
      "reply-exit.mjs",
      `process.stdin.once("data", (chunk) => {
  const msg = JSON.parse(String(chunk));
  process.stdout.write(JSON.stringify({ id: msg.id, result: { ok: true } }) + "\\n", () => process.exit(0));
});`,
    );
    const proc = spawnJsonLineProcess({ bin: replyThenExit, args: [], cwd: tmp });
    try {
      await proc.ready();
      assert.deepEqual(await sendJsonRpcRequest(proc, 1, "ping", {}), { ok: true });
    } finally {
      await proc.close();
    }

    const longLine = writeMockScript(
      tmp,
      "long-line.mjs",
      `process.stdin.once("data", () => process.stdout.write("x".repeat(4096)));
setInterval(() => {}, 1000);`,
    );
    const capped = spawnJsonLineProcess({
      bin: longLine,
      args: [],
      cwd: tmp,
      stdoutMaxLineChars: 1024,
    });
    try {
      await capped.ready();
      await assert.rejects(
        sendJsonRpcRequest(capped, 1, "ping", {}),
        /stdout line over 1024 characters/,
      );
    } finally {
      await capped.close();
    }
  }));

test("probeAll reports structured availability for present and missing binaries", () =>
  withTempDir("sweep-harness-probe-", async (tmp) => {
    const bin = writeMockScript(tmp, "mock-pi.mjs", MOCK_PI_SOURCE);
    const missingBin = path.join(tmp, "missing-claude");

    const results = await probeAll([
      { name: "pi", bin },
      { name: "claude", bin: missingBin },
    ]);

    assert.equal(results.length, 2);
    assert.deepEqual(results[0], {
      name: "pi",
      available: true,
      bin,
      version: "1.2.3-mock",
    });
    assert.equal(results[1]?.name, "claude");
    assert.equal(results[1]?.available, false);
    assert.equal(results[1]?.bin, missingBin);
    assert.equal(results[1]?.version, null);
    assert.ok(typeof results[1]?.reason === "string" && results[1].reason.length > 0);
  }));

test("Claude, Codex, and Agy adapters keep a persistent session across two turns", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-harness-adapters-"));
  try {
    const claudeBin = writeMockScript(
      tmp,
      "mock-claude.mjs",
      `
let buf = "";
let turn = 0;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      turn += 1;
      process.stdout.write(JSON.stringify({
        type: "result",
        subtype: "success",
        is_error: false,
        result: process.pid + ":" + turn + ":" + msg.message.content,
      }) + "\\n");
    }
  }
});
`,
    );

    const codexBin = writeMockScript(
      tmp,
      "mock-codex.mjs",
      `
let buf = "";
let turn = 0;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "mock" } }) + "\\n");
    } else if (msg.method === "thread/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-1" } } }) + "\\n");
    } else if (msg.method === "turn/start") {
      turn += 1;
      const turnId = "turn-" + turn;
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: turnId } } }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "item/agentMessage/delta",
        params: { threadId: "thr-1", turnId, itemId: "item-1", delta: process.pid + ":" + turn + ":" },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: {
          threadId: "thr-1",
          turn: {
            id: turnId,
            status: "completed",
            error: null,
            items: [{ type: "agentMessage", id: "item-1", text: process.pid + ":" + turn + ":" + msg.params.input[0].text }],
          },
        },
      }) + "\\n");
    }
  }
});
`,
    );

    const agyBin = writeMockScript(
      tmp,
      "mock-agy.mjs",
      `
let buf = "";
let turn = 0;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      turn += 1;
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: process.pid + ":" + turn + ":" + msg.params.prompt[0].text },
          },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`,
    );

    for (const session of [
      createClaudeSession({ name: "claude", bin: claudeBin }, tmp),
      createCodexSession({ name: "codex", bin: codexBin }, tmp),
      createAgySession({ name: "agy", bin: agyBin }, tmp),
    ]) {
      await session.start();
      try {
        const a = await session.send("one");
        const b = await session.send("two");
        const [pidA, turnA, msgA] = a.split(":");
        const [pidB, turnB, msgB] = b.split(":");
        assert.equal(pidA, pidB);
        assert.equal(turnA, "1");
        assert.equal(turnB, "2");
        assert.equal(msgA, "one");
        assert.equal(msgB, "two");
      } finally {
        await session.close();
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("AgySession passes --dangerously-skip-permissions and handles session/set_model gracefully", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-agy-model-"));
  try {
    const agyBin = writeMockScript(
      tmp,
      "mock-agy-model.mjs",
      `
let buf = "";
const seenArgs = process.argv.slice(2);
let sawSetModel = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-model" } }) + "\\n");
    } else if (msg.method === "session/set_model") {
      sawSetModel = msg.params.sessionId + ":" + msg.params.modelId;
      if (msg.params.modelId === "invalid-model") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "Unknown model: invalid-model" } }) + "\\n");
      } else if (msg.params.modelId === "unsupported-model") {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
      }
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-model",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: JSON.stringify({ args: seenArgs, setModel: sawSetModel }) },
          },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`,
    );

    const supported = createAgySession({ name: "agy", bin: agyBin, model: "gemini-2.5-pro" }, tmp);
    await supported.start();
    try {
      const reply = JSON.parse(await supported.send("hi")) as {
        args: string[];
        setModel: string;
      };
      assert.deepEqual(reply.args, ["acp", "--dangerously-skip-permissions"]);
      assert.equal(reply.setModel, "sess-model:gemini-2.5-pro");
    } finally {
      await supported.close();
    }

    const unsupported = createAgySession(
      { name: "agy", bin: agyBin, model: "unsupported-model" },
      tmp,
    );
    await unsupported.start();
    try {
      const reply = JSON.parse(await unsupported.send("hi")) as {
        args: string[];
        setModel: string;
      };
      assert.deepEqual(reply.args, ["acp", "--dangerously-skip-permissions"]);
      assert.equal(reply.setModel, "sess-model:unsupported-model");
    } finally {
      await unsupported.close();
    }

    const rejected = createAgySession({ name: "agy", bin: agyBin, model: "invalid-model" }, tmp);
    await assert.rejects(rejected.start(), /Unknown model: invalid-model/);
    await rejected.close();

    const withEffort = createAgySession({ name: "agy", bin: agyBin, effort: "high" }, tmp);
    await assert.rejects(withEffort.start(), /agy does not support an effort setting/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("Pi, Claude, Codex, and Agy adapters emit sanitized onProgress events during turns", async () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-harness-progress-"));
  try {
    const piBin = writeMockScript(
      tmp,
      "mock-pi-progress.mjs",
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "prompt") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "checking files" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_start", toolName: "bash" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: false }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pi reply" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn_end" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end", messages: [], willRetry: false }) + "\\n");
    }
  }
});
`,
    );

    const claudeBin = writeMockScript(
      tmp,
      "mock-claude-progress.mjs",
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "user") {
      process.stdout.write(JSON.stringify({ type: "system", subtype: "init", message: "ready" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "streamed chunk" } } }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "assistant",
        message: {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu-1", name: "Read", input: {} },
            { type: "text", text: "claude reply" },
          ],
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "claude reply" }) + "\\n");
    }
  }
});
`,
    );

    const codexBin = writeMockScript(
      tmp,
      "mock-codex-progress.mjs",
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { userAgent: "mock" } }) + "\\n");
    } else if (msg.method === "thread/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { thread: { id: "thr-p" } } }) + "\\n");
    } else if (msg.method === "turn/start") {
      process.stdout.write(JSON.stringify({ id: msg.id, result: { turn: { id: "turn-p" } } }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "item/started",
        params: { threadId: "thr-p", turnId: "turn-p", item: { type: "commandExecution", id: "cmd-1", command: "ls -la" } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "item/completed",
        params: { threadId: "thr-p", turnId: "turn-p", item: { type: "commandExecution", id: "cmd-1", command: "ls -la", status: "completed", exitCode: 0 } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "item/agentMessage/delta",
        params: { threadId: "thr-p", turnId: "turn-p", itemId: "msg-1", delta: "codex reply" },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        method: "turn/completed",
        params: { threadId: "thr-p", turnId: "turn-p", turn: { id: "turn-p", status: "completed", error: null, items: [] } },
      }) + "\\n");
    }
  }
});
`,
    );

    const agyBin = writeMockScript(
      tmp,
      "mock-agy-progress.mjs",
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx).replace(/\\r$/, "");
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-p" } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-p", update: { sessionUpdate: "plan", entries: [{ content: "Inspect README", status: "in_progress" }] } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-p", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking step" } } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "sess-p",
          update: {
            sessionUpdate: "tool_call",
            title: "run\\n\\tcommand " + "x".repeat(200),
            status: "in_progress",
          },
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: { sessionId: "sess-p", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "agy reply" } } },
      }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});
`,
    );

    const cases = [
      {
        session: createPiSession({ name: "pi", bin: piBin }, tmp),
        expectedReply: "pi reply",
        expectedTool: /bash/,
        expectedStatus: /turn started|thinking/,
        expectedDelta: /pi reply/,
      },
      {
        session: createClaudeSession({ name: "claude", bin: claudeBin }, tmp),
        expectedReply: "claude reply",
        expectedTool: /Read/,
        expectedStatus: /init/,
        expectedDelta: /streamed chunk/,
      },
      {
        session: createCodexSession({ name: "codex", bin: codexBin }, tmp),
        expectedReply: "codex reply",
        expectedTool: /ls -la/,
        expectedStatus: null,
        expectedDelta: /codex reply/,
      },
      {
        session: createAgySession({ name: "agy", bin: agyBin }, tmp),
        expectedReply: "agy reply",
        expectedTool: /run command/,
        expectedStatus: /plan|thought/,
        expectedDelta: /agy reply/,
      },
    ];

    for (const entry of cases) {
      const events: HarnessProgressEvent[] = [];
      await entry.session.start();
      try {
        const controller = new AbortController();
        const reply = await entry.session.send("ping", {
          signal: controller.signal,
          onProgress: (ev) => events.push(ev),
        });
        assert.equal(reply, entry.expectedReply);
      } finally {
        await entry.session.close();
      }

      assert.ok(events.length > 0, `${entry.session.preference.name} should emit progress events`);
      for (const ev of events) {
        assert.ok(ev.summary.length > 0);
        assert.ok(ev.summary.length <= 160);
        assert.ok(!/[\r\n]/.test(ev.summary));
      }
      assert.ok(
        events.some((ev) => ev.kind === "tool" && entry.expectedTool.test(ev.summary)),
        `${entry.session.preference.name} should emit tool progress`,
      );
      if (entry.expectedStatus) {
        assert.ok(
          events.some((ev) => ev.kind === "status" && entry.expectedStatus.test(ev.summary)),
          `${entry.session.preference.name} should emit status progress`,
        );
      }
      assert.ok(
        events.some((ev) => ev.kind === "delta" && entry.expectedDelta.test(ev.summary)),
        `${entry.session.preference.name} should emit delta progress`,
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a throwing onProgress callback does not break the turn", () =>
  withTempDir("sweep-harness-throw-", async (tmp) => {
    const bin = writeMockScript(
      tmp,
      "mock-pi-throw.mjs",
      `
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let idx = buf.indexOf("\\n");
  while (idx !== -1) {
    const line = buf.slice(0, idx);
    buf = buf.slice(idx + 1);
    idx = buf.indexOf("\\n");
    if (!line.trim()) continue;
    const msg = JSON.parse(line);
    if (msg.type === "prompt") {
      process.stdout.write(JSON.stringify({ id: msg.id, type: "response", command: "prompt", success: true, data: { disposition: "started" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "turn_start" }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "pi reply" } }) + "\\n");
      process.stdout.write(JSON.stringify({ type: "agent_end", messages: [], willRetry: false }) + "\\n");
    }
  }
});
`,
    );
    const session = createPiSession({ name: "pi", bin }, tmp);
    await session.start();
    let calls = 0;
    try {
      const reply = await session.send("ping", {
        onProgress: () => {
          calls += 1;
          throw new Error("consumer failure");
        },
      });
      assert.equal(reply, "pi reply");
    } finally {
      await session.close();
    }
    assert.ok(calls > 0);
  }));

test("openHarnessSession stops on abort, closes the starting session, and skips later candidates", async () => {
  const { existsSync, readFileSync } = await import("node:fs");
  await withTempDir("sweep-harness-abort-", async (tmp) => {
    const pidFile = path.join(tmp, "hung.pid");
    const markerFile = path.join(tmp, "fallback.started");
    const hungBin = writeMockScript(
      tmp,
      "mock-hung.mjs",
      `if (process.argv.includes("--version")) { console.log("0.0.0"); process.exit(0); }
process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);`,
    );
    const fallbackBin = writeMockScript(
      tmp,
      "mock-fallback.mjs",
      `if (process.argv.includes("--version")) { console.log("0.0.0"); process.exit(0); }
process.getBuiltinModule("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "started");
setInterval(() => {}, 1000);`,
    );
    const prefs = [
      { name: "codex" as const, bin: hungBin },
      { name: "pi" as const, bin: fallbackBin },
    ];

    await assert.rejects(
      openHarnessSession(prefs, tmp, 300, AbortSignal.abort(new Error("aborted early"))),
      /aborted early/,
    );
    assert.equal(existsSync(pidFile), false);

    const controller = new AbortController();
    const startedMs = Date.now();
    const pending = openHarnessSession(prefs, tmp, 10_000, controller.signal);
    while (!existsSync(pidFile)) {
      assert.ok(Date.now() - startedMs < 5_000, "hung harness did not start");
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    controller.abort(new Error("operator interrupted"));

    await assert.rejects(pending, /operator interrupted/);
    assert.ok(Date.now() - startedMs < 5_000);
    assert.equal(existsSync(markerFile), false);

    const pid = Number(readFileSync(pidFile, "utf8"));
    const isAlive = (): boolean => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    const closeDeadline = Date.now() + 2_000;
    while (isAlive() && Date.now() < closeDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(isAlive(), false);
  });
});

test("AgySession routes colliding server request id to handler before resolving turn", () =>
  withTempDir("sweep-agy-collide-", async (tmp) => {
    const agyBin = writeMockScript(
      tmp,
      "mock-agy-collide.mjs",
      `let promptId = null;
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.getBuiltinModule("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } });
  else if (msg.method === "session/new") send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-c" } });
  else if (msg.method === "session/prompt") {
    promptId = msg.id;
    send({ jsonrpc: "2.0", id: promptId, method: "session/request_permission" });
  } else if (msg.id === promptId && msg.result) {
    for (const text of ["full ", "reply:" + (msg.result.outcome?.outcome ?? "")]) {
      send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-c", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    }
    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
  }
});`,
    );
    const session = createAgySession({ name: "agy", bin: agyBin }, tmp);
    await session.start();
    try {
      assert.equal(await session.send("hi"), "full reply:cancelled");
    } finally {
      await session.close();
    }
  }));

test(
  "session.close kills detached background processes in the harness process group",
  { skip: process.platform === "win32" },
  () =>
    withTempDir("sweep-harness-pgkill-", async (tmp) => {
      let bgPid = 0;
      try {
        const bin = writeMockScript(
          tmp,
          "mock-pi-bg.mjs",
          `const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
process.getBuiltinModule("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.type !== "prompt") return;
  const pid = process.getBuiltinModule("node:child_process")
    .execFileSync("/bin/sh", ["-c", "sleep 300 >/dev/null 2>&1 & echo $!"], { stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
  send({ id: msg.id, type: "response", command: "prompt", success: true, data: {} });
  send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: pid }] } });
  send({ type: "agent_end", messages: [], willRetry: false });
});`,
        );
        const session = createPiSession({ name: "pi", bin }, tmp);
        await session.start();
        try {
          bgPid = Number(await session.send("spawn"));
          assert.ok(Number.isInteger(bgPid) && bgPid > 0);
          process.kill(bgPid, 0);
        } finally {
          await session.close();
        }
        for (let deadline = Date.now() + 2_000, alive = true; alive;) {
          try {
            process.kill(bgPid, 0);
            assert.ok(Date.now() < deadline, "background process still alive after close");
            await new Promise((r) => setTimeout(r, 20));
          } catch (err) {
            assert.equal((err as NodeJS.ErrnoException).code, "ESRCH");
            alive = false;
          }
        }
      } finally {
        if (bgPid > 0)
          try {
            process.kill(bgPid, "SIGKILL");
          } catch {}
      }
    }),
);
