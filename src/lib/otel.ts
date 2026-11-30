import type { Env, RunJob } from "../env";
import type { EngineAnswer } from "../engines/types";

type Attribute = { key: string; value: { stringValue: string } | { intValue: string } | { doubleValue: number } };
const attr = (key: string, value: string | number): Attribute => ({
  key,
  value: typeof value === "string" ? { stringValue: value } : Number.isInteger(value) ? { intValue: String(value) } : { doubleValue: value },
});
const nano = (ms: number) => String(BigInt(Math.trunc(ms)) * 1_000_000n);

function collectorEnabled(env: Env): boolean {
  return !!(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_URL || env.OTEL_EXPORTER_OTLP_ENDPOINT);
}

/** LangSmith is a second, independent destination. It is on when a LangSmith API key is set. */
export function langsmithEnabled(env: Env): boolean {
  return !!env.LANGSMITH_API_KEY;
}

export function telemetryEnabled(env: Env): boolean {
  return collectorEnabled(env) || langsmithEnabled(env);
}

/** Prompt and answer text leave for LangSmith only when this is switched on. Ids, models, tokens and cost always go. */
export function langsmithCapturesContent(env: Env): boolean {
  return langsmithEnabled(env) && env.LANGSMITH_CAPTURE_CONTENT === "true";
}

function secure(url: URL, env: Env): boolean {
  return !url.username && !url.password && (url.protocol === "https:" || (env.ENVIRONMENT === "development" && url.protocol === "http:"));
}

function endpoint(env: Env): string {
  const url = new URL(env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT || env.OTEL_EXPORTER_URL || `${env.OTEL_EXPORTER_OTLP_ENDPOINT!.replace(/\/+$/, "")}/v1/traces`);
  if (!secure(url, env)) throw new Error("Invalid telemetry endpoint");
  return url.href;
}

/** LangSmith's OTLP address is its API URL plus /otel, and the exporter adds /v1/traces. */
function langsmithEndpoint(env: Env): string {
  const url = new URL(`${(env.LANGSMITH_ENDPOINT || "https://api.smith.langchain.com").replace(/\/+$/, "")}/otel/v1/traces`);
  if (!secure(url, env)) throw new Error("Invalid LangSmith endpoint");
  return url.href;
}

function langsmithHeaders(env: Env): Headers {
  return new Headers({ "x-api-key": env.LANGSMITH_API_KEY!, "Langsmith-Project": env.LANGSMITH_PROJECT || "geo-observability", "content-type": "application/json" });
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

type SpanPart = "run" | "engine" | "judge";
interface SpanInput {
  name: string;
  kind: number;
  part: SpanPart;
  start: number;
  end: number;
  attributes: Attribute[];
  failed?: boolean;
  /** LangSmith run type for this span. */
  runType: "chain" | "llm";
  /** Text for LangSmith only, and only when content capture is on. Never sent to the collector. */
  content?: { input?: string; output?: string };
}

const MAX_CONTENT = 32_000;

/** What LangSmith reads on top of the shared attributes: a run type, searchable metadata and, if allowed, the text. */
function langsmithAttributes(env: Env, job: RunJob, span: SpanInput): Attribute[] {
  const out = [
    attr("langsmith.span.kind", span.runType),
    attr("langsmith.metadata.tenant_id", job.tenantId), attr("langsmith.metadata.project_id", job.projectId),
    attr("langsmith.metadata.prompt_id", job.promptId), attr("langsmith.metadata.run_id", job.runId),
    attr("langsmith.metadata.pass_id", job.passId), attr("langsmith.metadata.engine", job.engine),
    attr("langsmith.metadata.country", job.country), attr("langsmith.metadata.environment", env.ENVIRONMENT),
  ];
  if (!langsmithCapturesContent(env) || !span.content) return out;
  const { input, output } = span.content;
  if (span.runType === "llm") {
    if (input) out.push(attr("gen_ai.prompt.0.role", "user"), attr("gen_ai.prompt.0.content", input.slice(0, MAX_CONTENT)));
    if (output) out.push(attr("gen_ai.completion.0.role", "assistant"), attr("gen_ai.completion.0.content", output.slice(0, MAX_CONTENT)));
  } else {
    if (input) out.push(attr("input.value", input.slice(0, MAX_CONTENT)));
    if (output) out.push(attr("output.value", output.slice(0, MAX_CONTENT)));
  }
  return out;
}

/** One POST. Failures are logged by name only: no auth headers, URLs, bodies or responses. */
async function send(env: Env, event: "otel_export_failed" | "langsmith_export_failed", target: () => { url: string; headers: Headers }, body: unknown): Promise<void> {
  try {
    const { url, headers } = target();
    const configured = Number(env.OTEL_EXPORTER_OTLP_TIMEOUT || 2000);
    const timeout = Number.isFinite(configured) ? Math.min(5000, Math.max(250, configured)) : 2000;
    const response = await fetch(url, {
      method: "POST", headers, body: JSON.stringify(body),
      // Workers supports follow/manual only. Treat every redirect as a failed export below.
      signal: AbortSignal.timeout(timeout), redirect: "manual",
    });
    if (!response.ok) {
      console.warn(event, { reason: "http", status: response.status });
      await response.body?.cancel();
      return;
    }
    const text = await response.text();
    const result = text ? JSON.parse(text) as { partialSuccess?: { rejectedSpans?: string | number } } : {};
    if (Number(result.partialSuccess?.rejectedSpans || 0) > 0) console.warn(event, { reason: "partial_rejection" });
  } catch {
    // Keep failures visible in Workers logs without exposing auth headers, URLs or responses.
    console.warn(event, { reason: "transport_or_config" });
  }
}

/**
 * OTLP/HTTP JSON. Best effort only. The collector never receives prompts, answers, URLs, credentials or
 * exception messages. LangSmith receives the same span plus its own attributes, and text only when
 * LANGSMITH_CAPTURE_CONTENT is "true".
 */
async function exportSpan(env: Env, job: RunJob, span: SpanInput): Promise<void> {
  if (!telemetryEnabled(env)) return;
  const traceId = (await digest(`${job.tenantId}:${job.runId}:${job.passId}`)).slice(0, 32);
  const rootId = (await digest(`${traceId}:run`)).slice(0, 16);
  const spanId = span.part === "run" ? rootId : (await digest(`${traceId}:${span.part}`)).slice(0, 16);
  const body = (extra: Attribute[]) => ({
    resourceSpans: [{
      resource: { attributes: [attr("service.name", env.OTEL_SERVICE_NAME || "geo-observability"), attr("deployment.environment.name", env.ENVIRONMENT)] },
      scopeSpans: [{
        scope: { name: "geo-observability.runner", version: "1" },
        spans: [{
          traceId,
          spanId,
          ...(span.part === "run" ? {} : { parentSpanId: rootId }),
          name: span.name,
          kind: span.kind,
          flags: 1, // All exported spans are sampled; enables trace-linked metric exemplars.
          startTimeUnixNano: nano(span.start),
          endTimeUnixNano: nano(Math.max(span.end, span.start + 1)),
          attributes: [
            attr("geo.tenant_id", job.tenantId), attr("geo.project_id", job.projectId),
            attr("geo.prompt_id", job.promptId), attr("geo.run_id", job.runId), attr("geo.pass_id", job.passId),
            attr("geo.engine", job.engine), attr("geo.country", job.country), ...span.attributes, ...extra,
          ],
          status: { code: span.failed ? 2 : 1 },
        }],
      }],
    }],
  });
  const sends: Promise<void>[] = [];
  if (collectorEnabled(env)) sends.push(send(env, "otel_export_failed", () => ({ url: endpoint(env), headers: headers(env) }), body([])));
  if (langsmithEnabled(env)) sends.push(send(env, "langsmith_export_failed", () => ({ url: langsmithEndpoint(env), headers: langsmithHeaders(env) }), body(langsmithAttributes(env, job, span))));
  await Promise.all(sends);
}

/** Provider call span. Linked to the Workflow outcome via stable IDs, including across step replays. */
export async function exportRunSpan(env: Env, job: RunJob, answer: Omit<EngineAnswer, "raw"> & { prompt?: string; engineStartedAt?: number; engineFinishedAt?: number }, costMicros: number): Promise<void> {
  const end = answer.engineFinishedAt ?? Date.now();
  await exportSpan(env, job, {
    name: `chat ${job.engine}`, kind: 3, part: "engine", runType: "llm",
    content: { input: answer.prompt, output: answer.text },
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
    name: "geo.run", kind: 1, part: "run", runType: "chain", start: startedAt, end: Date.now(), failed: outcome === "failed",
    attributes: [attr("geo.outcome", outcome)],
  });
}

/** The judge call that scores an answer. Its input is the answer text and its output the judge's JSON. */
export async function exportJudgeSpan(env: Env, job: RunJob, judged: { mode: "llm" | "rules"; startedAt: number; finishedAt: number; input?: string; output?: string }): Promise<void> {
  await exportSpan(env, job, {
    name: "judge", kind: 3, part: "judge", runType: "llm", start: judged.startedAt, end: judged.finishedAt,
    content: { input: judged.input, output: judged.output },
    attributes: [
      attr("gen_ai.operation.name", "chat"), attr("gen_ai.system", "workers-ai"), attr("gen_ai.request.model", env.JUDGE_MODEL ?? ""),
      attr("geo.judge_mode", judged.mode),
    ],
  });
}
