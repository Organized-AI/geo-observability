// Version the judge's instructions in LangSmith Prompt Hub and publish a version to the Worker.
//
//   npm run prompt:judge -- push                        save the built-in instructions as a new commit
//   npm run prompt:judge -- pull [--tag production]      print the tagged commit and whether the Worker would accept it
//   npm run prompt:judge -- pull --apply [--env staging] write it to KV; the Worker uses it within five minutes
//   npm run prompt:judge -- clear [--env staging]        remove it from KV; the Worker returns to the built-in text
//
// push and pull need LANGSMITH_API_KEY. --apply and clear use wrangler, so they need a Cloudflare login.
import { execFileSync } from "node:child_process";
import { DEFAULT_INSTRUCTIONS, usableInstructions } from "../src/judge/prompt.ts";
import { templateOf, toManifest } from "./lib/prompt-manifest.mjs";

const PROMPT = "geo-judge-instructions";
const KEY = "judge:instructions";
const [command, ...rest] = process.argv.slice(2);
const option = (name) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
const environment = option("--env");
const wrangler = (args) => execFileSync("npx", ["wrangler", ...args, ...(environment ? ["--env", environment] : []), "--remote"], { stdio: "inherit" });

async function client() {
  if (!process.env.LANGSMITH_API_KEY) throw new Error("Set LANGSMITH_API_KEY first.");
  const { Client } = await import("langsmith");
  return new Client();
}

if (command === "push") {
  const langsmith = await client();
  if (!(await langsmith.promptExists(PROMPT))) await langsmith.createPrompt(PROMPT, { description: "Instructions for the GEO Observability judge. {own_brand} is the client's brand.", isPublic: false });
  const url = await langsmith.createCommit(PROMPT, toManifest(DEFAULT_INSTRUCTIONS, ["own_brand"]));
  console.log(`pushed: ${url}\nTag the commit (for example "production") in LangSmith, then run: npm run prompt:judge -- pull --apply`);
} else if (command === "pull") {
  const tag = option("--tag") ?? "production";
  const commit = await (await client()).pullPromptCommit(`${PROMPT}:${tag}`);
  const text = usableInstructions(templateOf(commit.manifest));
  if (!text) throw new Error("The Worker would reject this version: it is empty or longer than 6,000 characters.");
  console.log(`${PROMPT}:${tag} · commit ${commit.commit_hash}\n\n${text}\n`);
  if (!rest.includes("--apply")) console.log("Not applied. Add --apply to publish it to the Worker.");
  else {
    wrangler(["kv", "key", "put", "--binding", "CONFIG", KEY, JSON.stringify({ text, commit: commit.commit_hash, tag, updatedAt: new Date().toISOString() })]);
    console.log(`applied to ${environment ?? "production"}. Check it with: npm run eval:judge`);
  }
} else if (command === "clear") {
  wrangler(["kv", "key", "delete", "--binding", "CONFIG", KEY]);
  console.log(`cleared in ${environment ?? "production"}. The Worker uses the built-in instructions.`);
} else {
  console.error("Usage: npm run prompt:judge -- push | pull [--tag <tag>] [--apply] [--env staging] | clear [--env staging]");
  process.exit(1);
}
