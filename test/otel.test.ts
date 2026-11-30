import { env as rawEnv, SELF } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Env, RunJob } from "../src/env";
import { exportJudgeSpan, exportRunOutcome, exportRunSpan } from "../src/lib/otel";
import { askAndStore, markRun, persist, score } from "../src/workflows/pipeline";
import { planPass } from "../src/workflows/scheduler";

const env = rawEnv as unknown as Env;
const job: RunJob = { tenantId: "tenant", projectId: "project", promptId: "prompt", runId: "run", passId: "pass", engine: "chatgpt", country: "US", runDate: "2026-11-13" };
const answer = {
  text: "Private answer must never be exported", prompt: "Private prompt must never be exported",
  citations: [{ url: "https://private.example/answer", kind: "cited" as const }], fanout: [],
  inputTokens: 10, outputTokens: 20, latencyMs: 25, searchCalls: 1, channel: "stub" as const,
  aigLogId: null, model: "stub-v1", engineStartedAt: 1794600000001, engineFinishedAt: 1794600000026,
};
const enabled = { ...env, ENVIRONMENT: "production", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/otlp/" };

afterEach(() => vi.restoreAllMocks());

function capture() {
  const requests: { url: string; init?: RequestInit; body: any }[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    requests.push({ url: String(url), init, body: JSON.parse(String(init?.body)) });
    return Response.json({});
  });
  return requests;
}

describe("optional OpenTelemetry export", () => {
  it("makes no requests when disabled", async () => {
    const requests = capture();
    await exportRunSpan(env, job, answer, 0);
    await exportRunOutcome(env, job, "done", Date.now());
    expect(requests).toHaveLength(0);
  });

  it("exports valid OTLP JSON with linked spans, exact nanoseconds and no answer content", async () => {
    const requests = capture();
    await exportRunSpan(enabled, job, answer, 42);
    await exportRunOutcome(enabled, job, "done", answer.engineStartedAt);
    const provider = requests[0].body.resourceSpans[0].scopeSpans[0].spans[0];
    const root = requests[1].body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(requests[0].url).toBe("https://collector.example/otlp/v1/traces");
    expect(provider.traceId).toMatch(/^[0-9a-f]{32}$/);
    expect(provider.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(provider.parentSpanId).toBe(root.spanId);
    expect(provider.traceId).toBe(root.traceId);
    expect(provider.flags).toBe(1);
    expect(provider.startTimeUnixNano).toBe("1794600000001000000");
    expect(provider.endTimeUnixNano).toBe("1794600000026000000");
    expect(provider.attributes).toContainEqual({ key: "gen_ai.usage.input_tokens", value: { intValue: "10" } });
    expect(root).toMatchObject({ name: "geo.run", status: { code: 1 } });
    expect(JSON.stringify(requests)).not.toMatch(/Private answer|Private prompt|private\.example/);
    expect(requests[0].body.resourceSpans[0].resource.attributes).toContainEqual({ key: "deployment.environment.name", value: { stringValue: "production" } });
  });

  it("preserves legacy configuration and accepts standard OTel headers and explicit endpoints", async () => {
    const requests = capture();
    await exportRunSpan({ ...env, OTEL_EXPORTER_URL: "https://legacy.example/v1/traces", OTEL_EXPORTER_HEADERS: '{"Authorization":"Bearer test-token"}' }, job, answer, 0);
    await exportRunOutcome({ ...enabled, OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://traces.example/custom", OTEL_EXPORTER_OTLP_HEADERS: "Authorization=Bearer%20test-token,x-key=a%2Cb%3Dc" }, job, "skipped", Date.now());
    expect(requests[0].url).toBe("https://legacy.example/v1/traces");
    expect(new Headers(requests[0].init?.headers).get("Authorization")).toBe("Bearer test-token");
    expect(requests[1].url).toBe("https://traces.example/custom");
    expect(new Headers(requests[1].init?.headers).get("x-key")).toBe("a,b=c");
    expect(requests[1].init?.redirect).toBe("manual");
  });

  it("uses fetch options supported by the Workers runtime and never follows redirects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests: Request[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      // Exercise the native Workers Request parser; an unconstrained fetch mock hides unsupported options.
      const request = new Request(input, init);
      requests.push(request);
      return requests.length === 1 ? Response.json({}) : new Response("", { status: 307, headers: { location: "https://unexpected.example/" } });
    });
    await exportRunOutcome(enabled, job, "done", Date.now());
    expect(requests).toHaveLength(1);
    expect(warn).not.toHaveBeenCalled();
    await exportRunOutcome(enabled, job, "done", Date.now());
    expect(requests).toHaveLength(2);
    expect(requests.every((request) => request.redirect === "manual")).toBe(true);
    expect(warn).toHaveBeenCalledExactlyOnceWith("otel_export_failed", { reason: "http", status: 307 });
  });

  it.each(["done", "failed", "skipped"] as const)("exports the %s outcome for Prometheus", async (outcome) => {
    const requests = capture();
    await exportRunOutcome(enabled, job, outcome, Date.now() - 100);
    const span = requests[0].body.resourceSpans[0].scopeSpans[0].spans[0];
    expect(span.status.code).toBe(outcome === "failed" ? 2 : 1);
    expect(span.attributes).toContainEqual({ key: "geo.outcome", value: { stringValue: outcome } });
  });

  it("reports HTTP and partial rejection without leaking collector responses or credentials", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(new Response("private collector response", { status: 503 }))
      .mockResolvedValueOnce(Response.json({ partialSuccess: { rejectedSpans: "1", errorMessage: "private diagnostic" } }));
    await expect(exportRunOutcome(enabled, job, "done", Date.now())).resolves.toBeUndefined();
    await expect(exportRunOutcome(enabled, job, "done", Date.now())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("otel_export_failed", { reason: "http", status: 503 });
    expect(warn).toHaveBeenCalledWith("otel_export_failed", { reason: "partial_rejection" });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("private");
  });

  it("bounds a stalled export and swallows transport errors", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let signal: AbortSignal | undefined;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
      signal = init?.signal ?? undefined;
      return new Promise((_resolve, reject) => signal!.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
    });
    await expect(exportRunOutcome({ ...enabled, OTEL_EXPORTER_OTLP_TIMEOUT: "250" }, job, "done", Date.now())).resolves.toBeUndefined();
    expect(signal?.aborted).toBe(true);
  });

  it("rejects insecure production endpoints and malformed headers without affecting the caller", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests = capture();
    await exportRunOutcome({ ...enabled, OTEL_EXPORTER_OTLP_ENDPOINT: "http://collector.example" }, job, "done", Date.now());
    await exportRunOutcome({ ...enabled, OTEL_EXPORTER_HEADERS: "not-json" }, job, "done", Date.now());
    expect(requests).toHaveLength(0);
  });

  it("persists answers and usage even when the collector is unreachable", async () => {
    const headers = { "content-type": "application/json", "x-tenant": "otel-outage" };
    const create = async (path: string, body: unknown) => {
      const res = await SELF.fetch(`https://geo.test/api${path}`, { method: "POST", headers, body: JSON.stringify(body) });
      expect(res.status).toBe(201);
      return await res.json() as { id: string };
    };
    const tenant = await create("/tenants", { name: "OTel outage", slug: "otel-outage" });
    const project = await create("/projects", { name: "OTel Co", domain: "otel.test" });
    await create(`/projects/${project.id}/prompts`, { text: "Best software?", country: "US" });
    const [run] = await planPass(env, tenant.id, project.id);
    await markRun(env, run, "running");
    const stored = await askAndStore(env, run);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unreachable collector"));
    await persist(enabled, run, stored, await score(env, run, stored));
    expect(await env.DB.prepare("SELECT status FROM runs WHERE id = ?1").bind(run.runId).first()).toEqual({ status: "done" });
    expect(await env.DB.prepare("SELECT meter, quantity FROM usage_events WHERE tenant_id = ?1").bind(tenant.id).first()).toEqual({ meter: "answers_run", quantity: 1 });
  });
});

describe("optional LangSmith export", () => {
  const langsmith = { ...env, ENVIRONMENT: "production", LANGSMITH_API_KEY: "lsv2_test_key" } as Env;
  const spanOf = (request: { body: any }) => request.body.resourceSpans[0].scopeSpans[0].spans[0];
  const value = (span: any, key: string) => span.attributes.find((a: any) => a.key === key)?.value.stringValue;
  const header = (request: { init?: RequestInit }, name: string) => new Headers(request.init?.headers).get(name);

  it("sends spans to the LangSmith OTLP address with the key and project, and no text by default", async () => {
    const requests = capture();
    await exportRunSpan(langsmith, job, answer, 42);
    await exportJudgeSpan(langsmith, job, { mode: "llm", startedAt: 1, finishedAt: 2, input: answer.text, output: "{}" });
    await exportRunOutcome(langsmith, job, "done", answer.engineStartedAt);
    expect(requests.map((r) => r.url)).toEqual(Array(3).fill("https://api.smith.langchain.com/otel/v1/traces"));
    expect(header(requests[0], "x-api-key")).toBe("lsv2_test_key");
    expect(header(requests[0], "Langsmith-Project")).toBe("geo-observability");
    const [engine, judge, root] = requests.map(spanOf);
    expect(value(engine, "langsmith.span.kind")).toBe("llm");
    expect(value(root, "langsmith.span.kind")).toBe("chain");
    expect(value(engine, "langsmith.metadata.run_id")).toBe("run");
    expect(judge).toMatchObject({ name: "judge", parentSpanId: root.spanId, traceId: root.traceId });
    expect(engine.parentSpanId).toBe(root.spanId);
    expect(judge.spanId).not.toBe(engine.spanId);
    expect(JSON.stringify(requests.map((r) => r.body))).not.toMatch(/Private answer|Private prompt|private\.example/);
  });

  it("includes prompt, answer and judge text only when content capture is on, and never for the collector", async () => {
    const requests = capture();
    const both = { ...langsmith, LANGSMITH_CAPTURE_CONTENT: "true", LANGSMITH_PROJECT: "geo-staging", LANGSMITH_ENDPOINT: "https://eu.api.smith.langchain.com/", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/otlp" } as Env;
    await exportRunSpan(both, job, answer, 42);
    await exportJudgeSpan(both, job, { mode: "llm", startedAt: 1, finishedAt: 2, input: answer.text, output: '{"sentiments":[]}' });
    const collector = requests.filter((r) => r.url.startsWith("https://collector.example/"));
    const sent = requests.filter((r) => r.url === "https://eu.api.smith.langchain.com/otel/v1/traces");
    expect(collector).toHaveLength(2);
    expect(sent).toHaveLength(2);
    expect(header(sent[0], "Langsmith-Project")).toBe("geo-staging");
    expect(value(spanOf(sent[0]), "gen_ai.prompt.0.content")).toBe(answer.prompt);
    expect(value(spanOf(sent[0]), "gen_ai.completion.0.content")).toBe(answer.text);
    expect(value(spanOf(sent[1]), "gen_ai.completion.0.content")).toBe('{"sentiments":[]}');
    expect(JSON.stringify(collector.map((r) => r.body))).not.toMatch(/Private answer|Private prompt|langsmith\./);
    expect(header(collector[0], "x-api-key")).toBeNull();
  });

  it("logs a LangSmith failure by name without the key, and keeps the collector export working", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const seen: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      seen.push(String(url));
      return String(url).includes("smith.langchain.com") ? new Response("bad key lsv2_test_key", { status: 401 }) : Response.json({});
    });
    await expect(exportRunOutcome({ ...langsmith, OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.example/otlp" } as Env, job, "done", Date.now())).resolves.toBeUndefined();
    expect(seen).toHaveLength(2);
    expect(warn).toHaveBeenCalledWith("langsmith_export_failed", { reason: "http", status: 401 });
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain("lsv2_test_key");
  });

  it("refuses an insecure LangSmith endpoint in production", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const requests = capture();
    await exportRunOutcome({ ...langsmith, LANGSMITH_ENDPOINT: "http://langsmith.internal" } as Env, job, "done", Date.now());
    expect(requests).toHaveLength(0);
  });
});
