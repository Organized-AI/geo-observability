#!/usr/bin/env node
// GEO Observability harness.
//
// One entry point for project knowledge, credentials, Cloudflare tokens and
// network devices. No dependencies beyond Node 22.
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  REPO_ROOT,
  color,
  section,
  ok,
  bad,
  warn,
  info,
  table,
  run,
  parseArgs,
  promptHidden,
  shortDate,
  mask,
  writeText,
  which,
} from "./lib/util.mjs";
import { loadProject, withLocal, environment, credential } from "./lib/project.mjs";
import { createStore } from "./lib/store.mjs";
import {
  authSources,
  verifyToken,
  probeCapabilities,
  listPermissionGroups,
  buildTokenRequest,
  createToken,
  listTokens,
  revokeToken,
  ensureDnsRecord,
  listDestinations,
  workerObservability,
  capabilityChecks,
  cf,
  readWranglerOAuth,
} from "./lib/cloudflare.mjs";
import { checkDevices, loadSshHosts, mergeDeviceList, runOn } from "./lib/devices.mjs";
import {
  cfWhoami,
  cfScopes,
  cfLogin,
  cfCapabilities,
  cfDestinations,
  cfDestinationCreate,
  cfDnsList,
  cfDnsCreate,
  cfPermissionGroups,
  cfTokenCreate,
  cfTokenList,
  cfTokenDelete,
  buildDestinationBody,
  buildDnsBody,
  launchMcp,
} from "./lib/cfcli.mjs";
import { checkStack, formatBytes } from "./lib/observability.mjs";
import { renderAll } from "./lib/knowledge.mjs";
import { HARNESS_ROOT } from "./lib/util.mjs";

const HELP = `GEO Observability harness

Usage:
  node harness/cli.mjs <command> [options]

Knowledge
  status                    Project, git, credentials, devices and next steps
  sync                      Regenerate harness/generated/*.md from project.json
  doctor                    Full environment check (exit 1 on critical problems)

Credentials
  secrets list              Stored keys, backend and presence
  secrets status            Required credentials from the manifest (--remote for Pi files)
  secrets set <key>         Store a value (hidden prompt; never shell history)
  secrets get <key>         Print a value (masked unless --value)
  secrets rm <key>          Delete a stored value
  secrets pull --key <key> --device <name> --path <remote-path>
                            Copy a file from a device into the store

Cloudflare
  cf whoami                 Auth sources, liveness and capability matrix
  cf oauth                  Wrangler OAuth scopes and gaps
  cf login                  One-time OAuth login with DNS, Observability and
                            API-token scopes (no manual token needed)
  cf scopes                 Scopes granted to the cf OAuth session
  cf permissions            Permission groups available to the bootstrap token
  cf token create --profile <name> [--apply] [--expires-on YYYY-MM-DD]
  cf token list             Tokens visible to the credential + stored profiles
  cf token revoke --token <id> [--apply]
  cf dns ensure-otel [--apply]
  cf obs status             Destinations and live Worker observability settings
  cf obs ensure [--apply]   Create geo-pi-traces and geo-pi-logs destinations
  cf mcp [--init]           Launch the official Cloudflare MCP server
  cf store list             Cloudflare Secrets Store stores
  cf store put --store <id> --name <secret> --key <credential-key> --scope workers

Devices
  devices list [--all]      Manifest devices (+ SSH config hosts)
  devices check [--device <name>] [--all]
  devices ssh <name>        Interactive SSH
  devices exec <name> -- <command>

Observability
  obs check [--json]        Pi stack, services, disk, memory, temperature
  dashboard                 Token use dashboard: AI Gateway + Pi 5 telemetry
                            [--port 8799] [--days 7] [--gateway all] [--open]
                            [--local] [--no-d1] [--no-pi]
  dashboard --push          Collect locally and push the snapshot to the
                            deployed harness site [--url <site>]
                            [--days 7,30] [--gateway all,geo-observability]
  fleet snapshot [--json]   Fleet health: disk, memory, swap, uptime, Hermes
  fleet preview [--layout full|half_horizontal] [--out <file>] [--open]
                            Render the TRMNL screen locally as HTML
  fleet push [--dry-run]    Send the snapshot to the TRMNL webhook
                            (secrets set trmnl/webhook-url first)

Gateways
  gateways list [--json]    Registry, rules and what is tracked
  gateways classify [--decider rules|openai|command] [--days 7] [--apply]
                            Place observed gateways; proposals are written to
                            harness/.local/gateway-proposals.json, never applied
  gateways apply [--only <id>] [--overwrite]
                            Merge proposals into project.json (then sync)
  gateways rm <id>          Remove a gateway from the registry

Global options: --json --project <env> --device <name> --all --apply
`;

function printJson(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + "\n");
}

function parse(argv) {
  return parseArgs(argv);
}

function fail(message) {
  const error = new Error(message);
  error.userFacing = true;
  throw error;
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "help" || argv.includes("--help") || argv.includes("-h")) {
    console.log(HELP);
    return;
  }
  const parsed = parse(argv);
  const positionals = parsed.positionals;
  const threeWordCommands = new Set([
    "cf token create",
    "cf token list",
    "cf token revoke",
    "cf dns ensure-otel",
    "cf obs status",
    "cf obs ensure",
    "cf store list",
    "cf store put",
  ]);
  const three = positionals.slice(0, 3).join(" ");
  const key = threeWordCommands.has(three) ? three : positionals.slice(0, 2).join(" ");
  const rest = positionals.slice(key.split(" ").filter(Boolean).length);
  // `manifest` is what the repo holds; `project` adds this machine's local values. Save and render from `manifest` only.
  const manifest = loadProject();
  const project = withLocal(manifest);
  const store = createStore();

  switch (key) {
    case "status":
      return cmdStatus(project, store, parsed);
    case "sync":
      return cmdSync(manifest);
    case "doctor":
      return cmdDoctor(project, store, parsed);
    case "secrets list":
      return cmdSecretsList(project, store, parsed);
    case "secrets status":
      return cmdSecretsStatus(project, store, parsed);
    case "secrets set":
      return cmdSecretsSet(project, store, rest[0], parsed);
    case "secrets get":
      return cmdSecretsGet(store, rest[0], parsed);
    case "secrets rm":
      return cmdSecretsRm(store, rest[0], parsed);
    case "secrets pull":
      return cmdSecretsPull(project, store, parsed);
    case "cf whoami":
      return cmdCfWhoami(project, store, parsed);
    case "cf oauth":
      return cmdCfOauth(parsed);
    case "cf login":
      return cmdCfLogin(parsed);
    case "cf scopes":
      return cmdCfScopes(parsed);
    case "cf permissions":
      return cmdCfPermissions(project, store, parsed);
    case "cf token create":
      return cmdCfTokenCreate(project, store, parsed);
    case "cf token list":
      return cmdCfTokenList(project, store, parsed);
    case "cf token revoke":
      return cmdCfTokenRevoke(project, store, parsed);
    case "cf dns ensure-otel":
      return cmdCfDnsOtel(project, store, parsed);
    case "cf obs status":
      return cmdCfObsStatus(project, store, parsed);
    case "cf obs ensure":
      return cmdCfObsEnsure(project, store, parsed);
    case "cf mcp":
      return cmdCfMcp(parsed);
    case "cf store list":
      return cmdCfStoreList(project, store, parsed);
    case "cf store put":
      return cmdCfStorePut(project, store, parsed);
    case "devices list":
      return cmdDevicesList(project, parsed);
    case "devices check":
      return cmdDevicesCheck(project, parsed);
    case "devices ssh":
      return cmdDevicesSsh(project, rest[0]);
    case "devices exec":
      return cmdDevicesExec(project, rest[0], rest.slice(1).join(" "), parsed);
    case "obs check":
      return cmdObsCheck(project, parsed);
    case "gateways list":
      return cmdGatewaysList(project, parsed);
    case "gateways classify":
      return cmdGatewaysClassify(project, store, parsed);
    case "gateways apply":
      return cmdGatewaysApply(manifest, parsed);
    case "gateways rm":
      return cmdGatewaysRm(manifest, rest[0]);
    case "dashboard":
      return cmdDashboard(project, store, parsed);
    case "fleet snapshot":
      return cmdFleetSnapshot(project, parsed);
    case "fleet preview":
      return cmdFleetPreview(project, parsed);
    case "fleet push":
      return cmdFleetPush(project, store, parsed);
    default:
      fail(`Unknown command: ${parsed.positionals.join(" ")}\n\n${HELP}`);
  }
}

// ── knowledge ───────────────────────────────────────────────────────────────

async function cmdSync(project) {
  const files = renderAll(project);
  const dir = join(HARNESS_ROOT, "generated");
  for (const [name, content] of Object.entries(files)) {
    writeText(join(dir, name), content);
    console.log(ok(`wrote harness/generated/${name}`));
  }
}

async function cmdStatus(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const git = await gitSummary();
  const auth = await cfAuthSummary(project, store, parsed);
  const cfAuth = await cfWhoami();
  const credentials = await credentialStatus(project, store, { remote: false });
  const next = effectiveNext(project);

  if (parsed.values.json) {
    printJson({ project: project.project.name, environment: env.worker, git, cf: cfAuth, auth, credentials, next });
    return;
  }

  console.log(color.bold(`\n${project.project.name}`));
  console.log(color.gray(`${project.project.summary}`));
  console.log(section("Repository"));
  console.log(info("Branch", git.branch));
  console.log(git.dirty ? warn("Working tree", `${git.dirty} changed file(s)`) : ok("Working tree", "clean"));
  console.log(info("Last commit", `${git.lastCommit} ${color.gray(git.lastSubject)}`));
  console.log(info("Environment", `${env.worker} · ${env.url}`));
  console.log(info("Verification", project.project.verification.gate));

  console.log(section("Cloudflare"));
  console.log(cfAuth.ok ? ok("cf OAuth", `${cfAuth.profile?.name ?? "default"}${cfAuth.user ? ` · ${cfAuth.user}` : ""}`) : bad("cf OAuth", "not logged in"));
  for (const source of auth.sources) {
    const line = source.verification.live
      ? ok(source.label, source.verification.kind)
      : bad(source.label, source.verification.detail);
    console.log(line);
  }
  if (cfAuth.ok) console.log(ok("Token minting", "available through cf OAuth"));
  else if (auth.canMint === true) console.log(ok("Token minting", "a bootstrap credential can create API tokens"));
  else if (auth.canMint === false) console.log(bad("Token minting", "run cf login (or create a legacy bootstrap token)"));
  else console.log(warn("Token minting", "not checked (use cf whoami)"));

  console.log(section("Credentials"));
  const missing = credentials.filter((c) => c.required && !c.present);
  for (const c of credentials.filter((c) => c.required)) {
    console.log(c.present ? ok(c.key, c.storage) : bad(c.key, `missing · ${c.storage}`));
  }
  if (missing.length) console.log(color.yellow(`\n${missing.length} required credential(s) missing.`));

  console.log(section("Next"));
  for (const step of next) {
    const line =
      step.effective === "ready"
        ? `${color.cyan("→")} ${step.id} ${step.title}`
        : step.effective === "done"
          ? ok(step.id, step.title)
          : warn(step.id, step.title);
    console.log(line);
  }
  console.log(color.gray(`\nRun \`node harness/cli.mjs doctor\` for a full check, or \`cf whoami\` for the permission matrix.`));
  console.log("");
}

async function cmdDoctor(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const results = [];
  const add = (name, status, detail) => results.push({ name, status, detail });

  const node = await run(process.execPath, ["--version"]);
  add("node", node.code === 0 && Number(node.stdout.replace("v", "").split(".")[0]) >= 22 ? "ok" : "fail", node.stdout.trim());

  const wrangler = await which("wrangler");
  const wranglerLocal = existsSync(join(REPO_ROOT, "node_modules", "wrangler"));
  add("wrangler", wrangler || wranglerLocal ? "ok" : "fail", wrangler ?? (wranglerLocal ? "local install" : "missing"));

  const git = await gitSummary();
  add("git", git.dirty ? "warn" : "ok", git.dirty ? `${git.dirty} changed file(s)` : "clean");

  const auth = await cfAuthSummary(project, store, parsed);
  add("cloudflare auth", auth.sources.some((s) => s.verification.live) ? "ok" : "fail", auth.sources.map((s) => `${s.label}:${s.verification.live ? "live" : "dead"}`).join(", "));
  add("cloudflare token minting", auth.canMint === true ? "ok" : auth.canMint === false ? "fail" : "warn", auth.canMint === true ? "bootstrap can create tokens" : "needs Account API Tokens:Edit");

  const credentials = await credentialStatus(project, store, { remote: false });
  const missing = credentials.filter((c) => c.required && !c.present);
  add("required credentials", missing.length ? "fail" : "ok", missing.length ? missing.map((c) => c.key).join(", ") : "all present");

  const sshHosts = loadSshHosts();
  const devices = mergeDeviceList(project.devices, sshHosts, { all: false });
  const deviceResults = await checkDevices(devices, { sshHosts });
  for (const device of deviceResults) {
    add(`device ${device.name}`, device.ok ? "ok" : device.primary ? "fail" : "warn", device.ok ? device.ssh.detail : device.ssh.detail);
  }

  const primary = devices.find((d) => d.primary);
  if (primary && deviceResults.find((d) => d.name === primary.name)?.ok) {
    const stack = await checkStack(primary, { timeoutMs: 25000 });
    add("pi stack", stack.ok && stack.servicesOk ? "ok" : "fail", stack.ok ? stack.health.map((h) => `${h.name}:${h.code}`).join(" ") : stack.error);
  } else {
    add("pi stack", "warn", "primary device unreachable");
  }

  const observabilityOpen = project.observability.open;
  add("observability activation", observabilityOpen.length ? "warn" : "ok", observabilityOpen.length ? `${observabilityOpen.length} open item(s)` : "clear");

  if (parsed.values.json) {
    printJson({ environment: env.worker, results });
    return;
  }

  console.log(color.bold(`\nDoctor · ${project.project.name}`));
  for (const result of results) {
    const line =
      result.status === "ok"
        ? ok(result.name, result.detail)
        : result.status === "warn"
          ? warn(result.name, result.detail)
          : bad(result.name, result.detail);
    console.log(line);
  }
  const failures = results.filter((r) => r.status === "fail").length;
  console.log("");
  console.log(failures ? color.red(`${failures} failure(s).`) : color.green("No failures."));
  if (failures) process.exitCode = 1;
}

function effectiveNext(project) {
  const byId = new Map((project.next ?? []).map((step) => [step.id, step]));
  return (project.next ?? []).map((step) => {
    let effective = step.status;
    if (step.status === "blocked" && step.blockedBy?.length) {
      const blockers = step.blockedBy.map((id) => byId.get(id)).filter(Boolean);
      if (blockers.every((b) => b.status === "done")) effective = "ready";
    }
    return { ...step, effective };
  });
}

async function gitSummary() {
  const branch = await run("git", ["rev-parse", "--abbrev-ref", "HEAD"]);
  const status = await run("git", ["status", "--porcelain"]);
  const log = await run("git", ["log", "-1", "--format=%h%x00%s"]);
  const [hash, subject] = log.stdout.trim().split("\0");
  return {
    branch: branch.stdout.trim() || "unknown",
    dirty: status.stdout.trim() ? status.stdout.trim().split("\n").length : 0,
    lastCommit: hash ?? "",
    lastSubject: subject ?? "",
  };
}

// ── credentials ─────────────────────────────────────────────────────────────

async function cmdSecretsList(project, store, parsed) {
  const entries = store.list();
  if (parsed.values.json) {
    printJson({ backend: store.backend, index: store.indexPath, entries });
    return;
  }
  console.log(color.bold(`\nCredential store`));
  console.log(info("Backend", store.backend));
  console.log(info("Index", store.indexPath));
  if (store.backend === "vault") console.log(info("Vault", store.vaultPath));
  console.log("");
  if (!entries.length) {
    console.log(color.gray("No stored credentials yet."));
    console.log(color.gray("Create one: node harness/cli.mjs secrets set cloudflare/bootstrap"));
    return;
  }
  const rows = [["Key", "Kind", "Project", "Updated"]];
  for (const entry of entries) {
    rows.push([entry.key, entry.kind ?? "—", entry.project ?? "—", shortDate(entry.updatedAt)]);
  }
  console.log(table(rows));
  console.log("");
}

async function cmdSecretsStatus(project, store, parsed) {
  const statuses = await credentialStatus(project, store, { remote: Boolean(parsed.values.remote) });
  if (parsed.values.json) {
    printJson(statuses);
    return;
  }
  console.log(color.bold(`\nRequired credentials`));
  const rows = [["Key", "Present", "Storage"]];
  for (const c of statuses.filter((c) => c.required)) {
    rows.push([c.key, c.present ? color.green("yes") : color.red("no"), c.storage]);
  }
  console.log(table(rows));
  const optional = statuses.filter((c) => !c.required);
  if (optional.length) {
    console.log(color.gray(`\n${optional.length} optional credential(s): ${optional.map((c) => c.key).join(", ")}`));
  }
  console.log("");
}

async function credentialStatus(project, store, { remote = false } = {}) {
  const wrangler = readWranglerOAuth();
  const results = [];
  for (const c of project.credentials) {
    let present = false;
    let detail = "";
    if (c.key === "cloudflare/cf-oauth") {
      const who = await cfWhoami();
      present = who.authenticated;
      detail = who.authenticated ? `${who.profile?.name ?? "default"}${who.user ? ` · ${who.user}` : ""}` : "not logged in";
      results.push({ ...c, present, detail });
      continue;
    }
    if (c.storage.startsWith("external:")) {
      const rawPath = c.storage.replace(/^external:\s*/, "");
      const absolute = rawPath.match(/(?:^|\s)(\/\S+)/)?.[1] ?? rawPath.split(/\s+/)[0];
      if (absolute.includes("~/.wrangler")) {
        present = Boolean(wrangler);
        detail = present ? `${wrangler.scopes.length} scopes` : "not logged in";
      } else if (remote) {
        const primary = project.devices.find((d) => d.primary);
        if (primary) {
          const check = await runOn(primary, `test -s ${JSON.stringify(absolute)} && echo present || echo missing`, { timeoutMs: 10000 });
          present = check.stdout.trim() === "present";
          detail = check.stdout.trim();
        }
      } else {
        detail = "remote file (use --remote)";
      }
    } else {
      present = await store.has(c.key);
    }
    results.push({ ...c, present, detail });
  }
  return results;
}

async function cmdSecretsSet(project, store, key, parsed) {
  if (!key) fail("Usage: secrets set <key> [--value <value>]");
  let value = parsed.values.value;
  if (!value) {
    value = await promptHidden(`Value for ${key}: `);
    const again = await promptHidden(`Repeat value for ${key}: `);
    if (value !== again) fail("Values did not match.");
  }
  if (!value) fail("A value is required.");
  const known = credential(project, key);
  await store.set(key, value, {
    project: known?.project ?? key.split("/")[0],
    kind: known?.kind ?? "secret",
    note: known?.purpose ?? parsed.values.note ?? "",
  });
  console.log(ok(`stored ${key}`, `backend: ${store.backend}`));
}

async function cmdSecretsGet(store, key, parsed) {
  if (!key) fail("Usage: secrets get <key> [--value]");
  const value = await store.get(key);
  if (value === null) fail(`No value stored for ${key}.`);
  if (parsed.values.json) {
    printJson({ key, value: parsed.values.value ? value : mask(value) });
    return;
  }
  console.log(parsed.values.value ? value : mask(value));
}

async function cmdSecretsRm(store, key, parsed) {
  if (!key) fail("Usage: secrets rm <key>");
  if (!parsed.values.force && !parsed.values.apply) {
    fail("Refusing to delete without --force.");
  }
  await store.rm(key);
  console.log(ok(`removed ${key}`));
}

async function cmdSecretsPull(project, store, parsed) {
  const key = parsed.values.key;
  const deviceName = parsed.values.device;
  const path = parsed.values.path ?? parsed.positionals[2];
  if (!key || !deviceName || !path) fail("Usage: secrets pull --key <key> --device <name> --path <remote-path>");
  const device = project.devices.find((d) => d.name === deviceName);
  if (!device) fail(`Unknown device ${deviceName}.`);
  const result = await runOn(device, `cat ${JSON.stringify(path)}`, { timeoutMs: 15000 });
  if (result.code !== 0) fail(`Read failed: ${(result.stderr || result.stdout).trim()}`);
  const value = result.stdout.replace(/\n$/, "");
  if (!value) fail("Remote file is empty.");
  const known = credential(project, key);
  await store.set(key, value, {
    project: known?.project ?? project.id,
    kind: known?.kind ?? "secret",
    note: known?.purpose ?? `pulled from ${deviceName}:${path}`,
  });
  console.log(ok(`stored ${key}`, `${value.length} bytes from ${deviceName}`));
}

// ── Cloudflare ──────────────────────────────────────────────────────────────

async function cfAuthSummary(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  const zoneId = parsed.values.zone ?? env.zone?.id;
  const sources = await authSources({ store, project, profile: parsed.values.profile });
  const checked = [];
  for (const source of sources) {
    const verification = await verifyToken(source.token, { accountId });
    checked.push({ ...source, token: undefined, verification });
  }
  const live = checked.filter((s) => s.verification.live);
  const probed = [];
  for (const source of live) {
    const full = sources.find((s) => s.id === source.id);
    const capabilities = await probeCapabilities(full.token, { accountId, zoneId, worker: env.worker });
    const canMint = capabilities.some((c) => (c.id === "tokens" || c.id === "userTokens") && c.state === "yes");
    probed.push({
      ...source,
      capabilities,
      canMint,
      score: capabilities.filter((c) => c.state === "yes" || c.state === "yes-empty").length,
    });
  }
  probed.sort((a, b) => b.score - a.score);
  const best = probed[0] ?? null;
  return {
    sources: checked,
    live: best,
    probed,
    canMint: probed.some((p) => p.canMint) ? true : probed.length ? false : null,
    capabilities: best?.capabilities ?? null,
    accountId,
    zoneId,
  };
}

async function cmdCfWhoami(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const zone = parsed.values.zone ?? env.zone?.name ?? env.zone?.id;
  const cfAuth = await cfWhoami();
  const scopes = cfAuth.ok ? await cfScopes() : null;
  const capabilities = cfAuth.ok ? await cfCapabilities({ zone }) : null;
  const summary = await cfAuthSummary(project, store, parsed);

  if (parsed.values.json) {
    printJson({ cf: cfAuth, scopes, capabilities, other: summary });
    return;
  }

  console.log(color.bold("\nCloudflare auth"));
  if (cfAuth.ok) {
    console.log(ok("cf OAuth", `${cfAuth.profile?.name ?? "default"}${cfAuth.user ? ` · ${cfAuth.user}` : ""}`));
    const keyScopes = ["dns_records:edit", "workers_observability:write", "account_api_tokens:create"];
    for (const scope of keyScopes) {
      console.log(scopes.scopes.includes(scope) ? ok(`  ${scope}`) : warn(`  ${scope}`, "not granted"));
    }
    console.log(section("Capabilities · cf OAuth"));
    const rows = [["Capability", "State"]];
    for (const check of capabilities) {
      const state = check.ok === true ? color.green("yes") : check.ok === false ? color.red("no") : color.gray("unknown");
      rows.push([check.label, state]);
    }
    console.log(table(rows));
    console.log(ok("Token minting", "available through cf OAuth (no bootstrap token)"));
  } else {
    console.log(bad("cf OAuth", cfAuth.error ?? "not logged in"));
    console.log(color.gray("Run: node harness/cli.mjs cf login"));
  }

  console.log(section("Other credentials"));
  for (const source of summary.sources) {
    const line = source.verification.live
      ? ok(source.label, `${source.verification.kind} · ${source.verification.detail}`)
      : bad(source.label, source.verification.detail);
    console.log(line);
  }
  if (summary.capabilities) {
    const rows = [["Capability", "State", "HTTP"]];
    for (const check of summary.capabilities) {
      const state = check.state === "yes" ? color.green("yes") : check.state === "no" ? color.red("no") : color.gray(check.state);
      rows.push([check.label, state, String(check.status)]);
    }
    console.log(table(rows));
  }
  console.log("");
}

async function resolveMintingAuth(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  const sources = await authSources({ store, project, profile: parsed.values.profile });
  const checked = [];
  for (const source of sources) {
    const verification = await verifyToken(source.token, { accountId });
    if (!verification.live) {
      checked.push({ label: source.label, ok: false, detail: verification.detail });
      continue;
    }
    const probe = await cf(source.token, `/accounts/${accountId}/tokens?per_page=1`);
    if (probe.status === 200) {
      return { source, token: source.token, accountId, env, mintScope: "account", checked };
    }
    const userProbe = await cf(source.token, "/user/tokens?per_page=1");
    if (userProbe.status === 200) {
      return { source, token: source.token, accountId, env, mintScope: "user", checked };
    }
    checked.push({ label: source.label, ok: false, detail: `HTTP ${probe.status} on token API` });
  }
  const error = new Error(
    "No credential can mint API tokens. Run `node harness/cli.mjs cf login` (preferred), or create a legacy bootstrap token with " +
      "Account API Tokens:Edit (plus Workers Observability:Edit and DNS:Edit for the observability profile), " +
      "then run: node harness/cli.mjs secrets set cloudflare/bootstrap\n\nChecked: " +
      checked.map((c) => `${c.label} (${c.detail})`).join(", "),
  );
  error.userFacing = true;
  throw error;
}

async function resolveForCapability(project, store, parsed, capabilityId, preferredProfile) {
  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  const zoneId = parsed.values.zone ?? env.zone?.id;
  const check = capabilityChecks(accountId, zoneId, env.worker).find((c) => c.id === capabilityId);
  if (!check) fail(`Unknown capability ${capabilityId}.`);
  const sources = await authSources({ store, project, profile: preferredProfile });
  const rank = (source) =>
    source.id === `store:profile:${preferredProfile}` ? 0 : source.bootstrap ? 1 : source.oauth ? 3 : 2;
  const ordered = [...sources].sort((a, b) => rank(a) - rank(b));
  const checked = [];
  for (const source of ordered) {
    const verification = await verifyToken(source.token, { accountId });
    if (!verification.live) {
      checked.push(`${source.label}: not live`);
      continue;
    }
    const result = await cf(source.token, check.path);
    if (result.status === 200) return { token: source.token, source, accountId, zoneId, env, check };
    checked.push(`${source.label}: HTTP ${result.status} on ${check.label}`);
  }
  const error = new Error(
    `No credential can access ${check.label}. Checked: ${checked.join(", ")}. ` +
      `Run node harness/cli.mjs cf login (preferred), or mint a token with: node harness/cli.mjs cf token create --profile ${preferredProfile} --apply`,
  );
  error.userFacing = true;
  throw error;
}

async function cmdCfOauth(parsed) {
  const wrangler = readWranglerOAuth();
  if (!wrangler) {
    console.log(bad("Wrangler OAuth", "not logged in"));
    console.log(color.gray("Run `npx wrangler login` for deploy access."));
    return;
  }
  if (parsed.values.json) {
    printJson({
      path: wrangler.path,
      expiration: wrangler.expiration,
      scopes: wrangler.scopes,
      missingForObservability: ["dns:write", "workers_observability:write"].filter((s) => !wrangler.scopes.includes(s)),
    });
    return;
  }
  console.log(color.bold("\nWrangler OAuth"));
  console.log(info("Config", wrangler.path));
  console.log(info("Expires", wrangler.expiration ?? "unknown"));
  console.log(info("Scopes", `${wrangler.scopes.length}`));
  for (const scope of wrangler.scopes) console.log(color.gray(`  ${scope}`));
  const missing = ["dns:write", "workers_observability:write"].filter((s) => !wrangler.scopes.includes(s));
  if (missing.length) {
    console.log("");
    console.log(warn("Missing for observability", missing.join(", ")));
    console.log(color.gray("Run `node harness/cli.mjs cf login` for DNS, Observability and API-token scopes. Wrangler's OAuth client cannot request them."));
  }
  console.log("");
}

async function cmdCfLogin(parsed) {
  const before = await cfWhoami();
  if (before.authenticated && !parsed.values.force) {
    console.log(ok("Already authenticated", before.profile?.name ?? "default"));
    console.log(color.gray("Use --force to re-authenticate with the full scope set."));
    return;
  }
  console.log(color.bold("\nCloudflare OAuth login"));
  console.log(info("Flow", "device authorization · refreshable · OS keychain"));
  console.log(color.gray("No API token is created. The harness will use this session."));
  const result = await cfLogin({
    profile: parsed.values.profile,
    keyring: !parsed.values["no-keyring"],
    browser: !parsed.values["no-browser"],
    device: !parsed.values["no-device"],
  });
  if (result.code !== 0) fail("cf auth login did not complete.");
  const who = await cfWhoami();
  if (!who.authenticated) fail("cf is still not authenticated.");
  console.log(ok("Authenticated", `${who.profile?.name ?? "default"}${who.user ? ` · ${who.user}` : ""}`));
  const scopes = await cfScopes();
  for (const scope of ["dns_records:edit", "workers_observability:write", "account_api_tokens:create"]) {
    console.log(scopes.scopes.includes(scope) ? ok(scope) : warn(scope, "not granted"));
  }
  console.log(color.gray("Next: node harness/cli.mjs cf whoami"));
}

async function cmdCfScopes(parsed) {
  const who = await cfWhoami();
  if (!who.authenticated) {
    console.log(bad("cf OAuth", who.error ?? "not logged in"));
    console.log(color.gray("Run: node harness/cli.mjs cf login"));
    return;
  }
  const scopes = await cfScopes();
  if (parsed.values.json) {
    printJson({ profile: who.profile, scopes: scopes.scopes, raw: scopes.text });
    return;
  }
  console.log(color.bold(`\nScopes · ${who.profile?.name ?? "default"}`));
  console.log(scopes.text.trim());
  console.log("");
  for (const scope of ["dns_records:edit", "workers_observability:write", "account_api_tokens:create"]) {
    console.log(scopes.scopes.includes(scope) ? ok(scope) : warn(scope, "not granted"));
  }
}

async function cmdCfMcp(parsed) {
  const who = await cfWhoami();
  if (!who.authenticated) {
    console.log(warn("cf OAuth", "not logged in; the MCP server uses the Wrangler session"));
  }
  console.log(color.bold("\nCloudflare MCP server"));
  console.log(color.gray("Official server: npx @cloudflare/mcp-server-cloudflare run"));
  console.log(color.gray("It uses the Wrangler OAuth session. DNS and Observability writes stay in the cf CLI."));
  const result = await launchMcp({ init: Boolean(parsed.values.init) });
  if (result.code !== 0) process.exitCode = result.code;
}

async function cmdCfPermissions(project, store, parsed) {
  let groups;
  let path;
  const cfAuth = await cfWhoami();
  if (cfAuth.ok) {
    const result = await cfPermissionGroups();
    if (!result.ok) fail(`Could not list permission groups through cf: ${result.error}`);
    groups = result.groups;
    path = "cf OAuth";
  } else {
    const { token, accountId } = await resolveMintingAuth(project, store, parsed);
    const result = await listPermissionGroups(token, accountId);
    groups = result.groups;
    path = result.path;
  }
  const filter = parsed.values.permission;
  const matches = filter?.length
    ? groups.filter((g) => filter.some((f) => g.name.toLowerCase().includes(f.toLowerCase())))
    : groups;
  if (parsed.values.json) {
    printJson({ path, count: groups.length, groups: matches });
    return;
  }
  console.log(color.bold(`\nPermission groups (${matches.length}/${groups.length})`));
  console.log(color.gray(path));
  const rows = [["ID", "Name", "Scopes"]];
  for (const group of matches.slice(0, 300)) {
    rows.push([group.id, group.name, (group.scopes ?? []).join(", ")]);
  }
  console.log(table(rows));
  console.log("");
}

async function cmdCfTokenCreate(project, store, parsed) {
  const profileName = parsed.values.profile;
  if (!profileName) fail("Usage: cf token create --profile <deploy|observability|readonly|ci|edge> [--apply]");
  const profile = project.tokenProfiles[profileName];
  if (!profile) fail(`Unknown profile ${profileName}. Available: ${Object.keys(project.tokenProfiles).join(", ")}`);

  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  const zoneId = parsed.values.zone ?? env.zone?.id;
  const name = parsed.values.name ?? `${project.id}-${profileName}`;

  const cfAuth = await cfWhoami();
  let groups;
  let sourceLabel;
  let minting = null;
  if (cfAuth.ok) {
    const result = await cfPermissionGroups();
    if (!result.ok) fail(`Could not list permission groups through cf: ${result.error}`);
    groups = result.groups;
    sourceLabel = "cf OAuth";
  } else {
    minting = await resolveMintingAuth(project, store, parsed);
    const result = await listPermissionGroups(minting.token, minting.accountId);
    groups = result.groups;
    sourceLabel = minting.source.label;
  }

  const built = buildTokenRequest({
    name,
    profile,
    accountId,
    zoneId,
    groups,
    expiresOn: parsed.values["expires-on"],
    extraPermissions: parsed.values.permission ?? [],
  });

  if (built.missing.length) {
    console.log(bad("Unresolved permissions", built.missing.join(", ")));
    console.log(color.gray(`Searched ${groups.length} groups.`));
    console.log(color.gray("Pass an exact name with --permission \"Name\" if a permission was renamed."));
    process.exitCode = 1;
    return;
  }

  if (parsed.values.json && !parsed.values.apply) {
    printJson({ dryRun: true, source: sourceLabel, body: built.body, resolved: built.resolved });
    return;
  }

  console.log(color.bold(`\nToken plan · ${name}`));
  console.log(info("Profile", profileName));
  console.log(info("Source", sourceLabel));
  console.log(info("Account", accountId));
  console.log(info("Zone", zoneId ?? "—"));
  console.log("");
  const rows = [["Permission", "Matched group", "Scope"]];
  for (const r of built.resolved) rows.push([r.wanted, r.name, r.scope]);
  console.log(table(rows));
  console.log("");

  if (!parsed.values.apply) {
    console.log(color.yellow("Dry run. Re-run with --apply to create and store the token."));
    if (parsed.values["expires-on"]) console.log(info("Expires", parsed.values["expires-on"]));
    return;
  }

  let created;
  if (cfAuth.ok) {
    const result = await cfTokenCreate(built.body);
    if (!result.ok) fail(`Token creation failed: ${result.error}`);
    created = result.token;
  } else {
    created = await createToken(minting.token, minting.accountId, built.body, minting.mintScope);
  }
  const value = created?.value;
  if (!value) fail("Cloudflare returned no token value.");
  const key = `cloudflare/${project.id}/${profileName}`;
  await store.set(key, value, {
    project: project.id,
    kind: "api_token",
    note: `${profileName} token ${created.id} (${created.name})`,
  });
  console.log(ok("created token", `${created.name} · ${created.id}`));
  console.log(ok("stored", key));
  console.log(color.gray("The value is only in the credential store. Read it with: secrets get " + key + " --value"));
}

async function cmdCfTokenList(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  const stored = store.list().filter((entry) => entry.key.startsWith("cloudflare/"));
  let remote = { ok: false, tokens: [], error: "no credential" };
  const cfAuth = await cfWhoami();
  if (cfAuth.ok) {
    remote = await cfTokenList();
  } else {
    try {
      const { token, mintScope } = await resolveMintingAuth(project, store, parsed);
      remote = await listTokens(token, accountId, mintScope);
    } catch (error) {
      remote.error = error.message;
    }
  }
  if (parsed.values.json) {
    printJson({ stored, remote });
    return;
  }
  console.log(color.bold("\nStored profile tokens"));
  if (!stored.length) console.log(color.gray("none"));
  for (const entry of stored) console.log(ok(entry.key, shortDate(entry.updatedAt)));
  console.log(color.bold("\nAccount tokens"));
  if (!remote.ok) {
    console.log(warn("not listed", remote.error));
    return;
  }
  const rows = [["Name", "ID", "Status", "Expires"]];
  for (const token of remote.tokens) {
    rows.push([token.name, token.id, token.status ?? "—", token.expires_on ?? "never"]);
  }
  console.log(table(rows));
  console.log("");
}

async function cmdCfTokenRevoke(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  let tokenId = parsed.values.token;
  const name = parsed.values.name;
  const cfAuth = await cfWhoami();
  const minting = cfAuth.ok ? null : await resolveMintingAuth(project, store, parsed);
  if (!tokenId && name) {
    const list = cfAuth.ok ? await cfTokenList() : await listTokens(minting.token, accountId, minting.mintScope);
    tokenId = list.tokens.find((t) => t.name === name)?.id;
    if (!tokenId) fail(`No token named ${name}.`);
  }
  if (!tokenId) fail("Usage: cf token revoke --token <id> | --name <name> [--apply]");
  if (!parsed.values.apply) {
    console.log(warn("Dry run", `would revoke ${tokenId}`));
    console.log(color.gray("Re-run with --apply."));
    return;
  }
  if (cfAuth.ok) {
    const result = await cfTokenDelete(tokenId);
    if (!result.ok) fail(`Token revoke failed: ${result.error}`);
  } else {
    await revokeToken(minting.token, accountId, tokenId, minting.mintScope);
  }
  console.log(ok("revoked", tokenId));
  for (const entry of store.list().filter((e) => e.note?.includes(tokenId))) {
    await store.rm(entry.key);
    console.log(ok("removed stored", entry.key));
  }
}

async function cmdCfDnsOtel(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const tunnel = project.observability.tunnel;
  const zone = parsed.values.zone ?? env.zone?.name ?? env.zone?.id;
  const name = tunnel.publicHostname;
  const target = `${tunnel.id}.cfargotunnel.com`;

  const cfAuth = await cfWhoami();
  if (cfAuth.ok) {
    const existing = await cfDnsList(zone, { name, type: "CNAME" });
    if (!existing.ok) fail(`DNS lookup failed: ${existing.error}`);
    const found = existing.records.find((record) => record.name === name && record.type === "CNAME");
    if (found) {
      if (parsed.values.json) printJson({ action: "exists", record: found });
      else console.log(ok("DNS record exists", `${name} -> ${found.content}`));
      return;
    }
    const body = buildDnsBody({ name, target });
    if (!parsed.values.apply) {
      if (parsed.values.json) printJson({ action: "create", planned: body });
      else {
        console.log(warn("Dry run", `would create CNAME ${name} -> ${target}`));
        console.log(color.gray("Re-run with --apply."));
      }
      return;
    }
    const created = await cfDnsCreate(zone, body);
    if (!created.ok) fail(`DNS create failed: ${created.error}`);
    if (parsed.values.json) printJson({ action: "created", result: created.result });
    else console.log(ok("DNS record created", `${name} -> ${target}`));
    return;
  }

  const zoneId = parsed.values.zone ?? env.zone?.id;
  const { token } = await resolveForCapability(project, store, parsed, "dns", "observability");
  const result = await ensureDnsRecord(token, zoneId, {
    name,
    target,
    proxied: true,
    apply: Boolean(parsed.values.apply),
  });
  if (parsed.values.json) {
    printJson(result);
    return;
  }
  if (result.action === "exists") {
    console.log(ok("DNS record exists", `${name} -> ${result.record.content}`));
  } else if (result.action === "created") {
    console.log(ok("DNS record created", `${name} -> ${result.record.content}`));
  } else {
    console.log(warn("Dry run", `would create CNAME ${name} -> ${target}`));
    console.log(color.gray("Re-run with --apply."));
  }
}

async function cmdCfObsStatus(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  const cfAuth = await cfWhoami();
  let destinations;
  let source;
  const workers = {};

  if (cfAuth.ok) {
    source = "cf OAuth";
    destinations = await cfDestinations();
    const wrangler = readWranglerOAuth();
    for (const name of ["production", "staging"]) {
      workers[name] = wrangler
        ? await workerObservability(wrangler.token, accountId, project.environments[name].worker)
        : { ok: false, error: "no Wrangler token" };
    }
  } else {
    source = "stored token";
    let token;
    try {
      ({ token } = await resolveForCapability(project, store, parsed, "observability", "observability"));
    } catch (error) {
      if (parsed.values.json) printJson({ error: error.message });
      else console.log(bad("No observability credential", error.message.split("\n")[0]));
      return;
    }
    destinations = await listDestinations(token, accountId);
    for (const name of ["production", "staging"]) {
      workers[name] = await workerObservability(token, accountId, project.environments[name].worker);
    }
  }

  if (parsed.values.json) {
    printJson({ source, destinations, workers });
    return;
  }

  console.log(color.bold(`\nAccount destinations · ${source}`));
  if (!destinations.ok) {
    console.log(bad("cannot read", destinations.error));
  } else if (!destinations.destinations.length) {
    console.log(warn("none", "run: node harness/cli.mjs cf obs ensure --apply"));
  } else {
    const rows = [["Name", "Type", "URL"]];
    for (const d of destinations.destinations) {
      const config = d.configuration ?? {};
      rows.push([d.name, config.type ?? d.type ?? "—", config.url ?? d.url ?? d.endpoint ?? "—"]);
    }
    console.log(table(rows));
  }
  console.log(color.bold("\nLive Worker observability"));
  for (const [name, result] of Object.entries(workers)) {
    if (!result.ok) {
      console.log(bad(name, result.error));
      continue;
    }
    const s = result.settings ?? {};
    console.log(
      info(
        name,
        `logs:${s.logs?.enabled ? "on" : "off"} traces:${s.traces?.enabled ? "on" : "off"} ` +
          `redact:${s.redact_query_string ? "on" : "off"} destinations:${(s.logs?.destinations ?? []).length + (s.traces?.destinations ?? []).length}`,
      ),
    );
  }
  console.log("");
}

async function cmdCfObsEnsure(project, store, parsed) {
  const cfAuth = await cfWhoami();
  if (!cfAuth.ok) {
    fail("cf OAuth is required. Run: node harness/cli.mjs cf login");
  }

  const base = project.observability.nativeExport.destinations.endpointBase;
  const dir = project.observability.secretsOnHost.dir;
  const device = project.devices.find((d) => d.primary);
  let ingest = await store.get("otel/ingest-token");
  if (!ingest && device) {
    const result = await runOn(device, `cat ${JSON.stringify(`${dir}/otel_ingest_token`)}`, { timeoutMs: 15000 });
    if (result.code === 0) ingest = result.stdout.trim();
  }
  if (!ingest) {
    fail(
      `No ingest token. Pull it first: node harness/cli.mjs secrets pull --key otel/ingest-token --device ${device?.name ?? "pi5-dev"} --path ${dir}/otel_ingest_token`,
    );
  }

  const existing = await cfDestinations();
  if (!existing.ok) fail(`Could not list destinations: ${existing.error}`);
  const byName = new Map(existing.destinations.map((d) => [d.name, d]));
  const specs = [
    { name: "geo-pi-traces", dataset: "opentelemetry-traces", url: `${base}/v1/traces` },
    { name: "geo-pi-logs", dataset: "opentelemetry-logs", url: `${base}/v1/logs` },
  ];

  const results = [];
  for (const spec of specs) {
    if (byName.has(spec.name)) {
      const found = byName.get(spec.name);
      const currentUrl = found.configuration?.url ?? found.url;
      results.push({ ...spec, action: "exists", currentUrl });
      if (!parsed.values.json) {
        if (currentUrl && currentUrl !== spec.url) console.log(warn(`${spec.name} exists with a different URL`, currentUrl));
        else console.log(ok(`${spec.name} exists`));
      }
      continue;
    }
    const body = buildDestinationBody({ ...spec, headers: { Authorization: `Bearer ${ingest}` } });
    if (!parsed.values.apply) {
      results.push({ ...spec, action: "planned" });
      if (!parsed.values.json) console.log(warn("Dry run", `would create ${spec.name} -> ${spec.url}`));
      continue;
    }
    const created = await cfDestinationCreate(body);
    if (!created.ok) fail(`Create ${spec.name} failed: ${created.error}`);
    results.push({ ...spec, action: "created" });
    if (!parsed.values.json) console.log(ok("created destination", spec.name));
  }

  if (parsed.values.json) {
    printJson({ base, results });
    return;
  }
  if (!parsed.values.apply && results.some((r) => r.action === "planned")) {
    console.log(color.gray("Re-run with --apply to create the missing destinations."));
  }
  console.log(color.gray("Next: add the destination names to wrangler.jsonc and redeploy the Worker."));
}

async function cmdCfStoreList(project, store, parsed) {
  const env = environment(project, parsed.values.project ?? "production");
  const accountId = parsed.values.account ?? env.account.id;
  let token = process.env.CLOUDFLARE_API_TOKEN;
  let source = null;
  try {
    ({ token, source } = await resolveForCapability(project, store, parsed, "secretsStore", "deploy"));
  } catch {
    // fall back to wrangler's own auth
  }
  const result = await run("npx", ["wrangler", "secrets-store", "store", "list", "--remote"], {
    env: {
      CLOUDFLARE_ACCOUNT_ID: accountId,
      ...(token && !source?.oauth ? { CLOUDFLARE_API_TOKEN: token } : {}),
    },
    timeoutMs: 30000,
  });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.code !== 0) process.exitCode = result.code;
}

async function cmdCfStorePut(project, store, parsed) {
  const storeId = parsed.values.store;
  const name = parsed.values.name;
  const key = parsed.values.key;
  const scope = parsed.values.scope ?? "workers";
  if (!storeId || !name || !key) fail("Usage: cf store put --store <id> --name <secret> --key <credential-key> [--scope workers]");
  const value = await store.get(key);
  if (value === null) fail(`No value stored for ${key}.`);
  console.log(warn("Note", "wrangler receives the value as an argument; prefer a scoped token and rotate if needed."));
  const result = await run(
    "npx",
    ["wrangler", "secrets-store", "secret", "create", storeId, "--name", name, "--scopes", scope, "--value", value, "--remote"],
    { stdio: "inherit", timeoutMs: 60000 },
  );
  if (result.code !== 0) process.exitCode = result.code;
}

// ── devices ─────────────────────────────────────────────────────────────────

async function cmdDevicesList(project, parsed) {
  const sshHosts = loadSshHosts();
  const devices = mergeDeviceList(project.devices, sshHosts, { all: Boolean(parsed.values.all) });
  if (parsed.values.json) {
    printJson(devices);
    return;
  }
  console.log(color.bold("\nDevices"));
  const rows = [["Name", "SSH", "Host", "Role"]];
  for (const d of devices) rows.push([d.name, d.ssh ?? "—", d.host ?? d.tailscaleIp ?? "—", d.role]);
  console.log(table(rows));
  console.log(color.gray(`\n${devices.length} device(s). Use --all to include every SSH config host.`));
}

async function cmdDevicesCheck(project, parsed) {
  const sshHosts = loadSshHosts();
  let devices = mergeDeviceList(project.devices, sshHosts, { all: Boolean(parsed.values.all) });
  if (parsed.values.device) devices = devices.filter((d) => d.name === parsed.values.device || d.ssh === parsed.values.device);
  if (!devices.length) fail("No matching devices.");
  const results = await checkDevices(devices, { sshHosts });
  if (parsed.values.json) {
    printJson(results);
    return;
  }
  console.log(color.bold("\nDevice checks"));
  for (const result of results) {
    const line = result.ok ? ok(result.name, `${result.ssh.detail} · ${result.tcp.ms}ms`) : bad(result.name, result.ssh.detail);
    console.log(line);
  }
  console.log("");
}

async function cmdDevicesSsh(project, name) {
  if (!name) fail("Usage: devices ssh <name>");
  const device = project.devices.find((d) => d.name === name || d.ssh === name);
  if (!device) fail(`Unknown device ${name}.`);
  const child = spawn("ssh", [device.ssh], { stdio: "inherit" });
  await new Promise((resolvePromise) => child.on("close", resolvePromise));
}

async function cmdDevicesExec(project, name, command, parsed) {
  if (!name || !command) fail("Usage: devices exec <name> -- <command>");
  const device = project.devices.find((d) => d.name === name || d.ssh === name);
  if (!device) fail(`Unknown device ${name}.`);
  const result = await runOn(device, command, { timeoutMs: 60000 });
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.code !== 0) process.exitCode = result.code;
}

// ── observability ───────────────────────────────────────────────────────────

// ── fleet / TRMNL ───────────────────────────────────────────────────────────

const STATE_MARK = { ok: "ok", warn: "WARN", crit: "CRIT", stale: "STALE", unknown: "?" };

async function cmdFleetSnapshot(project, parsed) {
  const { collectFleet } = await import("./lib/fleet.mjs");
  const snap = await collectFleet(project);
  if (parsed.values.json) return printJson(snap);
  console.log(color.bold(`\n${snap.title} · ${snap.headline} · ${snap.updated}`));
  const rows = [["Host", "State", "Disk free", "Memory", "Swap", "Uptime", "Load", "Seen"]];
  for (const h of snap.hosts) {
    const disks = h.disks.map((d) => `${d.label} ${d.free_pct ?? "—"}% ${d.free}`).join(", ");
    rows.push([h.name, STATE_MARK[h.state], disks, h.mem, h.swap, h.uptime, h.load, h.seen]);
  }
  console.log(table(rows));
  for (const s of snap.services) console.log((s.state === "ok" ? ok : bad)(s.name, s.detail));
  for (const a of snap.alerts) console.log(warn(a));
  console.log("");
}

async function cmdFleetPreview(project, parsed) {
  const { collectFleet, previewHtml } = await import("./lib/fleet.mjs");
  const layout = parsed.values.layout ?? "full";
  if (!["full", "half_horizontal"].includes(layout)) fail("--layout is full or half_horizontal.");
  const snap = await collectFleet(project);
  const out = parsed.values.out ?? join(HARNESS_ROOT, ".local", `trmnl-${layout}.html`);
  writeText(out, previewHtml(snap, { layout }));
  console.log(ok("Preview", out));
  if (parsed.values.open) spawn("open", [out], { stdio: "ignore", detached: true }).unref();
}

async function cmdFleetPush(project, store, parsed) {
  const { collectFleet, pushTrmnl, trmnlPayload, TRMNL_SECRET } = await import("./lib/fleet.mjs");
  const snap = await collectFleet(project);
  const body = trmnlPayload(snap);
  if (parsed.values["dry-run"]) {
    console.log(info("Dry run", `${Buffer.byteLength(body)} bytes · ${snap.headline}`));
    if (parsed.values.json) printJson(JSON.parse(body));
    return;
  }
  const secret = project.fleet?.delivery?.secret ?? TRMNL_SECRET;
  const url = process.env.TRMNL_WEBHOOK_URL ?? (await store.get(secret));
  if (!url) fail(`No TRMNL webhook URL. Copy it from the plugin settings, then: node harness/cli.mjs secrets set ${secret}`);
  const status = await pushTrmnl(url, snap);
  console.log(ok("TRMNL updated", `HTTP ${status} · ${Buffer.byteLength(body)} bytes · ${snap.headline}`));
}

async function cmdDashboard(project, store, parsed) {
  const { startDashboard, collectSummary, pushSummary } = await import("./lib/dashboard.mjs");
  const days = Number(parsed.values.days ?? 7);
  const gateway = parsed.values.gateway ?? "all";

  if (parsed.values.push) {
    const siteUrl = parsed.values.url ?? project.site?.url;
    if (!siteUrl) fail("No site URL. Pass --url or add site.url to harness/project.json.");
    const token = parsed.values.token ?? process.env.HARNESS_PUSH_TOKEN ?? (await store.get("harness/PUSH_TOKEN"));
    if (!token) fail("No push token. Store one: node harness/cli.mjs secrets set harness/PUSH_TOKEN");

    // --days 7,30 and --gateway all,geo-observability publish each combination,
    // so the deployed selectors answer exactly instead of falling back.
    const dayList = String(parsed.values.days ?? 7)
      .split(",")
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isFinite(value) && value > 0);
    const gatewayList = String(parsed.values.gateway ?? "all")
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean);

    const pushed = [];
    for (const days of dayList) {
      for (const gateway of gatewayList) {
        console.log(info("Collecting", `${days} days · gateway ${gateway}`));
        const summary = await collectSummary({
          project,
          days,
          gateway,
          local: Boolean(parsed.values.local),
          noD1: Boolean(parsed.values["no-d1"]),
          noPi: Boolean(parsed.values["no-pi"]),
        });
        const result = await pushSummary({ summary, url: siteUrl, token });
        pushed.push(result);
        console.log(ok("pushed", `${result.days} days · ${result.gateway} · ${result.generatedAt}`));
      }
    }

    if (parsed.values.json) {
      printJson({ pushed, url: new URL("/tokens", siteUrl).toString() });
      return;
    }
    console.log(info("Dashboard", new URL("/tokens", siteUrl).toString()));
    console.log("");
    return;
  }

  startDashboard({
    project,
    port: Number(parsed.values.port ?? 8799),
    days,
    gateway,
    local: Boolean(parsed.values.local),
    noD1: Boolean(parsed.values["no-d1"]),
    noPi: Boolean(parsed.values["no-pi"]),
    open: Boolean(parsed.values.open),
  });
}

async function cmdObsCheck(project, parsed) {  const device = parsed.values.device
    ? project.devices.find((d) => d.name === parsed.values.device || d.ssh === parsed.values.device)
    : project.devices.find((d) => d.primary);
  if (!device) fail("No device selected.");
  const stack = await checkStack(device, { timeoutMs: 30000 });
  if (parsed.values.json) {
    printJson({ device: device.name, stack });
    return;
  }
  console.log(color.bold(`\nObservability · ${device.name}`));
  if (!stack.ok) {
    console.log(bad("unreachable", stack.error));
    process.exitCode = 1;
    return;
  }
  console.log(info("Host", `${stack.host} · ${stack.arch}`));
  console.log(info("Uptime", stack.uptime));
  console.log(info("Mount", stack.mount));
  if (stack.disk) {
    console.log(
      info(
        "Disk",
        `${formatBytes(stack.disk.available)} free of ${formatBytes(stack.disk.total)} (${stack.disk.percent}% used)`,
      ),
    );
  }
  if (stack.memory) {
    console.log(info("Memory", `${formatBytes(stack.memory.available)} available of ${formatBytes(stack.memory.total)} (${stack.memory.percent}% used)`));
  }
  if (stack.temperature !== null) console.log(info("CPU temp", `${stack.temperature}°C`));
  console.log(info("Memory cgroup", stack.memoryCgroup));
  console.log(info("systemd", stack.systemd));
  console.log(section("Services"));
  for (const service of stack.health) {
    console.log(service.ok ? ok(service.name, `HTTP ${service.code} on :${service.port}`) : bad(service.name, `HTTP ${service.code} on :${service.port}`));
  }
  console.log(section("Containers"));
  if (!stack.containers.length) console.log(warn("none", "docker unavailable or no containers"));
  for (const container of stack.containers) console.log(info(container.name, container.status));
  console.log("");
  if (!stack.servicesOk) process.exitCode = 1;
}

// ── gateways ────────────────────────────────────────────────────────────────

function saveProject(project) {
  writeText(join(HARNESS_ROOT, "project.json"), `${JSON.stringify(project, null, 2)}\n`);
}

// Resolves where the decision model lives. Jev is reached through AI Gateway as
// the custom-jev provider, so no separate base URL is needed by default.
async function resolveClassifier(project, store) {
  const config = { ...(project.classifier ?? {}) };
  const env = project.environments?.production;
  const accountId = env?.account?.id ?? "";
  const gatewayId = env?.resources?.aiGateway ?? env?.vars?.AI_GATEWAY_ID ?? "";
  const template = config.baseUrlTemplate;
  const fromTemplate = template
    ? template.replace("{accountId}", accountId).replace("{gatewayId}", gatewayId)
    : null;
  const baseUrl = process.env[config.baseUrlEnv ?? "JEV_BASE_URL"] ?? fromTemplate ?? null;
  const apiKey =
    process.env[config.apiKeyEnv ?? "JEV_API_KEY"] ??
    (config.credential && store ? await store.get(config.credential) : null) ??
    null;
  return { ...config, baseUrl, apiKey };
}

function gatewayRows(project) {
  const registry = project.gateways ?? [];
  const rules = project.gatewayRules ?? [];
  return {
    registry,
    rules,
    tracked: registry.filter((entry) => entry.tracked !== false).length,
  };
}

async function cmdGatewaysList(project, parsed) {
  const { registry, rules, tracked } = gatewayRows(project);
  if (parsed.values.json) {
    printJson({ gateways: registry, rules, tracked, untracked: registry.length - tracked });
    return;
  }
  console.log(color.bold("\nAI Gateways"));
  if (!registry.length) console.log(warn("none", "no gateways in the registry yet — run gateways classify"));
  else {
    const rows = [
      ["id", "label", "environment", "owner", "tags", "tracked"],
      ...registry.map((entry) => [
        entry.id,
        entry.label ?? "",
        entry.environment ?? "unknown",
        entry.owner ?? "—",
        (entry.tags ?? []).join(",") || "—",
        entry.tracked === false ? "no" : "yes",
      ]),
    ];
    console.log(table(rows));
  }
  console.log(section("Rules"));
  if (!rules.length) console.log(warn("none", "no gatewayRules in project.json"));
  for (const rule of rules) {
    console.log(
      info(
        rule.match,
        [
          rule.label ? `label ${rule.label}` : null,
          rule.environment ? `env ${rule.environment}` : null,
          rule.owner ? `owner ${rule.owner}` : null,
          rule.tags?.length ? `tags ${rule.tags.join(",")}` : null,
          rule.tracked === false ? "ignored" : null,
        ]
          .filter(Boolean)
          .join(" · ") || "no effect",
      ),
    );
  }
  console.log(info("Decider", project.classifier?.decider ?? "rules"));
  console.log("");
}

async function cmdGatewaysClassify(project, store, parsed) {
  const { collectAiGateway } = await import("./lib/dashboard.mjs");
  const { observedFromAiGateway, classifyObserved, writeProposals } = await import("./lib/classify.mjs");
  const env = environment(project, parsed.values.project ?? "production");
  const token = process.env.CLOUDFLARE_API_TOKEN ?? readWranglerOAuth()?.token ?? null;
  // Cloudflare refuses AI Gateway ranges wider than 4w4d.
  const days = Math.min(32, Number(parsed.values.days ?? 7) || 7);

  const ai = await collectAiGateway({
    days,
    gateway: parsed.values.gateway ?? "all",
    token,
    accountId: env.account.id,
  });
  if (!ai.ok) fail(`AI Gateway analytics unavailable: ${ai.error}`);

  const observed = observedFromAiGateway(ai);
  if (!observed.length) {
    console.log(warn("nothing", `no gateway traffic in the last ${days} days`));
    return;
  }

  const config = await resolveClassifier(project, store);
  if (parsed.values.decider) config.decider = parsed.values.decider;

  const result = await classifyObserved({
    observed,
    registry: project.gateways ?? [],
    rules: project.gatewayRules ?? [],
    config,
  });

  const proposals = result.decisions.filter((decision) => decision.source === "model");
  const path = proposals.length ? writeProposals(proposals) : null;

  if (parsed.values.json) {
    printJson({
      decider: result.decider,
      endpoint: config.baseUrl ?? null,
      model: config.model ?? null,
      modelResult: result.model,
      decisions: result.decisions,
      unresolved: result.unresolved,
      proposals: path,
    });
    return;
  }

  console.log(color.bold(`\nGateway classification · ${days} days · decider ${result.decider}`));
  if (config.baseUrl) {
    const where = new URL(config.baseUrl);
    console.log(info("Decision model", `${config.model ?? "?"} · ${where.host}${where.pathname}`));
  }
  if (result.decisions.length) {
    const rows = [
      ["gateway", "label", "environment", "tracked", "confidence", "source"],
      ...result.decisions.map((decision) => [
        decision.gateway,
        decision.label,
        decision.environment,
        decision.tracked ? "yes" : "no",
        decision.confidence.toFixed(2),
        decision.source,
      ]),
    ];
    console.log(table(rows));
  }
  for (const row of result.unresolved) {
    console.log(warn("unresolved", `${row.gateway} · ${row.requests} req · ${row.tokens} tokens`));
  }
  if (!result.model.ok) console.log(bad("decision model", result.model.error));
  if (path) {
    console.log("");
    console.log(info("proposals", `${path} (${proposals.length})`));
    console.log(color.gray("Review, then: node harness/cli.mjs gateways apply [--only <id>]"));
  }
  console.log("");
}

async function cmdGatewaysApply(project, parsed) {
  const { readProposals, mergeRegistry } = await import("./lib/classify.mjs");
  const stored = readProposals();
  if (!stored?.proposals?.length) fail("No proposals. Run: node harness/cli.mjs gateways classify");

  const only = parsed.values.only ? String(parsed.values.only).split(",").map((value) => value.trim()).filter(Boolean) : null;
  const decisions = only ? stored.proposals.filter((proposal) => only.includes(proposal.gateway)) : stored.proposals;
  if (!decisions.length) fail(`No proposals matched ${only.join(", ")}.`);

  const merged = mergeRegistry({
    registry: project.gateways ?? [],
    decisions,
    overwrite: Boolean(parsed.values.overwrite),
  });
  project.gateways = merged.registry;
  saveProject(project);

  if (parsed.values.json) {
    printJson({ added: merged.added, updated: merged.updated, skipped: merged.skipped });
    return;
  }
  if (merged.added.length) console.log(ok("added", merged.added.join(", ")));
  if (merged.updated.length) console.log(ok("updated", merged.updated.join(", ")));
  if (merged.skipped.length) {
    console.log(warn("kept", `${merged.skipped.join(", ")} — already in the registry (--overwrite to replace)`));
  }
  console.log(color.gray("Next: node harness/cli.mjs sync"));
}

async function cmdGatewaysRm(project, id) {
  if (!id) fail("Usage: gateways rm <id>");
  const registry = project.gateways ?? [];
  if (!registry.some((entry) => entry.id === id)) fail(`Unknown gateway ${id}.`);
  project.gateways = registry.filter((entry) => entry.id !== id);
  saveProject(project);
  console.log(ok("removed", `${id} — history in D1 is untouched`));
  console.log(color.gray("Next: node harness/cli.mjs sync"));
}

// ── entrypoint ──────────────────────────────────────────────────────────────

main().catch((error) => {
  if (error?.userFacing) {
    console.error(color.red(error.message));
  } else {
    console.error(color.red(error?.stack ?? String(error)));
  }
  process.exitCode = 1;
});
