# Credentials

> Generated from `harness/project.json`. Values never appear here.

| Key | Kind | Required | Storage | Purpose |
| --- | --- | --- | --- | --- |
| `cloudflare/cf-oauth` | oauth | yes | external: Cloudflare CLI profile (~/Library/Application Support/cloudflare/config) | Refreshable OAuth session from `cf auth login`. Carries DNS records, Workers Observability destinations, API-token creation, Workers and AI Gateway scopes. No manual token. |
| `cloudflare/bootstrap` | api_token | no | harness store (keychain or vault) | Legacy fallback only. Not needed when cf OAuth is active; use `cf auth login` instead. |
| `cloudflare/geo-observability/deploy` | api_token | no | harness store | wrangler deploy, D1 migrations, KV/R2/Queues/Workflows |
| `cloudflare/geo-observability/observability` | api_token | no | harness store | Create account destinations and the otel DNS record; inspect live Worker observability settings |
| `cloudflare/geo-observability/readonly` | api_token | no | harness store | Agent and dashboard reads without write access |
| `cloudflare/geo-observability/ci` | api_token | no | harness store + GitHub repository secret | GitHub Actions repository secret CLOUDFLARE_API_TOKEN |
| `wrangler/oauth` | oauth | no | external: ~/.wrangler/config/default.toml | Local wrangler login. Has workers:write, d1:write, zone:read, secrets_store:write; lacks DNS write and Workers Observability. |
| `langsmith/api-key` | secret | no | harness store (keychain) | Worker secret LANGSMITH_API_KEY: sends run, engine and judge spans to a LangSmith project |
| `otel/ingest-token` | bearer | no | external: pi5-dev /opt/geo-observability/CONFIG/observability/.secrets/otel_ingest_token (mirror optional) | Authenticates Collector ingestion and the Worker OTEL_EXPORTER_HEADERS |
| `otel/grafana-admin-password` | password | no | external: pi5-dev /opt/geo-observability/CONFIG/observability/.secrets/grafana_admin_password (mirror optional) | Grafana admin login on the Pi |
| `cloudflare/tunnel-token` | api_token | no | external: pi5-dev /opt/geo-observability/CONFIG/observability/.secrets/cloudflare_tunnel_token | cloudflared connector for geo-observability-pi5 |
| `app/CF_AIG_TOKEN` | api_token | no | harness store + Worker secret | Worker secret: routes engine calls through AI Gateway |
| `app/OPENAI_API_KEY` | api_key | no | harness store + Worker secret | Real ChatGPT engine; missing key means labelled stub |
| `app/ANTHROPIC_API_KEY` | api_key | no | harness store + Worker secret | Real Claude engine; missing key means labelled stub |
| `app/GEMINI_API_KEY` | api_key | no | harness store + Worker secret | Real Gemini engine; missing key means labelled stub |
| `app/PERPLEXITY_API_KEY` | api_key | no | harness store + Worker secret | Real Perplexity engine; missing key means labelled stub |
| `app/SHARE_LINK_SECRET` | random | no | harness store + Worker secret | Signs read-only share links |
| `app/EMAIL_FROM` | config | no | harness store + Worker secret | Sender address on a domain onboarded to Cloudflare Email Service |
| `app/STRIPE_SECRET_KEY` | api_key | no | harness store + Worker secret | Billing (test mode only). Never live. |
| `app/STRIPE_WEBHOOK_SECRET` | api_key | no | harness store + Worker secret | Verify Stripe webhooks |
| `app/STRIPE_BILLING_CONFIG` | config | no | harness store + Worker secret | Prices, meters and portal configuration produced by scripts/stripe-setup.mjs |
| `app/OTEL_EXPORTER_HEADERS` | config | no | harness store + Worker secret | JSON Authorization header for the Pi Collector |
| `jev/api-key` | api-key | no | harness store (keychain) | Decision model calls through the jev-gateway custom provider |

## Token profiles

### deploy
Deploy the Worker and manage its Cloudflare resources

- account: Workers Scripts:Edit, Workers KV Storage:Edit, Workers R2 Storage:Edit, D1:Edit, Queues:Edit, Workers AI:Edit, AI Gateway:Edit, Analytics Engine:Edit, Workers Routes:Edit, Account Settings:Read
- zone: Zone:Read

### observability
Create Observability destinations and the tunnel DNS record

- account: Workers Observability:Edit, Cloudflare Tunnel:Edit, Account Settings:Read
- zone: DNS:Edit, Zone:Read

### readonly
Read dashboards, logs, traces, analytics and DNS without changing anything

- account: Account Settings:Read, Workers Observability:Read, Workers Scripts:Read, D1:Read, Queues:Read, Workers KV Storage:Read, Workers R2 Storage:Read
- zone: Zone:Read, DNS:Read, Analytics:Read

### ci
GitHub Actions deploy token (staging and production)

- account: Workers Scripts:Edit, Workers KV Storage:Edit, Workers R2 Storage:Edit, D1:Edit, Queues:Edit, Workers Routes:Edit, Account Settings:Read
- zone: Zone:Read

### edge
Deploy the per-client edge tap Worker to one client zone

- account: Workers Scripts:Edit, Workers Routes:Edit, Account Settings:Read
- zone: Zone:Read, Workers Routes:Edit

## Commands
```sh
node harness/cli.mjs cf login               # one-time OAuth, no manual token
node harness/cli.mjs cf scopes              # granted scopes
node harness/cli.mjs cf whoami              # auth sources + capability matrix
node harness/cli.mjs cf obs ensure --apply  # create the two destinations
node harness/cli.mjs cf dns ensure-otel --apply
node harness/cli.mjs cf token create --profile ci --dry-run
node harness/cli.mjs cf token create --profile ci --apply
node harness/cli.mjs secrets set <key>      # other credentials (hidden prompt)
node harness/cli.mjs secrets list
```
