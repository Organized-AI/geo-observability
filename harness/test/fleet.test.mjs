import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import {
  buildSnapshot,
  fleetConfig,
  parseSwapUsage,
  parseMemoryPressure,
  shortBytes,
  shortDuration,
  trmnlPayload,
  validateWebhookUrl,
  pushTrmnl,
  renderLiquidSubset,
  liquidVariables,
  previewHtml,
  collectSource,
  TRMNL_DIR,
} from "../lib/fleet.mjs";
import { loadProject } from "../lib/project.mjs";

const NOW = Date.UTC(2026, 10, 22, 21, 0, 0);
const nowSec = NOW / 1000;
const s = (labels, value) => ({ labels, value });

function disk(device, mount, free, total) {
  return { free: s({ device, mount }, free), total: s({ device, mount }, total) };
}

function hubFixture({ claw = 0.05, seenAge = 10 } = {}) {
  const disks = [
    disk("pi5-dev", "/srv/nvme", 1.16e12, 1.97e12),
    disk("pi5-dev", "/", 75e9, 125e9),
    disk("mac-mini-1", "/System/Volumes/Data", 100e9, 245e9),
    // APFS volumes repeat the container numbers; only the Data volume may count.
    disk("mac-mini-1", "/System/Volumes/VM", 1e9, 245e9),
    disk("mac-mini-2", "/System/Volumes/Data", claw * 245e9, 245e9),
    disk("macbook-1", "/System/Volumes/Data", 0.15 * 494e9, 494e9),
  ];
  const devices = ["pi5-dev", "mac-mini-1", "mac-mini-2", "macbook-1"];
  return {
    free: disks.map((d) => d.free),
    total: disks.map((d) => d.total),
    seen: devices.map((device) => s({ device }, nowSec - seenAge)),
    up: devices.map((device) => s({ job: "disk-agent", device }, 1)),
  };
}

const local = {
  memTotal: [s({ host: "mac-mini-2" }, 16e9)],
  memActive: [s({ host: "mac-mini-2" }, 4e9)],
  memWired: [s({ host: "mac-mini-2" }, 2e9)],
  memCompressed: [s({ host: "mac-mini-2" }, 6e9)],
  swapUsed: [s({ host: "mac-mini-2" }, 0)],
  swapTotal: [s({ host: "mac-mini-2" }, 0)],
  boot: [s({ host: "mac-mini-2" }, nowSec - 86400)],
  load: [s({ host: "mac-mini-2" }, 1.5)],
  seen: [s({ host: "mac-mini-2" }, nowSec - 5)],
  hermes: [s({}, 12)],
};

const self = { hostname: "Mac-mini-1", memUsed: 0.5, memTotal: 16e9, uptime: 7200, load: 2, swap: { used: 1e9, total: 4e9 } };

const config = () => fleetConfig(loadProject());

test("parsers read macOS swap and memory pressure output", () => {
  assert.deepEqual(parseSwapUsage("total = 9216.00M  used = 7893.31M  free = 1322.69M  (encrypted)"), {
    total: 9216 * 1024 ** 2,
    used: 7893.31 * 1024 ** 2,
  });
  assert.equal(parseSwapUsage("nonsense"), null);
  assert.ok(Math.abs(parseMemoryPressure("System-wide memory free percentage: 42%") - 0.58) < 1e-9);
});

test("formatters are short enough for e-ink", () => {
  assert.equal(shortBytes(1.16e12), "1.2 TB");
  assert.equal(shortBytes(245e9), "245 GB");
  assert.equal(shortBytes(null), "—");
  assert.equal(shortDuration(30), "30s");
  assert.equal(shortDuration(7200), "2h");
  assert.equal(shortDuration(3 * 86400), "3d");
});

test("buildSnapshot picks one APFS volume, applies thresholds and fills memory", () => {
  const snap = buildSnapshot(config(), { hub: hubFixture(), local, self, now: NOW, timeZone: "UTC" });
  const byName = Object.fromEntries(snap.hosts.map((h) => [h.name, h]));
  assert.equal(byName["Jordan mini"].disks.length, 1);
  assert.equal(byName["Jordan mini"].disks[0].free_pct, 41);
  assert.equal(byName["Jordan mini"].mem, "50%");
  assert.equal(byName["Jordan mini"].state, "ok");
  assert.equal(byName["Claw mini"].state, "crit");
  assert.equal(byName["Claw mini"].mem, "75%");
  assert.equal(byName["Claw mini"].uptime, "24h");
  assert.equal(byName["MacBook Pro"].state, "warn");
  assert.equal(byName["MacBook Pro"].mem, "—");
  assert.deepEqual(byName["Pi 5"].disks.map((d) => d.label), ["NVMe", "SD"]);
  assert.equal(snap.services[0].state, "ok");
  assert.equal(snap.overall, "crit");
  assert.ok(snap.alerts.some((a) => a.startsWith("Claw mini SSD: 5% free")));
});

test("stale readings and dead sources are shown, not hidden", () => {
  const stale = buildSnapshot(config(), { hub: hubFixture({ claw: 0.5, seenAge: 900 }), local, self, now: NOW });
  // A warn or crit disk outranks stale; everything else must read stale.
  assert.ok(stale.hosts.every((h) => ["stale", "warn", "crit"].includes(h.state)));
  assert.ok(!stale.hosts.some((h) => h.state === "ok"));
  assert.ok(stale.alerts.some((a) => a.includes("last reading 15m ago")));

  const down = buildSnapshot(config(), { hub: { error: "fetch failed" }, local: { error: "fetch failed" }, self, now: NOW });
  assert.equal(down.sources.hub, "down: fetch failed");
  assert.equal(down.alerts[0], "Local Prometheus down: fetch failed");
  assert.ok(down.hosts.every((h) => h.state === "stale"));
  assert.equal(down.services[0].state, "unknown");
});

test("collectSource reports a dead server once instead of throwing", async () => {
  const failing = async () => {
    throw new Error("fetch failed");
  };
  assert.deepEqual(await collectSource("http://x", { a: "up" }, { fetchImpl: failing }), { error: "fetch failed" });
  assert.deepEqual(await collectSource(undefined, { a: "up" }), { error: "not configured" });
});

test("payload fits the TRMNL webhook limit", () => {
  const snap = buildSnapshot(config(), { hub: hubFixture(), local, self, now: NOW });
  const body = JSON.parse(trmnlPayload(snap));
  assert.ok(body.merge_variables.hosts.length === 4);
  assert.throws(() => trmnlPayload({ pad: "x".repeat(6000) }), /TRMNL webhooks accept/);
});

test("webhook URL must be a TRMNL custom plugin endpoint", () => {
  assert.equal(validateWebhookUrl("https://trmnl.com/api/custom_plugins/abc-123"), "https://trmnl.com/api/custom_plugins/abc-123");
  assert.throws(() => validateWebhookUrl("http://trmnl.com/api/custom_plugins/abc"));
  assert.throws(() => validateWebhookUrl("https://evil.example/api/custom_plugins/abc"));
  assert.throws(() => validateWebhookUrl("not a url"));
});

test("pushTrmnl posts merge_variables and rejects redirects", async () => {
  const snap = buildSnapshot(config(), { hub: hubFixture(), local, self, now: NOW });
  let seen;
  const status = await pushTrmnl("https://trmnl.com/api/custom_plugins/abc", snap, {
    fetchImpl: async (url, init) => {
      seen = { url, init };
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(status, 200);
  assert.equal(seen.init.method, "POST");
  assert.equal(seen.init.redirect, "manual");
  assert.ok(JSON.parse(seen.init.body).merge_variables.hosts);
  await assert.rejects(
    pushTrmnl("https://trmnl.com/api/custom_plugins/abc", snap, { fetchImpl: async () => new Response("", { status: 302 }) }),
    /redirected/,
  );
  await assert.rejects(
    pushTrmnl("https://trmnl.com/api/custom_plugins/abc", snap, { fetchImpl: async () => new Response("", { status: 429 }) }),
    /rate limit/,
  );
});

test("Liquid subset renders loops, conditions and escapes", () => {
  const html = renderLiquidSubset(
    '{% for h in hosts %}<i>{{ h.n }}</i>{% if h.ok %}Y{% else %}N{% endif %}{% if h.n != "b" %}!{% endif %}{% endfor %}{% if none %}x{% else %}empty{% endif %}',
    { hosts: [{ n: "a", ok: true }, { n: "<b>", ok: false }], none: [] },
  );
  assert.equal(html, "<i>a</i>Y!<i>&lt;b&gt;</i>N!empty");
});

for (const layout of ["full", "half_horizontal"]) {
  test(`${layout}.liquid only uses variables the snapshot provides`, () => {
    const template = readFileSync(join(TRMNL_DIR, `${layout}.liquid`), "utf8");
    const snap = buildSnapshot(config(), { hub: hubFixture(), local, self, now: NOW });
    for (const path of liquidVariables(template)) {
      const value = path.split(".").reduce((v, k) => v?.[k], snap);
      assert.notEqual(value, undefined, `${layout}.liquid uses ${path}, which the snapshot lacks`);
    }
    const html = previewHtml(snap, { layout });
    assert.ok(html.includes("Claw mini"));
    assert.ok(!/{{|{%/.test(html), "unrendered Liquid left in preview");
  });
}
