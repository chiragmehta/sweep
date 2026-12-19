import assert from "node:assert/strict";
import test from "node:test";
import { createTerminalDriver, resolveKey, TERMINAL_KEYS } from "../src/index.ts";

test("keys mapping resolves all named terminal keys and rejects unknown keys", () => {
  assert.equal(resolveKey("Enter"), "\r");
  assert.equal(resolveKey("Tab"), "\t");
  assert.equal(resolveKey("Escape"), "\x1b");
  assert.equal(resolveKey("Backspace"), "\x7f");
  assert.equal(resolveKey("Up"), "\x1b[A");
  assert.equal(resolveKey("Down"), "\x1b[B");
  assert.equal(resolveKey("Left"), "\x1b[D");
  assert.equal(resolveKey("Right"), "\x1b[C");
  assert.equal(resolveKey("Home"), "\x1b[H");
  assert.equal(resolveKey("End"), "\x1b[F");
  assert.equal(resolveKey("PageUp"), "\x1b[5~");
  assert.equal(resolveKey("PageDown"), "\x1b[6~");
  assert.equal(resolveKey("Ctrl+C"), "\x03");
  assert.equal(resolveKey("Ctrl+D"), "\x04");
  assert.equal(resolveKey("Ctrl+Z"), "\x1a");
  assert.equal(resolveKey("Space"), " ");
  assert.equal(resolveKey("ctrl+c"), "\x03");
  assert.equal(Object.keys(TERMINAL_KEYS).length, 16);
  assert.throws(() => resolveKey("NotAKey"));
});

test("PTY mode runs interactive script, handles input + Enter, resizes to 65x20, and exits cleanly", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  const script = `
    const readline = require("node:readline");
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    console.log("READY " + process.stdout.columns + "x" + process.stdout.rows);
    process.stdout.on("resize", () => {
      console.log("RESIZED " + process.stdout.columns + "x" + process.stdout.rows);
    });
    rl.on("line", (line) => {
      if (line === "quit") {
        console.log("BYE");
        rl.close();
        process.exit(0);
      }
      console.log("ECHO:" + line);
    });
  `;

  try {
    const startObs = await driver.exec({
      action: "exec",
      argv: [process.execPath, "-e", script],
      waitMs: 800,
    });
    assert.equal(startObs.session, "main");
    assert.equal(startObs.state, "running");
    assert.equal(startObs.cols, 100);
    assert.equal(startObs.rows, 30);
    assert.match(startObs.output, /READY 100x30/);

    const echoObs = await driver.exec({
      action: "exec",
      input: "hello-pty",
      key: "Enter",
      waitMs: 400,
    });
    assert.equal(echoObs.state, "running");
    assert.match(echoObs.output, /ECHO:hello-pty/);

    const resizeObs = await driver.exec({
      action: "exec",
      resize: { cols: 65, rows: 20 },
      waitMs: 400,
    });
    assert.equal(resizeObs.cols, 65);
    assert.equal(resizeObs.rows, 20);
    assert.match(resizeObs.output, /RESIZED 65x20/);

    const readObs = await driver.read({ action: "read", session: "main" });
    assert.equal(readObs.cols, 65);
    assert.equal(readObs.rows, 20);
    assert.match(readObs.output, /RESIZED 65x20/);

    const exitObs = await driver.exec({
      action: "exec",
      input: "quit",
      key: "Enter",
      waitMs: 800,
    });
    assert.equal(exitObs.state, "exited");
    assert.equal(exitObs.exitCode, 0);
    assert.equal(exitObs.signal, null);
    assert.match(exitObs.output, /BYE/);
  } finally {
    await driver.close();
  }
});

test("process mode executes command and returns exitCode 0 and redacted/capped output", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  try {
    const obs = await driver.exec({
      action: "exec",
      session: "proc",
      mode: "process",
      argv: [process.execPath, "-e", "console.log('hello-process')"],
      waitMs: 2000,
    });
    assert.equal(obs.session, "proc");
    assert.equal(obs.state, "exited");
    assert.equal(obs.exitCode, 0);
    assert.equal(obs.signal, null);
    assert.equal(obs.truncated, false);
    assert.equal(obs.cols, undefined);
    assert.equal(obs.rows, undefined);
    assert.match(obs.output, /hello-process/);

    const bigObs = await driver.exec({
      action: "exec",
      session: "big",
      mode: "process",
      argv: [
        process.execPath,
        "-e",
        "console.log('Bearer abcdef1234567890'); process.stdout.write('A'.repeat(40000));",
      ],
      waitMs: 2000,
    });
    assert.equal(bigObs.state, "exited");
    assert.equal(bigObs.truncated, true);
    assert.equal(Buffer.byteLength(bigObs.output, "utf8"), 32 * 1024);

    const secretObs = await driver.exec({
      action: "exec",
      session: "secret",
      mode: "process",
      argv: [process.execPath, "-e", "console.log('Bearer abcdef1234567890')"],
      waitMs: 2000,
    });
    assert.equal(secretObs.output.trim(), "Bearer [REDACTED]");
  } finally {
    await driver.close();
  }
});

test("close() terminates long-running PTY and process sessions idempotently", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });

  const ptyObs = await driver.exec({
    action: "exec",
    session: "long-pty",
    argv: [
      process.execPath,
      "-e",
      "console.log('PTY_PID:' + process.pid); setInterval(() => {}, 1000);",
    ],
    waitMs: 800,
  });
  assert.equal(ptyObs.state, "running");
  const ptyPidMatch = /PTY_PID:(\d+)/.exec(ptyObs.output);
  assert.ok(ptyPidMatch, `Expected PTY_PID in output: ${ptyObs.output}`);
  const ptyPid = Number(ptyPidMatch[1]);

  const procObs = await driver.exec({
    action: "exec",
    session: "long-proc",
    mode: "process",
    argv: [
      process.execPath,
      "-e",
      "console.log('PROC_PID:' + process.pid); setInterval(() => {}, 1000);",
    ],
    waitMs: 800,
  });
  assert.equal(procObs.state, "running");
  const procPidMatch = /PROC_PID:(\d+)/.exec(procObs.output);
  assert.ok(procPidMatch, `Expected PROC_PID in output: ${procObs.output}`);
  const procPid = Number(procPidMatch[1]);

  await driver.close();
  // Second close must be idempotent.
  await driver.close();

  assert.throws(() => process.kill(ptyPid, 0), { code: "ESRCH" });
  assert.throws(() => process.kill(procPid, 0), { code: "ESRCH" });
});

test("read(full: true) returns scrollback and exited session can be respawned", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  try {
    const obs1 = await driver.exec({
      action: "exec",
      session: "scroll",
      argv: [process.execPath, "-e", "for (let i = 1; i <= 50; i++) console.log('LINE-' + i);"],
      waitMs: 1000,
    });
    assert.equal(obs1.state, "exited");
    assert.equal(obs1.exitCode, 0);
    assert.doesNotMatch(obs1.output, /\bLINE-1\b/);
    assert.match(obs1.output, /\bLINE-50\b/);

    const fullObs = await driver.read({
      action: "read",
      session: "scroll",
      full: true,
    });
    assert.match(fullObs.output, /\bLINE-1\b/);
    assert.match(fullObs.output, /\bLINE-50\b/);

    const respawnObs = await driver.exec({
      action: "exec",
      session: "scroll",
      argv: [process.execPath, "-e", "console.log('RESPAWNED')"],
      waitMs: 1000,
    });
    assert.equal(respawnObs.state, "exited");
    assert.match(respawnObs.output, /RESPAWNED/);
    assert.doesNotMatch(respawnObs.output, /LINE-50/);
  } finally {
    await driver.close();
  }
});

test("process mode reports a closed stdin as an exec error instead of crashing", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  try {
    await driver.exec({
      action: "exec",
      session: "closed-stdin",
      mode: "process",
      argv: ["sh", "-c", "exec 0<&-; sleep 2"],
      waitMs: 200,
    });
    await assert.rejects(
      driver.exec({
        action: "exec",
        session: "closed-stdin",
        input: "x".repeat(256 * 1024),
        waitMs: 300,
      }),
      /stdin write failed: .*EPIPE/,
    );
    await assert.rejects(
      driver.exec({ action: "exec", session: "closed-stdin", input: "again", waitMs: 0 }),
      /stdin is not writable/,
    );
  } finally {
    await driver.close();
  }
});

async function waitForProcessGone(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ESRCH") {
        return true;
      }
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return false;
}

const PEM_BODY_LINES = Array.from(
  { length: 40 },
  (_, i) => `KEYBODY${String(i).padStart(2, "0")}abcdefghijklmnop`,
);
const PEM_SCRIPT = [
  "console.log('before-key');",
  "console.log('-----BEGIN RSA PRIVATE KEY-----');",
  `for (const line of ${JSON.stringify(PEM_BODY_LINES)}) console.log(line);`,
].join(" ");

test("close() and respawn stop background children left in the owned process group", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  let firstPid = 0;
  let secondPid = 0;
  try {
    const first = await driver.exec({
      action: "exec",
      session: "bg",
      mode: "process",
      argv: ["sh", "-c", "sleep 300 >/dev/null 2>&1 & echo BG_PID:$!"],
      waitMs: 1000,
    });
    assert.equal(first.state, "exited");
    firstPid = Number(/BG_PID:(\d+)/.exec(first.output)?.[1]);
    assert.ok(firstPid > 0, `Expected BG_PID in output: ${first.output}`);
    process.kill(firstPid, 0);

    const second = await driver.exec({
      action: "exec",
      session: "bg",
      mode: "process",
      argv: ["sh", "-c", "sleep 300 >/dev/null 2>&1 & echo BG_PID:$!"],
      waitMs: 1000,
    });
    assert.equal(await waitForProcessGone(firstPid, 2000), true, "respawn left a background child");
    secondPid = Number(/BG_PID:(\d+)/.exec(second.output)?.[1]);
    assert.ok(secondPid > 0, `Expected BG_PID in output: ${second.output}`);
    process.kill(secondPid, 0);
  } finally {
    await driver.close();
  }
  assert.equal(await waitForProcessGone(secondPid, 2000), true, "close() left a background child");
});

test("PTY viewport read masks a private key body after the BEGIN line scrolls off", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  try {
    const obs = await driver.exec({
      action: "exec",
      session: "pem-pty",
      argv: [process.execPath, "-e", PEM_SCRIPT],
      resize: { cols: 80, rows: 10 },
      waitMs: 1000,
    });
    assert.equal(obs.state, "exited");
    assert.doesNotMatch(obs.output, /KEYBODY/);
    assert.match(obs.output, /\[REDACTED_PRIVATE_KEY\]/);

    const viewport = await driver.read({ action: "read", session: "pem-pty" });
    assert.doesNotMatch(viewport.output, /KEYBODY/);

    const full = await driver.read({ action: "read", session: "pem-pty", full: true });
    assert.doesNotMatch(full.output, /KEYBODY/);
    assert.match(full.output, /before-key/);
  } finally {
    await driver.close();
  }
});

test("process mode masks an open private key body when the buffer trim drops the BEGIN line", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  const script = [
    "process.stdout.write('-----BEGIN PRIVATE KEY-----\\n');",
    "const body = 'KEYBODYabcdefghijklmnopqrstuvwxyz0123456789\\n'.repeat(700);",
    "let n = 0;",
    "const timer = setInterval(() => {",
    "  process.stdout.write(body);",
    "  if (++n === 30) {",
    "    clearInterval(timer);",
    "    process.stdout.write('BODY_DONE\\n');",
    "    setInterval(() => {}, 1000);",
    "  }",
    "}, 5);",
  ].join(" ");
  try {
    const obs = await driver.exec({
      action: "exec",
      session: "pem-proc",
      mode: "process",
      argv: [process.execPath, "-e", script],
      waitMs: 1500,
    });
    assert.equal(obs.state, "running");
    assert.doesNotMatch(obs.output, /KEYBODY|BODY_DONE/);
    assert.equal(obs.output, "[REDACTED_PRIVATE_KEY]");
  } finally {
    await driver.close();
  }
});

test("PTY viewport read keeps normal output visible", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  try {
    const obs = await driver.exec({
      action: "exec",
      session: "plain-pty",
      argv: [process.execPath, "-e", "for (let i = 1; i <= 30; i++) console.log('PLAIN-' + i);"],
      resize: { cols: 80, rows: 10 },
      waitMs: 1000,
    });
    assert.equal(obs.state, "exited");
    assert.match(obs.output, /\bPLAIN-30\b/);
    assert.match(obs.output, /\bPLAIN-22\b/);
    assert.doesNotMatch(obs.output, /\bPLAIN-1\b/);
    assert.doesNotMatch(obs.output, /REDACTED/);
  } finally {
    await driver.close();
  }
});

test("process mode detects leader exit when a background grandchild inherits stdout", async () => {
  const driver = createTerminalDriver({ cwd: process.cwd() });
  let bgPid = 0;
  try {
    const obs = await driver.exec({
      action: "exec",
      session: "bg-inherited-stdout",
      mode: "process",
      argv: ["sh", "-c", "sleep 60 & echo BG:$!; echo hi"],
      waitMs: 1000,
    });
    assert.equal(obs.state, "exited");
    assert.equal(obs.exitCode, 0);
    assert.ok(obs.output.includes("hi"), `Expected "hi" in output: ${obs.output}`);
    bgPid = Number(/BG:(\d+)/.exec(obs.output)?.[1]);
    assert.ok(bgPid > 0, `Expected BG:<pid> in output: ${obs.output}`);
  } finally {
    await driver.close();
  }
  assert.throws(() => process.kill(bgPid, 0), { code: "ESRCH" });
});
