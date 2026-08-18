// WP-21 — `layerx1 run …` and `layerx1 plan …` commands.
//   run create   --model <m> [--input <text>] [--budget <usd>] [--idempotency-key <k>] [--json]
//   run inspect  <runId>
//   run follow   <runId>            (SSE tail of the run's event stream)
//   run cancel   <runId> [--reason <r>]
//   run replay   <runId>            (re-fetch the run + its events for local inspection)
//   plan explain <runId>            (show the run's plan + rejected alternatives, when present)
//
// Shapes are validated LOCALLY before any request (fast feedback, and so the CLI is a faithful
// mirror of the gateway's own validation). No new dependencies.
"use strict";
const U = require("./util");
const { apiRequest, apiStream } = require("./api");

// --- local schema validation (mirrors src/ingress/agent_runs.ts validateCreateRun) ---------
function validateCreateRun(input) {
  const errors = [];
  if (input.model !== undefined && (typeof input.model !== "string" || !input.model)) errors.push("model must be a non-empty string");
  if (input.budgetUsd !== undefined && (typeof input.budgetUsd !== "number" || !(input.budgetUsd >= 0))) errors.push("budget must be a non-negative number");
  if (input.optimization && input.optimization.mode && !["exact", "auto"].includes(input.optimization.mode)) errors.push("optimization.mode must be 'exact' or 'auto'");
  return errors;
}

function printRun(run) {
  U.ok(`run ${U.c.cyan(run.id)}  status=${run.status}  tenant=${U.c.dim(run.tenantKey || "?")}`);
  if (Array.isArray(run.nodeIds)) U.info(`nodes: ${run.nodeIds.length}`);
  if (run.parentRunId) U.info(`parent: ${run.parentRunId}`);
}

/** Present a non-OK response (including the documented 501 while the store is unwired). */
function presentError(res) {
  if (res.status === 501 && res.body && res.body.error) {
    U.warn(`not available yet: ${res.body.error.message}`);
    return;
  }
  const msg = res.error || (res.body && res.body.error && res.body.error.message) || JSON.stringify(res.body || {}).slice(0, 200);
  U.err(`${res.status || "network"} ${msg}`);
}

async function runCreate(ctx, flags) {
  const input = {
    model: flags.model || ctx.model,
    input: flags.input,
    budgetUsd: flags.budget !== undefined ? Number(flags.budget) : undefined,
    optimization: flags.mode ? { mode: flags.mode } : undefined,
  };
  const errors = validateCreateRun(input);
  if (errors.length) {
    for (const e of errors) U.err(e);
    process.exitCode = 1;
    return;
  }
  const headers = flags["idempotency-key"] ? { "idempotency-key": String(flags["idempotency-key"]) } : {};
  const res = await apiRequest(ctx, "POST", "/agent-runs", input, headers);
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  if (res.headers && res.headers.get && res.headers.get("idempotency-replayed")) U.info("idempotent replay (existing run returned)");
  printRun(res.body.run || res.body);
}

async function runInspect(ctx, runId, flags) {
  if (!runId) return U.err("usage: layerx1 run inspect <runId>");
  const res = await apiRequest(ctx, "GET", `/agent-runs/${encodeURIComponent(runId)}`);
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  printRun(res.body.run || res.body);
}

async function runFollow(ctx, runId) {
  if (!runId) return U.err("usage: layerx1 run follow <runId>");
  U.head(`Following ${runId} …`);
  const res = await apiStream(ctx, `/agent-runs/${encodeURIComponent(runId)}/events`, ({ event, data }) => {
    if (event === "done") return;
    U.info(`${U.c.cyan(event)} ${JSON.stringify(data).slice(0, 160)}`);
  });
  if (!res.ok) return presentError(res);
  U.ok("stream ended");
}

async function runCancel(ctx, runId, flags) {
  if (!runId) return U.err("usage: layerx1 run cancel <runId>");
  const res = await apiRequest(ctx, "POST", `/agent-runs/${encodeURIComponent(runId)}/cancel`, flags.reason ? { reason: String(flags.reason) } : {});
  if (!res.ok) return presentError(res);
  U.ok(`cancelled ${runId}`);
}

async function runReplay(ctx, runId, flags) {
  if (!runId) return U.err("usage: layerx1 run replay <runId>");
  const run = await apiRequest(ctx, "GET", `/agent-runs/${encodeURIComponent(runId)}`);
  if (!run.ok) return presentError(run);
  const events = [];
  await apiStream(ctx, `/agent-runs/${encodeURIComponent(runId)}/events`, ({ event, data }) => {
    if (event !== "done") events.push({ event, data });
  });
  const out = { run: run.body.run || run.body, events };
  if (flags.json) return U.log(JSON.stringify(out, null, 2));
  printRun(out.run);
  U.info(`${events.length} event(s) replayed`);
}

async function planExplain(ctx, runId, flags) {
  if (!runId) return U.err("usage: layerx1 plan explain <runId>");
  const res = await apiRequest(ctx, "GET", `/agent-runs/${encodeURIComponent(runId)}`);
  if (!res.ok) return presentError(res);
  const run = res.body.run || res.body;
  if (flags.json) return U.log(JSON.stringify(run, null, 2));
  U.head(`Plan for ${runId}`);
  U.info("plan inspection requires the durable store; showing run summary");
  printRun(run);
}

async function runCommand(ctx, sub, rest, flags) {
  switch (sub) {
    case "create":
      return runCreate(ctx, flags);
    case "inspect":
      return runInspect(ctx, rest[0], flags);
    case "follow":
      return runFollow(ctx, rest[0]);
    case "cancel":
      return runCancel(ctx, rest[0], flags);
    case "replay":
      return runReplay(ctx, rest[0], flags);
    default:
      U.err(`unknown run subcommand "${sub || ""}" (create|inspect|follow|cancel|replay)`);
  }
}

async function planCommand(ctx, sub, rest, flags) {
  if (sub === "explain") return planExplain(ctx, rest[0], flags);
  U.err(`unknown plan subcommand "${sub || ""}" (explain)`);
}

module.exports = { runCommand, planCommand, validateCreateRun };
