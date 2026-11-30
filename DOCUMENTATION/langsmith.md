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
