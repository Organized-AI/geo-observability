// Small dependency-free helpers shared by the harness CLI.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs as nodeParseArgs } from "node:util";

export const HARNESS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const REPO_ROOT = resolve(HARNESS_ROOT, "..");

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const wrap = (code) => (s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : String(s));
export const color = {
  bold: wrap("1"),
  dim: wrap("2"),
  red: wrap("31"),
  green: wrap("32"),
  yellow: wrap("33"),
  blue: wrap("34"),
  magenta: wrap("35"),
  cyan: wrap("36"),
  gray: wrap("90"),
};

export function run(command, args = [], options = {}) {
  return new Promise((resolvePromise) => {
    const child = spawn(command, args, {
      cwd: options.cwd ?? REPO_ROOT,
      env: { ...process.env, ...(options.env ?? {}) },
      stdio: options.stdio ?? ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    if (child.stdout) child.stdout.on("data", (d) => (stdout += d));
    if (child.stderr) child.stderr.on("data", (d) => (stderr += d));
    const timer = options.timeoutMs
      ? setTimeout(() => child.kill("SIGTERM"), options.timeoutMs)
      : null;
    child.on("error", (error) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: 127, stdout, stderr: String(error.message ?? error) });
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      resolvePromise({ code: code ?? 0, stdout, stderr });
    });
  });
}

export async function runOk(command, args = [], options = {}) {
  const result = await run(command, args, options);
  if (result.code !== 0) {
    throw new Error(`${command} ${args.join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

export async function which(command) {
  const result = await run("sh", ["-c", `command -v ${JSON.stringify(command)}`]);
  return result.code === 0 ? result.stdout.trim() : null;
}

export function readJson(path, fallback = null) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return fallback;
  }
}

export function writeJson(path, value, mode = 0o600) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(value, null, 2) + "\n", { mode });
}

export function writeText(path, value) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

export function exists(path) {
  return existsSync(path);
}

export function home(...parts) {
  return join(homedir(), ...parts);
}

export async function httpJson(url, { method = "GET", headers = {}, body, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: {
        Accept: "application/json",
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
      redirect: "manual",
    });
    const text = await response.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: response.status, ok: response.ok, json, text };
  } catch (error) {
    return { status: 0, ok: false, json: null, text: String(error?.message ?? error), error };
  } finally {
    clearTimeout(timer);
  }
}

export async function promptLine(question) {
  if (!process.stdin.isTTY) throw new Error("This command needs an interactive terminal.");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((resolvePromise) => {
    rl.question(question, (answer) => {
      rl.close();
      resolvePromise(answer);
    });
  });
}

export async function promptHidden(question) {
  if (!process.stdin.isTTY) throw new Error("This command needs an interactive terminal.");
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  rl._writeToOutput = () => {};
  return new Promise((resolvePromise) => {
    rl.question(question, (answer) => {
      rl.close();
      process.stdout.write("\n");
      resolvePromise(answer);
    });
  });
}

export function parseArgs(argv, options = {}) {
  const parsed = nodeParseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
      apply: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      all: { type: "boolean", default: false },
      remote: { type: "boolean", default: false },
      force: { type: "boolean", default: false },
      init: { type: "boolean", default: false },
      "no-keyring": { type: "boolean", default: false },
      "no-browser": { type: "boolean", default: false },
      "no-device": { type: "boolean", default: false },
      project: { type: "string" },
      profile: { type: "string" },
      name: { type: "string" },
      key: { type: "string" },
      token: { type: "string" },
      zone: { type: "string" },
      account: { type: "string" },
      "expires-on": { type: "string" },
      permission: { type: "string", multiple: true },
      note: { type: "string" },
      device: { type: "string" },
      port: { type: "string" },
      days: { type: "string" },
      gateway: { type: "string" },
      open: { type: "boolean", default: false },
      push: { type: "boolean", default: false },
      url: { type: "string" },
      decider: { type: "string" },
      only: { type: "string" },
      overwrite: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      "no-d1": { type: "boolean", default: false },
      "no-pi": { type: "boolean", default: false },
      store: { type: "string" },
      scope: { type: "string" },
      value: { type: "string" },
      path: { type: "string" },
      out: { type: "string" },
      layout: { type: "string" },
      ...(options.extra ?? {}),
    },
  });
  return parsed;
}

export function table(rows, { header = true } = {}) {
  if (!rows.length) return "";
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => visibleLength(String(r[i] ?? "")))));
  return rows
    .map((row, index) => {
      const line = row.map((cell, i) => pad(String(cell ?? ""), widths[i])).join("  ");
      return index === 0 && header ? color.bold(line) : line;
    })
    .join("\n");
}

function visibleLength(s) {
  return s.replace(/\x1b\[[0-9;]*m/g, "").length;
}

function pad(s, width) {
  return s + " ".repeat(Math.max(0, width - visibleLength(s)));
}

export function section(title) {
  return `\n${color.bold(title)}`;
}

export function ok(label, detail = "") {
  return `${color.green("✓")} ${label}${detail ? ` ${color.gray(detail)}` : ""}`;
}

export function bad(label, detail = "") {
  return `${color.red("✗")} ${label}${detail ? ` ${color.gray(detail)}` : ""}`;
}

export function warn(label, detail = "") {
  return `${color.yellow("!")} ${label}${detail ? ` ${color.gray(detail)}` : ""}`;
}

export function info(label, detail = "") {
  return `${color.blue("·")} ${label}${detail ? ` ${color.gray(detail)}` : ""}`;
}

export function shortDate(value) {
  if (!value) return "";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toISOString().replace("T", " ").slice(0, 16) + "Z";
}

export function mask(value) {
  if (!value) return "";
  const text = String(value);
  if (text.length <= 8) return "*".repeat(text.length);
  return `${text.slice(0, 4)}…${text.slice(-4)}`;
}
