# GEO Observability — status

> Generated from `harness/project.json` (updated 2026-11-14). Do not edit by hand; run `node harness/cli.mjs sync`.

AI search visibility (AEO/GEO) tracking with an observability layer, for client brands.

## Stack
- Cloudflare Workers (TypeScript, Hono)
- Worker Assets (portal, landing, docs)
- D1, R2, KV, Queues, Workflows, Durable Objects, Analytics Engine
- Workers AI + AI Gateway
- Stripe (test mode)
- Vanilla JS + GSAP

## Environments
| Environment | Worker | Account | Zone | URL |
| --- | --- | --- | --- | --- |
| production | `geo-observability` | `691fe25d377abac03627d6a88d3eeac9` | bluehighlightedtext.com | https://geo-observability.jordan-691.workers.dev |
| staging | `geo-observability-staging` | `691fe25d377abac03627d6a88d3eeac9` | bluehighlightedtext.com | https://geo-observability-staging.jordan-691.workers.dev |

### production
| Resource | Name | ID |
| --- | --- | --- |
| D1 | geo-observability | `d5137b7a-b736-4a24-bb70-697a1adf331c` |
| KV | geo-observability-config | `8d42c26a723b4bae94f568b47c8f4966` |
| R2 | geo-observability-answers | — |
| Queues | geo-observability-runs, geo-observability-runs-dlq | — |
| Workflows | geo-run-prompt, geo-insights | — |
| Analytics Engine | geo_visibility_events, geo_traffic_events | — |
| AI Gateway | geo-observability | — |

**Live note:** Live Worker settings drift from wrangler.jsonc: traces are disabled and query-string redaction is off until the next deploy. Destinations are empty.

### staging
| Resource | Name | ID |
| --- | --- | --- |
| D1 | geo-observability-staging | `982b3861-3f23-4a9d-a9f1-51ef242d27fd` |
| KV | geo-observability-config-staging | `d374eda525f74db1b4cdd7701d2f3867` |
| R2 | geo-observability-answers-staging | — |
| Queues | geo-observability-runs-staging, geo-observability-runs-staging-dlq | — |
| Workflows | geo-run-prompt-staging, geo-insights-staging | — |
| Analytics Engine | geo_visibility_events_staging, geo_traffic_events_staging | — |
| AI Gateway | geo-observability-staging | — |

**Live note:** Staging resource ids exist and are live. wrangler.jsonc still contains REPLACE_WITH_* placeholders for D1 and KV; the deploy workflow has not been updated to the real ids.

## Harness site
- Worker: `geo-harness` — https://geo-harness.jordan-691.workers.dev
- Harness page: https://geo-harness.jordan-691.workers.dev/
- Token dashboard: https://geo-harness.jordan-691.workers.dev/tokens
- Build: `node harness/site/build.mjs`
- Deploy: `npx wrangler deploy --config harness/site/wrangler.jsonc`
- Refresh the edge snapshot: `node harness/cli.mjs dashboard --push`

## AI Gateways
| Gateway | Label | Environment | Tracked | Tags |
| --- | --- | --- | --- | --- |
| `geo-observability` | App · production | production | yes | app, first-party |
| `geo-observability-staging` | App · staging | staging | yes | app, staging |
| `jev-gateway` | Jev decision model | production | yes | jev, decision-model, custom-provider |
| `default` | AI Gateway default | production | yes | shared, mixed-providers |
| `observability-course` | Observability course | experiment | yes | course, experiment |

Unregistered ids fall back to rules: `*-staging`, `*-dev`, `jev-*`, `*course*`, `*-test*`, `*-tmp*`, `*-scratch*`.

Classification: `node harness/cli.mjs gateways classify` proposes with the jev-1.14.0 model through `custom-jev`; proposals only reach `project.json` through `gateways apply`.

## Verification
- Gate: `npm run check` — typecheck, lint, test, build:docs, wrangler deploy --dry-run
- E2E: `npm run test:e2e`
- Observability smoke: `npm run test:observability`
- UI: npm run dev:offline after db:migrate:local && seed:demo:local; check desktop, 375px, dark mode

## Read first
- `CLAUDE.md`
- `ARCHITECTURE/overview.md`
- `ARCHITECTURE/API.md`
- `PLANNING/phases.md`
- `DOCUMENTATION/deploy.md`
- `DOCUMENTATION/observability-pi5.md`

## Commands
- **dev**: `npm run db:migrate:local && npm run seed:demo:local && npm run dev:offline`
- **check**: `npm run check`
- **e2e**: `npm run test:e2e`
- **deployStaging**: `npm run deploy:staging`
- **deployProduction**: `npm run deploy:production`
- **observabilitySmoke**: `npm run test:observability`
- **dashboard**: `node harness/cli.mjs dashboard --open`
- **cfObsEnsure**: `node harness/cli.mjs cf obs ensure --apply`
- **cfScopes**: `node harness/cli.mjs cf scopes`
- **cfLogin**: `node harness/cli.mjs cf login`
- **grafanaTunnel**: `ssh -N -L 3000:127.0.0.1:3000 pi5-tail`
- **prometheusTunnel**: `ssh -N -L 19090:127.0.0.1:19090 pi5-tail`
- **siteBuild**: `npm run site:build`
- **siteDeploy**: `npm run site:deploy`
- **dashboardPush**: `node harness/cli.mjs dashboard --push`
- **gatewaysList**: `node harness/cli.mjs gateways list`
- **gatewaysClassify**: `node harness/cli.mjs gateways classify`
