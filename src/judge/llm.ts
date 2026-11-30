import type { Env } from "../env";
import { SCHEMA, judgePrompt, normaliseJudge, usableInstructions, type JudgeResult } from "./prompt";

export { judgePrompt, normaliseJudge, type JudgeResult } from "./prompt";

export const JUDGE_INSTRUCTIONS_KEY = "judge:instructions";

/**
 * Judge instructions published from LangSmith Prompt Hub by `npm run prompt:judge -- pull --apply`.
 * Returns undefined, which means the built-in instructions, when nothing usable is stored or KV fails.
 */
export async function storedInstructions(env: Env): Promise<string | undefined> {
  try {
    const stored = await env.CONFIG.get<{ text?: unknown }>(JUDGE_INSTRUCTIONS_KEY, { type: "json", cacheTtl: 300 });
    return usableInstructions(stored?.text) ?? undefined;
  } catch {
    return undefined;
  }
}

export async function runJudge(
  env: Env,
  answer: string,
  brandNames: string[],
  ownBrand: string | null,
  facts: string[],
  meta: { tenant: string; project: string; run: string },
): Promise<JudgeResult | null> {
  if (!env.AI) return null;
  try {
    const out = (await env.AI.run(
      env.JUDGE_MODEL as keyof AiModels,
      {
        messages: [{ role: "user", content: judgePrompt(answer, brandNames, ownBrand, facts, await storedInstructions(env)) }],
        response_format: { type: "json_schema", json_schema: SCHEMA },
        max_tokens: 1200,
        temperature: 0,
      } as never,
      { gateway: { id: env.AI_GATEWAY_ID, metadata: { tenant: meta.tenant, project: meta.project, engine: "judge", run: meta.run } } } as never,
    )) as { response?: unknown };
    return normaliseJudge(out?.response ?? out);
  } catch (e) {
    console.warn("judge failed", (e as Error).message);
    return null;
  }
}
