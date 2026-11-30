import type { Env, RunJob } from "../env";
import type { EngineAnswer } from "../engines/types";

type Attribute = { key: string; value: { stringValue: string } | { intValue: string } | { doubleValue: number } };
const attr = (key: string, value: string | number): Attribute => ({
  key,
  value: typeof value === "string" ? { stringValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value },
});
const nano = (ms: number) => String(BigInt(Math.trunc(ms)) * 1_000_000n);

export function telemetryEnabled(env: Env): boolean {
  return !!(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_URL || env.OTEL_EXPORTER_OTLP_ENDPOINT);
}

function endpoint(env: Env): string {
  const url = new URL(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_URL || `${env.OTEL_EXPORTER_OTLP_ENDPOINT!.replace(/\/+$/, "")}/v1/traces`);
  if (url.username || url.password || (url.protocol !== "https:" && !(env.ENVIRONMENT === "development" && url.protocol === "http:"))) {
    throw new Error("Invalid telemetry endpoint");
  }
  return url.href;
}

function headers(env: Env): Headers {
  const result = new Headers();
  // Standard OTel headers use comma-separated, percent-encoded key=value pairs.
  for (const pair of (env.OTEL_EXPORTER_OTLP_HEADERS || "").split(",").filter(Boolean)) {
    const equals = pair.indexOf("=");
    if (equals < 1) throw new Error("Invalid telemetry headers");
    result.set(decodeURIComponent(pair.slice(0, equals).trim()), decodeURIComponent(pair.slice(equals + 1).trim()));
  }
  // Preserve the original JSON-header configuration for existing deployments.
  if (env.OTEL_EXPORTER_HEADERS) {
    const extra: unknown = JSON.parse(env.OTEL_EXPORTER_HEADERS);
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) throw new Error("Invalid telemetry headers");
    for (const [key, value] of Object.entries(extra)) {
      if (typeof value !== "string") throw new Error("Invalid telemetry header value");
      result.set(key, value);
    }
  }
  result.set("content-type", "application/json");
  return result;
}

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** OTLP/HTTP JSON, with no prompts, answers, URLs, credentials or exception messages. Best effort only. */
async function exportSpan(env: Env, job: RunJob, span: { name: string; kind: number; start: number; end: number; attributes: Attribute[]; failed?: boolean; child?: boolean }): Promise<void> {
  if (!telemetryEnabled(env)) return;
  try {
    const traceId = (await digest(`${job.tenantId}:${job.runId}:${job.passId}`)).slice(0, 32);
    const rootId = (await digest(`${traceId}:run`)).slice(0, 16);
    const body = {
      resourceSpans: [{
        resource: { attributes: [attr("service.name", env.OTEL_SERVICE_NAME || "geo-observability"), attr("deployment.environment.name", env.ENVIRONMENT)] },
        scopeSpans: [{
          scope: { name: "geo-observability.runner", version: "1" },
          spans: [{
            traceId,
            spanId: span.child ? (await digest(`${traceId}:engine`)).slice(0, 16) : rootId,
            ...(span.child ? { parentSpanId: rootId } : {}),
            name: span.name,
            kind: span.kind,
            flags: 1, // All exported spans are sampled; enables trace-linked metric exemplars.
            startTimeUnixNano: nano(span.start),
            endTimeUnixNano: nano(Math.max(span.end, span.start + 1)),
            attributes: [
              attr("geo.tenant_id", job.tenantId), attr("geo.project_id", job.projectId),
              attr("geo.prompt_id", job.promptId), attr("geo.run_id", job.runId), attr("geo.pass_id", job.passId),
              attr("geo.engine", job.engine), attr("geo.country", job.country), ...span.attributes,
            ],
            status: { code: span.failed ? 2 : 1 },
          }],
        }],
      }],
    };
    const configured = Number(env.OTEL_EXPORTER_OTLP_TIMEOUT || 2000);
    const timeout = Number.isFinite(configured) ? Math.min(5000, Math.max(250, configured)) : 2000;
    const response = await fetch(endpoint(env), {
      method: "POST", headers: headers(env), body: JSON.stringify(body),
      // Workers supports follow/manual only. Treat every redirect as a failed export below.
      signal: AbortSignal.timeout(timeout), redirect: "manual",
    });
    if (!response.ok) {
      console.warn("otel_export_failed", { reason: "http", status: response.status });
      await response.body?.cancel();
      return;
    }
    const text = await response.text();
    const result = text ? JSON.parse(text) as { partialSuccess?: { rejectedSpans?: string | number } } : {};
    if (Number(result.partialSuccess?.rejectedSpans || 0) > 0) console.warn("otel_export_failed", { reason: "partial_rejection" });
  } catch {
    // Keep failures visible in Workers logs without exposing auth headers, URLs or collector responses.
    console.warn("otel_export_failed", { reason: "transport_or_config" });
  }
}

/** Provider call span. Linked to the Workflow outcome via stable IDs, including across step replays. */
export async function exportRunSpan(env: Env, job: RunJob, answer: Omit<EngineAnswer, "raw"> & { engineStartedAt?: number; engineFinishedAt?: number }, costMicros: number): Promise<void> {
  const end = answer.engineFinishedAt ?? Date.now();
  await exportSpan(env, job, {
    name: `chat ${job.engine}`, kind: 3, child: true,
    start: answer.engineStartedAt ?? end - Math.max(answer.latencyMs, 1), end,
    attributes: [
      attr("gen_ai.operation.name", "chat"), attr("gen_ai.system", job.engine), attr("gen_ai.request.model", answer.model),
      attr("gen_ai.usage.input_tokens", answer.inputTokens), attr("gen_ai.usage.output_tokens", answer.outputTokens),
      attr("geo.cost_micros", costMicros), attr("geo.channel", answer.channel), attr("geo.citations", answer.citations.length),
      attr("cf.aig.log_id", answer.aigLogId ?? ""),
    ],
  });
}

/** One terminal outcome per Workflow; this drives run counts, failures and latency in Prometheus. */
export async function exportRunOutcome(env: Env, job: RunJob, outcome: "done" | "failed" | "skipped", startedAt: number): Promise<void> {
  await exportSpan(env, job, {
    name: "geo.run", kind: 1, start: startedAt, end: Date.now(), failed: outcome === "failed",
    attributes: [attr("geo.outcome", outcome)],
  });
}
