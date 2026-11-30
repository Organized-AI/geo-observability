import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { parseSshConfig } from "../lib/devices.mjs";
import { parseStackOutput, formatBytes } from "../lib/observability.mjs";
import { resolvePermission, buildTokenRequest } from "../lib/cloudflare.mjs";
import { renderAll } from "../lib/knowledge.mjs";
import { loadProject } from "../lib/project.mjs";
import { HARNESS_ROOT } from "../lib/util.mjs";
import { parseSections, aggregateAiGateway } from "../lib/dashboard.mjs";
import { parseJsonLoose, extractScopes, buildDestinationBody, buildDnsBody } from "../lib/cfcli.mjs";

test("parseSshConfig reads aliases, host names, users and ports", () => {
  const hosts = parseSshConfig(`
# comment
Host pi5-tail
  HostName 100.64.0.10
  User pi
  Port 2222

Host a b
  HostName 1.2.3.4
  IdentityFile ~/.ssh/id_ed25519
`);
  assert.equal(hosts.length, 2);
  assert.equal(hosts[0].alias, "pi5-tail");
  assert.equal(hosts[0].hostname, "100.64.0.10");
  assert.equal(hosts[0].user, "pi");
  assert.equal(hosts[0].port, 2222);
  assert.deepEqual(hosts[1].aliases, ["a", "b"]);
  assert.equal(hosts[1].hostname, "1.2.3.4");
});

test("parseStackOutput turns the Pi script output into facts", () => {
  const parsed = parseStackOutput(`
@@host
pi5-dev
@@arch
aarch64
@@uptime
up 10 days
@@mount
/srv/nvme /dev/nvme0n1p1 ext4
@@disk
/dev/nvme0n1p1 2000 1000 1000 50% /srv/nvme
@@mem
16000000000 8000000000
@@temp
temp=53.2'C
@@cgroup
disabled
@@systemd
active
@@containers
otel-collector|Up 1 hour
loki|Up 2 hours
@@health
collector|13133|200
loki|3100|503
@@end
`);
  assert.equal(parsed.host, "pi5-dev");
  assert.equal(parsed.arch, "aarch64");
  assert.equal(parsed.disk.total, 2000);
  assert.equal(parsed.disk.available, 1000);
  assert.equal(parsed.disk.percent, 50);
  assert.equal(parsed.memory.available, 8000000000);
  assert.equal(parsed.temperature, 53.2);
  assert.equal(parsed.memoryCgroup, "disabled");
  assert.equal(parsed.systemd, "active");
  assert.equal(parsed.containers.length, 2);
  assert.equal(parsed.containers[0].name, "otel-collector");
  assert.equal(parsed.health[1].ok, false);
});

test("formatBytes is readable", () => {
  assert.equal(formatBytes(1024), "1.00 KiB");
  assert.equal(formatBytes(1024 ** 3), "1.00 GiB");
  assert.equal(formatBytes(undefined), "?");
});

test("resolvePermission matches exact names and known renames", () => {
  const groups = [
    { id: "1", name: "Workers Observability Write" },
    { id: "2", name: "Workers Scripts:Edit" },
    { id: "3", name: "DNS Edit" },
  ];
  assert.equal(resolvePermission(groups, "Workers Observability:Edit").id, "1");
  assert.equal(resolvePermission(groups, "Workers Scripts:Edit").id, "2");
  assert.equal(resolvePermission(groups, "DNS:Edit").id, "3");
  assert.equal(resolvePermission(groups, "Queues:Edit"), null);
});

test("buildTokenRequest builds account and zone policies and reports gaps", () => {
  const profile = {
    policies: [
      { scope: "account", permissions: ["Workers Scripts:Edit", "D1:Edit"] },
      { scope: "zone", permissions: ["Zone:Read"] },
    ],
  };
  const groups = [
    { id: "a", name: "Workers Scripts:Edit" },
    { id: "b", name: "D1:Edit" },
    { id: "c", name: "Zone:Read" },
  ];
  const built = buildTokenRequest({ name: "t", profile, accountId: "acc", zoneId: "zone", groups });
  assert.deepEqual(built.missing, []);
  assert.deepEqual(built.body.policies[0].resources, { "com.cloudflare.api.account.acc": "*" });
  assert.deepEqual(built.body.policies[1].resources, { "com.cloudflare.api.account.zone.zone": "*" });
  assert.deepEqual(built.body.policies[0].permission_groups, [{ id: "a" }, { id: "b" }]);
  assert.deepEqual(built.body.policies[1].permission_groups, [{ id: "c" }]);

  const partial = buildTokenRequest({ name: "t", profile, accountId: "acc", zoneId: "zone", groups: [groups[0]] });
  assert.deepEqual(partial.missing, ["D1:Edit", "Zone:Read"]);
});

test("parseJsonLoose tolerates a trailing CLI hint", () => {
  assert.deepEqual(parseJsonLoose('{"authenticated":true}\n→ a hint'), { authenticated: true });
  assert.deepEqual(parseJsonLoose("noise [1,2] more"), [1, 2]);
  assert.equal(parseJsonLoose("not json"), null);
});

test("extractScopes finds OAuth scope names", () => {
  const scopes = extractScopes("dns_records:edit workers_observability:write account_api_tokens:create dns_records:edit");
  assert.deepEqual(scopes, ["dns_records:edit", "workers_observability:write", "account_api_tokens:create"]);
});

test("cf request bodies match the API shapes", () => {
  assert.deepEqual(buildDnsBody({ name: "otel.example.com", target: "abc.cfargotunnel.com" }), {
    type: "CNAME",
    name: "otel.example.com",
    content: "abc.cfargotunnel.com",
    proxied: true,
    ttl: 1,
  });
  assert.deepEqual(buildDestinationBody({ name: "geo-pi-traces", url: "https://otel.example.com/v1/traces", headers: { Authorization: "Bearer x" }, dataset: "opentelemetry-traces" }), {
    name: "geo-pi-traces",
    enabled: true,
    configuration: {
      type: "logpush",
      logpushDataset: "opentelemetry-traces",
      url: "https://otel.example.com/v1/traces",
      headers: { Authorization: "Bearer x" },
    },
  });
});

test("dashboard assets are present and wired for interaction", () => {
  const html = readFileSync(join(HARNESS_ROOT, "dashboard", "index.html"), "utf8");
  assert.match(html, /Token District/);
  assert.match(html, /id="confetti"/);
  assert.match(html, /id="drawer"/);
  assert.match(html, /id="achievements"/);
  const js = readFileSync(join(HARNESS_ROOT, "dashboard", "app.js"), "utf8");
  assert.match(js, /ACHIEVEMENTS/);
  assert.match(js, /new EventSource/);
  assert.match(js, /function burst/);
  assert.match(js, /function inspect/);
});

test("manifest is internally consistent", () => {
  const project = loadProject();
  const ids = new Set(project.next.map((step) => step.id));
  assert.equal(ids.size, project.next.length, "next step ids are unique");
  for (const step of project.next) {
    for (const blocker of step.blockedBy ?? []) {
      assert.ok(ids.has(blocker), `${step.id} references missing blocker ${blocker}`);
    }
    for (const blocked of step.blocks ?? []) {
      assert.ok(ids.has(blocked), `${step.id} references missing blocked step ${blocked}`);
    }
  }

  const keys = project.credentials.map((c) => c.key);
  assert.equal(new Set(keys).size, keys.length, "credential keys are unique");

  for (const credential of project.credentials) {
    if (credential.profile) {
      assert.ok(project.tokenProfiles[credential.profile], `${credential.key} uses unknown profile`);
    }
  }

  assert.equal(project.devices.filter((d) => d.primary).length, 1, "exactly one primary device");
});

test("parseSections splits the Pi script output on markers", () => {
  const sections = parseSections('@@up\n{"status":"success"}\n@@tempo\n[]\n@@end\n');
  assert.equal(sections.up, '{"status":"success"}');
  assert.equal(sections.tempo, "[]");
  assert.equal(sections.missing, undefined);
});

test("aggregateAiGateway fills missing days and ranks models by cost", () => {
  const rows = [
    { count: 2, sum: { tokensIn: 10, tokensOut: 5, totalTokens: 15, cost: 0.01 }, dimensions: { date: "2026-11-01", gateway: "geo-observability", model: "m1", provider: "p" } },
    { count: 1, sum: { tokensIn: 4, tokensOut: 2, totalTokens: 6, cost: 0.02 }, dimensions: { date: "2026-11-01", gateway: "other", model: "m2", provider: "p" } },
  ];
  const result = aggregateAiGateway(rows, { from: "2026-11-01", to: "2026-11-02" });
  assert.equal(result.totals.requests, 3);
  assert.equal(result.totals.tokensIn, 14);
  assert.equal(result.totals.cost, 0.03);
  assert.equal(result.byDay.length, 2);
  assert.equal(result.byDay[1].date, "2026-11-02");
  assert.equal(result.byDay[1].requests, 0);
  assert.equal(result.byGateway.length, 2);
  assert.equal(result.byModel[0].model, "m2");
  assert.equal(result.byModel[0].cost, 0.02);
});

test("rendered knowledge is complete and contains no secret values", () => {
  const project = loadProject();
  const files = renderAll(project);
  for (const [name, content] of Object.entries(files)) {
    assert.match(content, /^# /, `${name} has a title`);
    assert.ok(!/Bearer\s+[A-Za-z0-9._-]{10,}/i.test(content), `${name} contains no bearer value`);
    assert.ok(!/sk-[A-Za-z0-9]{20,}/.test(content), `${name} contains no API key`);
  }
  assert.match(files["OBSERVABILITY.md"], /geo-observability-pi5/);
  assert.match(files["OBSERVABILITY.md"], /otel\.bluehighlightedtext\.com/);
  assert.match(files["NEXT.md"], /cf-login/);
  assert.match(files["CREDENTIALS.md"], /cloudflare\/bootstrap/);
});
