# OpenTelemetry, Grafana and Prometheus on a Raspberry Pi 5

The application stays on Cloudflare Workers, D1, R2, Queues and Workflows. Cloudflare Observability can export native Worker logs and traces to the Pi's OpenTelemetry Collector. The optional monitoring stack in `CONFIG/observability/` stores Prometheus metrics, Tempo traces, Loki logs, Grafana state, and the Collector's persistent retry queues on the 2TB NVMe. The Pi does not replace the application's Cloudflare bindings.

```mermaid
flowchart LR
  W[Cloudflare Worker and Workflows] -->|OTLP JSON over HTTPS + bearer token| T[Cloudflare Tunnel]
  O[Cloudflare Observability destinations] -->|native logs and traces over OTLP HTTPS| T
  T --> C[OpenTelemetry Collector on Pi 5]
  C -->|traces| D[Tempo]
  C -->|logs| L[Loki]
  C -->|span metrics| P[Prometheus]
  N[Pi node exporter] -->|CPU, RAM, disk, temperature| P
  P --> G[Grafana]
  D --> G
  L --> G
  C --- V[2TB NVMe]
  P --- V
  D --- V
  L --- V
  G --- V
```

## What is included

- OTLP/HTTP JSON exports for provider calls and completed, failed or skipped Workflow runs. Related spans share a trace ID. Provider spans measure the actual engine call; `geo.run` spans cover the Workflow's elapsed time, including retries.
- Native Cloudflare Observability destinations for Worker request traces and application/system logs. Tempo stores traces; Loki stores logs and their structured trace identifiers. This uses Cloudflare's built-in export, without an SDK or Tail Worker.
- An authenticated OpenTelemetry Collector. A span-metrics connector produces `geo_calls_total` and `geo_duration_seconds_bucket` for Prometheus. It also accepts native OTLP metrics from future instrumentation.
- Grafana with Prometheus, Tempo and Loki provisioned, plus a dashboard for outcomes, durations, native logs, Pi resource usage, disk space, and Collector queues.
- Prometheus alert rules for failed runs, unavailable targets, disk space, predicted disk exhaustion, memory pressure, temperature and Collector backpressure. Rules are visible in Prometheus; outbound notifications require a separately configured Alertmanager or Grafana contact point.
- ARM64 images pinned to versions, memory/CPU limits, bounded Docker logs, local-only management ports and an optional Cloudflare Tunnel profile.

This is a single-host deployment for modest workloads. It has no high availability. Native exports require account destinations, a reachable Collector and updated Worker Observability settings; empty destination arrays do not export anything. Operational metrics are best effort, not billing records: unavailable collectors, process termination or replayed deliveries can lose or duplicate observations. D1 remains authoritative for usage and reports.

## Pi sizing

Use a 64-bit OS (`uname -m` should print `aarch64`), Docker Engine with Compose v2, a compatible PCIe/NVMe adapter, reliable power and active cooling. Raspberry Pi OS Lite 64-bit or Ubuntu Server ARM64 are suitable hosts.

The target Pi has **16GB RAM and a 2TB NVMe**, which gives the combined stack useful headroom. Memory ceilings are 4GiB for Tempo, 1GiB each for Prometheus, Grafana and Loki, 512MiB for the Collector, and 128MiB for node-exporter: about 7.6GiB total, or 7.9GiB with the tunnel. This leaves room for Linux, filesystem cache and other Pi services. These ceilings are limits, not capacity guarantees; measure memory and query latency before increasing load or container budgets. Grafana's current Tempo guidance recommends additional headroom for colocated services.

Docker can enforce those ceilings only when the kernel's memory cgroup controller is enabled. Check `cat /sys/fs/cgroup/cgroup.controllers` for `memory` and `docker info` for memory-limit warnings. `GOMEMLIMIT` is also configured for each Go service, but it is a garbage-collection target, not a hard process-memory limit. On a shared host, use the memory and retention overrides in `.env.example`; do not size the stack as though all 16GB were available.

The 2TB NVMe is about 1.82TiB before filesystem overhead. More disk does not remove RAM or CPU constraints. Start with the included 30-second scrape interval and bounded dimensions; do not use customer, project, prompt, run or pass IDs as metric labels. Those identifiers remain searchable in traces.

| Data | Location under `NVME_ROOT` | Policy |
| --- | --- | --- |
| Prometheus TSDB and WAL | `geo-observability/prometheus` | 90 days or 300GiB (`300GB` in Prometheus's flag syntax), whichever limit is reached first |
| Tempo blocks, WAL and runtime state | `geo-observability/tempo` | 14 days; time-based retention, **no hard disk-size cap** |
| Loki chunks, index, WAL and compactor state | `geo-observability/loki` | 7 days; time-based retention, **no hard disk-size cap** |
| Collector retry queues | `geo-observability/collector` | Up to 1,000 queued export requests each for Tempo and Loki, with retry and disk persistence |
| Grafana SQLite/configuration state | `geo-observability/grafana` | Persistent; back up before upgrades |
| Docker images and container logs | `docker`, plus `containerd` on fresh Docker 29+ installations, when configured below | Each container's logs rotate at 10MB × 3 |

Keep at least 15–20% of the drive free. Prometheus's size limit excludes some transient WAL/head overhead, and Tempo/Loki retention cleanup is asynchronous. Check disk growth after actual ingestion; shorten retention or reduce native telemetry sampling before free space becomes scarce. A 2TB label alone cannot establish how many days of arbitrary traffic will fit.

## 1. Mount the existing NVMe filesystem

Inspect the disk first. These instructions do not format or repartition it.

```sh
lsblk -o NAME,SIZE,FSTYPE,UUID,MOUNTPOINTS,MODEL
uname -m
free -h
```

Use an existing ext4 filesystem mounted at `/mnt/geo-nvme` (XFS or Btrfs also supports the required Unix ownership). Add its **actual UUID** to `/etc/fstab`, adapting the filesystem type if necessary:

```fstab
UUID=<your-existing-NVMe-filesystem-UUID> /mnt/geo-nvme ext4 defaults,noatime,nofail,x-systemd.device-timeout=10s 0 2
```

```sh
sudo mkdir -p /mnt/geo-nvme
sudo mount /mnt/geo-nvme
findmnt /mnt/geo-nvme
df -h /mnt/geo-nvme
sudo systemctl enable --now fstrim.timer
```

Confirm that `findmnt` points at the NVMe partition, not the SD card. If the Pi boots directly from the NVMe, use its existing mount point instead and adapt `NVME_ROOT` and the systemd units below; a second partition is not required.

## 2. Keep Docker storage on the NVMe

For a fresh Docker installation, merge this into `/etc/docker/daemon.json` before starting containers:

```json
{
  "data-root": "/mnt/geo-nvme/docker",
  "log-driver": "json-file",
  "log-opts": { "max-size": "10m", "max-file": "3" }
}
```

Retain other existing daemon settings. On an already populated Docker host, changing `data-root` does not migrate images or volumes; back up and migrate that installation separately. The application's five data directories below use explicit NVMe bind mounts regardless of Docker's image-storage location.

Fresh Docker Engine 29+ installations use the containerd image store, whose images and snapshots are **not** moved by Docker's `data-root`. On those installations, stop Docker and containerd before initial setup, and set the top-level `root` in `/etc/containerd/config.toml` to a separate directory on the NVMe, preserving the file's existing version and other settings:

```toml
root = "/mnt/geo-nvme/containerd"
```

Place this setting before any TOML section headers. Existing containerd data also requires a separate migration; changing the path does not move it.

Use `sudo systemctl edit docker.service` to add:

```ini
[Unit]
RequiresMountsFor=/mnt/geo-nvme
ConditionPathIsMountPoint=/mnt/geo-nvme
```

Apply the same mount dependency with `sudo systemctl edit containerd.service` when its data is on the NVMe. Then reload systemd, restart containerd if configured, and restart Docker. Verify the Docker root with `docker info --format '{{.DockerRootDir}}'` and the effective containerd root with `sudo containerd config dump`. The mount dependencies prevent the daemons from starting against empty SD-card directories if the NVMe is missing.

## 3. Prepare state, configuration and credentials

Check out the project at `/opt/geo-observability` or adjust the supplied service file to your checkout. From the repository root:

```sh
sudo bash scripts/prepare-observability-nvme.sh /mnt/geo-nvme
cd CONFIG/observability
cp .env.example .env
```

The preparation script refuses an unmounted directory and sets directory ownership for the actual container users: 65534 for Prometheus, 472 for Grafana, 10001 for Tempo/Loki/Collector. Bind mounts have `create_host_path: false`, so Compose fails if those directories are missing.

Create local credentials once; preserve them on subsequent starts:

```sh
umask 077
mkdir -p .secrets
chmod 700 .secrets
test -e .secrets/otel_ingest_token || openssl rand -hex 32 > .secrets/otel_ingest_token
test -e .secrets/grafana_admin_password || openssl rand -hex 32 > .secrets/grafana_admin_password
chmod 644 .secrets/otel_ingest_token .secrets/grafana_admin_password
```

The private parent directory protects these files on the host. The file read permissions let the different non-root container UIDs read their explicitly mounted Compose secrets; file-backed Compose secrets do not remap ownership. Both `.env` and `.secrets/` are ignored by Git. Do not place credentials in the tracked YAML or a dashboard.

Review `.env`: the default mount is `/mnt/geo-nvme`, and `COMPOSE_PROFILES=pi` enables host metrics. Management ports bind to `127.0.0.1` only.

```sh
docker compose config --quiet
docker compose pull
docker compose run --rm --interactive=false --no-deps otel-collector validate --config=/etc/otelcol/config.yaml
docker compose run --rm --interactive=false --no-deps --entrypoint promtool prometheus check config /etc/prometheus/prometheus.yaml
docker compose run --rm --interactive=false --no-deps loki -config.file=/etc/loki.yaml -verify-config=true
docker compose up -d
docker compose ps
docker compose logs --tail=80 otel-collector tempo loki prometheus grafana
```

From your workstation, forward Grafana over SSH (Tailscale can supply the Pi's SSH address):

```sh
ssh -N -L 3000:127.0.0.1:3000 <your-pi-ssh-host>
```

Open `http://localhost:3000`, sign in as `admin` with the generated Grafana password, and open **GEO Observability → GEO Observability · Pi 5**. Use Grafana Explore with the Tempo data source to inspect traces. The Pi and Collector services can start before the first application trace; those application panels will initially be empty.

## 4. Give Cloudflare Workers a reachable OTLP endpoint

A deployed Worker cannot reach the Pi's `localhost`, LAN address or Tailscale-only address. Use a publicly reachable HTTPS hostname, terminated by a Cloudflare Tunnel to the authenticated Collector. Router port forwarding is not needed.

Create a remotely managed tunnel in your Cloudflare account and save its tunnel token to `.secrets/cloudflare_tunnel_token` (same protected-directory/read-permission pattern as above). Configure one published hostname such as `otel.your-domain.example` with origin service `http://otel-collector:4318`. Set `COMPOSE_PROFILES=pi,tunnel`, then run `docker compose up -d`.

Only the Collector is routed through this tunnel. Grafana, Prometheus, Tempo/Loki query APIs and node-exporter stay private. Keep the Collector's bearer authentication enabled. If you additionally protect the hostname with Cloudflare Access, use a Service Auth policy and include both Access service-token headers in each Cloudflare destination and in the optional Worker header secret; an interactive login page is not an OTLP endpoint.

### Connect native Cloudflare Observability

In the Cloudflare account dashboard, open **Observability → Destinations → Add destination**. Create two destinations using your actual reachable hostname:

| Destination name | Type | OTLP endpoint | Custom header |
| --- | --- | --- | --- |
| `geo-pi-traces` | Traces | `https://otel.your-domain.example/v1/traces` | `Authorization: Bearer <contents of otel_ingest_token>` |
| `geo-pi-logs` | Logs | `https://otel.your-domain.example/v1/logs` | `Authorization: Bearer <contents of otel_ingest_token>` |

Then merge [cloudflare-observability.jsonc](../CONFIG/observability/cloudflare-observability.jsonc) into the application's `wrangler.jsonc`. The `destinations` arrays contain **the exact account destination names**, not URLs. They are empty in the checked-in deployment config so a deployment does not reference destinations that do not exist yet. Keep endpoint authentication in the account destinations, not Wrangler source.

The configuration enables native traces at 10% and logs at 100%, keeps the Cloudflare copy with `persist: true`, and redacts URL query strings (including sign-in tokens). For an initial verification pass, temporarily use trace sampling `1`, generate a request, then restore the chosen rate. Sampling native HTTP traffic does not change the custom Workflow span sampling. `persist: false` sends data externally without retaining the Cloudflare copy; choose it only when that is the desired storage policy. Staging can set its own `observability` object under `env.staging` with separate destination names; otherwise verify the inherited configuration during its dry run.

Run `npm run check`, redeploy the Worker, generate traffic, and check the dashboard's destination delivery status. Cloudflare notes delivery can take several minutes. In Grafana Explore, query Tempo by the Worker's service name and Loki with `{service_name="<worker-service-name>"}`. Native logs retain trace identifiers as structured metadata. These platform trace IDs are distinct from the deterministic custom Workflow trace IDs; the implementation does not claim a shared parent across those two sources.

For an existing live Worker, the API can update just Observability without uploading code or replacing bindings: read its current settings, merge the `observability` object, then send JSON to `PATCH /accounts/{account_id}/workers/scripts/{script_name}/script-settings`. Preserve any existing destinations and unrelated settings. Also update Wrangler after activation so the next deployment retains the connection. Creating native destinations requires **Workers Observability Write**; creating the tunnel hostname's DNS record requires **DNS Write/Edit** for that zone. A Wrangler OAuth session that can deploy Workers or create tunnels may still lack these permissions.

Native traces are stored in Tempo, but only spans from `geo-observability.runner` feed application run metrics. This prevents native operations or URL-shaped names from increasing run counters or metric cardinality. Loki indexes only service and deployment environment; other attributes stay as structured metadata. Native logs may contain whatever the application logs, so protect access and avoid logging prompts, answers or credentials. Query-string redaction does not sanitize arbitrary log bodies.

Cloudflare currently exports **logs and traces**, not Workers infrastructure/custom metrics, through this integration. Prometheus receives the application's span-derived metrics and the Pi's host/service metrics. Domain-level **Cloudflare Traces** is a separate opt-in under the domain's trace export settings and can use the same trace destination if enabled.

### Add application Workflow outcomes and provider spans

Set the Worker secrets in the application checkout. The command prompts receive the actual values; do not put tokens in shell history:

```sh
npx wrangler secret put OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
# Value: https://otel.your-domain.example/v1/traces
npx wrangler secret put OTEL_EXPORTER_HEADERS
# Value: a JSON object with Authorization: "Bearer <contents of otel_ingest_token>"
```

Use `--env staging` for staging, with the staging endpoint/credentials as appropriate. Deploy the updated Worker after its normal checks. Alternatively set `OTEL_EXPORTER_OTLP_ENDPOINT` to the base URL; the app appends `/v1/traces`.

| Setting | Behavior |
| --- | --- |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Full OTLP/HTTP JSON trace URL; highest precedence |
| `OTEL_EXPORTER_URL` | Existing full trace URL setting remains supported |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Base URL, used if neither full endpoint is set |
| `OTEL_EXPORTER_OTLP_HEADERS` | Standard comma-separated, percent-encoded `key=value` headers |
| `OTEL_EXPORTER_HEADERS` | Existing JSON header object; overrides matching standard headers |
| `OTEL_SERVICE_NAME` | Defaults to `geo-observability` |
| `OTEL_EXPORTER_OTLP_TIMEOUT` | Milliseconds; defaults to 2000, bounded to 250–5000 |

No endpoint means no export. HTTPS is required outside `ENVIRONMENT=development`; redirects are rejected. Export failures and partial rejections generate a redacted `otel_export_failed` warning and do not fail the application run. Prompts, answers, raw provider bodies, citation URLs and exception messages are not exported. Trace attributes still contain tenant/project/run identifiers, so restrict Grafana access to authorized operators. Every accepted span feeds metrics; no application sampling is enabled.

## 5. Verify end to end

On the Pi, install the project's Node 22+ development dependencies if you want to use its smoke test. From the repository root with the stack running:

```sh
npm ci
npm run test:observability
```

This uses the **application's actual exporter** to submit synthetic spans, and separately submits native-style OTLP logs and traces. It verifies unauthenticated/wrong-token rejection, linked spans in Tempo, increases in all three outcome counters, duration buckets and trace-linked exemplars in Prometheus, logs in Loki, absence of per-customer metric labels, separation of native spans from application metrics, and all three Grafana data sources. It reads credentials from `CONFIG/observability/.secrets`; custom ports can be passed through `OTLP_PORT`, `PROMETHEUS_PORT`, `TEMPO_PORT`, `LOKI_PORT`, `GRAFANA_PORT`, and `COLLECTOR_HEALTH_PORT`. `OBSERVABILITY_SECRETS_DIR` overrides the credential directory. Synthetic Workflow data uses service name `geo-observability-smoke` and is excluded from the failed-run alert. This local test does not create Cloudflare account destinations or verify Cloudflare delivery.

Then verify the **physical Pi**:

1. Open Prometheus locally via SSH forwarding of port 9090. `/targets` should show `pi5`, `otel-collector`, `otel-spans`, `tempo`, `loki`, `grafana`, and `prometheus` up.
2. Check `node_filesystem_size_bytes{job="pi5",mountpoint="/mnt/geo-nvme"}` against `df -B1 /mnt/geo-nvme`; check filesystem free space, CPU, available memory and temperature in Grafana. The desktop smoke test cannot validate these hardware signals.
3. Run a real project pass in the portal. In Grafana, select its environment and inspect a `geo.run` trace with a `chat <engine>` child. Confirm completed/skipped/failed counters match the observed pass, allowing for scrape/flush intervals and delivery limitations.
4. Restart the containers and confirm Grafana provisioning, historical Prometheus samples, Tempo traces and Loki logs survive. Live span-aggregation counters may reset on Collector restart; Prometheus handles counter resets.
5. Reboot the Pi once and recheck the mount, container status, target health and historical data. Check `journalctl -u docker -u geo-observability-monitoring` if startup fails.

## 6. Start at boot, retain data and back up

Adjust the checkout/mount paths in `CONFIG/observability/geo-observability-monitoring.service`, then:

```sh
sudo cp CONFIG/observability/geo-observability-monitoring.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now geo-observability-monitoring.service
```

The Compose services restart automatically, and the systemd unit requires the NVMe mount. With the default `unless-stopped` policy, the Docker dependency in step 2 is also needed because Docker itself may restart existing containers before this Compose unit runs. On a shared Docker host whose images remain on the SD card, set `RESTART_POLICY=on-failure` instead: Docker restarts crashed containers, while this systemd unit starts the stack at boot after the mount check. The unit is enabled under both `multi-user.target` and `docker.service`, and follows Docker stop/restart operations with `PartOf=docker.service`. This avoids changing the shared daemon's storage or startup requirements.

For a consistent small-installation backup, stop the stack, copy the five state directories plus `.env` and `.secrets` to a protected **separate device or backup service**, then start it again. Use a tool that preserves numeric ownership and permissions. An additional directory on the same NVMe is not a drive-failure backup. Restore the state with the same pinned image versions, ownership and mount paths before starting Compose. Keep configuration in Git and credentials outside Git.

`docker compose down` preserves these bind-mounted data directories. Do not remove the directories to fix startup problems. Inspect free space and permissions first. During upgrades, back up, change explicit image versions, validate the Collector and Prometheus configs, and rerun the smoke test. For critical or growing workloads, move Tempo blocks to supported object storage and plan redundant monitoring/backup infrastructure.

## Verification recorded on 2026-11-14

- `npm run check` passed: 85 tests across 9 files, TypeScript, lint, 52 documentation pages and the production Worker dry run. A separate staging dry run passed.
- All seven pinned container images support Linux ARM64. Collector, Prometheus (including all 8 alert rules) and Loki configuration validation passed against the actual binaries.
- The running ARM64 stack passed authenticated OTLP ingestion, linked application traces, outcome counters, duration histograms, trace-linked exemplars, native-style logs/traces, native/application metric separation, and Grafana provisioning with three healthy data sources.
- An actual local Worker API → Queue → Workflow run saved its D1/R2 answer and exported linked spans to Tempo plus an outcome metric to Prometheus. This caught and fixed a Workers-specific unsupported fetch redirect option; the regression test uses the native Workers Request parser.
- Historical Tempo traces, Prometheus samples and Loki logs survived container restarts. A trace submitted while Tempo was down survived a Collector restart and was delivered after Tempo recovered. Native log trace identifiers were retained as Loki structured metadata.

The initial checks ran in ARM64 Docker containers on the development workstation with filesystem bind mounts. The workstation was over Loki's default 90% disk-use threshold, so its refusal to ingest was observed and the tiny synthetic-log test used a **test-only 99% threshold override**. The deployed Pi configuration retains the 90% protection.

### Physical deployment on `pi5-dev`

The monitoring stack is installed at `/opt/geo-observability` and enabled through `geo-observability-monitoring.service`. SSH uses `pi5-tail` (`pi@pi5-dev` over Tailscale). All seven services run on the 16GB ARM64 Pi; the app continues to run on Cloudflare.

| Live setting | Value |
| --- | --- |
| NVMe | WD_BLACK SN770M 2TB, ext4 at `/srv/nvme` |
| Telemetry state | `/srv/nvme/geo-observability/{collector,prometheus,tempo,loki,grafana}` |
| Grafana | `127.0.0.1:3000` |
| Authenticated OTLP HTTP | `127.0.0.1:14318` |
| Prometheus | `127.0.0.1:19090`, 90 days / 150GiB |
| Tempo / Loki / Collector health | `127.0.0.1:3200` / `3100` / `13133` |
| Profiles / restart policy | `pi,tunnel` / `on-failure` |
| Cloudflare Tunnel | `geo-observability-pi5`, ID `fc9cb69c-4d1b-40c0-87f9-c26b44af56c4` |
| Planned public OTLP hostname | `otel.bluehighlightedtext.com` |

The physical Pi passed the same authenticated-ingestion smoke test, including linked traces, all three outcomes, exemplars, native-style logs/traces and all three Grafana data sources. All seven Prometheus targets were up. The NVMe filesystem metric reported 1,967,845,998,592 bytes, with roughly 1.1TiB available; CPU temperature was about 53°C, with `throttled=0x0`. Trace data, Loki logs and historical Prometheus samples survived a full monitoring-service restart. A trace accepted while Tempo was stopped remained in the NVMe-backed Collector queue through a Collector restart, then arrived in Tempo when it recovered; both export queues drained to zero. These are functional checks, not a sustained-load benchmark.

Existing Home Assistant, Ollama, native Prometheus, the older OTEL/Jaeger pilot, and Tailscale Serve/Funnel routes remain in place. Separate OTLP/Prometheus host ports avoid conflicts. Docker/containerd images remain on the SD card; all five telemetry state mounts were verified on the NVMe. The shared host has about 7–8GiB available after startup. Configured container limits total about 5.1GiB: Tempo 2GiB; Prometheus/Grafana/Loki 768MiB each; Collector 512MiB; node-exporter 128MiB; tunnel 256MiB.

**Memory-limit limitation:** this Pi currently boots with `cgroup_disable=memory`, and Docker discards hard memory limits. The running services have explicit Go memory targets (Tempo 1536MiB; Prometheus/Grafana/Loki 512MiB; Collector 384MiB; node-exporter 96MiB; tunnel 192MiB), plus the Collector's memory limiter. Enabling the kernel memory controller requires a boot-configuration change and reboot; neither was performed during this shared-host deployment. A full Pi reboot/mount-failure recovery test remains outstanding.

**Cloudflare activation status:** the dedicated tunnel is healthy with four registered connections, but the DNS record and native account destinations still require a token with DNS Edit and Workers Observability Write permissions. The current Wrangler OAuth receives HTTP 403 for those APIs. The intended destinations are `geo-pi-traces` → `https://otel.bluehighlightedtext.com/v1/traces` and `geo-pi-logs` → `https://otel.bluehighlightedtext.com/v1/logs`, each using the Pi's bearer token. Live Worker settings and the checked-in destination arrays remain unchanged until those destinations exist. Actual native Cloudflare delivery is not yet verified.

Access Grafana from the workstation with `ssh -N -L 3000:127.0.0.1:3000 pi5-tail`, then open `http://localhost:3000`. The user is `admin`; retrieve its password privately on the Pi from `/opt/geo-observability/CONFIG/observability/.secrets/grafana_admin_password`. The ingest and tunnel credentials are in the same protected directory. They are not committed or printed in verification logs.

## References

- [OpenTelemetry span-metrics connector](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/v0.165.0/connector/spanmetricsconnector)
- [Collector bearer authentication](https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/v0.165.0/extension/bearertokenauthextension)
- [Tempo monolithic deployment and ARM64 support](https://grafana.com/docs/tempo/latest/set-up-for-tracing/setup-tempo/deploy/locally/linux/)
- [Prometheus storage and retention](https://prometheus.io/docs/prometheus/latest/storage/)
- [Docker and containerd data locations](https://docs.docker.com/engine/daemon/#daemon-data-directory)
- [Cloudflare Observability OTLP destinations](https://developers.cloudflare.com/observability/export/opentelemetry/)
- [Workers native OpenTelemetry export](https://developers.cloudflare.com/workers/observability/opentelemetry-export/)
- [Loki OTLP ingestion](https://grafana.com/docs/loki/latest/send-data/otel/)
