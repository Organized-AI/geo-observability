// Fleet health snapshot for the TRMNL e-ink display.
//
// Sources (all read-only HTTP, no SSH):
//   hub    Pi 5 Prometheus over Tailscale. disk-agent scrapes every device on :9988.
//   local  This Mac's Prometheus. node-exporter on the second Mac mini, Hermes watchdog.
//   self   The machine running the harness (uptime, memory, swap, load).
// The snapshot is small enough for a TRMNL webhook (5 KB) and shows missing or
// stale readings as such instead of hiding them.
import os from "node:os";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { HARNESS_ROOT, run } from "./util.mjs";

export const TRMNL_DIR = join(HARNESS_ROOT, "trmnl");
export const TRMNL_MAX_BYTES = 5 * 1024;
export const TRMNL_SECRET = "trmnl/webhook-url";

const RANK = { ok: 0, unknown: 1, stale: 2, warn: 3, crit: 4 };
const worst = (...states) => states.filter(Boolean).reduce((a, b) => (RANK[b] > RANK[a] ? b : a), "ok");

export function fleetConfig(project) {
  const fleet = project.fleet;
  if (!fleet?.hosts?.length) throw new Error("harness/project.json has no fleet.hosts.");
  return {
    staleSeconds: 300,
    ...fleet,
    thresholds: { diskFreeWarn: 0.2, diskFreeCrit: 0.1, memWarn: 0.85, memCrit: 0.95, swapWarn: 0.8, ...fleet.thresholds },
  };
}

// ── Prometheus ──────────────────────────────────────────────────────────────

export async function promQuery(base, query, { timeoutMs = 6000, fetchImpl = fetch } = {}) {
  const url = `${base.replace(/\/$/, "")}/api/v1/query?query=${encodeURIComponent(query)}`;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (body.status !== "success") throw new Error(body.error ?? "query failed");
  return body.data.result.map((r) => ({ labels: r.metric, value: Number(r.value[1]) }));
}

const HUB_QUERIES = {
  free: 'disk_free_bytes{job="disk-agent"}',
  total: 'disk_total_bytes{job="disk-agent"}',
  seen: 'max by (device) (timestamp(disk_free_bytes{job="disk-agent"}))',
  up: 'up{job="disk-agent"}',
};

const LOCAL_QUERIES = {
  memTotal: "node_memory_total_bytes",
  memActive: "node_memory_active_bytes",
  memWired: "node_memory_wired_bytes",
  memCompressed: "node_memory_compressed_bytes",
  swapUsed: "node_memory_swap_used_bytes",
  swapTotal: "node_memory_swap_total_bytes",
  boot: "node_boot_time_seconds",
  load: "node_load1",
  seen: "timestamp(node_load1)",
};

// Runs every query against one server. A dead server yields { error } so the
// snapshot can say which source is missing.
export async function collectSource(base, queries, options = {}) {
  if (!base) return { error: "not configured" };
  const entries = await Promise.all(
    Object.entries(queries).map(async ([key, query]) => {
      try {
        return [key, await promQuery(base, query, options)];
      } catch (error) {
        return [key, { error: error.message }];
      }
    }),
  );
  const out = Object.fromEntries(entries);
  const failed = Object.values(out).filter((v) => v?.error);
  if (failed.length === entries.length) return { error: failed[0].error };
  return out;
}

// ── This machine ────────────────────────────────────────────────────────────

export function parseSwapUsage(text) {
  const num = (key) => {
    const match = new RegExp(`${key} = ([\\d.]+)([KMGT])`).exec(text ?? "");
    if (!match) return null;
    const scale = { K: 1, M: 2, G: 3, T: 4 }[match[2]];
    return Number(match[1]) * 1024 ** scale;
  };
  const total = num("total");
  const used = num("used");
  return total == null || used == null ? null : { total, used };
}

export function parseMemoryPressure(text) {
  const match = /free percentage:\s*(\d+)%/.exec(text ?? "");
  return match ? 1 - Number(match[1]) / 100 : null;
}

export async function collectSelf({ runImpl = run } = {}) {
  const self = {
    hostname: os.hostname(),
    memTotal: os.totalmem(),
    uptime: os.uptime(),
    load: os.loadavg()[0],
    memUsed: null,
    swap: null,
  };
  if (process.platform === "darwin") {
    const [pressure, swap, name] = await Promise.all([
      runImpl("memory_pressure", ["-Q"]).catch(() => null),
      runImpl("sysctl", ["-n", "vm.swapusage"]).catch(() => null),
      runImpl("scutil", ["--get", "LocalHostName"]).catch(() => null),
    ]);
    self.memUsed = parseMemoryPressure(pressure?.stdout);
    self.swap = parseSwapUsage(swap?.stdout);
    if (name?.stdout?.trim()) self.hostname = name.stdout.trim();
  } else {
    try {
      const info = Object.fromEntries(
        readFileSync("/proc/meminfo", "utf8")
          .split("\n")
          .map((line) => /^(\w+):\s+(\d+)/.exec(line))
          .filter(Boolean)
          .map((m) => [m[1], Number(m[2]) * 1024]),
      );
      self.memUsed = 1 - info.MemAvailable / info.MemTotal;
      self.swap = { total: info.SwapTotal, used: info.SwapTotal - info.SwapFree };
    } catch {
      self.memUsed = 1 - os.freemem() / os.totalmem();
    }
  }
  return self;
}

// ── Formatting ──────────────────────────────────────────────────────────────

export function shortBytes(bytes) {
  if (bytes == null || !Number.isFinite(bytes)) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function shortDuration(seconds) {
  if (seconds == null || !Number.isFinite(seconds)) return "—";
  const s = Math.max(0, Math.round(seconds));
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172800) return `${Math.round(s / 3600)}h`;
  return `${Math.round(s / 86400)}d`;
}

const pct = (ratio) => (ratio == null || !Number.isFinite(ratio) ? null : Math.round(ratio * 100));

// ── Snapshot ────────────────────────────────────────────────────────────────

function pick(series, match) {
  if (!Array.isArray(series)) return null;
  const hit = series.find((s) => Object.entries(match).every(([k, v]) => s.labels[k] === v));
  return hit ? hit.value : null;
}

function diskState(freeRatio, t) {
  if (freeRatio == null) return "unknown";
  if (freeRatio < t.diskFreeCrit) return "crit";
  if (freeRatio < t.diskFreeWarn) return "warn";
  return "ok";
}

function memState(used, t) {
  if (used == null) return null;
  if (used >= t.memCrit) return "crit";
  if (used >= t.memWarn) return "warn";
  return "ok";
}

// Pure: turns raw source results into the TRMNL payload.
export function buildSnapshot(config, { hub, local, self, now = Date.now(), timeZone } = {}) {
  const t = config.thresholds;
  const nowSec = now / 1000;
  const alerts = [];
  const sources = {
    hub: hub?.error ? `down: ${hub.error}` : "ok",
    local: local?.error ? `down: ${local.error}` : "ok",
  };

  const hosts = config.hosts.map((host) => {
    const device = host.device ?? host.id;
    const seenAt = hub?.error ? null : pick(hub?.seen, { device });
    const age = seenAt == null ? null : nowSec - seenAt;
    const reachable = hub?.error ? null : pick(hub?.up, { job: "disk-agent", device });

    // APFS volumes share one container, so each host reports one mount per
    // physical disk (the Data volume on macOS) instead of summing volumes.
    const disks = (host.disks ?? [{ mount: "/System/Volumes/Data", label: "SSD" }]).map((disk) => {
      const free = hub?.error ? null : pick(hub?.free, { device, mount: disk.mount });
      const total = hub?.error ? null : pick(hub?.total, { device, mount: disk.mount });
      const freeRatio = free != null && total ? free / total : null;
      const state = diskState(freeRatio, t);
      if (state === "crit" || state === "warn") {
        alerts.push(`${host.label} ${disk.label}: ${pct(freeRatio)}% free (${shortBytes(free)})`);
      }
      return {
        label: disk.label,
        free: shortBytes(free),
        total: shortBytes(total),
        used_pct: freeRatio == null ? 0 : 100 - pct(freeRatio),
        free_pct: pct(freeRatio),
        state,
      };
    });

    // Memory, swap, uptime and load: node-exporter on the local Prometheus, or
    // this process when the host is the one running the harness.
    let mem = null;
    const isSelf = self && (host.selfNames ?? []).some((n) => n.toLowerCase() === String(self.hostname).toLowerCase());
    if (isSelf) {
      mem = {
        used: self.memUsed,
        total: self.memTotal,
        swapUsed: self.swap?.used ?? null,
        swapTotal: self.swap?.total ?? null,
        uptime: self.uptime,
        load: self.load,
        age: 0,
      };
    } else if (host.nodeExporter && local && !local.error) {
      const m = { host: host.nodeExporter };
      const total = pick(local.memTotal, m);
      const busy = ["memActive", "memWired", "memCompressed"].map((k) => pick(local[k], m));
      const boot = pick(local.boot, m);
      const seen = pick(local.seen, m);
      if (total != null) {
        mem = {
          used: busy.every((v) => v != null) ? busy.reduce((a, b) => a + b, 0) / total : null,
          total,
          swapUsed: pick(local.swapUsed, m),
          swapTotal: pick(local.swapTotal, m),
          uptime: boot == null ? null : nowSec - boot,
          load: pick(local.load, m),
          age: seen == null ? null : nowSec - seen,
        };
      }
    }

    const mState = memState(mem?.used, t);
    if (mState === "crit" || mState === "warn") alerts.push(`${host.label} memory ${pct(mem.used)}% used`);
    const swapRatio = mem?.swapTotal ? mem.swapUsed / mem.swapTotal : null;
    const swapState = swapRatio != null && swapRatio >= t.swapWarn ? "warn" : null;
    if (swapState) alerts.push(`${host.label} swap ${pct(swapRatio)}% used`);

    let state = worst(...disks.map((d) => d.state), mState, swapState);
    if (age == null || reachable === 0) {
      state = worst(state, "stale");
      alerts.push(`${host.label}: no disk-agent reading`);
    } else if (age > config.staleSeconds) {
      state = worst(state, "stale");
      alerts.push(`${host.label}: last reading ${shortDuration(age)} ago`);
    }

    return {
      name: host.label,
      state,
      seen: shortDuration(age),
      disks,
      mem: mem?.used == null ? "—" : `${pct(mem.used)}%`,
      mem_total: shortBytes(mem?.total),
      swap: mem?.swapTotal ? `${shortBytes(mem.swapUsed)} / ${shortBytes(mem.swapTotal)}` : mem ? "off" : "—",
      uptime: shortDuration(mem?.uptime),
      load: mem?.load == null ? "—" : mem.load.toFixed(2),
    };
  });

  const services = (config.services ?? []).map((service) => {
    const source = service.source === "hub" ? hub : local;
    const value = source?.error ? null : pick(source?.[service.id], {});
    let state = "unknown";
    let detail = source?.error ? "source down" : "no data";
    if (value != null) {
      state = value > (service.maxAge ?? 120) ? "crit" : "ok";
      detail = `heartbeat ${shortDuration(value)} ago`;
    }
    if (state !== "ok") alerts.push(`${service.label}: ${detail}`);
    return { name: service.label, state, detail };
  });

  for (const [name, status] of Object.entries(sources)) {
    if (status !== "ok") alerts.unshift(`${name === "hub" ? "Pi Prometheus" : "Local Prometheus"} ${status}`);
  }

  const states = [...hosts, ...services].map((x) => x.state);
  const counts = { ok: 0, warn: 0, crit: 0, stale: 0, unknown: 0 };
  for (const s of states) counts[s] += 1;
  const overall = worst(...states);

  const date = new Date(now);
  const updated = date.toLocaleString("en-US", {
    timeZone,
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });

  return {
    title: config.title ?? "Fleet",
    updated,
    updated_at: date.toISOString(),
    overall,
    headline: overall === "ok" ? "All systems normal" : `${alerts.length} need${alerts.length === 1 ? "s" : ""} attention`,
    counts,
    hosts,
    services,
    alerts: alerts.slice(0, 6),
    sources,
  };
}

export async function collectFleet(project, options = {}) {
  const config = fleetConfig(project);
  const [hub, local, self] = await Promise.all([
    collectSource(config.prometheus?.hub, HUB_QUERIES, options),
    collectSource(config.prometheus?.local, {
      ...LOCAL_QUERIES,
      ...Object.fromEntries((config.services ?? []).filter((s) => s.source !== "hub").map((s) => [s.id, s.query])),
    }, options),
    collectSelf(options),
  ]);
  return buildSnapshot(config, { hub, local, self, timeZone: config.timeZone });
}

// ── TRMNL ───────────────────────────────────────────────────────────────────

export function trmnlPayload(snapshot) {
  const body = JSON.stringify({ merge_variables: snapshot });
  const bytes = Buffer.byteLength(body);
  if (bytes > TRMNL_MAX_BYTES) throw new Error(`Snapshot is ${bytes} bytes; TRMNL webhooks accept ${TRMNL_MAX_BYTES}.`);
  return body;
}

export function validateWebhookUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error("The TRMNL webhook URL is not a valid URL.");
  }
  const okHost = ["trmnl.com", "usetrmnl.com"].includes(url.hostname);
  if (url.protocol !== "https:" || !okHost || !/^\/api\/custom_plugins\/[\w-]+$/.test(url.pathname)) {
    throw new Error("Expected https://trmnl.com/api/custom_plugins/<plugin UUID> from the plugin's settings page.");
  }
  return url.toString();
}

export async function pushTrmnl(webhookUrl, snapshot, { fetchImpl = fetch } = {}) {
  const response = await fetchImpl(validateWebhookUrl(webhookUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: trmnlPayload(snapshot),
    redirect: "manual",
    signal: AbortSignal.timeout(15000),
  });
  if (response.status >= 300 && response.status < 400) throw new Error(`TRMNL redirected (${response.status}); check the webhook URL.`);
  if (response.status === 429) throw new Error("TRMNL rate limit: 12 updates an hour on the standard plan.");
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new Error(`TRMNL returned ${response.status}${text ? `: ${text.slice(0, 200)}` : ""}`);
  }
  return response.status;
}

// ── Local preview ───────────────────────────────────────────────────────────
// Mirrors harness/trmnl/full.liquid so the layout can be checked without a
// device. Keep the two in step; test/fleet checks that every Liquid variable
// exists in the snapshot.

const esc = (v) => String(v ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

export function renderLiquidSubset(template, data) {
  // Enough Liquid for our own templates: {% for x in a.b %}, {% if x.y == "s" %},
  // {% if x.y %}, {% else %}, {% endif %}, {% endfor %}, {{ x.y }} and {{ x.y | size }}.
  const tokens = template.split(/({%-?[\s\S]*?-?%}|{{[\s\S]*?}})/);
  let pos = 0;
  const lookup = (path, scope) =>
    path.split(".").reduce((value, key) => (key === "size" && Array.isArray(value) ? value.length : value?.[key]), scope);

  function walk(scope, stopAt) {
    let out = "";
    while (pos < tokens.length) {
      const token = tokens[pos++];
      const tag = /^{%-?\s*(\w+)\s*([\s\S]*?)\s*-?%}$/.exec(token);
      const out_ = /^{{\s*([\w.]+)\s*(?:\|\s*(\w+))?\s*}}$/.exec(token);
      if (tag) {
        const [, name, args] = tag;
        if (stopAt.includes(name)) return { out, stop: name };
        if (name === "for") {
          const [, item, path] = /^(\w+) in ([\w.]+)$/.exec(args);
          const start = pos;
          const list = lookup(path, scope) ?? [];
          if (!list.length) {
            walk(scope, ["endfor"]);
          }
          for (const value of list) {
            pos = start;
            out += walk({ ...scope, [item]: value }, ["endfor"]).out;
          }
        } else if (name === "if") {
          const cmp = /^([\w.]+)\s*(==|!=)\s*"([^"]*)"$/.exec(args);
          const truthy = cmp
            ? (String(lookup(cmp[1], scope)) === cmp[3]) === (cmp[2] === "==")
            : (() => {
                const v = lookup(args.trim(), scope);
                return Array.isArray(v) ? v.length > 0 : Boolean(v);
              })();
          const first = walk(scope, ["else", "endif"]);
          if (first.stop === "else") {
            const second = walk(scope, ["endif"]);
            out += truthy ? first.out : second.out;
          } else {
            out += truthy ? first.out : "";
          }
        }
        continue;
      }
      if (out_) {
        const value = lookup(out_[1], scope);
        out += esc(out_[2] === "size" && Array.isArray(value) ? value.length : value);
        continue;
      }
      out += token;
    }
    return { out, stop: null };
  }
  return walk(data, []).out;
}

export function liquidVariables(template) {
  const vars = new Set();
  const locals = new Set();
  for (const m of template.matchAll(/{%-?\s*for (\w+) in ([\w.]+)/g)) {
    locals.add(m[1]);
    vars.add(m[2]);
  }
  for (const m of template.matchAll(/{{\s*([\w.]+)|{%-?\s*if ([\w.]+)/g)) vars.add(m[1] ?? m[2]);
  return [...vars].filter((v) => !locals.has(v.split(".")[0]));
}

export function previewHtml(snapshot, { layout = "full" } = {}) {
  const template = readFileSync(join(TRMNL_DIR, `${layout}.liquid`), "utf8");
  const body = renderLiquidSubset(template, snapshot);
  const view = layout === "full" ? "view--full" : `view--${layout}`;
  const height = layout === "full" ? "100%" : "50%";
  const wrap = `<div class="view ${view}" style="height:${height}">${body}</div>`;
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${esc(snapshot.title)} · TRMNL preview</title>
<style>
  body{margin:0;padding:24px;background:#ddd;font-family:system-ui,sans-serif}
  .frame{width:800px;height:480px;position:relative;background:#fff;color:#000;overflow:hidden;box-shadow:0 2px 12px rgba(0,0,0,.25)}
</style></head>
<body><div class="frame screen">${wrap}</div></body></html>`;
}
