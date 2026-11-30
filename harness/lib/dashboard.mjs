// Token use dashboard: Cloudflare AI Gateway analytics + Pi 5 telemetry.
//
// Runs a local-only HTTP server. Cloudflare and Grafana credentials stay in
// this process; the browser only receives aggregates.
import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { HARNESS_ROOT, REPO_ROOT, run, httpJson } from "./util.mjs";
import { readWranglerOAuth } from "./cloudflare.mjs";
import { runOn } from "./devices.mjs";

const DASHBOARD_DIR = join(HARNESS_ROOT, "dashboard");
const GQL_URL = "https://api.cloudflare.com/client/v4/graphql";

const AI_QUERY = `query($account:String!,$from:Date!,$to:Date!,$gateway:String){
  viewer{accounts(filter:{accountTag:$account}){
    aiGatewayRequestsAdaptiveGroups(
      filter:{date_geq:$from,date_leq:$to,gateway:$gateway},
      limit:10000,
      orderBy:[date_ASC]
    ){
      count
      sum{tokensIn tokensOut totalTokens cost}
      dimensions{date gateway model provider}
    }
  }}
}`;

const AI_QUERY_ALL = `query($account:String!,$from:Date!,$to:Date!){
  viewer{accounts(filter:{accountTag:$account}){
    aiGatewayRequestsAdaptiveGroups(
      filter:{date_geq:$from,date_leq:$to},
      limit:10000,
      orderBy:[date_ASC]
    ){
      count
      sum{tokensIn tokensOut totalTokens cost}
      dimensions{date gateway model provider}
    }
  }}
}`;

export const PI_SCRIPT = [
  'prom() { curl -sG "http://127.0.0.1:19090/api/v1/query" --data-urlencode "query=$1"; echo; }',
  'echo "@@up"; prom "up"',
  'echo "@@calls"; prom "sum by (outcome) (geo_calls_total)"',
  'echo "@@engines"; prom "sum by (engine,outcome) (geo_calls_total)"',
  'echo "@@p95"; prom "histogram_quantile(0.95, sum by (le) (rate(geo_duration_seconds_bucket[1h])))"',
  'echo "@@mem"; prom "node_memory_MemAvailable_bytes"',
  'echo "@@memtotal"; prom "node_memory_MemTotal_bytes"',
  'echo "@@disk"; prom "node_filesystem_avail_bytes{mountpoint=\\"/srv/nvme\\"}"',
  'echo "@@disktotal"; prom "node_filesystem_size_bytes{mountpoint=\\"/srv/nvme\\"}"',
  'echo "@@cpu"; prom "100 - (avg(rate(node_cpu_seconds_total{mode=\\"idle\\"}[5m])) * 100)"',
  'echo "@@cputemp"; prom "node_hwmon_temp_celsius{chip=\\"thermal_thermal_zone0\\",sensor=\\"temp0\\"}"',
  'echo "@@nvmetemp"; prom "node_hwmon_temp_celsius{chip=\\"nvme_nvme0\\",sensor=\\"temp1\\"}"',
  'echo "@@queue"; prom "otelcol_exporter_queue_size"',
  'echo "@@received"; prom "sum(otelcol_receiver_accepted_spans_total)"',
  'echo "@@sent"; prom "sum(otelcol_exporter_sent_spans_total)"',
  'echo "@@series"; prom "prometheus_tsdb_head_series"',
  'echo "@@tempo"; curl -sG "http://127.0.0.1:3200/api/search" --data-urlencode "limit=10" --data-urlencode "q={resource.service.name=\\"geo-observability\\"}"; echo',
  'start=$(date -u -d "1 hour ago" +%s)000000000',
  'end=$(date -u +%s)000000000',
  'echo "@@loki"; curl -sG "http://127.0.0.1:3100/loki/api/v1/query_range" --data-urlencode "query={service_name=\\"geo-observability\\"}" --data-urlencode "limit=20" --data-urlencode "start=$start" --data-urlencode "end=$end"; echo',
  'echo "@@grafana"; curl -s "http://127.0.0.1:3000/api/health"; echo',
  'PASS=$(cat /opt/geo-observability/CONFIG/observability/.secrets/grafana_admin_password 2>/dev/null)',
  'echo "@@datasources"; if [ -n "$PASS" ]; then curl -s -u "admin:$PASS" "http://127.0.0.1:3000/api/datasources"; else echo "null"; fi; echo',
  'echo "@@end"',
].join("\n");

// ── parsing ─────────────────────────────────────────────────────────────────

export function parseSections(text) {
  const sections = {};
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const marker = line.match(/^@@(\w+)$/);
    if (marker) {
      current = marker[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }
  for (const key of Object.keys(sections)) sections[key] = sections[key].join("\n").trim();
  return sections;
}

function safeJson(text, fallback) {
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function vector(section) {
  const parsed = safeJson(section ?? "", {});
  return parsed?.data?.result ?? [];
}

function valueOf(rows) {
  if (!rows.length) return null;
  const value = Number(rows[0].value?.[1]);
  return Number.isFinite(value) ? value : null;
}

function sumVector(rows) {
  return rows.reduce((total, row) => total + Number(row.value?.[1] ?? 0), 0);
}

// ── Cloudflare AI Gateway ───────────────────────────────────────────────────

export function aggregateAiGateway(rows, { from, to }) {
  const totals = { requests: 0, tokensIn: 0, tokensOut: 0, totalTokens: 0, cost: 0 };
  const byDay = new Map();
  const byModel = new Map();
  const byGateway = new Map();

  for (const row of rows) {
    const dim = row.dimensions ?? {};
    const sum = row.sum ?? {};
    const requests = Number(row.count ?? 0);
    const tokensIn = Number(sum.tokensIn ?? 0);
    const tokensOut = Number(sum.tokensOut ?? 0);
    const totalTokens = Number(sum.totalTokens ?? tokensIn + tokensOut);
    const cost = Number(sum.cost ?? 0);

    totals.requests += requests;
    totals.tokensIn += tokensIn;
    totals.tokensOut += tokensOut;
    totals.totalTokens += totalTokens;
    totals.cost += cost;

    const day = byDay.get(dim.date) ?? { date: dim.date, requests: 0, tokensIn: 0, tokensOut: 0, cost: 0 };
    day.requests += requests;
    day.tokensIn += tokensIn;
    day.tokensOut += tokensOut;
    day.cost += cost;
    byDay.set(dim.date, day);

    const gateway = byGateway.get(dim.gateway) ?? { gateway: dim.gateway, requests: 0, tokens: 0, cost: 0 };
    gateway.requests += requests;
    gateway.tokens += totalTokens;
    gateway.cost += cost;
    byGateway.set(dim.gateway, gateway);

    const key = `${dim.gateway}|${dim.provider}|${dim.model}`;
    const model = byModel.get(key) ?? {
      gateway: dim.gateway,
      provider: dim.provider,
      model: dim.model,
      requests: 0,
      tokensIn: 0,
      tokensOut: 0,
      tokens: 0,
      cost: 0,
    };
    model.requests += requests;
    model.tokensIn += tokensIn;
    model.tokensOut += tokensOut;
    model.tokens += totalTokens;
    model.cost += cost;
    byModel.set(key, model);
  }

  // Fill missing days so the chart has a continuous axis.
  const days = [];
  const start = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  for (let cursor = new Date(start); cursor <= end; cursor.setUTCDate(cursor.getUTCDate() + 1)) {
    const key = cursor.toISOString().slice(0, 10);
    days.push(byDay.get(key) ?? { date: key, requests: 0, tokensIn: 0, tokensOut: 0, cost: 0 });
  }

  return {
    totals,
    byDay: days,
    byModel: [...byModel.values()].sort((a, b) => b.cost - a.cost).slice(0, 40),
    byGateway: [...byGateway.values()].sort((a, b) => b.cost - a.cost),
  };
}

export async function collectAiGateway({ days, gateway, token, accountId }) {
  if (!token) {
    return { ok: false, error: "No Cloudflare API token. Run `npx wrangler login` or set CLOUDFLARE_API_TOKEN." };
  }
  const to = new Date().toISOString().slice(0, 10);
  const from = new Date(Date.now() - (days - 1) * 86_400_000).toISOString().slice(0, 10);
  const scoped = gateway && gateway !== "all";
  const query = scoped ? AI_QUERY : AI_QUERY_ALL;
  const variables = { account: accountId, from, to, ...(scoped ? { gateway } : {}) };
  const response = await httpJson(GQL_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: { query, variables },
    timeoutMs: 25_000,
  });
  if (!response.ok || response.json?.errors?.length) {
    const detail = response.json?.errors?.map((e) => e.message).join("; ") ?? `HTTP ${response.status}`;
    return { ok: false, error: detail };
  }
  const rows = response.json?.data?.viewer?.accounts?.[0]?.aiGatewayRequestsAdaptiveGroups ?? [];
  const aggregated = aggregateAiGateway(rows, { from, to });
  return { ok: true, from, to, gateway: gateway ?? "all", rows: rows.length, ...aggregated };
}

// ── app usage (D1) ──────────────────────────────────────────────────────────

export async function collectAppUsage({ days, local = false, dbName = "geo-observability" }) {
  const window = `run_date >= date('now','-${Math.max(0, Number(days) - 1)} days')`;
  const queries = {
    totals: `SELECT COUNT(*) AS runs, COALESCE(SUM(input_tokens),0) AS tokens_in, COALESCE(SUM(output_tokens),0) AS tokens_out, COALESCE(SUM(cost_micros),0) AS cost_micros FROM runs WHERE status='done' AND ${window}`,
    byEngine: `SELECT engine, model, channel, COUNT(*) AS runs, COALESCE(SUM(input_tokens),0) AS tokens_in, COALESCE(SUM(output_tokens),0) AS tokens_out, COALESCE(SUM(cost_micros),0) AS cost_micros FROM runs WHERE status='done' AND ${window} GROUP BY engine, model, channel ORDER BY cost_micros DESC LIMIT 30`,
    byDay: `SELECT run_date AS date, COUNT(*) AS runs, COALESCE(SUM(input_tokens),0) AS tokens_in, COALESCE(SUM(output_tokens),0) AS tokens_out, COALESCE(SUM(cost_micros),0) AS cost_micros FROM runs WHERE status='done' AND ${window} GROUP BY run_date ORDER BY run_date`,
  };

  const execute = async (sql) => {
    const args = ["wrangler", "d1", "execute", dbName, local ? "--local" : "--remote", "--json", "--command", sql];
    if (local) args.push("--persist-to", ".wrangler/state");
    const result = await run("npx", args, { cwd: REPO_ROOT, timeoutMs: 30_000 });
    if (result.code !== 0) throw new Error((result.stderr || result.stdout).trim().split("\n")[0] || `wrangler exit ${result.code}`);
    const text = result.stdout;
    const start = text.indexOf("[");
    const end = text.lastIndexOf("]");
    if (start < 0 || end < 0) throw new Error("wrangler returned no JSON");
    const parsed = JSON.parse(text.slice(start, end + 1));
    return parsed?.[0]?.results ?? [];
  };

  try {
    const [totals, byEngine, byDay] = await Promise.all([execute(queries.totals), execute(queries.byEngine), execute(queries.byDay)]);
    return {
      ok: true,
      local,
      totals: totals[0] ?? { runs: 0, tokens_in: 0, tokens_out: 0, cost_micros: 0 },
      byEngine,
      byDay,
    };
  } catch (error) {
    return { ok: false, error: String(error.message ?? error) };
  }
}

// ── Pi 5 ────────────────────────────────────────────────────────────────────

export async function collectPi(device) {
  const result = await runOn(device, PI_SCRIPT, { timeoutMs: 25_000 });
  if (result.code !== 0) {
    return { reachable: false, error: (result.stderr || result.stdout).trim() || `ssh exit ${result.code}` };
  }
  const s = parseSections(result.stdout);
  const up = vector(s.up);
  const calls = vector(s.calls).map((row) => ({ outcome: row.metric.outcome ?? "unknown", count: Number(row.value[1]) }));
  const engines = vector(s.engines).map((row) => ({
    engine: row.metric.engine ?? "unknown",
    outcome: row.metric.outcome ?? "unknown",
    count: Number(row.value[1]),
  }));
  const queue = vector(s.queue).map((row) => ({
    exporter: row.metric.exporter ?? "unknown",
    dataType: row.metric.data_type ?? "unknown",
    size: Number(row.value[1]),
  }));
  const tempo = safeJson(s.tempo ?? "", { traces: [] });
  const loki = safeJson(s.loki ?? "", { data: { result: [] } });
  const grafana = safeJson(s.grafana ?? "", {});
  const datasources = safeJson(s.datasources ?? "", null);

  const streams = loki?.data?.result ?? [];
  const logEntries = streams.reduce((total, stream) => total + (stream.values?.length ?? 0), 0);

  return {
    reachable: true,
    targets: up.map((row) => ({ job: row.metric.job, instance: row.metric.instance, up: Number(row.value[1]) === 1 })),
    host: {
      memoryAvailable: valueOf(vector(s.mem)),
      memoryTotal: valueOf(vector(s.memtotal)),
      diskAvailable: valueOf(vector(s.disk)),
      diskTotal: valueOf(vector(s.disktotal)),
      cpuPercent: valueOf(vector(s.cpu)),
      cpuTemperature: valueOf(vector(s.cputemp)),
      nvmeTemperature: valueOf(vector(s.nvmetemp)),
      series: valueOf(vector(s.series)),
    },
    app: {
      spans: calls,
      totalSpans: calls.reduce((total, row) => total + row.count, 0),
      engines,
      p95Seconds: valueOf(vector(s.p95)),
      received: valueOf(vector(s.received)),
      sent: valueOf(vector(s.sent)),
      queue,
      exporting: calls.length > 0 || (valueOf(vector(s.received)) ?? 0) > 0,
    },
    tempo: {
      traces: (tempo.traces ?? []).map((trace) => ({
        traceID: trace.traceID,
        service: trace.rootServiceName,
        name: trace.rootTraceName,
        startTimeUnixNano: trace.startTimeUnixNano,
        durationMs: trace.durationMs,
      })),
      total: tempo?.metrics?.completedJobs ?? tempo?.metrics?.totalJobs ?? null,
    },
    loki: {
      streams: streams.length,
      entries: logEntries,
      latest: streams.slice(0, 5).map((stream) => ({
        labels: stream.stream,
        count: stream.values?.length ?? 0,
        last: stream.values?.[0]?.[1]?.slice(0, 240) ?? "",
      })),
    },
    grafana: {
      healthy: grafana?.database === "ok" || Boolean(grafana?.version),
      version: grafana?.version ?? null,
      datasources: Array.isArray(datasources)
        ? datasources.map((ds) => ({ name: ds.name, type: ds.type, uid: ds.uid, isDefault: Boolean(ds.isDefault) }))
        : [],
    },
  };
}

// ── summary + cache ─────────────────────────────────────────────────────────

const cache = new Map();

async function cached(key, ttlMs, producer) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value;
  if (hit?.pending) return hit.pending;
  const pending = producer()
    .then((value) => {
      cache.set(key, { at: Date.now(), value });
      return value;
    })
    .catch((error) => {
      const value = { ok: false, error: String(error.message ?? error) };
      cache.set(key, { at: Date.now(), value });
      return value;
    });
  cache.set(key, { at: 0, pending, value: hit?.value });
  return pending;
}

export async function collectSummary({ project, days = 7, gateway = "all", local = false, noD1 = false, noPi = false }) {
  const env = project.environments.production;
  const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? env.account.id;
  const wrangler = readWranglerOAuth();
  const token = process.env.CLOUDFLARE_API_TOKEN ?? wrangler?.token ?? null;
  const device = project.devices.find((d) => d.primary) ?? project.devices[0];
  const safeDays = Math.max(1, Math.min(90, Number(days) || 7));

  const [aiGateway, appUsage, pi] = await Promise.all([
    cached(`ai:${safeDays}:${gateway}`, 30_000, () => collectAiGateway({ days: safeDays, gateway, token, accountId })),
    noD1
      ? Promise.resolve({ ok: false, error: "D1 usage disabled" })
      : cached(`d1:${safeDays}:${local}`, 60_000, () => collectAppUsage({ days: safeDays, local, dbName: env.resources.d1.name })),
    noPi
      ? Promise.resolve({ reachable: false, error: "Pi checks disabled" })
      : cached(`pi:${device?.name}`, 12_000, () => collectPi(device)),
  ]);

  return {
    generatedAt: new Date().toISOString(),
    range: { days: safeDays, from: aiGateway.from, to: aiGateway.to },
    gateway,
    accountId,
    registry: (project.gateways ?? []).map((entry) => ({
      id: entry.id,
      label: entry.label ?? entry.id,
      environment: entry.environment ?? "unknown",
      tracked: entry.tracked !== false,
      tags: entry.tags ?? [],
    })),
    aiGateway,
    appUsage,
    pi,
    links: {
      grafana: "http://127.0.0.1:3000",
      prometheus: "http://127.0.0.1:19090",
      tempo: "http://127.0.0.1:3200",
      loki: "http://127.0.0.1:3100",
      tunnel: "ssh -N -L 3000:127.0.0.1:3000 -L 19090:127.0.0.1:19090 -L 3200:127.0.0.1:3200 -L 3100:127.0.0.1:3100 pi5-tail",
    },
  };
}

// ── edge push ───────────────────────────────────────────────────────────────

// Posts aggregates to the harness site (harness/site) so the deployed dashboard
// shows the same numbers without any credential leaving this machine.
export async function pushSummary({ summary, url, token, timeoutMs = 20_000 }) {
  if (!url) throw new Error("A site URL is required (--url or the project manifest).");
  if (!token) throw new Error("A push token is required. Store it as harness/PUSH_TOKEN.");
  const endpoint = new URL("/api/push", url).toString();
  const response = await httpJson(endpoint, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
    body: { days: summary.range?.days, gateway: summary.gateway, summary },
    timeoutMs,
  });
  if (!response.ok) {
    throw new Error(`Push failed (HTTP ${response.status}): ${response.json?.error ?? response.text.slice(0, 200)}`);
  }
  return response.json;
}

// ── server ──────────────────────────────────────────────────────────────────

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(body);
}

function sendFile(res, path, type) {
  try {
    const body = readFileSync(path);
    res.writeHead(200, {
      "Content-Type": type,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'",
    });
    res.end(body);
  } catch {
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  }
}

export function startDashboard({ project, port = 8799, days = 7, gateway = "all", local = false, noD1 = false, noPi = false, open = false }) {
  const index = join(DASHBOARD_DIR, "index.html");
  const css = join(DASHBOARD_DIR, "app.css");
  const js = join(DASHBOARD_DIR, "app.js");

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
    if (url.pathname === "/healthz") return sendJson(res, 200, { ok: true });
    if (url.pathname === "/app.css") return sendFile(res, css, "text/css; charset=utf-8");
    if (url.pathname === "/app.js") return sendFile(res, js, "text/javascript; charset=utf-8");
    if (url.pathname === "/") {
      if (!url.searchParams.has("days") && !url.searchParams.has("gateway") && (days !== 7 || gateway !== "all")) {
        res.writeHead(302, { Location: `/?days=${days}&gateway=${encodeURIComponent(gateway)}` });
        res.end();
        return;
      }
      return sendFile(res, index, "text/html; charset=utf-8");
    }

    if (url.pathname === "/api/summary") {
      const summary = await collectSummary({
        project,
        days: Number(url.searchParams.get("days") ?? days),
        gateway: url.searchParams.get("gateway") ?? gateway,
        local,
        noD1,
        noPi,
      });
      return sendJson(res, 200, summary);
    }

    if (url.pathname === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write("retry: 5000\n\n");
      let closed = false;
      const tick = async () => {
        if (closed) return;
        const summary = await collectSummary({
          project,
          days: Number(url.searchParams.get("days") ?? days),
          gateway: url.searchParams.get("gateway") ?? gateway,
          local,
          noD1,
          noPi,
        });
        if (closed) return;
        res.write(`data: ${JSON.stringify(summary)}\n\n`);
      };
      tick();
      const timer = setInterval(tick, 15_000);
      req.on("close", () => {
        closed = true;
        clearInterval(timer);
      });
      return;
    }

    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("Not found");
  });

  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      console.error(`Port ${port} is already in use. Try: node harness/cli.mjs dashboard --port ${port + 1}`);
    } else {
      console.error(error);
    }
    process.exitCode = 1;
  });

  server.listen(port, "127.0.0.1", () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log(`Token use dashboard: ${url}`);
    console.log(`Gateway: ${gateway} · range: ${days} days · Pi: ${noPi ? "off" : "on"} · D1: ${noD1 ? "off" : local ? "local" : "remote"}`);
    console.log("Ctrl+C to stop.");
    if (open) {
      const command = process.platform === "darwin" ? "open" : "xdg-open";
      spawn(command, [url], { stdio: "ignore", detached: true }).unref();
    }
  });
  return server;
}
