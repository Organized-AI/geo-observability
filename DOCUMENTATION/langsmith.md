# LangSmith tracing

The Worker can send each run to a LangSmith project as one trace. It is off until a LangSmith API key is set, and it works alongside the OpenTelemetry collector export or without it.

## What is sent

One trace per prompt × engine × country × day, with three spans:

| Span | LangSmith run type | Carries |
|---|---|---|
| `geo.run` | chain | outcome (`done`, `failed`, `skipped`), duration |
| `chat <engine>` | llm | model, input and output tokens, cost in micros, citation count, AI Gateway log id |
| `judge` | llm | judge model, whether the model or the rules scored the answer, duration |

Every span has the workspace, project, prompt, run and pass ids, the engine, the country and the environment as LangSmith metadata, so runs can be filtered by any of them.

**Prompt and answer text is not sent by default.** Set `LANGSMITH_CAPTURE_CONTENT=true` to add the prompt and the answer to the engine span and the answer and the judge's JSON to the judge span. That text is client data leaving Cloudflare for LangSmith, so turn it on only where the client agreement allows it. Text is cut at 32,000 characters per field. The collector export never receives text, whatever this is set to.

## Settings

| Name | Kind | Default | Meaning |
|---|---|---|---|
| `LANGSMITH_API_KEY` | secret | none | Turns the export on |
| `LANGSMITH_PROJECT` | secret or var | `geo-observability` | LangSmith project that receives the traces |
| `LANGSMITH_ENDPOINT` | secret or var | `https://api.smith.langchain.com` | LangSmith API URL. EU: `https://eu.api.smith.langchain.com`. Self-hosted: `https://<host>/api/v1` |
| `LANGSMITH_CAPTURE_CONTENT` | secret or var | off | `true` sends prompt, answer and judge text |

Use a different project per environment, for example `geo-observability-staging`.

## Turn it on

```bash
node harness/cli.mjs secrets set langsmith/api-key          # keep a copy in the Keychain
wrangler secret put LANGSMITH_API_KEY --env staging
wrangler secret put LANGSMITH_PROJECT --env staging           # geo-observability-staging
npm run deploy:staging
```

Run one pass in the portal, then open the project in LangSmith. Each run should show `geo.run` with `chat <engine>` and `judge` under it.

## How it works

`src/lib/otel.ts` posts OTLP/HTTP JSON to `<LANGSMITH_ENDPOINT>/otel/v1/traces` with the `x-api-key` and `Langsmith-Project` headers. Trace and span ids are derived from the run, so a Workflow step that runs twice sends the same span again instead of a new one. The export is best effort: it has a short timeout, never follows a redirect, and a failure never fails a run. Failures appear in Workers logs as `langsmith_export_failed` with a reason and, for HTTP errors, the status. The key, the address and the response body are never logged.

LangSmith drops a span whose parent never arrives. The parent `geo.run` span is sent last, when the Workflow finishes, so a Workflow that is terminated before its last step leaves no trace in LangSmith.

## Judge evaluation

`npm run eval:judge` scores the judge against `evals/judge-dataset.json` with the same prompt, schema and reply parser the Worker uses (`src/judge/prompt.ts`). The examples use invented brands, so no client data is involved.

| Score | Checks |
|---|---|
| `valid_reply` | The reply parsed into the judge's shape |
| `sentiment_direction` | Each expected brand landed on the right side of neutral (60 and above positive, 40 and below negative) |
| `other_brands_recall` | The untracked brands the answer recommends were found |
| `no_tracked_in_other` | No tracked brand was listed as a new brand |
| `claim_verdicts` | Claims the client's facts settle got `matches` or `conflicts` |

```bash
npm run eval:judge                                    # local table, nothing uploaded
npm run eval:judge -- --model @cf/meta/llama-3.1-8b-instruct
LANGSMITH_API_KEY=... npm run eval:judge -- --upload   # dataset `geo-judge` and one experiment in LangSmith
```

The model is called on Workers AI with `CLOUDFLARE_API_TOKEN`, or with the local wrangler login when that is not set. Run it before changing `JUDGE_MODEL` or the judge prompt, and compare the two experiments in LangSmith. To add a case, add an example to the dataset file; `--upload` adds only the examples LangSmith does not have yet.

## Judge instructions in Prompt Hub

The task list in the judge prompt can be versioned in LangSmith and published to the Worker without a deploy.

```bash
LANGSMITH_API_KEY=... npm run prompt:judge -- push                         # save the built-in text as a commit of geo-judge-instructions
LANGSMITH_API_KEY=... npm run prompt:judge -- pull --tag production          # print the tagged commit; changes nothing
LANGSMITH_API_KEY=... npm run prompt:judge -- pull --apply --env staging     # publish it to staging
npm run prompt:judge -- clear --env staging                                # go back to the built-in text
```

1. `push` once, then edit the prompt in LangSmith. Keep `{own_brand}` where the client's brand name belongs.
2. Move the `production` tag (or another tag) to the commit you want.
3. `pull --apply` writes that commit to the `CONFIG` KV namespace under `judge:instructions`, with its commit hash. The Worker reads it on each judge call, cached for five minutes.
4. Run `npm run eval:judge` and compare with the previous experiment before applying to production.

What cannot change from LangSmith: the opening line, the list of tracked brands and facts, the line that tells the judge to treat the answer as data, the answer tags and the reply schema. Those stay in `src/judge/prompt.ts`. If the stored text is missing, not text, empty or longer than 6,000 characters, or KV fails, the Worker uses the built-in instructions. The Worker never calls LangSmith for this, so a LangSmith outage cannot affect a run.
