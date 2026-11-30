// Gateway classification: a committed registry plus a decision model that only
// proposes.
//
// The registry in harness/project.json is the decision of record. Rules fill in
// gateways the registry has not named yet. A decision model (Jev, or any
// OpenAI-compatible endpoint, or a CLI) may propose labels for whatever is left,
// but a proposal never becomes truth on its own: it is written to
// harness/.local/gateway-proposals.json and merged only by `gateways apply`.
//
// Nothing here sends prompt text, answers, citations or tenant records. The
// model sees gateway ids, model ids, providers and volume.
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { HARNESS_ROOT } from "./util.mjs";

export const ENVIRONMENTS = ["production", "staging", "development", "demo", "experiment", "unknown"];
export const PROPOSALS_PATH = join(HARNESS_ROOT, ".local", "gateway-proposals.json");

const MAX_LABEL = 40;
const MAX_TAGS = 6;
const MAX_TAG = 24;

// ── matching ────────────────────────────────────────────────────────────────

export function globToRegExp(pattern) {
  const body = String(pattern)
    .trim()
    .toLowerCase()
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${body}$`);
}

export function matchRule(gateway, rules = []) {
  const id = String(gateway ?? "").toLowerCase();
  if (!id) return null;
  return rules.find((rule) => rule?.match && globToRegExp(rule.match).test(id)) ?? null;
}

export function registryEntry(registry = [], gateway) {
  return registry.find((entry) => entry?.id === gateway) ?? null;
}

// ── deterministic decisions ─────────────────────────────────────────────────

export function ruleDecision({ gateway, registry = [], rules = [] }) {
  const entry = registryEntry(registry, gateway);
  if (entry) {
    return {
      gateway,
      label: entry.label ?? gateway,
      environment: entry.environment ?? "unknown",
      owner: entry.owner ?? null,
      tags: entry.tags ?? [],
      tracked: entry.tracked !== false,
      confidence: 1,
      rationale: "registry",
      source: "registry",
    };
  }
  const rule = matchRule(gateway, rules);
  if (!rule) return null;
  return {
    gateway,
    label: rule.label ?? gateway,
    environment: rule.environment ?? "unknown",
    owner: rule.owner ?? null,
    tags: rule.tags ?? [],
    tracked: rule.tracked !== false,
    confidence: 0.8,
    rationale: `rule ${rule.match}`,
    source: "rule",
  };
}

// ── observed traffic ────────────────────────────────────────────────────────

// Turns an aggregateAiGateway result into one row per gateway, carrying the
// model and provider ids that make classification possible.
export function observedFromAiGateway(ai) {
  if (!ai?.ok) return [];
  const byGateway = new Map();
  for (const row of ai.byGateway ?? []) {
    byGateway.set(row.gateway, {
      gateway: row.gateway,
      requests: row.requests ?? 0,
      tokens: row.tokens ?? 0,
      cost: row.cost ?? 0,
      models: new Set(),
      providers: new Set(),
    });
  }
  for (const row of ai.byModel ?? []) {
    const entry = byGateway.get(row.gateway);
    if (!entry) continue;
    if (row.model) entry.models.add(row.model);
    if (row.provider) entry.providers.add(row.provider);
  }
  return [...byGateway.values()]
    .map((entry) => ({
      gateway: entry.gateway,
      requests: entry.requests,
      tokens: entry.tokens,
      cost: Number(entry.cost.toFixed(4)),
      models: [...entry.models].sort(),
      providers: [...entry.providers].sort(),
    }))
    .sort((a, b) => b.tokens - a.tokens);
}

// ── decision model ──────────────────────────────────────────────────────────

export const SYSTEM_PROMPT = [
  "You classify Cloudflare AI Gateway identifiers for an observability dashboard.",
  "Reply with JSON only, no prose and no code fences.",
  'Shape: {"decisions":[{"gateway":"<id from input>","label":"<short human name>","environment":"<one of the allowed values>","owner":"<short handle or null>","tags":["<short lowercase tag>"],"tracked":true,"confidence":0.0,"rationale":"<one sentence>"}]}',
  "Rules:",
  "- Only classify gateways present in the input. Never invent one.",
  "- environment must be one of the allowed values given in the input.",
  "- Use the ids, model ids, providers and volume as evidence; do not guess an owner you cannot infer.",
  "- tracked=false means the gateway should not appear in usage reporting (tests, scratch, demos).",
  "- Keep label under 40 characters and tags under 24 characters, lowercase, dash-separated.",
  "- If the evidence is thin, set confidence below 0.5 and say so in rationale.",
].join("\n");

export function buildPrompt({ observed, registry = [], environments = ENVIRONMENTS }) {
  const known = registry.map((entry) => ({ gateway: entry.id, label: entry.label ?? null, environment: entry.environment ?? null }));
  return JSON.stringify(
    {
      allowedEnvironments: environments,
      existingRegistry: known,
      unclassified: observed.map((row) => ({
        gateway: row.gateway,
        models: row.models ?? [],
        providers: row.providers ?? [],
        requests: row.requests ?? 0,
        tokens: row.tokens ?? 0,
        cost: row.cost ?? 0,
      })),
    },
    null,
    2,
  );
}

function clampConfidence(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return 0.5;
  return Math.min(1, Math.max(0, Number(number.toFixed(2))));
}

function cleanTag(value) {
  const tag = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_TAG);
  return tag || null;
}

// Rejects anything the model invents. Unknown gateways, unknown environments,
// oversized fields and non-booleans are dropped, never coerced.
export function normalizeDecision(raw, { allowed = [], environments = ENVIRONMENTS } = {}) {
  if (!raw || typeof raw !== "object") return null;
  const gateway = typeof raw.gateway === "string" ? raw.gateway.trim() : "";
  if (!gateway || (allowed.length && !allowed.includes(gateway))) return null;

  const environment = environments.includes(raw.environment) ? raw.environment : "unknown";
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim().slice(0, MAX_LABEL) : gateway;
  const owner = typeof raw.owner === "string" && raw.owner.trim() ? raw.owner.trim().slice(0, 40) : null;
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map(cleanTag).filter(Boolean))].slice(0, MAX_TAGS)
    : [];
  const tracked = typeof raw.tracked === "boolean" ? raw.tracked : true;
  const rationale = typeof raw.rationale === "string" ? raw.rationale.trim().slice(0, 240) : "";

  return {
    gateway,
    label,
    environment,
    owner,
    tags,
    tracked,
    confidence: clampConfidence(raw.confidence),
    rationale,
    source: "model",
  };
}

function parseJsonLoose(text) {
  const trimmed = String(text ?? "").trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/```$/, "").trim();
  try {
    return JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf("{");
    const end = unfenced.lastIndexOf("}");
    if (start < 0 || end <= start) return null;
    try {
      return JSON.parse(unfenced.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

export function decisionsFromResponse(payload, { allowed = [], environments = ENVIRONMENTS } = {}) {
  const list = Array.isArray(payload) ? payload : (payload?.decisions ?? []);
  const decisions = [];
  for (const item of list) {
    const decision = normalizeDecision(item, { allowed, environments });
    if (decision) decisions.push(decision);
  }
  return decisions;
}

// OpenAI-compatible /chat/completions. The endpoint is named by config, so the
// same adapter serves Jev, Workers AI through AI Gateway, or anything else that
// speaks the same shape.
export async function decideWithModel({ observed, registry = [], config = {}, env = process.env, fetchImpl = fetch }) {
  const baseUrl = config.baseUrl ?? env[config.baseUrlEnv ?? "JEV_BASE_URL"];
  const apiKey = config.apiKey ?? env[config.apiKeyEnv ?? "JEV_API_KEY"];
  const model = config.model ?? "jev";

  if (!baseUrl) {
    return { ok: false, decisions: [], error: `No decision model endpoint. Set ${config.baseUrlEnv ?? "JEV_BASE_URL"}.` };
  }
  if (!observed.length) return { ok: true, decisions: [], error: null };

  const endpoint = new URL("chat/completions", baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`).toString();
  const allowed = observed.map((row) => row.gateway);

  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: SYSTEM_PROMPT },
          { role: "user", content: buildPrompt({ observed, registry }) },
        ],
      }),
      redirect: "manual",
      signal: AbortSignal.timeout(45_000),
    });
  } catch (error) {
    return { ok: false, decisions: [], error: `Decision model unreachable: ${error?.message ?? error}` };
  }

  if (response.status >= 300 && response.status < 400) {
    return { ok: false, decisions: [], error: "Decision model redirected; refusing to follow." };
  }
  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 200);
    return { ok: false, decisions: [], error: `Decision model HTTP ${response.status}: ${detail}` };
  }

  const body = await response.json().catch(() => null);
  const content = body?.choices?.[0]?.message?.content ?? body?.response ?? null;
  // Some gateways return the decision object directly instead of a chat envelope.
  const parsed = content === null ? (body?.decisions ? body : null) : parseJsonLoose(content);
  if (!parsed) return { ok: false, decisions: [], error: "Decision model returned no JSON." };

  return { ok: true, decisions: decisionsFromResponse(parsed, { allowed }), error: null };
}

// Any CLI that reads JSON on stdin and writes JSON on stdout.
export function decideWithCommand({ observed, registry = [], config = {}, env = process.env }) {
  const command = config.command ?? env[config.commandEnv ?? "JEV_COMMAND"];
  if (!command) {
    return { ok: false, decisions: [], error: `No decision command. Set ${config.commandEnv ?? "JEV_COMMAND"}.` };
  }
  if (!observed.length) return { ok: true, decisions: [], error: null };

  const payload = buildPrompt({ observed, registry });
  const result = spawnSync(command, {
    shell: true,
    input: payload,
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error) return { ok: false, decisions: [], error: `Decision command failed: ${result.error.message}` };
  if (result.status !== 0) {
    return { ok: false, decisions: [], error: `Decision command exit ${result.status}: ${(result.stderr ?? "").slice(0, 200)}` };
  }
  const parsed = parseJsonLoose(result.stdout);
  if (!parsed) return { ok: false, decisions: [], error: "Decision command returned no JSON." };
  return { ok: true, decisions: decisionsFromResponse(parsed, { allowed: observed.map((row) => row.gateway) }), error: null };
}

// ── one pass over observed traffic ──────────────────────────────────────────

export async function classifyObserved({ observed = [], registry = [], rules = [], config = {}, env = process.env, fetchImpl = fetch }) {
  const decisions = [];
  const unresolved = [];

  for (const row of observed) {
    const decision = ruleDecision({ gateway: row.gateway, registry, rules });
    if (decision) decisions.push(decision);
    else unresolved.push(row);
  }

  const decider = config.decider ?? "rules";
  let modelResult = { ok: true, decisions: [], error: null };
  if (unresolved.length && decider !== "rules") {
    const budget = Number(config.maxGateways ?? 40);
    const batch = unresolved.slice(0, Number.isFinite(budget) && budget > 0 ? budget : 40);
    modelResult =
      decider === "command"
        ? decideWithCommand({ observed: batch, registry, config, env })
        : await decideWithModel({ observed: batch, registry, config, env, fetchImpl });
    decisions.push(...modelResult.decisions);
  }

  const placed = new Set(decisions.map((decision) => decision.gateway));
  return {
    decisions: decisions.sort((a, b) => a.gateway.localeCompare(b.gateway)),
    unresolved: observed.filter((row) => !placed.has(row.gateway)),
    decider,
    model: { ok: modelResult.ok, error: modelResult.error },
  };
}

// ── proposals ───────────────────────────────────────────────────────────────

export function writeProposals(proposals, path = PROPOSALS_PATH) {
  mkdirSync(dirname(path), { recursive: true });
  const body = { generatedAt: new Date().toISOString(), proposals };
  writeFileSync(path, `${JSON.stringify(body, null, 2)}\n`);
  return path;
}

export function readProposals(path = PROPOSALS_PATH) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

// Merges accepted proposals into the registry. Existing ids are updated only
// when `overwrite` is set, so a model proposal cannot silently rewrite a
// decision a human already made.
export function mergeRegistry({ registry = [], decisions = [], overwrite = false }) {
  const next = registry.map((entry) => ({ ...entry }));
  const index = new Map(next.map((entry) => [entry.id, entry]));
  const added = [];
  const updated = [];
  const skipped = [];

  for (const decision of decisions) {
    const existing = index.get(decision.gateway);
    const shaped = {
      id: decision.gateway,
      label: decision.label,
      environment: decision.environment,
      owner: decision.owner ?? null,
      tags: decision.tags ?? [],
      tracked: decision.tracked !== false,
    };
    if (!existing) {
      next.push(shaped);
      index.set(shaped.id, shaped);
      added.push(shaped.id);
    } else if (overwrite) {
      Object.assign(existing, shaped);
      updated.push(shaped.id);
    } else {
      skipped.push(shaped.id);
    }
  }

  next.sort((a, b) => String(a.id).localeCompare(String(b.id)));
  return { registry: next, added, updated, skipped };
}
