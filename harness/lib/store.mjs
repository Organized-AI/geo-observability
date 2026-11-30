// Credential storage. Secrets never live in the repo.
//
// Backends:
//   keychain - macOS Keychain via /usr/bin/security (default on macOS)
//   vault    - AES-256-GCM + scrypt file outside the repo (portable fallback)
//
// Only metadata (key names, timestamps, purpose) is kept in a plaintext index.
// Values stay in the backend.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { existsSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promptHidden, readJson, writeJson, run } from "./util.mjs";

export const KEYCHAIN_SERVICE = "geo-observability-harness";
export const CONFIG_DIR = process.env.HARNESS_CONFIG_DIR ?? join(homedir(), ".config", "geo-observability", "harness");
export const INDEX_PATH = join(CONFIG_DIR, "index.json");
export const VAULT_PATH = process.env.HARNESS_VAULT_PATH ?? join(CONFIG_DIR, "vault.json");

const VAULT_KDF = { N: 2 ** 15, r: 8, p: 1 };
const VAULT_MAXMEM = 64 * 1024 * 1024;

export function defaultBackend() {
  const explicit = process.env.HARNESS_SECRET_BACKEND;
  if (explicit === "keychain" || explicit === "vault") return explicit;
  if (process.platform === "darwin" && existsSync("/usr/bin/security")) return "keychain";
  return "vault";
}

export function createStore() {
  const backend = defaultBackend();
  const index = readJson(INDEX_PATH, { version: 1, backend, entries: {} });
  index.entries ??= {};

  const saveIndex = () => {
    mkdirSync(dirname(INDEX_PATH), { recursive: true, mode: 0o700 });
    writeJson(INDEX_PATH, { ...index, backend, updatedAt: new Date().toISOString() });
  };

  const store = {
    backend,
    indexPath: INDEX_PATH,
    vaultPath: VAULT_PATH,

    async set(key, value, meta = {}) {
      if (!key) throw new Error("A key is required.");
      if (typeof value !== "string" || value.length === 0) throw new Error("A non-empty value is required.");
      if (backend === "keychain") {
        // security only accepts the value as an argument. The exposure window is
        // short and local; prefer the vault backend on shared machines.
        const result = await run("/usr/bin/security", [
          "add-generic-password",
          "-U",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          key,
          "-w",
          value,
        ]);
        if (result.code !== 0) {
          throw new Error(`Keychain write failed: ${(result.stderr || result.stdout).trim()}`);
        }
      } else {
        await unlockVault({ create: true });
        const vault = loadVault();
        vault.entries[key] = { value, meta: { ...meta, updatedAt: new Date().toISOString() } };
        saveVault(vault);
      }
      index.entries[key] = {
        ...index.entries[key],
        ...meta,
        key,
        backend,
        createdAt: index.entries[key]?.createdAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      saveIndex();
      return true;
    },

    async get(key) {
      if (!key) throw new Error("A key is required.");
      if (backend === "keychain") {
        const result = await run("/usr/bin/security", [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          key,
          "-w",
        ]);
        if (result.code !== 0) return null;
        return result.stdout.replace(/\n$/, "");
      }
      await unlockVault();
      const vault = loadVault();
      return vault.entries[key]?.value ?? null;
    },

    async has(key) {
      if (backend === "keychain") {
        const result = await run("/usr/bin/security", [
          "find-generic-password",
          "-s",
          KEYCHAIN_SERVICE,
          "-a",
          key,
        ]);
        return result.code === 0;
      }
      await unlockVault();
      const vault = loadVault();
      return Boolean(vault.entries[key]);
    },

    async rm(key) {
      if (backend === "keychain") {
        await run("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", key]);
      } else {
        await unlockVault();
        const vault = loadVault();
        delete vault.entries[key];
        saveVault(vault);
      }
      delete index.entries[key];
      saveIndex();
      return true;
    },

    list() {
      return Object.values(index.entries).sort((a, b) => String(a.key).localeCompare(String(b.key)));
    },

    meta(key) {
      return index.entries[key] ?? null;
    },
  };

  return store;
}

// ── encrypted vault ──────────────────────────────────────────────────────────

let cachedPassphrase = null;

async function passphrase({ confirm = false } = {}) {
  if (process.env.HARNESS_VAULT_PASSPHRASE) return process.env.HARNESS_VAULT_PASSPHRASE;
  if (cachedPassphrase) return cachedPassphrase;
  const first = await promptHidden(confirm ? "New vault passphrase: " : "Vault passphrase: ");
  if (!first) throw new Error("A vault passphrase is required.");
  if (confirm) {
    const second = await promptHidden("Repeat vault passphrase: ");
    if (first !== second) throw new Error("Passphrases did not match.");
  }
  cachedPassphrase = first;
  return first;
}

function loadVault() {
  if (!existsSync(VAULT_PATH)) return { entries: {} };
  const raw = readJson(VAULT_PATH, null);
  if (!raw) throw new Error(`Vault is not valid JSON: ${VAULT_PATH}`);
  const secret = passphraseSync();
  try {
    const key = deriveKey(secret, Buffer.from(raw.kdf.salt, "base64"));
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(raw.iv, "base64"));
    decipher.setAuthTag(Buffer.from(raw.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(raw.data, "base64")),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(plaintext);
    parsed.entries ??= {};
    return parsed;
  } catch {
    throw new Error("Could not open the vault. Wrong passphrase, or the file is damaged.");
  }
}

function saveVault(vault) {
  const secret = passphraseSync();
  const salt = randomBytes(16);
  const key = deriveKey(secret, salt);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(vault), "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = {
    v: 1,
    kdf: { salt: salt.toString("base64"), ...VAULT_KDF },
    iv: iv.toString("base64"),
    tag: tag.toString("base64"),
    data: data.toString("base64"),
  };
  mkdirSync(dirname(VAULT_PATH), { recursive: true, mode: 0o700 });
  writeFileSync(VAULT_PATH, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
  try {
    chmodSync(VAULT_PATH, 0o600);
  } catch {
    // best effort
  }
}

function deriveKey(secret, salt) {
  return scryptSync(secret, salt, 32, {
    N: VAULT_KDF.N,
    r: VAULT_KDF.r,
    p: VAULT_KDF.p,
    maxmem: VAULT_MAXMEM,
  });
}

// loadVault/saveVault are synchronous for simplicity; they call this helper
// which reads the cached passphrase or the environment. Interactive first use
// is handled by `ensureVaultPassphrase()` before a synchronous write.
function passphraseSync() {
  if (process.env.HARNESS_VAULT_PASSPHRASE) return process.env.HARNESS_VAULT_PASSPHRASE;
  if (cachedPassphrase) return cachedPassphrase;
  throw new Error(
    "Vault passphrase not available. Set HARNESS_VAULT_PASSPHRASE or run `node harness/cli.mjs secrets unlock` in a terminal.",
  );
}

export async function unlockVault({ create = false } = {}) {
  if (defaultBackend() !== "vault") return false;
  if (process.env.HARNESS_VAULT_PASSPHRASE || cachedPassphrase) return true;
  cachedPassphrase = await passphrase({ confirm: create && !existsSync(VAULT_PATH) });
  // Validate by loading the vault if it already exists.
  if (existsSync(VAULT_PATH)) {
    try {
      loadVault();
    } catch (error) {
      cachedPassphrase = null;
      throw error;
    }
  }
  return true;
}
