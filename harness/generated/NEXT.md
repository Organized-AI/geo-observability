# What is needed next

> Generated from `harness/project.json`. `harness status` checks blockers live.

## Ready now

### Log in once with cf OAuth
`cf-login` · status: **ready**

One browser/device approval replaces every manual API token. The cf OAuth client carries DNS, Workers Observability and API-token scopes and refreshes automatically.

Blocks: `otel-dns`, `otel-destinations`, `cf-ci-token`

```sh
node harness/cli.mjs cf login
```

### Fix staging ids and deploy staging
`deploy-staging` · status: **ready**

wrangler.jsonc still has REPLACE_WITH_STAGING_D1_ID and REPLACE_WITH_STAGING_KV_ID even though both resources exist.

```sh
Replace with 982b3861-3f23-4a9d-a9f1-51ef242d27fd and d374eda525f74db1b4cdd7701d2f3867, then npm run deploy:staging.
```

### Add provider keys and verify one real pass
`provider-keys` · status: **ready**

Every engine without a key runs on a labelled stub. Real visibility numbers need real providers.

```sh
node harness/cli.mjs secrets set app/OPENAI_API_KEY (and Anthropic, Gemini, Perplexity), then wrangler secret put; run one pass in the portal.
```

## Blocked

### Create otel.bluehighlightedtext.com CNAME
`otel-dns` · status: **blocked**

Tunnel geo-observability-pi5 already routes otel.bluehighlightedtext.com to http://otel-collector:4318 and the Collector accepts the ingest bearer (200). Only the DNS record is missing, and every credential available here returns 403 on DNS records.

Blocked by: `cf-login`

```sh
node harness/cli.mjs cf login   # browser approval with DNS:Edit
node harness/cli.mjs cf dns ensure-otel --apply
```

### Create geo-pi-traces and geo-pi-logs destinations
`otel-destinations` · status: **blocked**

Native logs and traces have nowhere to go until the account destinations exist.

Blocked by: `cf-login`

```sh
node harness/cli.mjs cf obs ensure --apply
```

### Wire destination names into the Worker and redeploy
`worker-destinations` · status: **blocked**

wrangler.jsonc has empty destination arrays; live traces are disabled and redaction is off.

Blocked by: `otel-destinations`

```sh
Set observability.logs.destinations=[geo-pi-logs] and traces.destinations=[geo-pi-traces], traces.enabled=true, head_sampling_rate=0.1, redact_query_string=true; npm run check; deploy.
```

### Mint the CI token programmatically
`cf-ci-token` · status: **blocked**

GitHub Actions cannot use a local OAuth refresh token, so it still needs a scoped API token. cf creates it without any dashboard visit.

Blocked by: `cf-login`

```sh
node harness/cli.mjs cf token create --profile ci --apply, then add the value as the CLOUDFLARE_API_TOKEN repository secret.
```

### Finish Stripe billing in test mode
`stripe-billing` · status: **blocked**

Billing waits on a Stripe sandbox. Test mode only; scripts/stripe-setup.mjs is run by the owner.

```sh
Owner runs npm run stripe:setup; see DOCUMENTATION/stripe-billing.md.
```

## Open

### Run the Pi reboot and mount-failure recovery test
`pi-reboot-test` · status: **open**

Containers, mount and historical data have survived service restarts, but not a full reboot.

```sh
Reboot pi5-dev; confirm /srv/nvme mount, geo-observability-monitoring.service, all targets and historical data.
```

### Enable the kernel memory cgroup controller
`memory-cgroup` · status: **open**

The Pi boots with cgroup_disable=memory, so Docker silently discards container memory limits.

```sh
Remove cgroup_disable=memory from the boot config, reboot, verify /sys/fs/cgroup/cgroup.controllers contains memory and docker info reports limits.
```

### Visual QA the portal in a browser
`visual-qa` · status: **open**

Portal changes have not been checked at desktop, 375px and dark mode in a real browser.

```sh
npm run db:migrate:local && npm run seed:demo:local && npm run dev:offline; open http://localhost:8787/app/
```
