# Agent handoff

## Project: GEO Observability (AEO/GEO tracker + Cloudflare observability)

### Quick context
Multi-tenant Cloudflare Worker: prompt tracking across AI engines, scoring, client portal, docs, observability layer, MCP + REST API. Billing is Stripe in test mode. The app stays on Cloudflare; a Raspberry Pi 5 hosts the optional OpenTelemetry/Grafana stack.

### Read first
1. `CLAUDE.md` — conventions and DO NOTs
2. `harness/generated/STATUS.md`, `OBSERVABILITY.md`, `NEXT.md` — current facts, topology and blockers
3. `ARCHITECTURE/overview.md` and `ARCHITECTURE/API.md`
4. `PLANNING/phases.md` — what's built and what's next
5. `DOCUMENTATION/deploy.md` — resources, secrets, commands
6. `DOCUMENTATION/observability-pi5.md` — Pi runbook
7. `SPECIFICATIONS/billing.md` — billing scope

### Current state
- Backend, portal, docs, edge tap, unit/integration/e2e tests: built.
- Production and staging Workers deployed. Real D1, KV, R2, Queues, Workflows, Analytics Engine and AI Gateway resources exist.
- Observability: Pi 5 stack is running and verified (Collector, Tempo, Loki, Prometheus, Grafana, node-exporter, cloudflared). Native Cloudflare export is **not active**: the `otel.bluehighlightedtext.com` DNS record and the `geo-pi-traces` / `geo-pi-logs` account destinations do not exist yet.
- Live Worker observability drifts from `wrangler.jsonc`: traces are disabled and query-string redaction is off.
- Billing: Stripe test-mode code and setup script are built; the sandbox and secrets are outstanding.
- Real engines: labelled stubs until provider keys are added.
- Credentials: the harness store is the source of truth. Cloudflare access uses `cf auth login` (refreshable OAuth, no manual token); the manual bootstrap token is a legacy fallback.

### First commands
```bash
node harness/cli.mjs cf login      # one-time, then no manual tokens
node harness/cli.mjs status
node harness/cli.mjs doctor
node harness/cli.mjs cf whoami
node harness/cli.mjs obs check
```

### Blockers, in order
1. **cf OAuth login** — `node harness/cli.mjs cf login`. One device approval grants DNS, Workers Observability and API-token scopes and refreshes automatically. No manual token.
2. Create the DNS record and the two account destinations with `cf dns ensure-otel --apply` and `cf obs ensure --apply`, then wire destination names into `wrangler.jsonc` and redeploy.
3. Fill the real staging D1/KV ids in `wrangler.jsonc` (they exist; the file still has placeholders) and deploy staging.
4. Add provider keys and verify one real pass.
5. Stripe sandbox, then billing.

`harness/generated/NEXT.md` has the full list with commands. Update `harness/project.json` when a fact changes, then run `node harness/cli.mjs sync`.
