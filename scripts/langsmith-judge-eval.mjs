// Score the judge against evals/judge-dataset.json with the prompt and parser the Worker uses.
//
//   npm run eval:judge                  score locally, print a table
//   npm run eval:judge -- --upload      also record the dataset and the experiment in LangSmith
//   npm run eval:judge -- --model @cf/meta/llama-3.1-8b-instruct
//
// The judge model is called on Workers AI with CLOUDFLARE_API_TOKEN, or the local wrangler login.
// --upload needs LANGSMITH_API_KEY. The examples use invented brands, so nothing here is client data.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { SCHEMA, judgePrompt, normaliseJudge } from "../src/judge/prompt.ts";
import { EVALUATORS, summarise } from "./lib/judge-evaluators.mjs";

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);

const dataset = JSON.parse(readFileSync(new URL("../evals/judge-dataset.json", import.meta.url), "utf8"));
const wrangler = readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8");
const model = option("--model") ?? wrangler.match(/"JUDGE_MODEL":\s*"([^"]+)"/)?.[1];
const accountId = process.env.CLOUDFLARE_ACCOUNT_ID ?? JSON.parse(readFileSync(new URL("../harness/project.json", import.meta.url), "utf8")).environments.production.account.id;
if (!model) throw new Error("No judge model. Pass --model or set JUDGE_MODEL in wrangler.jsonc.");

function cloudflareToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  try {
    return execFileSync("npx", ["wrangler", "auth", "token"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim().split("\n").pop();
  } catch {
    throw new Error("No Cloudflare credential. Set CLOUDFLARE_API_TOKEN or run `npx wrangler login`.");
  }
}
const token = cloudflareToken();

/** The same request the Worker makes through its AI binding, sent to the Workers AI REST API. */
async function judge(inputs) {
  const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      messages: [{ role: "user", content: judgePrompt(inputs.answer, inputs.brands, inputs.own_brand, inputs.facts) }],
      response_format: { type: "json_schema", json_schema: SCHEMA },
      max_tokens: 1200,
      temperature: 0,
    }),
    signal: AbortSignal.timeout(60_000),
    redirect: "manual",
  });
  if (!response.ok) throw new Error(`Workers AI answered ${response.status}`);
  const body = await response.json();
  return normaliseJudge(body?.result?.response ?? body?.result ?? null);
}

const score = (reply, example) => Object.fromEntries(Object.entries(EVALUATORS).map(([key, fn]) => [key, fn(reply, example.outputs, example.inputs)]));
const show = (v) => (v === null || v === undefined ? "  —  " : v.toFixed(2).padStart(5));

if (flag("--upload")) {
  if (!process.env.LANGSMITH_API_KEY) throw new Error("--upload needs LANGSMITH_API_KEY.");
  const { Client } = await import("langsmith");
  const { evaluate } = await import("langsmith/evaluation");
  const client = new Client();
  if (!(await client.hasDataset({ datasetName: dataset.name }))) await client.createDataset(dataset.name, { description: dataset.description });
  const have = [];
  for await (const example of client.listExamples({ datasetName: dataset.name })) have.push(JSON.stringify(example.inputs));
  const missing = dataset.examples.filter((e) => !have.includes(JSON.stringify(e.inputs)));
  if (missing.length) await client.createExamples({ datasetName: dataset.name, inputs: missing.map((e) => e.inputs), outputs: missing.map((e) => e.outputs) });
  const evaluators = Object.entries(EVALUATORS).map(([key, fn]) => ({ outputs, referenceOutputs, inputs }) => {
    const value = fn(outputs.judge, referenceOutputs, inputs);
    return { key, score: value ?? undefined, comment: value === null ? "nothing to check in this example" : undefined };
  });
  const results = await evaluate(async (inputs) => ({ judge: await judge(inputs) }), { data: dataset.name, evaluators, experimentPrefix: `judge-${model.split("/").pop()}`, metadata: { model }, client });
  console.log(`experiment: ${results.experimentName} · dataset: ${dataset.name} (${missing.length} example(s) added)`);
} else {
  const rows = [];
  for (const [index, example] of dataset.examples.entries()) {
    const reply = await judge(example.inputs).catch((error) => (console.error(`example ${index + 1}: ${error.message}`), null));
    rows.push({ scores: score(reply, example) });
  }
  const keys = Object.keys(EVALUATORS);
  console.log(`model: ${model} · ${rows.length} examples · local run, nothing uploaded`);
  console.log(["#", ...keys].join("  "));
  rows.forEach((row, i) => console.log([String(i + 1), ...keys.map((k) => show(row.scores[k]).padStart(k.length))].join("  ")));
  const mean = summarise(rows);
  console.log(["mean".padStart(1), ...keys.map((k) => show(mean[k]).padStart(k.length))].join("  "));
}
