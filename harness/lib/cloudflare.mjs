// Cloudflare API: auth-source discovery, capability probing, scoped token
// minting, DNS and read-only observability inspection.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { httpJson } from "./util.mjs";

export const API = "https://api.cloudflare.com/client/v4";

// ── auth sources ────────────────────────────────────────────────────────────

export function readWranglerOAuth() {
  const path = join(homedir(), ".wrangler", "config", "default.toml");
  if (!existsSync(path)) return null;
  const text = readFileSync(path, "utf8");
  const token = text.match(/^oauth_token\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  if (!token) return null;
  const scopesBlock = text.match(/^scopes\s*=\s*\[([\s\S]*?)\]/m)?.[1] ?? "";
  const scopes = [...scopesBlock.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
  const expiration = text.match(/^expiration_time\s*=\s*"([^"]+)"/m)?.[1] ?? null;
  return { path, token, scopes, expiration };
}

export async function authSources({ store, project, profile }) {
  const sources = [];
  const push = (id, label, token, extra = {}) => {
    if (token) sources.push({ id, label, token, ...extra });
  };

  push("env:bootstrap", "HARNESS_CF_BOOTSTRAP_TOKEN", process.env.HARNESS_CF_BOOTSTRAP_TOKEN, { bootstrap: true });
  if (store) {
    push("store:bootstrap", "stored cloudflare/bootstrap", await store.get("cloudflare/bootstrap"), { bootstrap: true });
  }
  push("env:token", "CLOUDFLARE_API_TOKEN", process.env.CLOUDFLARE_API_TOKEN);
  push("env:key", "CLOUDFLARE_API_KEY (used as a bearer token)", process.env.CLOUDFLARE_API_KEY);

  if (profile && store) {
    push(
      `store:profile:${profile}`,
      `stored cloudflare/${project.id}/${profile}`,
      await store.get(`cloudflare/${project.id}/${profile}`),
      { profile },
    );
  }

  const wrangler = readWranglerOAuth();
  if (wrangler) {
    push("wrangler:oauth", "Wrangler OAuth (~/.wrangler/config/default.toml)", wrangler.token, {
      scopes: wrangler.scopes,
      expiration: wrangler.expiration,
      oauth: true,
    });
  }
  return sources;
}

export async function verifyToken(token, { accountId }) {
  const verify = await cf(token, "/user/tokens/verify");
  if (verify.status === 200) {
    return {
      live: true,
      kind: "api_token",
      detail: verify.json?.result?.status ?? "active",
      tokenId: verify.json?.result?.id ?? null,
    };
  }
  // OAuth sessions are not valid at /user/tokens/verify. Probe a resource.
  if (accountId) {
    const account = await cf(token, `/accounts/${accountId}`);
    if (account.status === 200) return { live: true, kind: "oauth_or_scoped", detail: "account readable" };
  }
  const zones = await cf(token, "/zones?per_page=1");
  if (zones.status === 200) return { live: true, kind: "zone_scoped", detail: "zones readable" };
  return { live: false, kind: "unknown", detail: verify.json?.errors?.[0]?.message ?? `HTTP ${verify.status}` };
}

export async function resolveAuth({ store, project, profile, accountId }) {
  const sources = await authSources({ store, project, profile });
  const checked = [];
  for (const source of sources) {
    const verification = await verifyToken(source.token, { accountId });
    checked.push({ ...source, token: undefined, verification });
    if (verification.live) {
      return { source: { ...source, token: undefined }, token: source.token, verification, checked };
    }
  }
  const error = new Error(
    `No live Cloudflare credential found. Checked: ${checked.map((c) => c.label).join(", ") || "none"}. ` +
      `Create a bootstrap token with Account API Tokens:Edit and run: node harness/cli.mjs secrets set cloudflare/bootstrap`,
  );
  error.checked = checked;
  throw error;
}

// ── API helper ──────────────────────────────────────────────────────────────

export async function cf(token, path, { method = "GET", body, timeoutMs = 15000 } = {}) {
  const url = path.startsWith("http") ? path : `${API}${path}`;
  return httpJson(url, {
    method,
    headers: { Authorization: `Bearer ${token}` },
    body,
    timeoutMs,
  });
}

export function apiError(result) {
  return result.json?.errors?.map((e) => `${e.code}: ${e.message}`).join("; ") || `HTTP ${result.status}`;
}

// ── capability probing ──────────────────────────────────────────────────────

export function capabilityChecks(accountId, zoneId, worker) {
  return [
    { id: "account", label: "Account read", path: `/accounts/${accountId}` },
    { id: "workers", label: "Workers scripts", path: `/accounts/${accountId}/workers/scripts` },
    { id: "workerSettings", label: "Worker settings", path: `/accounts/${accountId}/workers/scripts/${worker}/script-settings` },
    { id: "d1", label: "D1", path: `/accounts/${accountId}/d1/database` },
    { id: "kv", label: "KV", path: `/accounts/${accountId}/storage/kv/namespaces?per_page=1` },
    { id: "r2", label: "R2", path: `/accounts/${accountId}/r2/buckets?per_page=1` },
    { id: "queues", label: "Queues", path: `/accounts/${accountId}/queues` },
    { id: "tunnels", label: "Tunnels", path: `/accounts/${accountId}/cfd_tunnel` },
    { id: "tokens", label: "API tokens", path: `/accounts/${accountId}/tokens` },
    { id: "userTokens", label: "User API tokens", path: "/user/tokens?per_page=1" },
    { id: "observability", label: "Observability destinations", path: `/accounts/${accountId}/observability/destinations` },
    { id: "dns", label: "DNS records", path: `/zones/${zoneId}/dns_records?per_page=1` },
    { id: "secretsStore", label: "Secrets Store", path: `/accounts/${accountId}/secrets_store/stores` },
  ];
}

export async function probeCapabilities(token, { accountId, zoneId, worker }) {
  const results = [];
  for (const check of capabilityChecks(accountId, zoneId, worker)) {
    const result = await cf(token, check.path);
    let state = "unknown";
    if (result.status === 200) state = "yes";
    else if (result.status === 401 || result.status === 403) state = "no";
    else if (result.status === 404) state = "yes-empty";
    results.push({ ...check, status: result.status, state, error: result.json?.errors?.[0]?.message ?? null });
  }
  return results;
}

// ── permission groups ───────────────────────────────────────────────────────

export async function listPermissionGroups(token, accountId) {
  const attempts = [
    `/accounts/${accountId}/tokens/permission_groups?per_page=200`,
    `/user/tokens/permission_groups?per_page=200`,
  ];
  for (const path of attempts) {
    const first = await cf(token, path);
    if (first.status !== 200) continue;
    const groups = [...(first.json?.result ?? [])];
    const totalPages = first.json?.result_info?.total_pages ?? 1;
    for (let page = 2; page <= totalPages; page++) {
      const next = await cf(token, `${path}&page=${page}`);
      if (next.status === 200) groups.push(...(next.json?.result ?? []));
    }
    return { groups, path };
  }
  throw new Error(
    "Cannot list permission groups. The credential needs Account API Tokens:Edit (or User API Tokens:Edit). " +
      "Create that bootstrap token in the Cloudflare dashboard, then store it as cloudflare/bootstrap.",
  );
}

const normalize = (value) => String(value ?? "").toLowerCase().replace(/[^a-z0-9]/g, "");

const ALIASES = {
  workersobservabilityedit: ["Workers Observability Write", "Workers Observability Edit"],
  workersobservabilityread: ["Workers Observability Read"],
  workersscriptsedit: ["Workers Scripts Write", "Workers Scripts Edit"],
  workersscriptsread: ["Workers Scripts Read"],
  workerskvstorageedit: ["Workers KV Storage Write", "Workers KV Storage Edit"],
  workerskvstorageread: ["Workers KV Storage Read"],
  workersr2storageedit: ["Workers R2 Storage Write", "Workers R2 Storage Edit"],
  workersr2storageread: ["Workers R2 Storage Read"],
  d1edit: ["D1 Write", "D1 Edit"],
  d1read: ["D1 Read"],
  queuesedit: ["Queues Write", "Queues Edit"],
  queuesread: ["Queues Read"],
  workersaiedit: ["Workers AI Write", "Workers AI Edit"],
  aigatewayedit: ["AI Gateway Write", "AI Gateway Edit"],
  analyticsengineedit: ["Analytics Engine Write", "Analytics Engine Edit"],
  workersroutesedit: ["Workers Routes Write", "Workers Routes Edit"],
  accountsettingsread: ["Account Settings Read", "Account:Read"],
  cloudflaretunneledit: ["Cloudflare Tunnel Write", "Cloudflare Tunnel Edit"],
  dnsedit: ["DNS Write", "DNS Edit"],
  dnsread: ["DNS Read"],
  zoneread: ["Zone Read", "Zone:Read"],
  analyticsread: ["Analytics Read", "Account Analytics Read"],
  apitokensedit: ["API Tokens Write", "API Tokens Edit", "User API Tokens Edit", "Account API Tokens Edit"],
};

export function resolvePermission(groups, wanted) {
  const target = normalize(wanted);
  const aliases = [wanted, ...(ALIASES[target] ?? [])].map(normalize);
  for (const alias of aliases) {
    const exact = groups.find((g) => normalize(g.name) === alias);
    if (exact) return exact;
  }
  const fuzzy = groups.filter((g) => {
    const name = normalize(g.name);
    return aliases.some((alias) => name.includes(alias) || alias.includes(name));
  });
  if (fuzzy.length === 1) return fuzzy[0];
  return null;
}

export function buildTokenRequest({ name, profile, accountId, zoneId, groups, expiresOn, extraPermissions = [] }) {
  const missing = [];
  const resolved = [];
  const policies = [];

  for (const policy of profile.policies) {
    const permissions = [...policy.permissions, ...(policy.scope === "account" ? extraPermissions : [])];
    const matched = [];
    for (const wanted of permissions) {
      const group = resolvePermission(groups, wanted);
      if (!group) {
        missing.push(wanted);
        continue;
      }
      matched.push(group);
      resolved.push({ wanted, id: group.id, name: group.name, scope: policy.scope });
    }
    if (!matched.length) continue;
    const resources =
      policy.scope === "account"
        ? { [`com.cloudflare.api.account.${accountId}`]: "*" }
        : { [`com.cloudflare.api.account.zone.${zoneId}`]: "*" };
    policies.push({
      effect: "allow",
      resources,
      permission_groups: matched.map((group) => ({ id: group.id })),
    });
  }

  const body = { name, policies };
  if (expiresOn) body.expires_on = expiresOn;
  return { body, missing, resolved };
}

// ── tokens ──────────────────────────────────────────────────────────────────

export async function createToken(token, accountId, body, scope = "account") {
  const paths = scope === "user" ? ["/user/tokens"] : [`/accounts/${accountId}/tokens`, "/user/tokens"];
  let result = null;
  for (const path of paths) {
    result = await cf(token, path, { method: "POST", body });
    if (result.status === 200) return result.json.result;
    if (result.status !== 403) break;
  }
  const hint =
    result?.status === 403
      ? " The credential cannot create tokens. It needs Account API Tokens:Edit (or User API Tokens:Edit)."
      : "";
  throw new Error(`Token creation failed: ${apiError(result)}.${hint}`);
}

export async function listTokens(token, accountId, scope = "account") {
  const paths = scope === "user" ? ["/user/tokens?per_page=50"] : [`/accounts/${accountId}/tokens?per_page=50`, "/user/tokens?per_page=50"];
  let result = null;
  for (const path of paths) {
    result = await cf(token, path);
    if (result.status === 200) return { ok: true, tokens: result.json.result ?? [] };
    if (result.status !== 403) break;
  }
  return { ok: false, error: apiError(result), tokens: [] };
}

export async function revokeToken(token, accountId, tokenId, scope = "account") {
  const paths = scope === "user" ? [`/user/tokens/${tokenId}`] : [`/accounts/${accountId}/tokens/${tokenId}`, `/user/tokens/${tokenId}`];
  let result = null;
  for (const path of paths) {
    result = await cf(token, path, { method: "DELETE" });
    if (result.status === 200) return true;
    if (result.status !== 403) break;
  }
  throw new Error(`Token revoke failed: ${apiError(result)}`);
}

// ── DNS ─────────────────────────────────────────────────────────────────────

export async function findDnsRecord(token, zoneId, name, type = "CNAME") {
  const result = await cf(token, `/zones/${zoneId}/dns_records?type=${type}&name=${encodeURIComponent(name)}`);
  if (result.status !== 200) return { ok: false, error: apiError(result), record: null };
  return { ok: true, record: result.json.result?.[0] ?? null };
}

export async function ensureDnsRecord(token, zoneId, { name, target, proxied = true, apply = false }) {
  const existing = await findDnsRecord(token, zoneId, name);
  if (!existing.ok) throw new Error(`DNS lookup failed: ${existing.error}`);
  if (existing.record) return { action: "exists", record: existing.record };

  const body = { type: "CNAME", name, content: target, proxied, ttl: 1 };
  if (!apply) return { action: "create", planned: body };
  const result = await cf(token, `/zones/${zoneId}/dns_records`, { method: "POST", body });
  if (result.status !== 200) throw new Error(`DNS create failed: ${apiError(result)}`);
  return { action: "created", record: result.json.result };
}

// ── observability ───────────────────────────────────────────────────────────

export async function listDestinations(token, accountId) {
  const result = await cf(token, `/accounts/${accountId}/observability/destinations`);
  if (result.status !== 200) return { ok: false, status: result.status, error: apiError(result), destinations: [] };
  return { ok: true, destinations: result.json.result ?? [] };
}

export async function workerObservability(token, accountId, worker) {
  const result = await cf(token, `/accounts/${accountId}/workers/scripts/${worker}/script-settings`);
  if (result.status !== 200) return { ok: false, status: result.status, error: apiError(result), settings: null };
  return { ok: true, settings: result.json.result?.observability ?? null };
}
