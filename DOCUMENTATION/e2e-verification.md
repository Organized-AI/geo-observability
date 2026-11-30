# Local end-to-end verification

Verified on 2026-11-13 with Node 22.22.3 and npm 10.9.8.

## Result

The local customer journey works after the fixes below. `npm run check` passes: 74 tests across 8 files, TypeScript, lint, 52 generated documentation pages, and the Cloudflare Worker deployment dry run. `npm audit` reports zero vulnerabilities. A clean dependency install and fresh local migrations also passed.

## Defects fixed

- Failed scoring or persistence steps left runs marked as running. Exhausted retries now record failure and settle progress.
- Billing-skipped answers never completed the portal's progress bar. Skipped jobs now count toward completion and the run button becomes available again.
- Empty passes could start an endless wait or finish onboarding without any jobs. Both run endpoints reject an empty pass; onboarding only finishes after jobs are queued.
- The portal retained stale onboarding state after starting its first pass. It now refreshes the project list.
- Agency workspace creation lacked the same-origin check used by other mutations. Cross-origin creation is now rejected.
- Chat pages and CSV exports with 100 or more answers exceeded D1's bind limit. Mention queries now bind the run IDs as one JSON array. CSV exports stream all pages instead of stopping at 200 answers.
- Offline verification still included remote-only bindings. Development and tests now share a local configuration with the AI/email bindings removed and email routed to the D1 outbox.
- Dependency updates remove the reported advisories and migrate tests to the maintained Cloudflare Vitest plugin.

## Coverage

| Area | Evidence |
| --- | --- |
| Customer journey | Signup and Stripe webhook simulation, magic-link authentication, project setup, reports, tracking, metering, logout |
| Background execution | Real local Queue → Workflow → R2/D1 → progress path; 8 answers in the automated journey and 40 answers across four engines in the browser journey |
| Failure behavior | Empty passes, disabled engines, billing skips, and exhausted ask/score/persist retries |
| Browser portal | Project creation and full onboarding; report/settings navigation; stored answer detail; seven-day engine filter changes 560 answers to 140 for ChatGPT |
| Exports | Regression fixture with 205 matching answers plus an excluded engine; pagination, mentions, complete CSV output; browser download parsed as 140 ChatGPT answers |
| Sharing and sessions | Saved report and signed share link created through the UI; shared report remains readable after signing out |
| Responsive UI | Desktop and 375px layouts; light/dark themes; mobile navigation and Setup |
| Public pages | Landing page, disabled signup when Stripe is unconfigured, documentation navigation and search |
| Isolation and billing | Existing tenant isolation, roles, CSRF, billing gates, signed webhook and usage tests remain passing |

The workflow fault-injection tests deliberately produce “Simulated service outage” runtime messages; the assertions confirm these failures are handled.

The subsequent [Pi/Cloudflare observability verification](observability-pi5.md#verification-recorded-on-2026-11-14) expands the full suite to 85 passing tests and checks the running ARM64 monitoring stack and a local Workflow's actual OTLP delivery.

## Reproduce

```sh
npm ci
npm run db:migrate:local
npm run seed:demo:local
npm run dev:offline
# Open http://localhost:8787/app/

npm run check
npm run test:e2e
npm audit
```

`test:e2e` runs the customer journey and workflow lifecycle tests. The full `check` command also includes export and portal progress regressions.

## Verification boundary

AI provider answers use labelled stubs. Stripe uses a test transport and email remains in a local outbox. This verifies application behavior in the local Workers runtime, including its real local queue and workflow implementations. It does not verify live AI credentials, Workers AI judging, real Stripe Checkout/webhook delivery, outbound email delivery, or deployed Cloudflare infrastructure. No deployment or live billing operation was performed.
