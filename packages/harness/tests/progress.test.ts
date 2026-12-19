import assert from "node:assert/strict";
import test from "node:test";
import { createProgressEmitter, type HarnessProgressEvent } from "../src/index.ts";

function collectEmitter(throttleMs: number): {
  events: HarnessProgressEvent[];
  emitter: ReturnType<typeof createProgressEmitter>;
} {
  const events: HarnessProgressEvent[] = [];
  return { events, emitter: createProgressEmitter((ev) => events.push(ev), throttleMs) };
}

test("progress emitter flushes held text once at turn end", () => {
  const { events, emitter } = collectEmitter(60_000);
  emitter.delta("hello wor");
  emitter.delta("ld");
  emitter.statusDelta("still thin", "thinking: ");
  emitter.statusDelta("king");
  assert.deepEqual(events, []);

  emitter.flush();
  assert.deepEqual(events, [
    { kind: "delta", summary: "hello world" },
    { kind: "status", summary: "still thinking" },
  ]);

  emitter.delta("late text\n");
  emitter.status("late status");
  emitter.tool("late tool");
  emitter.flush();
  assert.equal(events.length, 2);
});

test("progress emitter still emits a normal short delta", () => {
  const { events, emitter } = collectEmitter(0);
  emitter.delta("short reply\n");
  assert.deepEqual(events, [{ kind: "delta", summary: "short reply" }]);
  emitter.flush();
  assert.equal(events.length, 1);
});

test("progress emitter never emits a secret split across chunks", () => {
  const { events, emitter } = collectEmitter(0);
  for (const chunk of [
    "set API_",
    "TOKEN=abc",
    "123secret",
    " then Authorization: Bearer ",
    "abcdef1234567890",
    " done\n",
  ]) {
    emitter.delta(chunk);
  }
  emitter.flush();
  const summaries = events.map((ev) => ev.summary);
  assert.ok(summaries.length > 0);
  for (const summary of summaries) {
    assert.ok(!/abc|123|secret|def/.test(summary), `leaked secret in ${JSON.stringify(summary)}`);
  }
  const joined = summaries.join(" ");
  assert.match(joined, /API_TOKEN=\[REDACTED\]/);
  assert.match(joined, /Bearer \[REDACTED\]/);
});

test("progress emitter suppresses private key bodies until the END marker", () => {
  const open = collectEmitter(0);
  for (const chunk of [
    "key: -----BEGIN RSA PRIV",
    "ATE KEY-----\nMIIEbodyAAA\n",
    "MIIEbodyBBB\n",
  ]) {
    open.emitter.delta(chunk);
  }
  open.emitter.flush();
  assert.ok(open.events.every((ev) => !ev.summary.includes("MIIE")));
  assert.ok(open.events.some((ev) => ev.summary.includes("[REDACTED_PRIVATE_KEY]")));

  const closed = collectEmitter(0);
  for (const chunk of [
    "-----BEGIN PRIVATE KEY-----\nMIIEbodyAAA\n",
    "MIIEbodyBBB\n-----END PRIVATE",
    " KEY-----",
    "\nafter key\n",
  ]) {
    closed.emitter.delta(chunk);
  }
  closed.emitter.flush();
  const joined = closed.events.map((ev) => ev.summary).join(" ");
  assert.ok(!joined.includes("MIIE"));
  assert.ok(!joined.includes("-----"));
  assert.equal(joined.split("[REDACTED_PRIVATE_KEY]").length - 1, 1);
  assert.match(joined, /after key/);
});

test("progress emitter holds tail across buffer overflow so split sk- tokens redact", () => {
  const { events, emitter } = collectEmitter(0);
  emitter.delta(`${"x".repeat(1100)}/sk-ABCDEFGH`);
  emitter.delta("IJKLMNOPQRSTUV rest\n");
  emitter.flush();
  assert.ok(events.length >= 2);
  for (const ev of events) assert.ok(!ev.summary.includes("IJKLMNOPQRSTUV"));
  assert.ok(events.some((ev) => ev.summary.includes("[REDACTED_KEY]")));
});
