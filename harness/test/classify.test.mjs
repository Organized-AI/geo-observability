// Gateway classification: rules, the decision model adapter, and proposals.
//
// The invariant under test throughout: a model may propose, never decide.
import test from "node:test";
import assert from "node:assert/strict";
import {
  ENVIRONMENTS,
  classifyObserved,
  decideWithCommand,
  decideWithModel,
  decisionsFromResponse,
  globToRegExp,
  matchRule,
  mergeRegistry,
  normalizeDecision,
  observedFromAiGateway,
  ruleDecision,
} from "../lib/classify.mjs";

const registry = [
  { id: "geo-observability", label: "App · production", environment: "production", owner: "jordan", tags: ["app"], tracked: true },
  { id: "old-gateway", label: "Retired", environment: "production", tracked: false },
];

const rules = [
  { match: "*-staging", environment: "staging", tags: ["staging"] },
  { match: "jev-*", owner: "jordan", tags: ["jev"] },
  { match: "*-scratch*", tracked: false, tags: ["scratch"] },
];

test("globToRegExp anchors and escapes", () => {
  assert.equal(globToRegExp("geo-*").test("geo-observability"), true);
  assert.equal(globToRegExp("geo-*").test("xgeo-observability"), false);
  assert.equal(globToRegExp("*-staging").test("app-staging"), true);
  assert.equal(globToRegExp("a.b").test("axb"), false);
});

test("matchRule picks the first matching rule", () => {
  assert.equal(matchRule("app-staging", rules).environment, "staging");
  assert.equal(matchRule("jev-gateway", rules).owner, "jordan");
  assert.equal(matchRule("nothing-here", rules), null);
  assert.equal(matchRule("", rules), null);
});

test("the registry outranks a rule", () => {
  const decision = ruleDecision({ gateway: "geo-observability", registry, rules: [{ match: "geo-*", environment: "experiment" }] });
  assert.equal(decision.source, "registry");
  assert.equal(decision.environment, "production");
  assert.equal(decision.confidence, 1);
});

test("a rule can ignore a gateway without deleting it", () => {
  const decision = ruleDecision({ gateway: "load-scratch-1", registry, rules });
  assert.equal(decision.tracked, false);
  assert.equal(decision.source, "rule");
});

test("unregistered gateways with no rule stay unresolved", () => {
  assert.equal(ruleDecision({ gateway: "mystery", registry, rules }), null);
});

test("normalizeDecision rejects gateways the model invented", () => {
  assert.equal(normalizeDecision({ gateway: "not-in-input", label: "X" }, { allowed: ["a"] }), null);
  assert.equal(normalizeDecision({ gateway: "" }, { allowed: ["a"] }), null);
  assert.equal(normalizeDecision(null, { allowed: ["a"] }), null);
});

test("normalizeDecision coerces only what is safe", () => {
  const decision = normalizeDecision(
    {
      gateway: "a",
      label: "  Very long label that should be trimmed to forty characters or less  ",
      environment: "production-ish",
      owner: "  ",
      tags: ["Prod", "two words", "UPPER", "ok-tag", "dup", "dup", "extra", "extra2"],
      tracked: "yes",
      confidence: 7,
      rationale: "because",
      secrets: "ignore me",
    },
    { allowed: ["a"] },
  );
  assert.equal(decision.environment, "unknown");
  assert.equal(decision.owner, null);
  assert.ok(decision.label.length <= 40);
  assert.deepEqual(decision.tags, ["prod", "two-words", "upper", "ok-tag", "dup", "extra"]);
  assert.equal(decision.tracked, true);
  assert.equal(decision.confidence, 1);
  assert.equal(decision.source, "model");
  assert.equal(decision.secrets, undefined);
});

test("normalizeDecision keeps a real boolean tracked flag", () => {
  const decision = normalizeDecision({ gateway: "a", tracked: false }, { allowed: ["a"] });
  assert.equal(decision.tracked, false);
});

test("decisionsFromResponse drops unknown gateways but keeps the rest", () => {
  const decisions = decisionsFromResponse(
    { decisions: [{ gateway: "a", label: "A" }, { gateway: "ghost", label: "G" }] },
    { allowed: ["a"] },
  );
  assert.equal(decisions.length, 1);
  assert.equal(decisions[0].gateway, "a");
});

test("observedFromAiGateway groups models and providers per gateway", () => {
  const observed = observedFromAiGateway({
    ok: true,
    byGateway: [
      { gateway: "jev-gateway", requests: 10, tokens: 100, cost: 1.23456 },
      { gateway: "default", requests: 2, tokens: 5, cost: 0 },
    ],
    byModel: [
      { gateway: "jev-gateway", model: "jev-1.14.0", provider: "custom-jev" },
      { gateway: "jev-gateway", model: "jev-1.13.0", provider: "custom-jev" },
      { gateway: "default", model: "gpt-5-mini", provider: "openai" },
    ],
  });
  assert.equal(observed.length, 2);
  assert.deepEqual(observed[0].models, ["jev-1.13.0", "jev-1.14.0"]);
  assert.deepEqual(observed[0].providers, ["custom-jev"]);
  assert.equal(observed[0].cost, 1.2346);
  assert.equal(observed[0].gateway, "jev-gateway");
});

test("observedFromAiGateway returns nothing for a failed query", () => {
  assert.deepEqual(observedFromAiGateway({ ok: false, error: "nope" }), []);
});

function fakeFetch(payload, { status = 200, headers = {} } = {}) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init });
    return new Response(typeof payload === "string" ? payload : JSON.stringify(payload), { status, headers });
  };
  impl.calls = calls;
  return impl;
}

const observed = [{ gateway: "mystery", models: ["jev-1.14.0"], providers: ["custom-jev"], requests: 5, tokens: 50, cost: 0.1 }];

test("the decision model is not called without an endpoint", async () => {
  const result = await decideWithModel({ observed, config: { baseUrlEnv: "MISSING_URL" }, env: {} });
  assert.equal(result.ok, false);
  assert.match(result.error, /MISSING_URL/);
});

test("the decision model posts to an OpenAI-compatible endpoint", async () => {
  const fetchImpl = fakeFetch({
    choices: [{ message: { content: JSON.stringify({ decisions: [{ gateway: "mystery", label: "Jev scratch", environment: "experiment", tracked: false, confidence: 0.4 }] }) } }],
  });
  const result = await decideWithModel({
    observed,
    config: { baseUrl: "https://example.test/v1/custom-jev", apiKey: "k", model: "jev-1.14.0" },
    env: {},
    fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.decisions[0].label, "Jev scratch");
  assert.equal(result.decisions[0].tracked, false);
  assert.equal(fetchImpl.calls[0].url, "https://example.test/v1/custom-jev/chat/completions");
  assert.equal(fetchImpl.calls[0].init.headers.Authorization, "Bearer k");
  const body = JSON.parse(fetchImpl.calls[0].init.body);
  assert.equal(body.model, "jev-1.14.0");
  assert.equal(body.temperature, 0);
});

test("the decision model never follows a redirect", async () => {
  const fetchImpl = fakeFetch("", { status: 302, headers: { Location: "https://elsewhere.test" } });
  const result = await decideWithModel({ observed, config: { baseUrl: "https://example.test", apiKey: null }, env: {}, fetchImpl });
  assert.equal(result.ok, false);
  assert.match(result.error, /redirect/i);
});

test("the decision model fails loudly on junk instead of guessing", async () => {
  const fetchImpl = fakeFetch({ choices: [{ message: { content: "I cannot help with that." } }] });
  const result = await decideWithModel({ observed, config: { baseUrl: "https://example.test" }, env: {}, fetchImpl });
  assert.equal(result.ok, false);
  assert.match(result.error, /no JSON/i);
});

test("a command decider reads stdin and returns decisions", () => {
  const result = decideWithCommand({
    observed,
    config: { command: `${process.execPath} -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>process.stdout.write(JSON.stringify({decisions:[{gateway:'mystery',label:'From CLI',environment:'production',confidence:0.9}]})))"` },
    env: {},
  });
  assert.equal(result.ok, true);
  assert.equal(result.decisions[0].label, "From CLI");
});

test("classifyObserved places registry and rules without calling the model", async () => {
  const fetchImpl = fakeFetch({ decisions: [] });
  const result = await classifyObserved({
    observed: [
      { gateway: "geo-observability", models: [], providers: [], requests: 1, tokens: 1, cost: 0 },
      { gateway: "app-staging", models: [], providers: [], requests: 1, tokens: 1, cost: 0 },
      { gateway: "mystery", models: [], providers: [], requests: 1, tokens: 1, cost: 0 },
    ],
    registry,
    rules,
    config: { decider: "rules" },
    fetchImpl,
  });
  assert.deepEqual(result.decisions.map((decision) => decision.gateway), ["app-staging", "geo-observability"]);
  assert.deepEqual(result.unresolved.map((row) => row.gateway), ["mystery"]);
  assert.equal(fetchImpl.calls.length, 0);
});

test("classifyObserved only sends unresolved gateways to the model", async () => {
  const fetchImpl = fakeFetch({ decisions: [{ gateway: "mystery", label: "Model guess", environment: "experiment", confidence: 0.3 }] });
  const result = await classifyObserved({
    observed: [
      { gateway: "geo-observability", models: [], providers: [], requests: 1, tokens: 1, cost: 0 },
      { gateway: "mystery", models: ["jev-1.14.0"], providers: ["custom-jev"], requests: 1, tokens: 1, cost: 0 },
    ],
    registry,
    rules,
    config: { decider: "openai", baseUrl: "https://example.test" },
    fetchImpl,
  });
  assert.equal(fetchImpl.calls.length, 1);
  const sent = JSON.parse(JSON.parse(fetchImpl.calls[0].init.body).messages[1].content);
  assert.deepEqual(sent.unclassified.map((row) => row.gateway), ["mystery"]);
  assert.deepEqual(sent.existingRegistry.map((row) => row.gateway), ["geo-observability", "old-gateway"]);
  assert.equal(result.decisions.find((decision) => decision.gateway === "mystery").source, "model");
});

test("mergeRegistry adds new ids and refuses to rewrite human decisions", () => {
  const decisions = [
    { gateway: "mystery", label: "Jev scratch", environment: "experiment", tags: ["jev"], tracked: false },
    { gateway: "geo-observability", label: "Model rename", environment: "experiment", tags: [], tracked: true },
  ];
  const kept = mergeRegistry({ registry, decisions });
  assert.deepEqual(kept.added, ["mystery"]);
  assert.deepEqual(kept.skipped, ["geo-observability"]);
  assert.equal(kept.registry.find((entry) => entry.id === "geo-observability").label, "App · production");

  const replaced = mergeRegistry({ registry, decisions, overwrite: true });
  assert.deepEqual(replaced.updated, ["geo-observability"]);
  assert.equal(replaced.registry.find((entry) => entry.id === "geo-observability").label, "Model rename");
});

test("every allowed environment is a value the dashboard can render", () => {
  for (const environment of ENVIRONMENTS) assert.equal(typeof environment, "string");
  assert.ok(ENVIRONMENTS.includes("unknown"));
});
