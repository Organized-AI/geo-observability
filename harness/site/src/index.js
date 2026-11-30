// Edge host for the harness site.
//
//   /            static: harness knowledge page
//   /tokens      static: Token District dashboard
//   /api/summary snapshot pushed from an operator machine (KV)
//   /api/stream  the same snapshot as one server-sent event
//   /api/push    operator-only write (bearer token)
//
// The edge never holds Cloudflare analytics or Grafana credentials. A local
// `node harness/cli.mjs dashboard --push` collects with the operator's own
// credentials and posts aggregates here.
const MAX_BODY_BYTES = 512 * 1024;
const LATEST_KEY = "snapshot:latest";
const STREAM_RETRY_MS = 30_000;

function json(value, status = 200, headers = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...headers,
    },
  });
}

function keyFor(days, gateway) {
  return `snapshot:${days}:${gateway}`;
}

function constantTimeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function withMeta(snapshot, key) {
  const pushedAt = snapshot?.generatedAt ?? null;
  const ageSeconds = pushedAt ? Math.max(0, Math.round((Date.now() - Date.parse(pushedAt)) / 1000)) : null;
  return {
    ...snapshot,
    served: {
      source: "edge-snapshot",
      key,
      pushedAt,
      ageSeconds,
      stale: ageSeconds !== null && ageSeconds > 3600,
    },
  };
}

async function readSnapshot(env, url) {
  const days = Math.max(1, Math.min(90, Number(url.searchParams.get("days")) || 7));
  const gateway = url.searchParams.get("gateway") || "all";
  const candidates = [keyFor(days, gateway), `snapshot:latest:${gateway}`, LATEST_KEY];
  for (const key of candidates) {
    const snapshot = await env.HARNESS_STATE.get(key, { type: "json" });
    if (snapshot) return { snapshot, key };
  }
  return null;
}

async function handleSummary(env, url) {
  const found = await readSnapshot(env, url);
  if (!found) {
    return json(
      {
        ok: false,
        error: "No snapshot yet. From an operator machine run: node harness/cli.mjs dashboard --push",
      },
      503,
    );
  }
  return json(withMeta(found.snapshot, found.key));
}

async function handleStream(env, url) {
  const found = await readSnapshot(env, url);
  const body = found
    ? `retry: ${STREAM_RETRY_MS}\n\ndata: ${JSON.stringify(withMeta(found.snapshot, found.key))}\n\n`
    : `retry: ${STREAM_RETRY_MS}\n\n`;
  return new Response(body, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Accel-Buffering": "no",
    },
  });
}

async function handlePush(request, env) {
  if (!env.PUSH_TOKEN) {
    return json({ ok: false, error: "PUSH_TOKEN is not set on this Worker." }, 503);
  }
  const header = request.headers.get("Authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!constantTimeEqual(token, env.PUSH_TOKEN)) {
    return json({ ok: false, error: "Unauthorized" }, 401);
  }

  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) {
    return json({ ok: false, error: "Snapshot too large" }, 413);
  }

  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    return json({ ok: false, error: "Body must be JSON" }, 400);
  }

  const snapshot = payload?.summary ?? payload;
  if (!snapshot || typeof snapshot !== "object" || !snapshot.aiGateway) {
    return json({ ok: false, error: "A summary payload is required" }, 400);
  }

  const days = Math.max(1, Math.min(90, Number(payload?.days ?? snapshot?.range?.days) || 7));
  const gateway = String(payload?.gateway ?? snapshot?.gateway ?? "all");
  const stamped = { ...snapshot, generatedAt: snapshot.generatedAt ?? new Date().toISOString() };

  // The exact combination always; the newest 7-day push for that gateway and
  // the newest 7-day/all push as fallbacks for ranges not published yet.
  const writes = [env.HARNESS_STATE.put(keyFor(days, gateway), JSON.stringify(stamped))];
  if (days === 7) {
    writes.push(env.HARNESS_STATE.put(`snapshot:latest:${gateway}`, JSON.stringify(stamped)));
    if (gateway === "all") writes.push(env.HARNESS_STATE.put(LATEST_KEY, JSON.stringify(stamped)));
  }
  await Promise.all(writes);

  return json({ ok: true, key: keyFor(days, gateway), days, gateway, generatedAt: stamped.generatedAt });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/healthz") return json({ ok: true });

    if (url.pathname === "/api/push") {
      if (request.method !== "POST") return json({ ok: false, error: "Use POST" }, 405, { Allow: "POST" });
      return handlePush(request, env);
    }

    if (url.pathname === "/api/summary") return handleSummary(env, url);
    if (url.pathname === "/api/stream") return handleStream(env, url);

    return env.ASSETS.fetch(request);
  },
};
