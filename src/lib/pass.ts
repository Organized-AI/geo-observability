import type { Env } from "../env";
import { HttpError, newId, sha256Hex } from "./util";
import { newApiKey } from "./tokens";

/** A pass is a short-lived, read-only demo credential. */
export const PASS_DAYS = 14;
export const PASS_API_LIMIT = 200;
export const PASS_MCP_LIMIT = 50;

export interface PassRecord {
  id: string;
  tenant_id: string;
  tenant_slug: string;
  key_id: string;
  project_id: string | null;
  project_name: string | null;
  api_limit: number;
  mcp_limit: number;
  api_calls: number;
  mcp_calls: number;
  created_at: string;
  expires_at: string;
}

const ttlFor = (expiresAt: string) => Math.max(60, Math.floor((Date.parse(expiresAt) - Date.now()) / 1000));

export async function issuePass(
  env: Env,
  { tenantId, tenantSlug, projectId, projectName }: { tenantId: string; tenantSlug: string; projectId: string | null; projectName: string | null },
): Promise<{ record: PassRecord; apiKey: string; passToken: string; hash: string }> {
  const key = await newApiKey();
  const keyId = newId("key");
  await env.DB.prepare("INSERT INTO api_keys (id, tenant_id, name, key_hash, prefix, scope) VALUES (?1, ?2, ?3, ?4, ?5, 'read')")
    .bind(keyId, tenantId, "Visibility Pass", key.hash, key.prefix)
    .run();

  // The MCP URL carries this token. Only its hash is stored.
  const passToken = `ps_${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
  const hash = await sha256Hex(passToken);
  const now = new Date();
  const expires = new Date(now.getTime() + PASS_DAYS * 86_400_000);
  const record: PassRecord = {
    id: newId("pas"),
    tenant_id: tenantId,
    tenant_slug: tenantSlug,
    key_id: keyId,
    project_id: projectId,
    project_name: projectName,
    api_limit: PASS_API_LIMIT,
    mcp_limit: PASS_MCP_LIMIT,
    api_calls: 0,
    mcp_calls: 0,
    created_at: now.toISOString(),
    expires_at: expires.toISOString(),
  };

  await env.CONFIG.put(`pass:${hash}`, JSON.stringify(record), { expirationTtl: PASS_DAYS * 86_400 });
  await env.CONFIG.put(`passkey:${keyId}`, hash, { expirationTtl: PASS_DAYS * 86_400 });
  return { record, apiKey: key.secret, passToken, hash };
}

export async function getPassByKey(env: Env, keyId: string): Promise<{ record: PassRecord; hash: string } | null> {
  const hash = await env.CONFIG.get(`passkey:${keyId}`);
  if (!hash) return null;
  const raw = await env.CONFIG.get(`pass:${hash}`);
  if (!raw) return null;
  try {
    return { record: JSON.parse(raw) as PassRecord, hash };
  } catch {
    return null;
  }
}

export function passView(record: PassRecord, origin: string) {
  const expires = Date.parse(record.expires_at);
  return {
    pass_id: record.id,
    project_id: record.project_id,
    project_name: record.project_name,
    tenant_slug: record.tenant_slug,
    api_url: `${origin}/api/v1`,
    playground_url: `${origin}/app/?tenant=${encodeURIComponent(record.tenant_slug)}`,
    limits: { api: record.api_limit, mcp: record.mcp_limit },
    usage: { api: record.api_calls, mcp: record.mcp_calls },
    remaining: {
      api: Math.max(0, record.api_limit - record.api_calls),
      mcp: Math.max(0, record.mcp_limit - record.mcp_calls),
    },
    expires_at: record.expires_at,
    days_left: Math.max(0, Math.ceil((expires - Date.now()) / 86_400_000)),
  };
}

/** Count one REST or MCP call. Non-pass keys are ignored. */
export async function trackPass(env: Env, keyId: string, kind: "api" | "mcp"): Promise<void> {
  const found = await getPassByKey(env, keyId);
  if (!found) return;
  const { record, hash } = found;
  if (Date.parse(record.expires_at) <= Date.now()) {
    throw new HttpError(401, "pass_expired", "This pass has expired. Get a new one at /pass/.");
  }
  const used = kind === "api" ? record.api_calls : record.mcp_calls;
  const limit = kind === "api" ? record.api_limit : record.mcp_limit;
  if (used >= limit) {
    throw new HttpError(429, "pass_limit", `This pass has used all ${limit} ${kind === "api" ? "API" : "MCP"} calls. Get a new one at /pass/.`);
  }
  if (kind === "api") record.api_calls += 1;
  else record.mcp_calls += 1;
  await env.CONFIG.put(`pass:${hash}`, JSON.stringify(record), { expirationTtl: ttlFor(record.expires_at) });
}

/** Resolve and count a pass URL used for MCP. */
export async function resolvePassToken(env: Env, token: string): Promise<PassRecord> {
  const hash = await sha256Hex(token);
  const raw = await env.CONFIG.get(`pass:${hash}`);
  if (!raw) throw new HttpError(401, "bad_pass", "This pass isn't recognised. Get a new one at /pass/.");
  let record: PassRecord;
  try {
    record = JSON.parse(raw) as PassRecord;
  } catch {
    throw new HttpError(401, "bad_pass", "This pass isn't recognised. Get a new one at /pass/.");
  }
  if (Date.parse(record.expires_at) <= Date.now()) {
    throw new HttpError(401, "pass_expired", "This pass has expired. Get a new one at /pass/.");
  }
  if (record.mcp_calls >= record.mcp_limit) {
    throw new HttpError(429, "pass_limit", `This pass has used all ${record.mcp_limit} MCP calls. Get a new one at /pass/.`);
  }
  record.mcp_calls += 1;
  await env.CONFIG.put(`pass:${hash}`, JSON.stringify(record), { expirationTtl: ttlFor(record.expires_at) });
  return record;
}

export async function revokePass(env: Env, keyId: string): Promise<boolean> {
  const found = await getPassByKey(env, keyId);
  if (!found) return false;
  await env.DB.prepare("UPDATE api_keys SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?1").bind(keyId).run();
  await env.CONFIG.delete(`pass:${found.hash}`);
  await env.CONFIG.delete(`passkey:${keyId}`);
  return true;
}
