// Target writers, exercised against a THROWAWAY home dir (ctx.home) — the suite must never
// read or write this machine's real ~/.claude, ~/.codex, etc.
"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { byId } = require("../src/targets");
const U = require("../src/util");

function freshCtx() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "lx1-cli-test-"));
  return {
    origin: "https://gw.example.com",
    v1: "https://gw.example.com/v1",
    key: "sdn_test_key",
    model: "lx1-gpt-oss-120b",
    smallModel: "lx1-glm-4.7-flash",
    print: false,
    home,
  };
}

// --- Claude Code: settings.json deep-merge ----------------------------------

test("claude-code: fresh install writes env block", () => {
  const ctx = freshCtx();
  const res = byId["claude-code"].apply(ctx);
  assert.ok(res.wrote);
  const cfg = JSON.parse(fs.readFileSync(res.wrote, "utf8"));
  assert.equal(cfg.env.ANTHROPIC_BASE_URL, "https://gw.example.com"); // origin, never /v1
  assert.equal(cfg.env.ANTHROPIC_AUTH_TOKEN, "sdn_test_key");
  assert.equal(cfg.env.ANTHROPIC_MODEL, "lx1-gpt-oss-120b");
  assert.equal(cfg.env.ANTHROPIC_SMALL_FAST_MODEL, "lx1-glm-4.7-flash");
});

test("claude-code: merge preserves the user's other settings and env vars", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".claude", "settings.json");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    JSON.stringify({
      permissions: { allow: ["Bash(ls:*)"] },
      env: { MY_VAR: "keep-me", ANTHROPIC_MODEL: "stale-old-value" },
    }),
  );
  byId["claude-code"].apply(ctx);
  const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  assert.deepEqual(cfg.permissions, { allow: ["Bash(ls:*)"] }); // untouched
  assert.equal(cfg.env.MY_VAR, "keep-me"); // untouched
  assert.equal(cfg.env.ANTHROPIC_MODEL, "lx1-gpt-oss-120b"); // ours, updated
});

test("claude-code: unset removes only the managed env keys", () => {
  const ctx = freshCtx();
  byId["claude-code"].apply(ctx);
  const p = path.join(ctx.home, ".claude", "settings.json");
  const cfg = JSON.parse(fs.readFileSync(p, "utf8"));
  cfg.env.MY_VAR = "keep-me";
  fs.writeFileSync(p, JSON.stringify(cfg));
  byId["claude-code"].unset(ctx);
  const after = JSON.parse(fs.readFileSync(p, "utf8"));
  assert.equal(after.env.MY_VAR, "keep-me");
  assert.equal(after.env.ANTHROPIC_BASE_URL, undefined);
  assert.equal(after.env.ANTHROPIC_AUTH_TOKEN, undefined);
});

test("claude-code: --print writes nothing", () => {
  const ctx = freshCtx();
  ctx.print = true;
  const res = byId["claude-code"].apply(ctx);
  assert.ok(res.printed);
  assert.ok(!fs.existsSync(path.join(ctx.home, ".claude", "settings.json")));
});

// --- Codex: the TOML capture regression --------------------------------------

test("codex: user's top-level keys are NEVER captured into our provider table", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Top-level keys + a table of their own — the v0.1.0 prepend bug swallowed these
  // top-level keys into [model_providers.layerx1].
  fs.writeFileSync(p, 'approval_policy = "never"\nsandbox_mode = "workspace-write"\n\n[profiles.fast]\nmodel = "other"\n');
  byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  const tableAt = out.indexOf("[model_providers.layerx1]");
  assert.ok(tableAt !== -1);
  // every user top-level key sits BEFORE our table header → still top-level
  assert.ok(out.indexOf("approval_policy") < tableAt);
  assert.ok(out.indexOf("sandbox_mode") < tableAt);
  // and NOTHING follows our table except its own keys — nothing left to capture
  const afterTable = out.slice(tableAt);
  assert.ok(!/^\s*\[/m.test(afterTable.slice(1)), "no user table below ours");
  assert.ok(afterTable.includes('wire_api = "responses"'));
  // our top-level keys precede the user's first table header
  assert.ok(out.indexOf('model = "lx1-gpt-oss-120b"') < out.indexOf("[profiles.fast]"));
  assert.ok(out.includes("model_context_window = 200000"));
  assert.ok(out.includes("model_auto_compact_token_limit = 160000"));
});

test("codex: re-running apply is byte-identical (idempotent)", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "notify = true\n");
  byId.codex.apply(ctx);
  const first = fs.readFileSync(p, "utf8");
  byId.codex.apply(ctx);
  const second = fs.readFileSync(p, "utf8");
  assert.equal(second, first);
});

test("codex: existing top-level model/model_provider are taken over, never duplicated", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'model = "mine"\nmodel_provider = "someone"\n');
  const res = byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  // duplicate top-level keys are a hard TOML parse error — exactly one of each must be live
  assert.equal(out.match(/^model\s*=/gm).length, 1);
  assert.equal(out.match(/^model_provider\s*=/gm).length, 1);
  // ...and the live ones are OURS: a config pointing at the gateway with the user's own
  // model id would 404 on the first request
  assert.ok(/^model = "lx1-gpt-oss-120b"$/m.test(out));
  assert.ok(/^model_provider = "layerx1"$/m.test(out));
  // the originals survive as restorable comments
  assert.ok(out.includes('# layerx1:was model = "mine"'));
  assert.ok(out.includes('# layerx1:was model_provider = "someone"'));
  assert.ok(out.includes("model_context_window = 200000"));
  assert.ok(res.notes.some((n) => n.includes("Took over")));
  // unset puts the user's values back and leaves no trace of ours
  byId.codex.unset(ctx);
  const after = fs.readFileSync(p, "utf8");
  assert.ok(/^model = "mine"$/m.test(after));
  assert.ok(/^model_provider = "someone"$/m.test(after));
  assert.ok(!after.includes("layerx1"));
});

test("codex: a model value that is already ours is left alone (no churn, no comment)", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'model = "lx1-gpt-oss-120b"\n');
  byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(!out.includes("# layerx1:was"));
  assert.equal(out.match(/^model\s*=/gm).length, 1);
});

// --- Codex: the inline-table regression (0.2.1 wrote configs Codex refused to load) ------

test("codex: an inline model_providers table is MERGED, not extended by a table header", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // Real-world shape (Codex desktop writes it): appending [model_providers.layerx1] under
  // this is invalid TOML — "cannot extend value of type inline table with a dotted key".
  fs.writeFileSync(p, 'model = "gpt-5.6-terra"\nmodel_providers = { }\napproval_policy = "never"\n');
  const res = byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(!out.includes("[model_providers.layerx1]"), "no dotted-key extension of the inline table");
  assert.ok(out.includes('model_providers = { layerx1 = { name = "Layer X1"'));
  assert.ok(out.includes('base_url = "https://gw.example.com/v1"'));
  assert.ok(out.includes('wire_api = "responses" } }'));
  assert.ok(res.notes.some((n) => n.includes("inline table")));
  // and it stays a single top-level model_providers key
  assert.equal(out.match(/^model_providers\s*=/gm).length, 1);
});

test("codex: merging into an inline table keeps the user's other providers, unset removes only ours", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    'model_providers = { ollama = { name = "Ollama", base_url = "http://localhost:11434/v1" } }\n',
  );
  byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(out.includes('ollama = { name = "Ollama"'), "user's provider survives");
  assert.ok(out.includes("layerx1 = {"));
  assert.equal(byId.codex.status(ctx).configured, true); // inline form is detected too
  byId.codex.unset(ctx);
  const after = fs.readFileSync(p, "utf8");
  assert.ok(after.includes('ollama = { name = "Ollama"'));
  assert.ok(!after.includes("layerx1"));
});

test("codex: re-running apply over an inline merge is byte-identical", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'model = "gpt-5.6-terra"\nmodel_providers = { }\n');
  byId.codex.apply(ctx);
  const first = fs.readFileSync(p, "utf8");
  byId.codex.apply(ctx);
  assert.equal(fs.readFileSync(p, "utf8"), first);
});

test("codex: an unterminated inline table is an error, and the file is left untouched", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const broken = 'model_providers = { oops = { name = "x"\n';
  fs.writeFileSync(p, broken);
  const res = byId.codex.apply(ctx);
  assert.ok(res.error);
  assert.equal(fs.readFileSync(p, "utf8"), broken);
});

test("codex: a scoped model_providers inside a [table] is not mistaken for the top-level one", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '[profiles.x]\nmodel_providers = { }\n');
  byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(out.includes("[model_providers.layerx1]"), "table form is still correct here");
});

// Codex parses this file with a strict TOML 1.0 parser, so the suite checks the OUTPUT is
// parseable rather than merely string-shaped. Python's tomllib is the available TOML 1.0
// implementation; skipped when python3 isn't installed.
test("codex: every writer output parses as TOML 1.0", (t) => {
  const { spawnSync } = require("child_process");
  if (spawnSync("python3", ["-c", "import tomllib"]).status !== 0) return t.skip("python3/tomllib unavailable");
  const fixtures = [
    "",
    "notify = true\n",
    'model = "gpt-5.6-terra"\nmodel_providers = { }\napproval_policy = "never"\n\n[tools]\nweb_search = true\n',
    'model_providers = { ollama = { name = "Ollama", base_url = "http://localhost:11434/v1" } }\n[profiles.fast]\nmodel = "other"\n',
    'model = "x"\nmodel_context_window = 922000\nmodel_auto_compact_token_limit = 829800\n\n[projects."/tmp/a"]\ntrust_level = "trusted"\n',
  ];
  for (const fx of fixtures) {
    const ctx = freshCtx();
    const p = path.join(ctx.home, ".codex", "config.toml");
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, fx);
    byId.codex.apply(ctx);
    for (const stage of ["apply", "unset"]) {
      if (stage === "unset") byId.codex.unset(ctx);
      const r = spawnSync("python3", ["-c", "import sys,tomllib; tomllib.load(open(sys.argv[1],'rb'))", p]);
      assert.equal(r.status, 0, `${stage} produced invalid TOML for fixture ${JSON.stringify(fx)}\n${r.stderr}`);
    }
  }
});

test("codex: a model key inside the user's own [table] does not block the top-level one", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, '[profiles.gpt]\nmodel = "other"\n');
  byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  // scoped `model` is a different key — the real top-level `model` must still be written
  assert.ok(/^model = "lx1-gpt-oss-120b"$/m.test(out));
});

test("codex: upgrades a v0.1.0-layout file (legacy prepended block) cleanly", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  // exactly the corrupting v0.1.0 layout: unlabeled block ending inside our table, ABOVE
  // the user's top-level key
  const legacy = [
    U.MARK_START,
    'model = "glm-5.2"',
    'model_provider = "layerx1"',
    "",
    "[model_providers.layerx1]",
    'name = "Layer X1"',
    'base_url = "https://old.example/v1"',
    'env_key = "LAYERX1_API_KEY"',
    'wire_api = "responses"',
    U.MARK_END,
    "",
    'approval_policy = "never"', // ← was being captured into the table
    "",
  ].join("\n");
  fs.writeFileSync(p, legacy);
  byId.codex.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(!out.includes("old.example"), "legacy block fully replaced");
  assert.ok(!out.includes('"glm-5.2"'), "stale non-catalog model id gone");
  assert.ok(out.indexOf("approval_policy") < out.indexOf("[model_providers.layerx1]"));
});

test("codex: unset strips both managed blocks and leaves user content", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".codex", "config.toml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, "notify = true\n");
  byId.codex.apply(ctx);
  byId.codex.unset(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(out.includes("notify = true"));
  assert.ok(!out.includes("layerx1"));
  assert.ok(!out.includes(">>>"));
});

// --- Aider --------------------------------------------------------------------

test("aider: fresh config gets a managed block; unset removes it", () => {
  const ctx = freshCtx();
  const res = byId.aider.apply(ctx);
  assert.ok(res.wrote);
  const out = fs.readFileSync(res.wrote, "utf8");
  assert.ok(out.includes("model: openai/lx1-gpt-oss-120b"));
  assert.ok(out.includes("openai-api-base: https://gw.example.com/v1"));
  byId.aider.unset(ctx);
  assert.equal(fs.readFileSync(res.wrote, "utf8").trim(), "");
});

test("aider: pre-existing model keys → manual merge, file untouched", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".aider.conf.yml");
  fs.writeFileSync(p, "model: gpt-4o\n");
  const res = byId.aider.apply(ctx);
  assert.ok(res.printed);
  assert.equal(fs.readFileSync(p, "utf8"), "model: gpt-4o\n");
});

// --- GUI targets never write files ---------------------------------------------

for (const id of ["cline", "cursor", "windsurf"]) {
  test(`${id}: print-only — steps include base URL, key and model; nothing written`, () => {
    const ctx = freshCtx();
    const res = byId[id].apply(ctx);
    assert.ok(res.printed);
    assert.ok(!res.wrote);
    assert.ok(res.printed.includes("https://gw.example.com/v1"));
    assert.ok(res.printed.includes("sdn_test_key"));
    assert.ok(res.printed.includes("lx1-gpt-oss-120b"));
    assert.equal(fs.readdirSync(ctx.home).length, 0, "home dir untouched");
  });
}

for (const id of ["cursor-cli", "antigravity", "kiro"]) {
  test(`${id}: print-only — does not write config (no custom OpenAI hook)`, () => {
    const ctx = freshCtx();
    const res = byId[id].apply(ctx);
    assert.ok(res.printed);
    assert.ok(!res.wrote);
    assert.ok(res.printed.includes("lx1-gpt-oss-120b"));
    assert.equal(fs.readdirSync(ctx.home).length, 0, "home dir untouched");
  });
}

// --- Hermes: named provider (not bare custom + inline api_key) --------------

test("hermes: fresh install writes named provider + .env key, not inline api_key", () => {
  const ctx = freshCtx();
  const res = byId.hermes.apply(ctx);
  assert.ok(res.wrote);
  const cfg = fs.readFileSync(path.join(ctx.home, ".hermes", "config.yaml"), "utf8");
  const env = fs.readFileSync(path.join(ctx.home, ".hermes", ".env"), "utf8");
  assert.ok(cfg.includes("provider: custom:layerx1"));
  assert.ok(cfg.includes("default: lx1-gpt-oss-120b"));
  assert.ok(cfg.includes("layerx1:"));
  assert.ok(cfg.includes("api: https://gw.example.com/v1"));
  assert.ok(cfg.includes("key_env: LAYERX1_API_KEY"));
  assert.ok(cfg.includes("transport: chat_completions"));
  assert.ok(!/api_key:\s*sdn_test_key/.test(cfg), "secret must not land in config.yaml");
  assert.ok(env.includes("LAYERX1_API_KEY=sdn_test_key"));
  assert.equal(byId.hermes.status(ctx).configured, true);
});

test("hermes: existing mapping is taken over; unset restores it and keeps other providers", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".hermes", "config.yaml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(
    p,
    [
      "terminal: true",
      "model:",
      "  provider: openrouter",
      "  default: anthropic/claude-opus-4.7",
      "  api_mode: chat_completions",
      "providers:",
      "  groq:",
      "    api: https://api.groq.com/openai/v1",
      "    key_env: GROQ_API_KEY",
      "",
    ].join("\n"),
  );
  byId.hermes.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(out.includes("terminal: true"));
  assert.ok(out.includes("provider: custom:layerx1"));
  assert.ok(out.includes("# layerx1:was provider: openrouter"));
  assert.ok(out.includes("# layerx1:was default: anthropic/claude-opus-4.7"));
  assert.ok(out.includes("api_mode: chat_completions"));
  assert.ok(out.includes("groq:"));
  assert.ok(out.includes("layerx1:"));
  byId.hermes.apply(ctx);
  assert.equal(fs.readFileSync(p, "utf8"), out, "re-run is byte-identical");
  byId.hermes.unset(ctx);
  const after = fs.readFileSync(p, "utf8");
  assert.ok(after.includes("provider: openrouter"));
  assert.ok(after.includes("default: anthropic/claude-opus-4.7"));
  assert.ok(after.includes("groq:"));
  assert.ok(!after.includes("custom:layerx1"));
  assert.ok(!after.includes("layerx1:"));
  assert.ok(!after.includes(">>> layerx1"));
});

test("hermes: empty-string sentinel model: is upgraded to a mapping", () => {
  const ctx = freshCtx();
  const p = path.join(ctx.home, ".hermes", "config.yaml");
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'model: ""\nterminal: true\n');
  byId.hermes.apply(ctx);
  const out = fs.readFileSync(p, "utf8");
  assert.ok(out.includes('provider: custom:layerx1'));
  assert.ok(out.includes("# layerx1:was model: \"\"") || out.includes('# layerx1:was model: ""'));
  byId.hermes.unset(ctx);
  const after = fs.readFileSync(p, "utf8");
  assert.ok(/model:\s*""/.test(after));
  assert.ok(after.includes("terminal: true"));
  assert.ok(!after.includes("custom:layerx1"));
});

test("hermes: --print writes nothing", () => {
  const ctx = freshCtx();
  ctx.print = true;
  const res = byId.hermes.apply(ctx);
  assert.ok(res.printed);
  assert.ok(res.printed.includes("custom:layerx1"));
  assert.ok(!fs.existsSync(path.join(ctx.home, ".hermes", "config.yaml")));
});
