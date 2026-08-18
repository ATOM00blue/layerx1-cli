// One configurator per coding tool. Each returns a result describing what it did:
//   { wrote, backup, notes }  — a config file was written (backup path if it replaced one)
//   { printed, notes }        — manual step (GUI tool, or an existing config we won't clobber)
//   { error }                 — couldn't proceed safely
//
// ctx = { origin, v1, key, model, smallModel, print, home }
//   origin = gateway root WITHOUT /v1  (Claude Code's ANTHROPIC_BASE_URL — SDK adds /v1/messages)
//   v1     = origin + "/v1"            (OpenAI-style tools)
//   home   = directory the tool configs live under — os.homedir() in real use; tests point it
//            at a scratch dir so the suite never touches this machine's actual configs.
"use strict";
const U = require("./util");
const path = U.path;

// Codex reads its key from the environment, so setup must also get LAYERX1_API_KEY to
// persist across shells. The exact incantation is per-OS; setup OFFERS to run it (cli.js),
// these strings are the always-printed fallback guidance.
function keyPersistNotes(key) {
  if (process.platform === "win32") {
    return [
      `Persist your key for new shells (PowerShell):  ${U.c.bold(
        `[Environment]::SetEnvironmentVariable('LAYERX1_API_KEY','${key}','User')`,
      )}`,
      `Current shell only:  ${U.c.dim(`$env:LAYERX1_API_KEY = '${key}'`)}`,
    ];
  }
  return [
    `Persist your key: add  ${U.c.bold(`export LAYERX1_API_KEY="${key}"`)}  to your shell profile (setup offers to do this for you).`,
  ];
}

const MANAGED_KC = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_MODEL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_SMALL_FAST_MODEL",
];

const claudeCode = {
  id: "claude-code",
  label: "Claude Code",
  protocol: "Anthropic /v1/messages",
  apply(ctx) {
    const p = path.join(ctx.home, ".claude", "settings.json");
    let cfg = U.readJsonSafe(p);
    if (cfg === undefined) return { error: `${p} exists but is not valid JSON — fix/remove it first` };
    cfg = cfg || {};
    // Deep-merge into the existing settings: only OUR env keys are touched — the user's
    // permissions/hooks/other env entries pass through untouched.
    const env = (cfg.env = cfg.env || {});
    env.ANTHROPIC_BASE_URL = ctx.origin; // root, no /v1
    env.ANTHROPIC_AUTH_TOKEN = ctx.key; // Bearer (avoids the "custom API key?" prompt)
    env.ANTHROPIC_MODEL = ctx.model;
    env.ANTHROPIC_DEFAULT_OPUS_MODEL = ctx.model;
    env.ANTHROPIC_DEFAULT_SONNET_MODEL = ctx.model;
    env.ANTHROPIC_DEFAULT_HAIKU_MODEL = ctx.smallModel;
    env.ANTHROPIC_SMALL_FAST_MODEL = ctx.smallModel;
    const notes = [];
    if (env.CLAUDE_CODE_USE_BEDROCK === "1" || env.CLAUDE_CODE_USE_VERTEX === "1") {
      notes.push("Unset CLAUDE_CODE_USE_BEDROCK / CLAUDE_CODE_USE_VERTEX — they override the base URL.");
    }
    notes.push("If you previously logged in to Claude, run `/logout` once so the gateway key is used.");
    notes.push("Then just run `claude`.");
    if (ctx.print) return { printed: `# ${p}\n${JSON.stringify(cfg, null, 2)}`, notes };
    return { wrote: p, backup: U.writeFileSafe(p, JSON.stringify(cfg, null, 2) + "\n"), notes };
  },
  status(ctx) {
    const cfg = U.readJsonSafe(path.join(ctx.home, ".claude", "settings.json"));
    const base = cfg && cfg.env && cfg.env.ANTHROPIC_BASE_URL;
    return { configured: !!base, detail: base ? `ANTHROPIC_BASE_URL=${base}` : "not configured" };
  },
  unset(ctx) {
    const p = path.join(ctx.home, ".claude", "settings.json");
    const cfg = U.readJsonSafe(p);
    if (!cfg || !cfg.env) return { noop: true };
    for (const k of MANAGED_KC) delete cfg.env[k];
    return { wrote: p, backup: U.writeFileSafe(p, JSON.stringify(cfg, null, 2) + "\n") };
  },
};

/* --- minimal, reversible TOML surgery (Codex) --------------------------------
 * config.toml belongs to the USER and this package ships zero dependencies (no TOML
 * parser), so every edit is line- or brace-scoped and undoable:
 *   • managed blocks         — our own keys/tables, marker-delimited (util.js)
 *   • `# layerx1:was <line>` — a top-level key we had to take over; unset restores it
 *   • inline-table merge     — TOML forbids extending an inline `model_providers = { … }`
 *     with a dotted key, so `[model_providers.layerx1]` appended under one makes Codex
 *     refuse to start: "cannot extend value of type inline table with a dotted key".
 *     When the user declares it inline, our provider is merged INTO that table instead.
 */
const WAS_PREFIX = "# layerx1:was ";
const ADDED_PREFIX = "# layerx1:added ";
const reEsc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Index of the first [table] header — the end of the region where a bare `key = value` is
 *  top-level. Conflict checks and edits run in this region only: a `model =` inside
 *  someone's [profiles.x] table is a DIFFERENT key and must not be touched. */
function tomlTopLevelEnd(content) {
  const m = /^[ \t]*\[/m.exec(String(content));
  return m ? m.index : String(content).length;
}
function tomlTopLevel(content) {
  return String(content).slice(0, tomlTopLevelEnd(content));
}

/** Index of the closing quote of the TOML string starting at `i`; -1 if unterminated.
 *  Brace/comma scanning must skip strings, or a `}` inside a value corrupts the depth. */
function tomlStringEnd(s, i) {
  const q = s[i];
  const triple = q + q + q;
  if (s.startsWith(triple, i)) {
    const end = s.indexOf(triple, i + 3);
    return end === -1 ? -1 : end + 2;
  }
  for (let k = i + 1; k < s.length; k++) {
    if (q === '"' && s[k] === "\\") {
      k++; // basic strings escape; literal '' strings don't
      continue;
    }
    if (s[k] === q) return k;
    if (s[k] === "\n") return -1; // single-line strings never span lines
  }
  return -1;
}

/** Index just past the `}` matching the brace at `open`; -1 if they never balance. */
function matchingBrace(s, open) {
  let depth = 0;
  for (let k = open; k < s.length; k++) {
    const ch = s[k];
    if (ch === '"' || ch === "'") {
      const end = tomlStringEnd(s, k);
      if (end === -1) return -1;
      k = end;
    } else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      if (--depth === 0) return k + 1;
    }
  }
  return -1;
}

/** Locate a top-level `key = { … }` inline table → { start, end, inner }, or null. An
 *  unbalanced one yields { unterminated: true }: we refuse to write rather than guess. */
function findInlineTable(content, key) {
  const top = tomlTopLevel(content);
  const m = new RegExp(`^[ \\t]*${reEsc(key)}[ \\t]*=[ \\t]*\\{`, "m").exec(top);
  if (!m) return null;
  const open = top.indexOf("{", m.index);
  const end = matchingBrace(top, open);
  if (end === -1) return { unterminated: true };
  return { start: m.index, end, inner: top.slice(open + 1, end - 1) };
}

/** Split an inline table body into its top-level `k = v` entries (nested tables intact). */
function splitInlineEntries(inner) {
  const out = [];
  let depth = 0;
  let start = 0;
  for (let k = 0; k < inner.length; k++) {
    const ch = inner[k];
    if (ch === '"' || ch === "'") {
      const end = tomlStringEnd(inner, k);
      if (end === -1) break;
      k = end;
    } else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth--;
    else if (ch === "," && depth === 0) {
      out.push(inner.slice(start, k));
      start = k + 1;
    }
  }
  out.push(inner.slice(start));
  return out.map((e) => e.trim()).filter(Boolean);
}
function inlineEntryKey(entry) {
  const m = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.\-]+))\s*=/.exec(entry);
  return m ? m[1] || m[2] || m[3] : undefined;
}

/** Raw value text of a top-level `key = …`, or null when the key isn't set. */
function readTopLevelKey(content, key) {
  const m = new RegExp(`^[ \\t]*${reEsc(key)}[ \\t]*=[ \\t]*([^\\n]*)$`, "m").exec(tomlTopLevel(content));
  return m ? m[1].replace(/[ \t]+#.*$/, "").trim() : null;
}

/** Comment a top-level `key = …` line out so our head block can own the key. A duplicate
 *  top-level key is a hard TOML parse error, so co-existing is not an option. */
function takeOverTopLevelKey(content, key) {
  const endTop = tomlTopLevelEnd(content);
  const top = content.slice(0, endTop);
  const m = new RegExp(`^([ \\t]*)(${reEsc(key)}[ \\t]*=[^\\n]*)$`, "m").exec(top);
  if (!m) return content;
  return (
    top.slice(0, m.index) +
    m[1] + WAS_PREFIX + m[2] +
    top.slice(m.index + m[0].length) +
    content.slice(endTop)
  );
}
/** Undo of takeOverTopLevelKey (unset). */
function restoreTakenOverKeys(content) {
  return String(content).replace(new RegExp(`^([ \\t]*)${reEsc(WAS_PREFIX)}([^\\n]*)$`, "gm"), "$1$2");
}
/** Undo of the inline merge (unset): drop our entry, keep the user's other providers. */
function stripInlineProvider(content) {
  const inline = findInlineTable(content, "model_providers");
  if (!inline || inline.unterminated) return content;
  const kept = splitInlineEntries(inline.inner).filter((e) => inlineEntryKey(e) !== "layerx1");
  const rebuilt = kept.length ? `model_providers = { ${kept.join(", ")} }` : "model_providers = {}";
  return content.slice(0, inline.start) + rebuilt + content.slice(inline.end);
}

const CODEX_CONTEXT_WINDOW = 200000;
const CODEX_AUTO_COMPACT = 160000; // compact BEFORE the window, or Codex errors at the limit
const codexProviderEntry = (v1) =>
  `{ name = "Layer X1", base_url = "${v1}", env_key = "LAYERX1_API_KEY", wire_api = "responses" }`;

const codex = {
  id: "codex",
  label: "OpenAI Codex CLI",
  protocol: "OpenAI Responses /v1/responses",
  apply(ctx) {
    const p = path.join(ctx.home, ".codex", "config.toml");
    const existing = U.readFileSafe(p) || "";
    // Rebuild from the user's own content (all our blocks stripped, whatever version wrote
    // them) so re-runs are deterministic: head block → user content → provider table at EOF.
    let user = U.removeManagedBlock(existing);
    const notes = [...keyPersistNotes(ctx.key)];

    // Keys that MUST describe the gateway once model_provider is ours. Leaving the user's
    // own `model = "gpt-5.6-terra"` in place would point Codex at Layer X1 and then ask it
    // for a model we don't serve — a config that writes "successfully" and fails on the
    // first request. So we take those keys over; the originals stay as `# layerx1:was`
    // comments and `npx layerx1 unset` puts them back.
    const head = [];
    const takenOver = [];
    for (const [key, value] of [
      ["model", JSON.stringify(ctx.model)],
      ["model_provider", '"layerx1"'],
      ["model_context_window", String(CODEX_CONTEXT_WINDOW)],
      ["model_auto_compact_token_limit", String(CODEX_AUTO_COMPACT)],
    ]) {
      const current = readTopLevelKey(user, key);
      if (current === value) continue; // already exactly ours — leave the user's line alone
      if (current !== null) {
        user = takeOverTopLevelKey(user, key);
        takenOver.push(`${key} = ${current}`);
      }
      head.push(`${key} = ${value}`);
    }

    // Provider definition: a [model_providers.layerx1] table normally, merged into the
    // user's inline `model_providers = { … }` when they have one (see the header comment).
    const inline = findInlineTable(user, "model_providers");
    if (inline && inline.unterminated) {
      return { error: `${p} has an unterminated \`model_providers = { …\` — fix that line, then re-run` };
    }
    let next = user;
    if (inline) {
      const entries = splitInlineEntries(inline.inner).filter((e) => inlineEntryKey(e) !== "layerx1");
      entries.push(`layerx1 = ${codexProviderEntry(ctx.v1)}`);
      next =
        user.slice(0, inline.start) +
        `model_providers = { ${entries.join(", ")} }` +
        user.slice(inline.end);
      notes.push(
        "Your config declares `model_providers` as an inline table, so the layerx1 provider was merged into it — TOML can't extend an inline table with a [model_providers.layerx1] header.",
      );
    }
    if (head.length) next = U.upsertManagedBlock(next, head.join("\n"), { label: "head", position: "head" });
    if (!inline) {
      const table = [
        `[model_providers.layerx1]`,
        `name = "Layer X1"`,
        `base_url = "${ctx.v1}"`, // Codex base_url INCLUDES /v1
        `env_key = "LAYERX1_API_KEY"`,
        `wire_api = "responses"`, // the only value Codex accepts as of 2026
      ].join("\n");
      // The table goes at EOF: comments don't reset TOML table scope, so anywhere else it
      // would capture whatever top-level keys follow it into [model_providers.layerx1].
      next = U.upsertManagedBlock(next, table, { label: "provider", position: "end" });
    }
    if (takenOver.length) {
      notes.push(
        `Took over ${takenOver.join(", ")} — kept as \`${WAS_PREFIX.trim()} …\` comments and restored by \`npx layerx1 unset\`.`,
      );
    }
    const profile = readTopLevelKey(next, "profile");
    if (profile) {
      notes.push(
        `Your config selects profile = ${profile} — a profile's own model/model_provider win over the top-level ones, so add model_provider = "layerx1" under that [profiles.…] table too.`,
      );
    }
    notes.push("Codex requires the Responses API — Layer X1 serves /v1/responses.");
    notes.push("Then run `codex`.");
    if (ctx.print) return { printed: `# ${p}\n${next}`, notes };
    return { wrote: p, backup: U.writeFileSafe(p, next), notes };
  },
  status(ctx) {
    const content = U.readFileSafe(path.join(ctx.home, ".codex", "config.toml")) || "";
    if (content.includes("[model_providers.layerx1]")) {
      return { configured: true, detail: "model_providers.layerx1 present" };
    }
    const inline = findInlineTable(content, "model_providers");
    const merged =
      !!inline && !inline.unterminated && splitInlineEntries(inline.inner).some((e) => inlineEntryKey(e) === "layerx1");
    return { configured: merged, detail: merged ? "model_providers.layerx1 present (inline)" : "not configured" };
  },
  unset(ctx) {
    const p = path.join(ctx.home, ".codex", "config.toml");
    const content = U.readFileSafe(p);
    if (!content) return { noop: true };
    // Reverse of apply: drop our blocks, drop the inline entry, restore taken-over keys.
    const next = restoreTakenOverKeys(stripInlineProvider(U.removeManagedBlock(content)));
    return {
      wrote: p,
      backup: U.writeFileSafe(p, next),
      notes: ['If you set model_provider="layerx1" manually, revert it.'],
    };
  },
};

const aider = {
  id: "aider",
  label: "Aider",
  protocol: "OpenAI /v1/chat/completions (via LiteLLM)",
  apply(ctx) {
    const p = path.join(ctx.home, ".aider.conf.yml");
    const existing = U.readFileSafe(p) || "";
    const userContent = U.removeManagedBlock(existing);
    const conflict = /^\s*(model|openai-api-base|openai-api-key)\s*:/m.test(userContent);
    const body = [
      `model: openai/${ctx.model}`, // openai/ prefix → LiteLLM OpenAI-compatible route
      `openai-api-base: ${ctx.v1}`,
      `openai-api-key: ${ctx.key}`,
    ].join("\n");
    const notes = ["Run `aider` in your repo (add --no-show-model-warnings to silence unknown-model notices)."];
    if (conflict && !U.hasManagedBlock(existing)) {
      return {
        printed: `# merge into ${p}:\n${body}`,
        notes: ["Your ~/.aider.conf.yml already sets model/openai-api-base — merge the above manually to avoid duplicate keys.", ...notes],
      };
    }
    const next = U.upsertManagedBlock(existing, body);
    if (ctx.print) return { printed: `# ${p}\n${next}`, notes };
    return { wrote: p, backup: U.writeFileSafe(p, next), notes };
  },
  status(ctx) {
    const content = U.readFileSafe(path.join(ctx.home, ".aider.conf.yml")) || "";
    const has = U.hasManagedBlock(content);
    return { configured: has, detail: has ? "managed block present" : "not configured" };
  },
  unset(ctx) {
    const p = path.join(ctx.home, ".aider.conf.yml");
    const content = U.readFileSafe(p);
    if (!content) return { noop: true };
    return { wrote: p, backup: U.writeFileSafe(p, U.removeManagedBlock(content)) };
  },
};

const continueDev = {
  id: "continue",
  label: "Continue (VS Code / JetBrains)",
  protocol: "OpenAI /v1/chat/completions",
  apply(ctx) {
    const p = path.join(ctx.home, ".continue", "config.yaml");
    const existing = U.readFileSafe(p);
    const entry = [
      `  - name: Layer X1 (${ctx.model})`,
      `    provider: openai`,
      `    model: ${ctx.model}`,
      `    apiBase: ${ctx.v1}`,
      `    apiKey: ${ctx.key}`,
      `    roles: [chat, edit, apply]`,
    ].join("\n");
    const fresh = `name: Layer X1\nversion: 0.0.1\nschema: v1\nmodels:\n${entry}\n`;
    const notes = ["Reload VS Code (or the Continue extension) to pick up the model."];
    if (existing == null) {
      if (ctx.print) return { printed: `# ${p}\n${fresh}`, notes };
      return { wrote: p, backup: U.writeFileSafe(p, fresh), notes };
    }
    // A config already exists — merging into a YAML list without a parser risks corruption,
    // so print the entry for the user to add under their existing `models:` list.
    return {
      printed: `# add under the existing 'models:' list in ${p}:\n${entry}`,
      notes: ["You already have a Continue config — add the entry above under its `models:` list.", ...notes],
    };
  },
  status(ctx) {
    const content = U.readFileSafe(path.join(ctx.home, ".continue", "config.yaml")) || "";
    const has = content.includes("Layer X1");
    return { configured: has, detail: has ? "Layer X1 model present" : "not configured" };
  },
  unset() {
    return { noop: true, notes: ["Remove the 'Layer X1' entry from ~/.continue/config.yaml manually."] };
  },
};

const cline = {
  id: "cline",
  label: "Cline (VS Code)",
  protocol: "OpenAI /v1/chat/completions",
  apply(ctx) {
    const printed = [
      `Cline is configured in its UI. Open the Cline panel → gear (Settings) →`,
      `API Provider: "OpenAI Compatible", then set:`,
      ``,
      `    Base URL:  ${ctx.v1}`,
      `    API Key:   ${ctx.key}`,
      `    Model ID:  ${ctx.model}`,
    ].join("\n");
    return { printed, notes: ["Cline is GUI-configured — paste the values above into its settings panel."] };
  },
  status() {
    return { configured: null, detail: "GUI-configured (cannot be auto-detected)" };
  },
  unset() {
    return { noop: true, notes: ['Remove the "OpenAI Compatible" provider in Cline’s settings panel.'] };
  },
};

// Cursor stores model settings inside the app (encrypted database, no config file we could
// safely write) — so this target is print-only: exact clicks + the values to paste.
const cursor = {
  id: "cursor",
  label: "Cursor",
  protocol: "OpenAI /v1/chat/completions",
  apply(ctx) {
    const printed = [
      `Cursor is configured in its UI (its settings store is encrypted — no file to write):`,
      ``,
      `  1. Cursor Settings (Ctrl/Cmd+Shift+J) → Models`,
      `  2. In the OpenAI API Key section, paste your key:  ${ctx.key}`,
      `  3. Enable "Override OpenAI Base URL" and set it to:  ${ctx.v1}`,
      `  4. Click "+ Add model" and add:  ${ctx.model}`,
      `     (add any other lx1-* ids you want — see \`npx layerx1 models\`)`,
      `  5. Click "Verify", then pick ${ctx.model} in the model list.`,
    ].join("\n");
    return { printed, notes: ["Cursor is GUI-configured — follow the steps above inside Cursor."] };
  },
  status() {
    return { configured: null, detail: "GUI-configured (cannot be auto-detected)" };
  },
  unset() {
    return { noop: true, notes: ['In Cursor Settings → Models, disable "Override OpenAI Base URL" and remove the key.'] };
  },
};

// Windsurf likewise keeps provider settings in the app — print-only.
const windsurf = {
  id: "windsurf",
  label: "Windsurf",
  protocol: "OpenAI /v1/chat/completions",
  apply(ctx) {
    const printed = [
      `Windsurf is configured in its UI:`,
      ``,
      `  1. Windsurf Settings → Advanced Settings (or the settings panel in Cascade)`,
      `  2. Add an "OpenAI-compatible" provider / enable the OpenAI base-URL override:`,
      ``,
      `       Base URL:  ${ctx.v1}`,
      `       API Key:   ${ctx.key}`,
      `       Model ID:  ${ctx.model}`,
      ``,
      `  (Menu names vary by Windsurf version — look for "custom provider" or "base URL".)`,
    ].join("\n");
    return { printed, notes: ["Windsurf is GUI-configured — paste the values above into its settings."] };
  },
  status() {
    return { configured: null, detail: "GUI-configured (cannot be auto-detected)" };
  },
  unset() {
    return { noop: true, notes: ["Remove the custom provider entry in Windsurf's settings."] };
  },
};

/* --- minimal YAML surgery (Hermes) ------------------------------------------
 * ~/.hermes/config.yaml belongs to the user and this package ships no YAML
 * parser, so edits are indent-scoped at the top level. The CURRENT Hermes
 * shape for a gateway is a named entry under `providers:` selected with
 * `model.provider: custom:<id>` — NOT bare `provider: custom` with an inline
 * api_key. Bare custom still falls through to OpenRouter on some agent-run
 * paths (Nous #12146), and secrets belong in ~/.hermes/.env (`key_env`), not
 * in the YAML.
 */
function yamlTopLevelSpan(content, key) {
  const src = String(content);
  const m = new RegExp(`^${reEsc(key)}:[ \\t]*[^\\n]*`, "m").exec(src);
  if (!m) return null;
  const start = m.index;
  let i = start + m[0].length;
  if (src[i] === "\n") i++;
  while (i < src.length) {
    const nl = src.indexOf("\n", i);
    const end = nl === -1 ? src.length : nl;
    const line = src.slice(i, end);
    // next top-level key: non-empty, not indented, not a comment
    if (line.length && !/^[ \t]/.test(line) && !/^[ \t]*#/.test(line)) break;
    if (nl === -1) {
      i = src.length;
      break;
    }
    i = nl + 1;
  }
  return { start, end: i, text: src.slice(start, i) };
}

function yamlChildSpan(parentText, child, childIndent) {
  const pad = "  ".repeat(childIndent);
  const m = new RegExp(`^${reEsc(pad)}(?:${reEsc(child)}|"${reEsc(child)}")[ \\t]*:`, "m").exec(parentText);
  if (!m) return null;
  const start = m.index;
  const nl0 = parentText.indexOf("\n", start + m[0].length);
  let i = nl0 === -1 ? parentText.length : nl0 + 1;
  const childPad = "  ".repeat(childIndent + 1);
  while (i < parentText.length) {
    const nl = parentText.indexOf("\n", i);
    const end = nl === -1 ? parentText.length : nl;
    const line = parentText.slice(i, end);
    const blankOrComment = !line.trim() || /^[ \t]*#/.test(line);
    if (!blankOrComment && !line.startsWith(childPad)) break;
    if (nl === -1) {
      i = parentText.length;
      break;
    }
    i = nl + 1;
  }
  return { start, end: i };
}

function yamlQuote(v) {
  const s = String(v);
  if (/^[A-Za-z0-9_./:+-]+$/.test(s) && !/^(true|false|null|yes|no|on|off)$/i.test(s)) return s;
  return JSON.stringify(s);
}

function yamlMappingLines(fields, indent) {
  const pad = "  ".repeat(indent);
  const lines = [];
  for (const [k, v] of Object.entries(fields)) {
    if (v && typeof v === "object" && !Array.isArray(v)) {
      lines.push(`${pad}${k}:`);
      lines.push(...yamlMappingLines(v, indent + 1));
    } else {
      lines.push(`${pad}${k}: ${yamlQuote(v)}`);
    }
  }
  return lines;
}

function yamlFirstLineValue(block) {
  const first = String(block).split("\n")[0] || "";
  const m = /^[^:]+:[ \t]*(.*)$/.exec(first);
  if (!m) return "";
  return m[1].replace(/[ \t]+#.*$/, "").trim();
}

/** Set `key: value` at `indent` inside a mapping block. A different existing
 *  value is commented as `# layerx1:was` so unset can put it back. */
function yamlSetScalarInMapping(block, key, value, indent) {
  const pad = "  ".repeat(indent);
  const re = new RegExp(`^${reEsc(pad)}${reEsc(key)}:[ \\t]*([^\\n]*)$`, "m");
  const wanted = yamlQuote(value);
  const line = `${pad}${key}: ${wanted}`;
  const m = re.exec(block);
  if (!m) {
    const insert = `${pad}${ADDED_PREFIX}${key}\n${line}\n`;
    const nl = block.indexOf("\n");
    if (nl === -1) return `${block}\n${insert}`;
    return block.slice(0, nl + 1) + insert + block.slice(nl + 1);
  }
  const current = m[1].replace(/[ \t]+#.*$/, "").trim();
  if (current === wanted || current === String(value) || current === JSON.stringify(value)) return block;
  const replacement = current ? `${pad}${WAS_PREFIX}${key}: ${m[1]}\n${line}` : line;
  return block.slice(0, m.index) + replacement + block.slice(m.index + m[0].length);
}

function upsertYamlTopLevelMapping(content, key, fields) {
  const src = String(content || "");
  const body = `${key}:\n` + yamlMappingLines(fields, 1).join("\n") + "\n";
  const span = yamlTopLevelSpan(src, key);
  if (!span) return src.replace(/\n*$/, "") + (src.trim() ? "\n\n" : "") + body;
  return src.slice(0, span.start) + body + src.slice(span.end);
}

function upsertYamlChild(content, parentKey, childKey, fields) {
  const src = String(content || "");
  const child = yamlMappingLines({ [childKey]: fields }, 1).join("\n") + "\n";
  const span = yamlTopLevelSpan(src, parentKey);
  if (!span) {
    return src.replace(/\n*$/, "") + (src.trim() ? "\n\n" : "") + `${parentKey}:\n${child}`;
  }
  if (/^[^:\n]+:[ \t]*\{/.test(span.text.split("\n")[0] || "")) {
    return { error: true, message: "inline" };
  }
  const inner = yamlChildSpan(span.text, childKey, 1);
  const nextParent = inner
    ? span.text.slice(0, inner.start) + child + span.text.slice(inner.end)
    : span.text.replace(/\n*$/, "\n") + child;
  return src.slice(0, span.start) + nextParent + src.slice(span.end);
}

function stripYamlChild(content, parentKey, childKey) {
  const span = yamlTopLevelSpan(content, parentKey);
  if (!span) return content;
  const inner = yamlChildSpan(span.text, childKey, 1);
  if (!inner) return content;
  const nextParent = span.text.slice(0, inner.start) + span.text.slice(inner.end);
  // drop an empty `providers:\n` we left behind
  if (/^[A-Za-z0-9_]+:[ \t]*\n?\s*$/.test(nextParent)) {
    return String(content).slice(0, span.start) + String(content).slice(span.end);
  }
  return String(content).slice(0, span.start) + nextParent + String(content).slice(span.end);
}

function hermesModelFields(ctx) {
  return { provider: "custom:layerx1", default: ctx.model };
}
function hermesProviderFields(ctx) {
  return {
    name: "Layer X1",
    api: ctx.v1,
    key_env: "LAYERX1_API_KEY",
    transport: "chat_completions",
    default_model: ctx.model,
  };
}

const hermes = {
  id: "hermes",
  label: "Hermes Agent",
  protocol: "OpenAI /v1/chat/completions",
  apply(ctx) {
    const cfgPath = path.join(ctx.home, ".hermes", "config.yaml");
    const envPath = path.join(ctx.home, ".hermes", ".env");
    const existing = U.readFileSafe(cfgPath) || "";
    const notes = [
      "Key lives in ~/.hermes/.env (LAYERX1_API_KEY) — Hermes reads secrets there, not from config.yaml.",
      "Then run `hermes`. Switch models later with `hermes model` or /model inside a session.",
    ];

    let user = stripYamlChild(U.removeManagedBlock(existing), "providers", "layerx1");
    // Rebuild the model mapping: a leftover model.base_url would override the named
    // provider on some Hermes versions, so a scalar/empty sentinel is replaced whole;
    // an existing mapping keeps unrelated keys and we take over provider/default/base_url.
    const modelSpan = yamlTopLevelSpan(user, "model");
    if (!modelSpan || yamlFirstLineValue(modelSpan.text)) {
      if (modelSpan && yamlFirstLineValue(modelSpan.text)) {
        const was = modelSpan.text.split("\n")[0];
        user =
          user.slice(0, modelSpan.start) +
          `${WAS_PREFIX}${was}\n` +
          user.slice(modelSpan.end);
      }
      user = upsertYamlTopLevelMapping(user, "model", hermesModelFields(ctx));
    } else {
      let block = modelSpan.text;
      block = yamlSetScalarInMapping(block, "provider", "custom:layerx1", 1);
      block = yamlSetScalarInMapping(block, "default", ctx.model, 1);
      // named provider owns the URL — a leftover base_url is the old (wrong) integration
      const baseRe = /^[ \t]*base_url:[ \t]*([^\n]*)$/m;
      const baseM = baseRe.exec(block);
      if (baseM) {
        const cur = baseM[1].replace(/[ \t]+#.*$/, "").trim();
        if (cur && cur !== '""' && cur !== "''" && cur !== "~") {
          block =
            block.slice(0, baseM.index) +
            `${"  "}${WAS_PREFIX}base_url: ${baseM[1]}\n` +
            block.slice(baseM.index + baseM[0].length);
        }
      }
      user = user.slice(0, modelSpan.start) + block + user.slice(modelSpan.end);
    }

    const providers = upsertYamlChild(user, "providers", "layerx1", hermesProviderFields(ctx));
    if (providers && providers.error) {
      return { error: `${cfgPath} declares \`providers\` as an inline mapping — expand it to a block, then re-run` };
    }
    user = providers;

    const envExisting = U.readFileSafe(envPath) || "";
    const envNext = U.upsertManagedBlock(envExisting, `LAYERX1_API_KEY=${ctx.key}`, { label: "env", position: "end" });

    if (ctx.print) {
      return { printed: `# ${cfgPath}\n${user}\n# ${envPath}\n${envNext}`, notes };
    }
    const cfgBak = U.writeFileSafe(cfgPath, user.endsWith("\n") ? user : user + "\n");
    const envBak = U.writeFileSafe(envPath, envNext.endsWith("\n") ? envNext : envNext + "\n");
    return { wrote: cfgPath, backup: cfgBak || envBak, notes };
  },
  status(ctx) {
    const content = U.readFileSafe(path.join(ctx.home, ".hermes", "config.yaml")) || "";
    const has = /provider:\s*custom:layerx1/.test(content) || /(?:^|\n)[ \t]+layerx1:/.test(content);
    return { configured: has, detail: has ? "providers.layerx1 present" : "not configured" };
  },
  unset(ctx) {
    const cfgPath = path.join(ctx.home, ".hermes", "config.yaml");
    const envPath = path.join(ctx.home, ".hermes", ".env");
    const notes = [];
    const cfg = U.readFileSafe(cfgPath);
    let wrote;
    if (cfg) {
      let next = stripYamlChild(U.removeManagedBlock(cfg), "providers", "layerx1");
      const wasScalar = new RegExp(`^${reEsc(WAS_PREFIX)}model:`, "m").test(next);
      const span = yamlTopLevelSpan(next, "model");
      if (span && /provider:\s*custom:layerx1/.test(span.text)) {
        if (wasScalar) {
          next = next.slice(0, span.start) + next.slice(span.end);
        } else {
          let block = span.text;
          block = block.replace(
            new RegExp(`^[ \\t]*${reEsc(ADDED_PREFIX)}(\\S+)\\n[ \\t]+\\1:[ \\t]*[^\\n]*\\n?`, "gm"),
            "",
          );
          block = block.replace(/^[ \t]+provider:[ \t]*custom:layerx1[ \t]*\n?/m, "");
          block = block.replace(
            new RegExp(`^([ \\t]*)${reEsc(WAS_PREFIX)}(default:[^\\n]*)\\n[ \\t]+default:[ \\t]*[^\\n]*\\n?`, "m"),
            `$1${WAS_PREFIX}$2\n`,
          );
          next = next.slice(0, span.start) + block + next.slice(span.end);
        }
      }
      next = restoreTakenOverKeys(next);
      wrote = { wrote: cfgPath, backup: U.writeFileSafe(cfgPath, next) };
    }
    const env = U.readFileSafe(envPath);
    if (env && U.hasManagedBlock(env, "env")) {
      U.writeFileSafe(envPath, U.removeManagedBlock(env));
      notes.push("removed LAYERX1_API_KEY from ~/.hermes/.env");
    }
    if (!wrote && !notes.length) return { noop: true };
    return { ...(wrote || { noop: true }), notes };
  },
};

// Cursor Agent CLI (`agent` / `cursor agent`) authenticates to Cursor Cloud only —
// there is no OpenAI-compatible base URL / BYOK hook (Cursor staff, 2026). The IDE
// override is a different product; this target says so and points at a terminal
// agent we CAN write a file for.
const cursorCli = {
  id: "cursor-cli",
  label: "Cursor CLI (agent)",
  protocol: "Cursor Cloud (no custom endpoint)",
  apply(ctx) {
    const printed = [
      `Cursor CLI (\`agent\` / \`cursor agent\`) has no custom-provider / BYOK setting.`,
      `It only talks to Cursor Cloud under your Cursor account — there is no file to write.`,
      ``,
      `Use Cursor the IDE for an OpenAI-compatible override:`,
      ``,
      `  1. Cursor Settings (Ctrl/Cmd+Shift+J) → Models`,
      `  2. Paste your key as the OpenAI API Key:  ${ctx.key}`,
      `  3. Enable "Override OpenAI Base URL" →  ${ctx.v1}`,
      `  4. Add model id  ${ctx.model}  and Verify.`,
      ``,
      `For a terminal agent that Layer X1 CAN auto-configure, run:`,
      `  npx layerx1 setup --tool hermes,codex,claude-code --key <your key> --model ${ctx.model}`,
    ].join("\n");
    return {
      printed,
      notes: [
        "Cursor CLI cannot point at Layer X1 today. The steps above configure Cursor IDE, or switch to Hermes / Codex / Claude Code.",
      ],
    };
  },
  status() {
    return { configured: null, detail: "Cursor Cloud only (cannot auto-detect)" };
  },
  unset() {
    return { noop: true, notes: ["Nothing was written for Cursor CLI."] };
  },
};

// Antigravity CLI (`agy`) only accepts modelProvider=gemini plus an optional
// GOOGLE_GEMINI_BASE_URL that must speak Gemini generateContent — not OpenAI.
const antigravity = {
  id: "antigravity",
  label: "Antigravity CLI (agy)",
  protocol: "Gemini generateContent (not OpenAI-compatible)",
  apply(ctx) {
    const printed = [
      `Antigravity CLI (\`agy\`) does not accept an OpenAI-compatible gateway.`,
      `Its only custom-endpoint path is Gemini:`,
      ``,
      `    ~/.gemini/antigravity-cli/settings.json  →  { "modelProvider": "gemini" }`,
      `    export GEMINI_API_KEY=...`,
      `    export GOOGLE_GEMINI_BASE_URL=https://generativelanguage.googleapis.com`,
      ``,
      `Layer X1 serves Anthropic /v1/messages and OpenAI /v1/chat/completions + /v1/responses,`,
      `not Gemini generateContent — writing those keys would break \`agy\`, so this installer`,
      `does not touch ~/.gemini.`,
      ``,
      `For a terminal agent on Layer X1, run:`,
      `  npx layerx1 setup --tool hermes,codex,claude-code --key ${ctx.key} --model ${ctx.model}`,
    ].join("\n");
    return {
      printed,
      notes: [
        "agy cannot be pointed at Layer X1 (Gemini-only custom endpoint). Use Hermes, Codex, or Claude Code.",
      ],
    };
  },
  status() {
    return { configured: null, detail: "Gemini-only (cannot auto-configure)" };
  },
  unset() {
    return { noop: true, notes: ["Nothing was written for Antigravity CLI."] };
  },
};

// Kiro CLI (`kiro-cli`) has no custom OpenAI-compatible provider. Official
// settings are chat.defaultModel against Kiro's own catalog (~/.kiro/settings/cli.json).
const kiro = {
  id: "kiro",
  label: "Kiro CLI",
  protocol: "Kiro / Amazon Q (no custom endpoint)",
  apply(ctx) {
    const printed = [
      `Kiro CLI (\`kiro-cli\`) has no custom OpenAI-compatible provider.`,
      `\`kiro-cli settings chat.defaultModel\` only selects a model from Kiro's own catalog`,
      `(stored in ~/.kiro/settings/cli.json) — writing an lx1-* id there would 404.`,
      ``,
      `This installer does not touch ~/.kiro.`,
      ``,
      `For a terminal agent on Layer X1, run:`,
      `  npx layerx1 setup --tool hermes,codex,claude-code --key ${ctx.key} --model ${ctx.model}`,
    ].join("\n");
    return {
      printed,
      notes: [
        "Kiro CLI cannot be pointed at Layer X1 today. Use Hermes, Codex, or Claude Code.",
      ],
    };
  },
  status() {
    return { configured: null, detail: "Kiro catalog only (cannot auto-configure)" };
  },
  unset() {
    return { noop: true, notes: ["Nothing was written for Kiro CLI."] };
  },
};

const TARGETS = [
  claudeCode,
  codex,
  aider,
  continueDev,
  cline,
  cursor,
  cursorCli,
  windsurf,
  hermes,
  antigravity,
  kiro,
];
const byId = Object.fromEntries(TARGETS.map((t) => [t.id, t]));
const ALIASES = {
  agy: "antigravity",
  "cursor-agent": "cursor-cli",
  "kiro-cli": "kiro",
  "hermes-agent": "hermes",
};

module.exports = { TARGETS, byId, ALIASES };
