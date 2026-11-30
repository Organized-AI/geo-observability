// Cloudflare's official `cf` CLI integration.
//
// `cf auth login` uses an OAuth client with DNS, Workers Observability and
// API-token scopes, stores a refresh token, and refreshes automatically. That
// removes the need to create an API token by hand.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT, run, which } from "./util.mjs";

export const CF_VERSION = "1.0.0-beta.32";
let cachedCli = null;

export async function resolveCf() {
  if (cachedCli) return cachedCli;

  const override = process.env.HARNESS_CF_CLI;
  if (override) {
    const [cmd, ...prefix] = override.split(/\s+/).filter(Boolean);
    cachedCli = { cmd, prefix, label: override };
    return cachedCli;
  }

  const local = join(REPO_ROOT, "node_modules", ".bin", "cf");
  if (existsSync(local)) {
    cachedCli = { cmd: local, prefix: [], label: "node_modules/.bin/cf" };
    return cachedCli;
  }

  const global = await which("cf");
  if (global) {
    const version = await run(global, ["--version"], { timeoutMs: 10000 });
    if (/1\.0\.0-beta|cloudflare cli/i.test(`${version.stdout} ${version.stderr}`)) {
      cachedCli = { cmd: global, prefix: [], label: global };
      return cachedCli;
    }
  }

  cachedCli = { cmd: "npx", prefix: ["-y", `cf@${CF_VERSION}`], label: `npx cf@${CF_VERSION}` };
  return cachedCli;
}

export async function runCf(args, options = {}) {
  const cli = await resolveCf();
  return run(cli.cmd, [...cli.prefix, ...args], { timeoutMs: 90_000, ...options });
}

export function parseJsonLoose(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    // The CLI can print a short hint after the JSON body.
  }
  for (const [open, close] of [
    ["{", "}"],
    ["[", "]"],
  ]) {
    const start = raw.indexOf(open);
    const end = raw.lastIndexOf(close);
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(raw.slice(start, end + 1));
      } catch {
        // try the next shape
      }
    }
  }
  return null;
}

export async function cfWhoami() {
  const result = await runCf(["auth", "whoami", "--json"], { timeoutMs: 30_000 });
  const json = parseJsonLoose(result.stdout);
  return {
    ok: result.code === 0 && json?.authenticated === true,
    authenticated: json?.authenticated === true,
    profile: json?.profile ?? null,
    user: json?.user ?? json?.email ?? null,
    account: json?.account ?? null,
    raw: json,
    error: json?.error ?? (result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0]),
  };
}

export function extractScopes(text) {
  const matches = String(text ?? "").match(/\b[a-z][a-z0-9_.-]*:[a-z0-9_.-]+\b/g) ?? [];
  return [...new Set(matches)];
}

export async function cfScopes() {
  const result = await runCf(["auth", "scopes", "--all"], { timeoutMs: 30_000 });
  return {
    ok: result.code === 0,
    text: result.stdout,
    scopes: extractScopes(result.stdout),
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfLogin({ profile, keyring = true, browser = true, device = true, scopes = [] } = {}) {
  const args = ["auth", "login"];
  if (profile) args.push("--profile", profile);
  if (keyring) args.push("--use-keyring");
  if (!browser) args.push("--no-browser");
  if (!device) args.push("--no-device");
  for (const scope of scopes) args.push("--scopes", scope);
  return runCf(args, { stdio: "inherit", timeoutMs: 10 * 60_000 });
}

export async function cfCapabilities({ zone } = {}) {
  const checks = [
    { id: "dns", label: "DNS records", args: ["dns", "records", "list", "--zone", zone, "--per-page", "1"] },
    { id: "observability", label: "Observability destinations", args: ["o11y", "destinations", "list"] },
    { id: "tokens", label: "API tokens", args: ["accounts", "tokens", "permission-groups", "list"] },
    { id: "workers", label: "Workers", args: ["workers", "list", "--per-page", "1"] },
    { id: "aiGateway", label: "AI Gateway", args: ["ai-gateway", "gateways", "list"] },
  ];
  const results = [];
  for (const check of checks) {
    if (check.id === "dns" && !zone) {
      results.push({ ...check, ok: null, detail: "no zone" });
      continue;
    }
    const result = await runCf(check.args, { timeoutMs: 30_000 });
    results.push({
      id: check.id,
      label: check.label,
      ok: result.code === 0,
      detail: result.code === 0 ? "ok" : (result.stderr || result.stdout).trim().split("\n")[0] || `exit ${result.code}`,
    });
  }
  return results;
}

function normalizeList(json) {
  if (Array.isArray(json)) return json;
  if (Array.isArray(json?.result)) return json.result;
  if (Array.isArray(json?.data)) return json.data;
  if (Array.isArray(json?.result?.items)) return json.result.items;
  return [];
}

export async function cfDestinations() {
  const result = await runCf(["o11y", "destinations", "list"], { timeoutMs: 30_000 });
  const json = parseJsonLoose(result.stdout);
  return {
    ok: result.code === 0,
    destinations: normalizeList(json),
    raw: json ?? result.stdout,
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfDestinationCreate(body, { dryRun = false } = {}) {
  const args = ["o11y", "destinations", "create", "--body", JSON.stringify(body)];
  if (dryRun) args.push("--dry-run");
  const result = await runCf(args, { timeoutMs: 45_000 });
  return {
    ok: result.code === 0,
    result: parseJsonLoose(result.stdout) ?? result.stdout,
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfDnsList(zone, { name, type } = {}) {
  const args = ["dns", "records", "list", "--zone", zone, "--per-page", "100"];
  if (name) args.push("--name", name);
  if (type) args.push("--type", type);
  const result = await runCf(args, { timeoutMs: 30_000 });
  const json = parseJsonLoose(result.stdout);
  return {
    ok: result.code === 0,
    records: normalizeList(json),
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfDnsCreate(zone, body, { dryRun = false } = {}) {
  const args = ["dns", "records", "create", "--zone", zone, "--body", JSON.stringify(body)];
  if (dryRun) args.push("--dry-run");
  const result = await runCf(args, { timeoutMs: 45_000 });
  return {
    ok: result.code === 0,
    result: parseJsonLoose(result.stdout) ?? result.stdout,
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfPermissionGroups() {
  const result = await runCf(["accounts", "tokens", "permission-groups", "list"], { timeoutMs: 45_000 });
  const json = parseJsonLoose(result.stdout);
  const groups = normalizeList(json).map((group) => ({
    id: group.id,
    name: group.name,
    scopes: group.scopes ?? [],
    ...group,
  }));
  return {
    ok: result.code === 0,
    groups,
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfTokenCreate(body, { dryRun = false } = {}) {
  const args = ["accounts", "tokens", "create", "--body", JSON.stringify(body)];
  if (dryRun) args.push("--dry-run");
  const result = await runCf(args, { timeoutMs: 45_000 });
  const json = parseJsonLoose(result.stdout);
  return {
    ok: result.code === 0,
    token: json?.result ?? json,
    raw: json ?? result.stdout,
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfTokenList() {
  const result = await runCf(["accounts", "tokens", "list"], { timeoutMs: 30_000 });
  const json = parseJsonLoose(result.stdout);
  return {
    ok: result.code === 0,
    tokens: normalizeList(json),
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export async function cfTokenDelete(tokenId) {
  const result = await runCf(["accounts", "tokens", "delete", tokenId], { timeoutMs: 30_000 });
  return {
    ok: result.code === 0,
    error: result.code === 0 ? null : (result.stderr || result.stdout).trim().split("\n")[0],
  };
}

export function buildDestinationBody({ name, url, headers, dataset }) {
  return {
    name,
    enabled: true,
    configuration: {
      type: "logpush",
      logpushDataset: dataset,
      url,
      headers,
    },
  };
}

export function buildDnsBody({ name, target, proxied = true }) {
  return { type: "CNAME", name, content: target, proxied, ttl: 1 };
}

export async function launchMcp({ init = false } = {}) {
  const args = ["-y", "@cloudflare/mcp-server-cloudflare", init ? "init" : "run"];
  return run("npx", args, { stdio: "inherit", timeoutMs: init ? 120_000 : undefined });
}
