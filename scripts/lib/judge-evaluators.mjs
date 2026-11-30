// Scores for one judge reply against one dataset example. Each returns a number from 0 to 1, or null when
// the example has nothing to check for that score. `judge` is the parsed reply (normaliseJudge), or null.

const lower = (s) => String(s).toLowerCase();

/** Sentiment scores run 0-100 with 50 neutral. The dataset only says which side of neutral a brand is on. */
export function direction(score) {
  if (score >= 60) return "positive";
  if (score <= 40) return "negative";
  return "neutral";
}

export function validReply(judge) {
  return judge ? 1 : 0;
}

export function sentimentDirection(judge, expected) {
  const brands = Object.keys(expected.sentiment ?? {});
  if (!brands.length) return null;
  if (!judge) return 0;
  const right = brands.filter((brand) => {
    const found = judge.sentiments.find((s) => lower(s.brand) === lower(brand));
    return found && direction(found.score) === expected.sentiment[brand];
  });
  return right.length / brands.length;
}

export function otherBrandsRecall(judge, expected) {
  const wanted = expected.other_brands ?? [];
  if (!wanted.length) return null;
  if (!judge) return 0;
  const got = judge.other_brands.map(lower);
  return wanted.filter((brand) => got.some((g) => g.includes(lower(brand)))).length / wanted.length;
}

/** A tracked brand listed as a new brand would be counted twice in share of voice. */
export function noTrackedInOther(judge, _expected, inputs) {
  if (!judge) return 0;
  const tracked = inputs.brands.map(lower);
  return judge.other_brands.some((b) => tracked.includes(lower(b))) ? 0 : 1;
}

export function claimVerdicts(judge, expected) {
  const checks = [...(expected.conflicts ?? []).map((k) => [k, "conflicts"]), ...(expected.matches ?? []).map((k) => [k, "matches"])];
  if (!checks.length) return null;
  if (!judge) return 0;
  const right = checks.filter(([keyword, verdict]) => judge.claims.some((c) => lower(c.claim).includes(lower(keyword)) && c.verdict === verdict));
  return right.length / checks.length;
}

export const EVALUATORS = {
  valid_reply: validReply,
  sentiment_direction: sentimentDirection,
  other_brands_recall: otherBrandsRecall,
  no_tracked_in_other: noTrackedInOther,
  claim_verdicts: claimVerdicts,
};

/** Mean of each score over the rows that had something to check. */
export function summarise(rows) {
  const out = {};
  for (const key of Object.keys(EVALUATORS)) {
    const values = rows.map((row) => row.scores[key]).filter((v) => v !== null && v !== undefined);
    out[key] = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
  }
  return out;
}
