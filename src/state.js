// WP-21 — `layerx1 state …` commands (durable AgentRun state deltas).
//   state create  [--value <json>] [--file <path>] [--json]
//   state append  <stateId> --delta <json> | --file <path> [--json]
//   state get     <stateId> [--json]
//
// Mirrors the run/artifact command group: local validation before any request, and a clean
// presentation of the documented 501 while the durable AgentRun store is not yet wired server-side
// (see apps/gateway/src/ingress/agent_runs.ts). No new dependencies.
"use strict";
const fs = require("fs");
const U = require("./util");
const { apiRequest } = require("./api");

/** Present a non-OK response (including the documented 501 while the store is unwired). */
function presentError(res) {
  if (res.status === 501 && res.body && res.body.error) {
    U.warn(`not available yet: ${res.body.error.message}`);
    return;
  }
  const msg = res.error || (res.body && res.body.error && res.body.error.message) || JSON.stringify(res.body || {}).slice(0, 200);
  U.err(`${res.status || "network"} ${msg}`);
}

/** Resolve a JSON value from either a --file <path> or an inline flag (--value / --delta).
 *  Returns { value } or { error }. Inline strings that don't parse as JSON are taken literally. */
function resolveJsonInput(flags, inlineKey) {
  if (flags.file) {
    let raw;
    try {
      raw = fs.readFileSync(flags.file, "utf8");
    } catch (e) {
      return { error: `cannot read ${flags.file}: ${e.message}` };
    }
    try {
      return { value: JSON.parse(raw) };
    } catch {
      return { value: raw }; // a plain-text file is a valid (string) state value
    }
  }
  if (flags[inlineKey] !== undefined) {
    const s = flags[inlineKey];
    if (typeof s !== "string") return { value: s };
    try {
      return { value: JSON.parse(s) };
    } catch {
      return { value: s }; // treat unparseable inline input as a literal string
    }
  }
  return { missing: true };
}

function printState(state) {
  U.ok(`state ${U.c.cyan(state.stateId)}  seq=${state.seq}  tenant=${U.c.dim(state.tenantKey || "?")}`);
}

async function stateCreate(ctx, flags) {
  const input = resolveJsonInput(flags, "value");
  if (input.error) return U.err(input.error);
  // `value` is optional on create (an empty initial state is valid).
  const body = { value: input.missing ? undefined : input.value };
  const res = await apiRequest(ctx, "POST", "/states", body);
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  printState(res.body.state || res.body);
}

async function stateAppend(ctx, stateId, flags) {
  if (!stateId) return U.err("usage: layerx1 state append <stateId> --delta <json> | --file <path>");
  const input = resolveJsonInput(flags, "delta");
  if (input.error) return U.err(input.error);
  if (input.missing) return U.err("state append requires a --delta <json> or --file <path>");
  const res = await apiRequest(ctx, "POST", `/states/${encodeURIComponent(stateId)}:append`, { delta: input.value });
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  printState(res.body.state || res.body);
}

async function stateGet(ctx, stateId, flags) {
  if (!stateId) return U.err("usage: layerx1 state get <stateId>");
  const res = await apiRequest(ctx, "GET", `/states/${encodeURIComponent(stateId)}`);
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  const state = res.body.state || res.body;
  printState(state);
  if (state.value !== undefined) U.log(JSON.stringify(state.value, null, 2));
}

async function stateCommand(ctx, sub, rest, flags) {
  switch (sub) {
    case "create":
      return stateCreate(ctx, flags);
    case "append":
      return stateAppend(ctx, rest[0], flags);
    case "get":
      return stateGet(ctx, rest[0], flags);
    default:
      U.err(`unknown state subcommand "${sub || ""}" (create|append|get)`);
  }
}

module.exports = { stateCommand, resolveJsonInput };
