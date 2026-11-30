# Harness

One control plane for this project: what it is, how observability works, what
is next, which credentials exist, which Cloudflare tokens can be minted, and
which devices on the network are reachable.

It is a dependency-free Node 22 CLI plus one machine-readable manifest. The
markdown files under `generated/` are rendered from the manifest, so agents and
people read the same facts.

```sh
node harness/cli.mjs status       # project, git, credentials, next steps
node harness/cli.mjs doctor       # full environment check
node harness/cli.mjs sync         # regenerate generated/*.md
node harness/cli.mjs cf whoami    # auth sources + permission matrix
node harness/cli.mjs obs check    # Pi stack, services, disk, temperature
```

## Source of truth

`harness/project.json` holds:

- project identity, stack, entrypoints and verification commands
- production and staging environments, with real Cloudflare resource ids
- the observability topology: app export, native export, tunnel, Pi host,
  retention, memory limits, verified facts and open items
- token profiles (deploy, observability, readonly, ci, edge)
- every credential the project needs, where it lives and why
- devices, with SSH aliases and roles
- ordered next steps, with blockers

Edit the manifest, then run `sync`. Never hand-edit `generated/*.md`.

`generated/STATUS.md`, `OBSERVABILITY.md`, `NEXT.md` and `CREDENTIALS.md`
contain no secret values and are safe to commit.

## Credentials

Values live outside the repository in one of two backends:

| Backend | When | Where |
| --- | --- | --- |
| `keychain` | macOS, default | Keychain service `geo-observability-harness` |
| `vault` | Linux or explicit | `~/.config/geo-observability/harness/vault.json`, AES-256-GCM + scrypt |

Only metadata (key, project, kind, purpose, timestamps) is kept in
`~/.config/geo-observability/harness/index.json`. Set
`HARNESS_SECRET_BACKEND=vault` to force the encrypted file; set
`HARNESS_VAULT_PASSPHRASE` for non-interactive use.

Keys are namespaced:

```text
cloudflare/bootstrap                       global bootstrap token
cloudflare/geo-observability/deploy        project deploy token
cloudflare/geo-observability/observability project observability token
app/OPENAI_API_KEY                         Worker secret value
otel/ingest-token                          mirrored from the Pi
```

```sh
node harness/cli.mjs secrets set app/OPENAI_API_KEY     # hidden prompt
node harness/cli.mjs secrets list
node harness/cli.mjs secrets status --remote            # checks Pi files over SSH
node harness/cli.mjs secrets get app/OPENAI_API_KEY     # masked
node harness/cli.mjs secrets get app/OPENAI_API_KEY --value
node harness/cli.mjs secrets pull --key otel/ingest-token \
  --device pi5-dev --path /opt/geo-observability/CONFIG/observability/.secrets/otel_ingest_token
```

The macOS Keychain CLI takes the value as an argument. That is a short local
process-list exposure; use the vault backend on a shared machine.

## Cloudflare credentials

The primary path is the official **`cf` CLI**. One device approval gives a
refreshable OAuth session with DNS, Workers Observability and API-token
scopes. No API token is created, and no dashboard token page is involved.

```sh
node harness/cli.mjs cf login       # device flow, stores a refresh token in the OS keychain
node harness/cli.mjs cf scopes      # dns_records:edit, workers_observability:write, account_api_tokens:create
node harness/cli.mjs cf whoami      # capabilities: DNS, destinations, tokens, Workers, AI Gateway
```

`cf` stores the session in the Cloudflare CLI profile
(`~/Library/Application Support/cloudflare/config` on macOS,
`~/.config/cloudflare/config` on Linux) and refreshes it automatically. The
harness shells out to `cf`, so it never needs the raw access token.

The `cf` package requires Node `^22.23.0 || ^24.22.0 || ^26.12.0`. The project's
Node 22.22.3 runs it with an engine warning. Set `HARNESS_CF_CLI` to use a
specific binary.

Every operation the old token flow needed now has a `cf` path:

```sh
node harness/cli.mjs cf dns ensure-otel --apply            # cf dns records create
node harness/cli.mjs cf obs ensure --apply                 # cf o11y destinations create
node harness/cli.mjs cf token create --profile ci --apply  # cf accounts tokens create
```

A scoped API token is still useful for **GitHub Actions** and for a **Worker
runtime** that must call the Cloudflare API; `cf` mints those programmatically.
The manual `cloudflare/bootstrap` credential is now a legacy fallback for hosts
where `cf` is unavailable.

### MCP

```sh
node harness/cli.mjs cf mcp          # official Cloudflare MCP server over stdio
node harness/cli.mjs cf mcp --init   # write the Claude Desktop config
```

The official `@cloudflare/mcp-server-cloudflare` uses the Wrangler OAuth
session, so it also needs no manual token. It covers Workers, KV, R2, D1 and
analytics; DNS and Observability writes stay in the `cf` CLI.

### Legacy fallback

If `cf` cannot be installed, create one bootstrap token with **Account API
Tokens:Edit**, **Workers Observability:Edit** and **Zone DNS:Edit**, then:

```sh
node harness/cli.mjs secrets set cloudflare/bootstrap
```

From there the old flow still works:

```sh
node harness/cli.mjs cf token create --profile deploy --dry-run
node harness/cli.mjs cf token create --profile deploy --apply
node harness/cli.mjs cf token create --profile observability --apply
node harness/cli.mjs cf token create --profile readonly --apply
node harness/cli.mjs cf token list
node harness/cli.mjs cf token revoke --name geo-observability-deploy --apply
```

## Devices

Devices come from the manifest plus `~/.ssh/config`. Checks are TCP then SSH.

```sh
node harness/cli.mjs devices list --all
node harness/cli.mjs devices check
node harness/cli.mjs devices check --device pi5-dev
node harness/cli.mjs devices ssh pi5-dev
node harness/cli.mjs devices exec pi5-dev -- df -h /srv/nvme
```

Addresses, machine names and the account label are not in the repo. Put them in
`harness/.local/project.local.json` (gitignored); the CLI lays that file over `project.json` when it
runs. Objects merge key by key, and arrays such as `devices` and `fleet.hosts` are replaced whole.
`sync` and the `gateways` commands read and write `project.json` only, so local values never reach
`generated/` or a commit.

`pi5-dev` is the observability host, reached as `pi5-tail`
(its Tailscale address is in `harness/.local/project.local.json`). The LAN aliases `pi5` and `pi5-home` are fallbacks and may
time out when off that network.

## Observability checks

`obs check` is read-only. It reports:

- host, architecture, uptime, NVMe mount and free space
- memory available, CPU temperature, load, memory-cgroup state
- systemd unit state and container status
- HTTP readiness for Collector, Prometheus, Tempo, Loki and Grafana

It retries a non-200 readiness probe once, so a transient Loki `503` during
compaction does not look like an outage. A real failure exits non-zero.

## Token use dashboard

```sh
node harness/cli.mjs dashboard --open
node harness/cli.mjs dashboard --port 8799 --days 30 --gateway geo-observability
node harness/cli.mjs dashboard --no-d1 --no-pi     # AI Gateway only
```

The dashboard binds to `127.0.0.1` and combines:

- **Cloudflare AI Gateway analytics** through the GraphQL `aiGatewayRequestsAdaptiveGroups` dataset: requests, input/output tokens, total tokens, cost, per day, per gateway and per model/provider.
- **App usage from D1** across all tenants: runs, tokens and the app's estimated model cost, with a stub/live channel split.
- **Pi 5 telemetry** over SSH: Prometheus target health, host CPU/memory/NVMe/temperature, `geo_calls_total` outcomes and p95, Collector queue depth, Tempo traces, Loki streams and Grafana datasource health.
- **Live refresh** over Server-Sent Events every 15 seconds.

Credentials stay in the dashboard process. The browser only receives aggregates;
no token or Grafana password is sent to it. The page has a strict CSP and no
external assets.

The dashboard is a dark mission-control district: clickable KPI cards, day
bars, model rows, gateway rows and pipeline nodes; a detail drawer; XP, levels,
achievements, streaks and a daily quest; confetti and optional sound; dark and
light themes; keyboard shortcuts; and live SSE refresh. Preferences persist in
`localStorage`, and new achievements trigger a toast and confetti.

The dashboard makes the current gap explicit: the `geo-observability` gateway
has no traffic yet, all D1 runs are stub runs, and the Pi is healthy but
receiving no application spans because `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` and
`OTEL_EXPORTER_HEADERS` are not set on the Worker.

Grafana, Prometheus, Tempo and Loki bind to the Pi's loopback. Use the tunnel
command shown at the bottom of the page:

```sh
ssh -N -L 3000:127.0.0.1:3000 -L 19090:127.0.0.1:19090 \
  -L 3200:127.0.0.1:3200 -L 3100:127.0.0.1:3100 pi5-tail
```

## Deployed harness site

The harness also ships a small edge site so the same view is reachable without
a laptop and a tunnel.

```sh
npm run site:build                 # renders .build/public from harness/generated
npm run site:deploy                # build + wrangler deploy --config harness/site/wrangler.jsonc
node harness/cli.mjs dashboard --push [--days 7,30] [--gateway all,geo-observability]
```

- `https://geo-harness.jordan-691.workers.dev/` — harness knowledge: environments and resources, what is ready and blocked, the observability flow, recent commits, credential names.
- `https://geo-harness.jordan-691.workers.dev/tokens` — the Token District dashboard, same UI as the local one.

Edge hosting changes nothing about credentials. The Worker holds no Cloudflare
analytics token and no Grafana password; it serves the last snapshot pushed from
an operator machine into KV (`HARNESS_STATE`). `POST /api/push` requires the
`PUSH_TOKEN` secret, read locally from the credential store as
`harness/PUSH_TOKEN`. Snapshots are per range and gateway, so the selectors
answer exactly; unpublished combinations fall back to the newest 7-day push.

The pages are `noindex` and contain only aggregates: no prompts, answers,
citation URLs or tenant records.

## Gateway classification

Gateways are classified in `harness/project.json`, not in the dashboard.

```sh
node harness/cli.mjs gateways list
node harness/cli.mjs gateways classify                  # rules only, no credential
node harness/cli.mjs gateways classify --decider openai # ask Jev about what rules cannot place
node harness/cli.mjs gateways apply [--only <id>] [--overwrite]
node harness/cli.mjs gateways rm <id>
```

Three layers, in priority order:

1. **`gateways`** — the registry: `id`, `label`, `environment`, `owner`, `tags`, `tracked`. This is the decision of record and it is what the dashboard renders.
2. **`gatewayRules`** — globs (`*-staging`, `jev-*`, `*-scratch*`) that place new ids without asking anyone. A rule can set `tracked: false` to keep a gateway out of usage reporting without deleting it.
3. **`classifier`** — the decision model, for whatever is left. Jev is reached through AI Gateway as the `custom-jev` provider (`baseUrlTemplate` fills in the account and gateway), with the key in `JEV_API_KEY` or the `jev/api-key` credential. `--decider command` pipes the payload to any CLI instead.

A model never decides. Its output is validated — unknown gateway ids, unknown
environments and oversized fields are dropped, never coerced — and written to
`harness/.local/gateway-proposals.json`. Only `gateways apply` moves a proposal
into the registry, and it will not overwrite an id a human already labelled
unless `--overwrite` is passed.

The model sees gateway ids, model ids, providers, request counts, tokens and
cost. No prompts, answers, citations or tenant records.

Untracked gateways still appear in the dashboard, marked `ignored`, so removing
something from reporting is visible rather than silent. Removing a gateway from
the registry never deletes its history.

## Agent workflow

1. Read `CLAUDE.md`, then `harness/generated/STATUS.md`,
   `OBSERVABILITY.md` and `NEXT.md`.
2. Run `node harness/cli.mjs status` before changing infrastructure.
3. Run `node harness/cli.mjs doctor` after infrastructure changes.
4. Update `project.json` when facts change (resource ids, statuses, new
   blockers), then `sync`.
5. Use `secrets` and `cf token` instead of copying credentials into `.dev.vars`,
   shell history or chat.
6. Never commit a value. Only the metadata index and `project.json` are tracked.

## Adding another Cloudflare project

The credential namespace is already per project. Add a manifest for the new
project (or a `projects` entry), give it a `tokenProfiles` block, and mint with
`--profile`. Stored keys become `cloudflare/<project-id>/<profile>`, so several
projects can hold independent scoped tokens in one store.

## Verification

```sh
npm run test:harness
npm run check
```

`test:harness` covers SSH-config parsing, Pi output parsing, permission-group
matching, token-policy construction and knowledge rendering.
