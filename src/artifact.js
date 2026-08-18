// WP-21 — `layerx1 artifact …` commands.
//   artifact upload  --file <path> | --text <s> [--schema <s>] [--summary <s>] [--exact] [--json]
//   artifact query   <artifactId> [--filter field:op:value ...] [--limit N] [--search s] [--json]
//   artifact inspect <artifactId>            (compact descriptor — never the raw bytes)
//   artifact delete  <artifactId>
//
// Backed by the gateway's WP-05 artifact store; works whenever LAYERX1_ARTIFACTS is enabled server-side.
// No new dependencies.
"use strict";
const fs = require("fs");
const U = require("./util");
const { apiRequest } = require("./api");

function presentError(res) {
  if (res.status === 501 && res.body && res.body.error) {
    U.warn(`not available: ${res.body.error.message}`);
    return;
  }
  const msg = res.error || (res.body && res.body.error && res.body.error.message) || JSON.stringify(res.body || {}).slice(0, 200);
  U.err(`${res.status || "network"} ${msg}`);
}

/** Parse repeatable --filter "field:op:value" into predicate objects. Coerces numeric/boolean. */
function parseFilters(flags) {
  const raw = flags.filter;
  if (!raw) return undefined;
  const list = Array.isArray(raw) ? raw : [raw];
  const out = [];
  for (const spec of list) {
    const [field, op, ...rest] = String(spec).split(":");
    if (!field || !op) continue;
    let value = rest.join(":");
    if (value === "true") value = true;
    else if (value === "false") value = false;
    else if (value !== "" && !Number.isNaN(Number(value))) value = Number(value);
    out.push({ field, op, value });
  }
  return out.length ? out : undefined;
}

async function artifactUpload(ctx, flags) {
  let bytes;
  if (flags.file) {
    try {
      bytes = fs.readFileSync(flags.file, "utf8");
    } catch (e) {
      return U.err(`cannot read ${flags.file}: ${e.message}`);
    }
  } else if (flags.text !== undefined) {
    bytes = String(flags.text);
  } else {
    return U.err("usage: layerx1 artifact upload --file <path> | --text <string>");
  }
  const body = {
    bytes,
    schema: flags.schema,
    summary: flags.summary,
    source: flags.source || "cli:upload",
    provenance: { method: flags.exact ? "exact" : "unknown", lossless: !!flags.exact },
  };
  const res = await apiRequest(ctx, "POST", "/artifacts", body);
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  const ref = res.body.reference || {};
  U.ok(`artifact ${U.c.cyan(ref.artifactId)}  v${ref.version}  ${ref.sizeBytes} bytes${res.body.deduped ? "  (deduped)" : ""}`);
  if (!res.body.persisted) U.warn("not persisted server-side (storage unavailable / fail-open)");
}

async function artifactQuery(ctx, artifactId, flags) {
  if (!artifactId) return U.err("usage: layerx1 artifact query <artifactId> [--filter f:op:v] [--limit N]");
  const q = {
    filter: parseFilters(flags),
    search: flags.search,
    limit: flags.limit !== undefined ? Number(flags.limit) : undefined,
  };
  const res = await apiRequest(ctx, "POST", `/artifacts/${encodeURIComponent(artifactId)}/query`, q);
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  const r = res.body.result || {};
  U.ok(`matched ${r.totalMatched} row(s)${r.truncated ? " (truncated)" : ""}`);
  if (Array.isArray(r.rows)) U.log(JSON.stringify(r.rows, null, 2));
  else if (r.text !== undefined) U.log(r.text);
}

async function artifactInspect(ctx, artifactId, flags) {
  if (!artifactId) return U.err("usage: layerx1 artifact inspect <artifactId>");
  const res = await apiRequest(ctx, "GET", `/artifacts/${encodeURIComponent(artifactId)}`);
  if (!res.ok) return presentError(res);
  if (flags.json) return U.log(JSON.stringify(res.body, null, 2));
  const d = res.body.descriptor || {};
  U.ok(`artifact ${U.c.cyan(d.artifactId)}  v${d.version}`);
  U.info(`schema=${d.schema || d.mimeType || "?"}  size=${d.sizeBytes}  ranges=${d.availableRanges}`);
  U.info(`summary_trust: ${d.summaryIsExact ? "exact" : "lossy"} (${d.summaryProvenance})`);
  if (d.stale) U.warn("artifact may be stale (past its freshness window)");
  if (d.summary) U.info(`summary: ${d.summary}`);
}

async function artifactDelete(ctx, artifactId) {
  if (!artifactId) return U.err("usage: layerx1 artifact delete <artifactId>");
  const res = await apiRequest(ctx, "DELETE", `/artifacts/${encodeURIComponent(artifactId)}`);
  if (!res.ok) return presentError(res);
  U.ok(`deleted ${artifactId}`);
}

async function artifactCommand(ctx, sub, rest, flags) {
  switch (sub) {
    case "upload":
      return artifactUpload(ctx, flags);
    case "query":
      return artifactQuery(ctx, rest[0], flags);
    case "inspect":
      return artifactInspect(ctx, rest[0], flags);
    case "delete":
      return artifactDelete(ctx, rest[0]);
    default:
      U.err(`unknown artifact subcommand "${sub || ""}" (upload|query|inspect|delete)`);
  }
}

module.exports = { artifactCommand, parseFilters };
