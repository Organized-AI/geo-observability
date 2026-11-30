# Observability — how it works

> Generated from `harness/project.json`. Runbook: `DOCUMENTATION/observability-pi5.md`.

The app stays on Cloudflare. Native Worker logs/traces and the app's custom Workflow spans are exported over OTLP/HTTPS to an authenticated Collector on a Raspberry Pi 5. The Pi stores metrics, traces and logs; Grafana reads all three.

## Flow
1. Cloudflare Worker + Workflows -> OTLP JSON over HTTPS + bearer token
2. Cloudflare Observability destinations -> native logs and traces over OTLP HTTPS
3. Cloudflare Tunnel (geo-observability-pi5) -> Collector on pi5-dev
4. Collector -> Tempo (traces), Loki (logs), Prometheus (span metrics + host metrics)
5. Prometheus + Tempo + Loki -> Grafana

## Application export
| Property | Value |
| --- | --- |
| Service name | `geo-observability` |
| Source | `src/lib/otel.ts` |
| Spans | geo.run (Workflow elapsed time, including retries); chat <engine> (actual provider call) |
| Trace id | deterministic per run; related spans share a trace id |
| Secrets | `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`, `OTEL_EXPORTER_HEADERS` |
| Alternatives | `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_EXPORTER_URL`, `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_TIMEOUT` |

Rules:
- No endpoint means no export.
- HTTPS required outside ENVIRONMENT=development; redirects rejected.
- Export failure is a redacted otel_export_failed warning; it never fails a run.
- Prompts, answers, raw provider bodies, citation URLs and exception messages are not exported.
- Trace attributes contain tenant/project/run ids; restrict Grafana access to operators.

## Native Cloudflare export
| Property | Value |
| --- | --- |
| Status | configured in wrangler.jsonc, not activated |
| Trace sampling | 0.1 |
| Log sampling | 1 |
| Persist Cloudflare copy | true |
| Redact query string | true |
| Trace destination | `geo-pi-traces` |
| Log destination | `geo-pi-logs` |
| Endpoint base | https://otel.bluehighlightedtext.com |

Destination names are intentionally empty in wrangler.jsonc until the account destinations exist. Live Worker settings currently have traces disabled and redaction off.

## Host
| Property | Value |
| --- | --- |
| Host | `pi5-dev` via `pi5-tail` |
| Hardware | 16GB RAM, WD_BLACK SN770M 2TB, ext4 at /srv/nvme |
| Checkout | `/opt/geo-observability` |
| Service | `geo-observability-monitoring.service` |
| Profiles / restart | pi,tunnel / on-failure |
| State root | `/srv/nvme/geo-observability` |
| Containers | otel-collector, tempo, loki, prometheus, grafana, node-exporter, cloudflared |

Ports (local to the Pi):
| Service | Address |
| --- | --- |
| grafana | `127.0.0.1:3000` |
| otlpHttp | `127.0.0.1:14318` |
| prometheus | `127.0.0.1:19090` |
| tempo | `127.0.0.1:3200` |
| loki | `127.0.0.1:3100` |
| collectorHealth | `127.0.0.1:13133` |

Retention:
| Data | Policy |
| --- | --- |
| prometheus | 90 days or 150GiB, whichever first |
| tempo | 14 days (no hard disk cap) |
| loki | 7 days (no hard disk cap) |
| collectorQueues | 1,000 queued export requests each for Tempo and Loki |

**Memory:** Host boots with cgroup_disable=memory; Docker discards hard memory limits. Go memory targets are set instead.

## Tunnel
| Property | Value |
| --- | --- |
| Name | `geo-observability-pi5` |
| ID | `fc9cb69c-4d1b-40c0-87f9-c26b44af56c4` |
| Status | healthy, four registered connections |
| Public hostname | `otel.bluehighlightedtext.com` |
| Origin | `http://otel-collector:4318` |
| DNS record | missing (needs DNS:Edit; current tokens return 403) |
| Auth | Collector bearer token; optional Access service token for the hostname |

## Credentials on the host
Directory: `/opt/geo-observability/CONFIG/observability/.secrets`
- `otel_ingest_token`
- `grafana_admin_password`
- `cloudflare_tunnel_token`

Never commit. Retrieve privately on the Pi; mirror into the harness store only when needed.

## Verified
- 2026-11-14 — Running ARM64 stack passed authenticated OTLP ingestion, linked traces, three outcome counters, duration buckets, exemplars, native-style logs/traces, native/application metric separation, and Grafana provisioning with three data sources.
- 2026-11-14 — A real local Worker API -> Queue -> Workflow run exported linked spans to Tempo and an outcome metric to Prometheus.
- 2026-11-14 — Historical Tempo traces, Prometheus samples and Loki logs survived container restarts; a trace accepted while Tempo was down survived a Collector restart.
- 2026-11-14 — Physical Pi: all seven Prometheus targets up, NVMe 1,967,845,998,592 bytes with ~1.1TiB free, CPU ~53C, throttled=0x0.
- 2026-11-14 — Worker OTLP secrets staged: OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://otel.bluehighlightedtext.com/v1/traces and OTEL_EXPORTER_OTLP_HEADERS carrying the 64-char ingest bearer. The Collector on 127.0.0.1:14318 returns 200 for that token and 401 for a wrong or missing one; a probe span landed in Tempo.

## Open
- otel.bluehighlightedtext.com has no DNS record, so the staged Worker endpoint cannot resolve yet.
- Account destinations geo-pi-traces and geo-pi-logs do not exist.
- Worker observability destination arrays are empty; native export delivers nothing.
- Live Worker traces are disabled and query-string redaction is off.
- Memory cgroup controller is disabled at boot; Docker memory limits are not enforced.
- Full Pi reboot / mount-failure recovery test has not been run.
- Native Cloudflare delivery to the Pi has not been verified end to end.

## References
- runbook: `DOCUMENTATION/observability-pi5.md`
- config: `CONFIG/observability/`
- smokeTest: `scripts/observability-smoke.mjs`
- dashboard: `CONFIG/observability/grafana/dashboards/geo-operations.json`

## Token use dashboard
`node harness/cli.mjs dashboard --open` combines AI Gateway token usage with Prometheus, Tempo, Loki and Grafana health from this host. See `harness/README.md`.

The deployed copy at https://geo-harness.jordan-691.workers.dev/tokens renders the same dashboard from the last snapshot pushed with `node harness/cli.mjs dashboard --push`. Credentials stay on the operator machine.
