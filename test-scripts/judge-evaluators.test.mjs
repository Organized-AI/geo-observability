import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { claimVerdicts, direction, noTrackedInOther, otherBrandsRecall, sentimentDirection, summarise, validReply } from "../scripts/lib/judge-evaluators.mjs";

const reply = {
  sentiments: [{ brand: "northwind crm", score: 82 }, { brand: "Brightdesk", score: 45 }],
  other_brands: ["CallHarbor Inc"],
  attributes: [], objections: [],
  claims: [{ brand: "Northwind CRM", claim: "Starts at $49 per user", verdict: "conflicts" }, { brand: "Northwind CRM", claim: "Integrates with Slack", verdict: "unchecked" }],
};
const inputs = { brands: ["Northwind CRM", "Brightdesk"] };

test("direction leaves a neutral band around 50", () => {
  assert.deepEqual([100, 60, 59, 41, 40, 0].map(direction), ["positive", "positive", "neutral", "neutral", "negative", "negative"]);
});

test("sentiment is matched by brand whatever the case, as a share of the brands checked", () => {
  assert.equal(sentimentDirection(reply, { sentiment: { "Northwind CRM": "positive", Brightdesk: "negative" } }), 0.5);
  assert.equal(sentimentDirection(reply, { sentiment: {} }), null);
  assert.equal(sentimentDirection(null, { sentiment: { Brightdesk: "neutral" } }), 0);
});

test("other brands are found by name, and a tracked brand among them is an error", () => {
  assert.equal(otherBrandsRecall(reply, { other_brands: ["CallHarbor", "Salesgrid"] }), 0.5);
  assert.equal(noTrackedInOther(reply, {}, inputs), 1);
  assert.equal(noTrackedInOther({ ...reply, other_brands: ["brightdesk"] }, {}, inputs), 0);
});

test("a claim counts only with the expected verdict", () => {
  assert.equal(claimVerdicts(reply, { conflicts: ["49"], matches: ["Slack"] }), 0.5);
  assert.equal(claimVerdicts(reply, { conflicts: [], matches: [] }), null);
});

test("an unreadable reply scores zero and means skip rows with nothing to check", () => {
  assert.equal(validReply(null), 0);
  const mean = summarise([{ scores: { valid_reply: 1, sentiment_direction: 1, claim_verdicts: null } }, { scores: { valid_reply: 0, sentiment_direction: 0, claim_verdicts: null } }]);
  assert.equal(mean.valid_reply, 0.5);
  assert.equal(mean.claim_verdicts, null);
});

test("every dataset example has the fields the evaluators read", () => {
  const dataset = JSON.parse(readFileSync(new URL("../evals/judge-dataset.json", import.meta.url), "utf8"));
  assert.ok(dataset.examples.length >= 6);
  for (const { inputs: i, outputs: o } of dataset.examples) {
    assert.ok(i.answer && Array.isArray(i.brands) && Array.isArray(i.facts));
    assert.ok(o.sentiment && Array.isArray(o.other_brands) && Array.isArray(o.conflicts) && Array.isArray(o.matches));
    for (const brand of Object.keys(o.sentiment)) assert.ok(i.brands.includes(brand), `${brand} is tracked`);
  }
});
