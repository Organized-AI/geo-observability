import type { Env } from "../env";
import { SCHEMA, judgePrompt, normaliseJudge, type JudgeResult } from "./prompt";

export { judgePrompt, normaliseJudge, type JudgeResult } from "./prompt";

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
        messages: [{ role: "user", content: judgePrompt(answer, brandNames, ownBrand, facts) }],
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
