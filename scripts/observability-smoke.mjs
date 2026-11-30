// Run with Node 22+: node --experimental-strip-types scripts/observability-smoke.mjs
// Uses the application's exporter against the real local Collector/Prometheus/Tempo/Grafana stack.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { exportRunOutcome, exportRunSpan } from "../src/lib/otel.ts";

const secrets = resolve(process.env.OBSERVABILITY_SECRETS_DIR || "CONFIG/observability/.secrets");
const token = readFileSync(resolve(secrets, "otel_ingest_token"), "utf8").trim();
const password = readFileSync(resolve(secrets, "grafana_admin_password"), "utf8").trim();
const otlp = `http://127.0.0.1:${process.env.OTLP_PORT || 4318}`;
const prometheus = `http://127.0.0.1:${process.env.PROMETHEUS_PORT || 9090}`;
const tempo = `http://127.0.0.1:${process.env.TEMPO_PORT || 3200}`;
const loki = `http://127.0.0.1:${process.env.LOKI_PORT || 3100}`;
const grafana = `http://127.0.0.1:${process.env.GRAFANA_PORT || 3000}`;
const grafanaHeaders = { authorization: `Basic ${Buffer.from(`admin:${password}`).toString("base64")}` };

async function waitFor(label, check) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    try {
      const result = await check();
      if (result) return result;
    } catch { /* services can still be starting */ }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Timed out waiting for ${label}`);
}
const request = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
async function query(expression) {
  const response = await request(`${prometheus}/api/v1/query?query=${encodeURIComponent(expression)}`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, "success");
  return body.data.result;
}

await waitFor("Grafana", async () => (await request(`${grafana}/api/health`)).ok);
await waitFor("Prometheus", async () => (await request(`${prometheus}/-/ready`)).ok);
await waitFor("Tempo", async () => (await request(`${tempo}/ready`)).ok);
await waitFor("Loki", async () => (await request(`${loki}/ready`)).ok);
await waitFor("Collector", async () => (await request(`http://127.0.0.1:${process.env.COLLECTOR_HEALTH_PORT || 13133}/`)).ok);
for (const signal of ["traces", "logs"]) {
  for (const authorization of [undefined, "Bearer invalid-smoke-token"]) {
    const res = await request(`${otlp}/v1/${signal}`, {
      method: "POST", headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
      body: JSON.stringify(signal === "traces" ? { resourceSpans: [] } : { resourceLogs: [] }),
    });
    assert.ok([401, 403].includes(res.status), `Collector must reject unauthenticated ${signal} ingestion (got ${res.status})`);
  }
}
console.log("PASS: collector requires authentication");

// Simulate Cloudflare's native OTLP export, independently of the custom Workflow instrumentation.
const nativeTraceId = createHash("sha256").update(randomUUID()).digest("hex").slice(0, 32);
const nativeSpanId = nativeTraceId.slice(0, 16);
const logMessage = `Cloudflare OTLP smoke ${randomUUID()}`;
const timestamp = String(BigInt(Date.now()) * 1_000_000n);
const nativeResource = { attributes: [{ key: "service.name", value: { stringValue: "cloudflare-observability-smoke" } }] };
for (const [signal, payload] of [
  ["traces", { resourceSpans: [{ resource: nativeResource, scopeSpans: [{ scope: { name: "cloudflare" }, spans: [{ traceId: nativeTraceId, spanId: nativeSpanId, name: "GET /healthz", kind: 2, flags: 1, startTimeUnixNano: timestamp, endTimeUnixNano: String(BigInt(timestamp) + 1_000_000n), status: { code: 1 } }] }] }] }],
  ["logs", { resourceLogs: [{ resource: nativeResource, scopeLogs: [{ scope: { name: "cloudflare" }, logRecords: [{ timeUnixNano: timestamp, observedTimeUnixNano: timestamp, severityNumber: 9, severityText: "INFO", body: { stringValue: logMessage }, traceId: nativeTraceId, spanId: nativeSpanId }] }] }] }],
]) {
  const res = await request(`${otlp}/v1/${signal}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(payload) });
  assert.equal(res.status, 200, `Native OTLP ${signal} should be accepted`);
  await res.text();
}

const outcomesQuery = 'sum by (geo_outcome) (geo_calls_total{service_name="geo-observability-smoke",span_name="geo.run"})';
const previousOutcomes = new Map((await query(outcomesQuery)).map((r) => [r.metric.geo_outcome, Number(r.value[1])]));
const job = { tenantId: "smoke", projectId: "smoke", promptId: "smoke", runId: `smoke-${randomUUID()}`, passId: randomUUID(), engine: "chatgpt", country: "US", runDate: new Date().toISOString().slice(0, 10) };
const env = { ENVIRONMENT: "development", OTEL_SERVICE_NAME: "geo-observability-smoke", OTEL_EXPORTER_OTLP_ENDPOINT: otlp, OTEL_EXPORTER_HEADERS: JSON.stringify({ Authorization: `Bearer ${token}` }) };
const startedAt = Date.now() - 1000;
await exportRunSpan(env, job, {
  text: "This content must not leave the app", model: "smoke-stub", channel: "stub", inputTokens: 2, outputTokens: 3,
  latencyMs: 500, citations: [], fanout: [], searchCalls: 0, aigLogId: null, engineStartedAt: startedAt, engineFinishedAt: startedAt + 500,
}, 0);
await exportRunOutcome(env, job, "done", startedAt);
await exportRunOutcome(env, { ...job, runId: `${job.runId}-failed` }, "failed", startedAt);
await exportRunOutcome(env, { ...job, runId: `${job.runId}-skipped` }, "skipped", startedAt);

const traceId = createHash("sha256").update(`${job.tenantId}:${job.runId}:${job.passId}`).digest("hex").slice(0, 32);
await waitFor("linked trace in Tempo", async () => {
  const res = await request(`${tempo}/api/traces/${traceId}`);
  if (!res.ok) return false;
  const body = await res.text();
  assert.ok(!body.includes("This content must not leave the app"));
  const trace = JSON.parse(body);
  const spans = (trace.batches || trace.resourceSpans || []).flatMap((batch) => batch.scopeSpans.flatMap((scope) => scope.spans));
  const root = spans.find((span) => span.name === "geo.run");
  const provider = spans.find((span) => span.name === "chat chatgpt");
  return root && provider && provider.traceId === root.traceId && provider.parentSpanId === root.spanId;
});
console.log(`PASS: provider and workflow spans stored in Tempo (${traceId})`);

await waitFor("all three outcomes in Prometheus", async () => {
  const rows = await query(outcomesQuery);
  return ["done", "failed", "skipped"].every((outcome) => rows.some((r) => r.metric.geo_outcome === outcome && Number(r.value[1]) >= (previousOutcomes.get(outcome) || 0) + 1));
});
const histogram = await query('geo_duration_seconds_bucket{service_name="geo-observability-smoke",span_name="geo.run"}');
assert.ok(histogram.length > 0, "Duration histogram should be available");
for (const row of histogram) {
  assert.ok(!Object.keys(row.metric).some((label) => /^geo_(tenant|project|prompt|run|pass)_id$/.test(label)), "IDs must not become Prometheus labels");
}
console.log("PASS: Prometheus has outcome counters and duration histograms without per-customer labels");

await waitFor("trace-linked Prometheus exemplar", async () => {
  const params = new URLSearchParams({ query: 'geo_duration_seconds_bucket{service_name="geo-observability-smoke"}', start: String(startedAt / 1000), end: String(Date.now() / 1000) });
  const response = await request(`${prometheus}/api/v1/query_exemplars?${params}`);
  const body = await response.json();
  return body.status === "success" && body.data.some((series) => series.exemplars.some((exemplar) => exemplar.labels.trace_id === traceId));
});
console.log("PASS: Prometheus exemplars link to the stored Tempo trace");

await waitFor("native Cloudflare-style trace", async () => {
  const res = await request(`${tempo}/api/traces/${nativeTraceId}`);
  return res.ok && (await res.text()).includes("GET /healthz");
});
await waitFor("native Cloudflare-style log", async () => {
  const params = new URLSearchParams({ query: `{service_name="cloudflare-observability-smoke"} |= ${JSON.stringify(logMessage)}`, since: "1h" });
  const res = await request(`${loki}/loki/api/v1/query_range?${params}`);
  if (!res.ok) return false;
  const body = await res.json();
  return body.status === "success" && body.data.result.some((series) => series.stream.trace_id === nativeTraceId && series.values.some((row) => row[1] === logMessage));
});
assert.equal((await query('geo_calls_total{service_name="cloudflare-observability-smoke"}')).length, 0, "Native spans must not inflate application run metrics");
console.log(`PASS: native OTLP logs in Loki and traces in Tempo (${nativeTraceId}); application metrics remain separate`);

const dashboard = await request(`${grafana}/api/dashboards/uid/geo-operations`, { headers: grafanaHeaders });
assert.equal(dashboard.status, 200, "Grafana dashboard should be provisioned");
assert.ok((await dashboard.json()).dashboard.panels.length > 0);
for (const uid of ["geo-prometheus", "geo-tempo", "geo-loki"]) {
  const health = await request(`${grafana}/api/datasources/uid/${uid}/health`, { headers: grafanaHeaders });
  assert.equal(health.status, 200, `${uid} should be healthy`);
}
console.log("PASS: Grafana dashboard and all three data sources are provisioned and healthy");
console.log("Monitoring smoke test passed. Host NVMe/thermal metrics still require validation on the physical Pi.");
