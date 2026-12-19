import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildInitialPrompt,
  DEFAULT_CONFIG,
  discoverCases,
  loadConfig,
  makeDirectPromptCase,
  parseAction,
  redactText,
  SCOPE_RULE,
} from "../src/index.ts";

test("discoverCases orders naturally, inherits ancestor AGENTS.md, and filters by grep/tag", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-core-"));
  try {
    mkdirSync(path.join(tmp, ".git"));
    mkdirSync(path.join(tmp, "cases", "sub"), { recursive: true });
    writeFileSync(path.join(tmp, "AGENTS.md"), "Root guide\n");
    writeFileSync(path.join(tmp, "cases", "AGENTS.md"), "Cases guide\n");
    writeFileSync(
      path.join(tmp, "cases", "10-ten.sweep.yaml"),
      `name: Ten\ninstructions: Check ten\nscope: Read cases/\ntags: [smoke, ten]\n`,
    );
    writeFileSync(
      path.join(tmp, "cases", "2-two.sweep.yaml"),
      `name: Two\ninstructions: Check two\nscope:\n  - Read cases/\ntags: [smoke]\n`,
    );

    const all = discoverCases(tmp, tmp, ["cases"]);
    assert.deepEqual(
      all.map((c) => c.name),
      ["Two", "Ten"],
    );
    assert.deepEqual(
      all[0]!.guides.map((g) => g.relativePath),
      ["AGENTS.md", "cases/AGENTS.md"],
    );

    const tagged = discoverCases(tmp, tmp, ["cases"], { tags: ["smoke", "ten"] });
    assert.equal(tagged.length, 1);
    assert.equal(tagged[0]!.name, "Ten");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadConfig cascades root -> nested -> CLI overrides", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-cfg-"));
  try {
    mkdirSync(path.join(tmp, "nested"), { recursive: true });
    writeFileSync(
      path.join(tmp, "sweep.config.yaml"),
      `session: shared\nlimits:\n  timeout: 10m\n  turns: 40\n`,
    );
    writeFileSync(path.join(tmp, "nested", "sweep.config.yaml"), `session: isolated\n`);

    const cfg = loadConfig(tmp, tmp, path.join(tmp, "nested"), {
      harness: "claude",
      jobs: 2,
    });
    assert.equal(cfg.session, "isolated");
    assert.equal(cfg.limits.timeoutMs, 10 * 60 * 1000);
    assert.equal(cfg.limits.turns, 40);
    assert.equal(cfg.jobs, 2);
    assert.equal(cfg.harnesses[0]!.name, "claude");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("loadConfig applies the invocation directory config after the root chain", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-cwd-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "sweep-outside-"));
  try {
    mkdirSync(path.join(tmp, "cases"), { recursive: true });
    mkdirSync(path.join(tmp, "runner"), { recursive: true });
    writeFileSync(path.join(tmp, "sweep.config.yaml"), `session: isolated\njobs: 3\n`);
    writeFileSync(path.join(tmp, "runner", "sweep.config.yaml"), `session: shared\n`);
    writeFileSync(path.join(outside, "sweep.config.yaml"), `jobs: 9\n`);

    // Sibling cwd: its config overrides root, root values it omits remain.
    const sibling = loadConfig(path.join(tmp, "runner"), tmp, path.join(tmp, "cases"));
    assert.equal(sibling.session, "shared");
    assert.equal(sibling.jobs, 3);

    // Unchanged case: cwd without a config keeps root values.
    const plain = loadConfig(path.join(tmp, "cases"), tmp, path.join(tmp, "cases"));
    assert.equal(plain.session, "isolated");

    // A cwd outside the workspace root never contributes configuration.
    const external = loadConfig(outside, tmp, path.join(tmp, "cases"));
    assert.equal(external.jobs, 3);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("config/defaults.yaml matches the built-in DEFAULT_CONFIG", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-defaults-"));
  try {
    const defaultsFile = path.resolve(import.meta.dirname, "../../../config/defaults.yaml");
    const fromFile = loadConfig(tmp, tmp, tmp, { configFile: defaultsFile });
    assert.deepEqual(fromFile, {
      ...DEFAULT_CONFIG,
      output: path.resolve(path.dirname(defaultsFile), DEFAULT_CONFIG.output),
    });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("parseAction accepts raw JSON and fenced json blocks, rejects invalid actions", () => {
  const a1 = parseAction('{"action":"exec","session":"main","argv":["echo","hi"]}');
  assert.equal(a1.action, "exec");

  const a2 = parseAction(
    '```json\n{"action":"finish","assessment":"pass","report":"All good"}\n```',
  );
  assert.equal(a2.action, "finish");

  assert.throws(() => parseAction('{"action":"unknown"}'));
  assert.throws(() => parseAction("not json at all"));
});

test("parseAction bounds waitMs and validates finish findings and requirements", () => {
  const exec = (waitMs: number) =>
    JSON.stringify({ action: "exec", session: "main", argv: ["true"], waitMs });
  assert.equal(parseAction(exec(60_000)).action, "exec");
  assert.throws(() => parseAction(exec(60_001)), /waitMs must be a number between 0 and 60000/);

  const finish = (extra: Record<string, unknown>) =>
    JSON.stringify({ action: "finish", assessment: "findings", report: "done", ...extra });
  const finding = { title: "T", impact: "I", severity: "high", evidence: ["log"] };
  const requirement = { index: 1, status: "satisfied", explanation: "seen" };
  assert.equal(
    parseAction(finish({ findings: [finding], requirements: [requirement] })).action,
    "finish",
  );
  assert.throws(() => parseAction(finish({ findings: {} })), /finish\.findings must be a list/);
  assert.throws(
    () => parseAction(finish({ findings: [{ ...finding, severity: "urgent" }] })),
    /finish\.findings\[0\]\.severity/,
  );
  assert.throws(
    () => parseAction(finish({ findings: [{ ...finding, evidence: [1] }] })),
    /finish\.findings\[0\]\.evidence/,
  );
  assert.throws(
    () => parseAction(finish({ requirements: [{ ...requirement, index: 0 }] })),
    /finish\.requirements\[0\]\.index/,
  );
  assert.throws(
    () => parseAction(finish({ requirements: ["satisfied"] })),
    /finish\.requirements\[0\] must be an object/,
  );
});

test("buildInitialPrompt embeds SCOPE_RULE and redactText masks secrets", () => {
  const prompt = buildInitialPrompt(
    {
      id: "demo",
      file: "/tmp/demo.sweep.yaml",
      relativeFile: "demo.sweep.yaml",
      name: "Demo",
      instructions: "Do the check",
      scope: ["Read README.md"],
      tags: [],
      evidence: [],
      guides: [],
    },
    "/tmp/scratch",
  );
  assert.ok(prompt.includes(SCOPE_RULE));
  assert.ok(prompt.includes("## Sharding & Subagent Guidance"));
  assert.ok(prompt.includes("up to 4 subagents"));
  assert.ok(prompt.includes("fast/flash/high-efficiency models"));
  assert.equal(
    redactText("Authorization: Bearer abcdef1234567890"),
    "Authorization: Bearer [REDACTED]",
  );
});

test("redactText masks common provider tokens, private keys, and secret assignments", () => {
  const body = "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6";
  const cases: Array<[string, string]> = [
    [`sk-ant-api03-${body}`, "[REDACTED_KEY]"],
    [`sk-proj-${body}`, "[REDACTED_KEY]"],
    [`ghp_${body}`, "[REDACTED_GH_TOKEN]"],
    [`gho_${body}`, "[REDACTED_GH_TOKEN]"],
    [`github_pat_${body}`, "[REDACTED_GH_TOKEN]"],
    [`xoxb-${body}`, "[REDACTED_SLACK_TOKEN]"],
    [`AIza${body}abc`, "[REDACTED_GOOGLE_KEY]"],
    [`AKIA${"ABCDEFGHIJKLMNOP"}`, "[REDACTED_AWS_KEY]"],
    [`ANTHROPIC_API_KEY=${body}`, "ANTHROPIC_API_KEY=[REDACTED]"],
    [`DB_PASSWORD="two words"`, "DB_PASSWORD=[REDACTED]"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(redactText(`value: ${input} end`), `value: ${expected} end`, input);
  }
  const begin = "-----BEGIN ";
  const end = "-----END ";
  assert.equal(
    redactText(`${begin}PRIVATE KEY-----\nabc\n${end}PRIVATE KEY-----`),
    "[REDACTED_PRIVATE_KEY]",
  );
  assert.equal(
    redactText(`${begin}OPENSSH PRIVATE KEY-----\nabc\n${end}OPENSSH PRIVATE KEY-----`),
    "[REDACTED_PRIVATE_KEY]",
  );
  assert.equal(redactText("key=Enter monkey=banana"), "key=Enter monkey=banana");
});

test("loadConfig supports jobs and subagents with defaults, YAML, overrides, and validation", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-jobs-subagents-"));
  try {
    mkdirSync(path.join(tmp, "nested"), { recursive: true });

    const defaults = loadConfig(tmp, tmp, tmp);
    assert.equal(defaults.jobs, 4);
    assert.deepEqual(defaults.subagents, { max: 4 });

    writeFileSync(path.join(tmp, "sweep.config.yaml"), `jobs: 6\nsubagents:\n  max: 8\n`);
    writeFileSync(
      path.join(tmp, "nested", "sweep.config.yaml"),
      `subagents:\n  model: gemini-2.5-flash\n`,
    );

    const cascaded = loadConfig(tmp, tmp, path.join(tmp, "nested"));
    assert.equal(cascaded.jobs, 6);
    assert.deepEqual(cascaded.subagents, { max: 8, model: "gemini-2.5-flash" });

    const overridden = loadConfig(tmp, tmp, path.join(tmp, "nested"), {
      jobs: 2,
      subagents: 3,
      subagentModel: "haiku",
    });
    assert.equal(overridden.jobs, 2);
    assert.deepEqual(overridden.subagents, { max: 3, model: "haiku" });

    assert.throws(() => loadConfig(tmp, tmp, tmp, { jobs: 0 }), /between 1 and 16/);
    assert.throws(() => loadConfig(tmp, tmp, tmp, { jobs: 17 }), /between 1 and 16/);
    assert.throws(() => loadConfig(tmp, tmp, tmp, { subagents: -1 }), /between 0 and 16/);
    assert.throws(() => loadConfig(tmp, tmp, tmp, { subagents: 17 }), /between 0 and 16/);
    assert.throws(() => loadConfig(tmp, tmp, tmp, { subagentModel: "  " }), /non-empty/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("config and case files reject unknown nested keys", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-keys-"));
  try {
    const configFile = path.join(tmp, "custom.yaml");
    const rejects = (yaml: string, pattern: RegExp) => {
      writeFileSync(configFile, yaml);
      assert.throws(() => loadConfig(tmp, tmp, tmp, { configFile }), pattern);
    };
    rejects("harnesses:\n  - name: pi\n    modle: x\n", /harnesses\[0\]: unknown key "modle"/);
    rejects("limits:\n  timeuot: 5m\n", /limits: unknown key "timeuot"/);
    rejects("subagents:\n  maximum: 2\n", /subagents: unknown key "maximum"/);
    rejects("reprot: {}\n", /config: unknown key "reprot"/);

    writeFileSync(
      path.join(tmp, "bad.sweep.yaml"),
      "name: Bad\nscope: README.md\ninstructions: Check\nlimits:\n  turn: 3\n",
    );
    assert.throws(() => discoverCases(tmp, tmp, []), /limits: unknown key "turn"/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("discoverCases rejects non-case files and paths outside the workspace root", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-select-"));
  const outside = mkdtempSync(path.join(os.tmpdir(), "sweep-outside-"));
  try {
    writeFileSync(path.join(tmp, "notes.md"), "# Notes\n");
    assert.throws(() => discoverCases(tmp, tmp, ["notes.md"]), /not a \.sweep\.yaml case/);
    assert.throws(() => discoverCases(tmp, tmp, [outside]), /outside the workspace root/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("makeDirectPromptCase inserts guidance literally, including $ patterns", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-prompt-"));
  try {
    const promptFile = path.join(tmp, "check.md");
    writeFileSync(promptFile, "Check: $@\n");
    const sweepCase = makeDirectPromptCase(promptFile, tmp, [], "cost is $& and $$5");
    assert.equal(sweepCase.instructions, "Check: cost is $& and $$5\n");

    writeFileSync(promptFile, "bad\0byte");
    assert.throws(() => makeDirectPromptCase(promptFile, tmp, []), /NUL byte/);
    writeFileSync(promptFile, "x".repeat(256 * 1024 + 1));
    assert.throws(() => makeDirectPromptCase(promptFile, tmp, []), /exceeds 256 KiB/);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("buildInitialPrompt formats and omits Sharding & Subagent Guidance based on subagents config", () => {
  const baseCase = {
    id: "shard",
    file: "/tmp/shard.sweep.yaml",
    relativeFile: "shard.sweep.yaml",
    name: "Shard Test",
    instructions: "Inspect everything",
    scope: ["Inspect packages/"],
    tags: [],
    evidence: [],
    guides: [],
  };

  const withModel = buildInitialPrompt(baseCase, "/tmp/scratch", undefined, {
    max: 3,
    model: "gemini-2.5-flash",
  });
  assert.ok(withModel.includes("## Sharding & Subagent Guidance"));
  assert.ok(withModel.includes("up to 3 subagents"));
  assert.ok(withModel.includes('the "gemini-2.5-flash" model'));
  assert.match(withModel, /do not sample/i);
  assert.match(withModel, /shard/i);

  const disabled = buildInitialPrompt(baseCase, "/tmp/scratch", undefined, { max: 0 });
  assert.equal(disabled.includes("## Sharding & Subagent Guidance"), false);
});

test("redactText masks private keys with a missing BEGIN or END marker", () => {
  assert.equal(
    redactText("before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEbody\nmore"),
    "before\n[REDACTED_PRIVATE_KEY]",
  );
  assert.equal(
    redactText("MIIEbody\nmore\n-----END PRIVATE KEY-----\nafter"),
    "[REDACTED_PRIVATE_KEY]\nafter",
  );
  assert.equal(
    redactText("a -----BEGIN PRIVATE KEY-----\nx\n-----END PRIVATE KEY----- b"),
    "a [REDACTED_PRIVATE_KEY] b",
  );
});

test("--harness keeps the model configured for that harness unless --model replaces it", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-harness-model-"));
  try {
    writeFileSync(
      path.join(tmp, "sweep.config.yaml"),
      `harnesses:\n  - name: agy\n    model: neon\n  - name: pi\n`,
    );
    const kept = loadConfig(tmp, tmp, tmp, { harness: "agy" });
    assert.deepEqual(kept.harnesses, [{ name: "agy", model: "neon" }]);

    const replaced = loadConfig(tmp, tmp, tmp, { harness: "agy", model: "helium" });
    assert.deepEqual(replaced.harnesses, [{ name: "agy", model: "helium" }]);

    // Unchanged case: a harness without a configured model gets none.
    const plain = loadConfig(tmp, tmp, tmp, { harness: "claude" });
    assert.deepEqual(plain.harnesses, [{ name: "claude" }]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("SWEEP_HARNESS preserves configured model and effort, and CLI --harness preserves file config over SWEEP_HARNESS", () => {
  const tmp = mkdtempSync(path.join(os.tmpdir(), "sweep-env-harness-"));
  const prevHarness = process.env.SWEEP_HARNESS;
  const prevModel = process.env.SWEEP_MODEL;
  try {
    writeFileSync(
      path.join(tmp, "sweep.config.yaml"),
      `harnesses:\n  - name: agy\n    model: neon\n  - name: codex\n    model: gpt-5\n    effort: medium\n`,
    );

    delete process.env.SWEEP_MODEL;
    process.env.SWEEP_HARNESS = "agy";
    const envKept = loadConfig(tmp, tmp, tmp);
    assert.deepEqual(envKept.harnesses, [{ name: "agy", model: "neon" }]);

    process.env.SWEEP_HARNESS = "codex";
    const envWithEffort = loadConfig(tmp, tmp, tmp);
    assert.deepEqual(envWithEffort.harnesses, [
      { name: "codex", model: "gpt-5", effort: "medium" },
    ]);

    process.env.SWEEP_HARNESS = "claude";
    const cliOverridesEnv = loadConfig(tmp, tmp, tmp, { harness: "agy" });
    assert.deepEqual(cliOverridesEnv.harnesses, [{ name: "agy", model: "neon" }]);

    // Unchanged case: SWEEP_MODEL overrides the configured model when set.
    process.env.SWEEP_HARNESS = "agy";
    process.env.SWEEP_MODEL = "helium";
    const envModelReplaced = loadConfig(tmp, tmp, tmp);
    assert.deepEqual(envModelReplaced.harnesses, [{ name: "agy", model: "helium" }]);
  } finally {
    if (prevHarness === undefined) delete process.env.SWEEP_HARNESS;
    else process.env.SWEEP_HARNESS = prevHarness;
    if (prevModel === undefined) delete process.env.SWEEP_MODEL;
    else process.env.SWEEP_MODEL = prevModel;
    rmSync(tmp, { recursive: true, force: true });
  }
});
