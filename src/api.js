// WP-21 — Layer X1 gateway API client for the CLI (agent runs / states / artifacts).
// Zero dependencies: uses Node's global fetch (Node 18+). Every call returns { ok, status, body }
// and never throws on an HTTP error — the command layer decides how to present it.
"use strict";

function authHeaders(ctx, extra = {}) {
  const h = { "content-type": "application/json", ...extra };
  if (ctx.key) h.authorization = `Bearer ${ctx.key}`;
  return h;
}

/** One JSON request. Returns { ok, status, body, headers }. Network errors surface as
 *  { ok:false, status:0, error }. */
async function apiRequest(ctx, method, path, body, extraHeaders = {}) {
  const url = ctx.v1 ? `${ctx.v1}${path}` : path;
  try {
    const res = await fetch(url, {
      method,
      headers: authHeaders(ctx, extraHeaders),
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text; // non-JSON (e.g. SSE); hand back raw text
    }
    return { ok: res.ok, status: res.status, body: parsed, headers: res.headers };
  } catch (e) {
    return { ok: false, status: 0, error: e && e.message ? e.message : String(e) };
  }
}

/** Stream SSE frames from a GET endpoint, invoking onFrame({ event, data }) per frame.
 *  Falls back to a single body read where streaming isn't available. */
async function apiStream(ctx, path, onFrame) {
  const url = ctx.v1 ? `${ctx.v1}${path}` : path;
  const res = await fetch(url, { headers: authHeaders(ctx, { accept: "text/event-stream" }) });
  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    return { ok: res.ok, status: res.status, body: text };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let idx;
    while ((idx = buffer.indexOf("\n\n")) !== -1) {
      const frame = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const ev = /^event: (.+)$/m.exec(frame);
      const da = /^data: (.+)$/m.exec(frame);
      if (da) {
        let data;
        try {
          data = JSON.parse(da[1]);
        } catch {
          data = da[1];
        }
        onFrame({ event: ev ? ev[1] : "message", data });
      }
    }
  }
  return { ok: true, status: res.status };
}

module.exports = { apiRequest, apiStream };
