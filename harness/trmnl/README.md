# TRMNL fleet screen

A one-screen health view of the fleet for a TRMNL e-ink display (800×480, black and white).

## What it shows

| Host | Disk | Memory, swap, uptime, load |
|---|---|---|
| Pi 5 | 2 TB NVMe (`/srv/nvme`) and SD card (`/`) | not yet: no node-exporter on the hub Prometheus |
| Jordan mini | Data volume | read locally when the harness runs on this Mac |
| Claw mini | Data volume | node-exporter on the local Prometheus |
| MacBook Pro | Data volume | not yet: no exporter |

Plus the Hermes heartbeat age and up to six alerts. A missing reading shows `—`, and a host with no disk-agent sample in five minutes shows **stale**.

Sources are read over HTTP only:

- **Pi Prometheus** (`fleet.prometheus.hub`) (Tailscale) scrapes `disk-agent` on every device at `:9988`.
- **Local Prometheus** `http://127.0.0.1:9090` scrapes node-exporter on Claw mini and the Hermes watchdog.

On macOS only the `/System/Volumes/Data` mount counts. Every APFS volume reports the shared container's free space, so adding them up would count the same space several times.

Thresholds live in `harness/project.json` under `fleet.thresholds`. By default a disk is **warn** below 20% free and **crit** below 10%, which matches disk-agent's target. Memory is warn at 85% used and crit at 95%. Swap is warn at 80%.

## Commands

```sh
node harness/cli.mjs fleet snapshot            # table in the terminal (--json for the payload)
node harness/cli.mjs fleet preview --open      # harness/.local/trmnl-full.html
node harness/cli.mjs fleet preview --layout half_horizontal
node harness/cli.mjs fleet push --dry-run      # payload size, no network call to TRMNL
node harness/cli.mjs fleet push                # send to the TRMNL webhook
```

## Set up the plugin

1. In TRMNL, create a **Private Plugin** and set the strategy to **Webhook**. Webhooks need a device with Developer edition enabled.
2. Paste `full.liquid` into the **Full** markup tab and `half_horizontal.liquid` into **Half horizontal**.
3. Copy the plugin's webhook URL (`https://trmnl.com/api/custom_plugins/<uuid>`) and store it in the Keychain:

   ```sh
   node harness/cli.mjs secrets set trmnl/webhook-url
   ```

4. Run `node harness/cli.mjs fleet push` once, then add the plugin to a playlist.

TRMNL accepts 5 KB per webhook and 12 webhooks an hour on the standard plan. The snapshot is about 1.5 KB. Every push replaces the whole snapshot.

## Schedule

Push every 15 minutes from this Mac with launchd (`~/Library/LaunchAgents/com.geo-observability.trmnl-fleet.plist`):

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.geo-observability.trmnl-fleet</string>
  <key>ProgramArguments</key><array>
    <string>/path/to/node</string>
    <string>/path/to/geo-observability/harness/cli.mjs</string>
    <string>fleet</string><string>push</string>
  </array>
  <key>StartInterval</key><integer>900</integer>
  <key>StandardErrorPath</key><string>/path/to/geo-observability/harness/.local/trmnl-fleet.log</string>
</dict></plist>
```

```sh
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.geo-observability.trmnl-fleet.plist
```

The job runs in the logged-in session, so it can read the Keychain.

## Editing the markup

`lib/fleet.mjs` renders the Liquid files locally with a small subset of Liquid: `for`, `if`/`else`, `==`/`!=` against strings, and `{{ path }}`. If you add other Liquid features, the local preview won't render them, though TRMNL will. `test/fleet.test.mjs` fails if a template uses a variable the snapshot doesn't provide.

## Gaps

- **Pi 5 memory, temperature and NVMe health.** The geo stack's node-exporter only answers on the Pi's loopback Prometheus (`:19090`), which needs SSH. Tailscale SSH is waiting on re-authentication. Exposing a read-only node-exporter on the tailnet, or adding it to the hub Prometheus, would fill this in. SMART data needs `smartctl_exporter`.
- **MacBook Pro memory.** Add node-exporter there, scrape it from the local Prometheus, and set `nodeExporter` on the host in `project.json`.
