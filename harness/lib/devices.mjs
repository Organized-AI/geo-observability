// Network devices: SSH config discovery, TCP reachability and read-only checks.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createConnection } from "node:net";
import { run, which } from "./util.mjs";

export function parseSshConfig(text) {
  const hosts = [];
  let current = null;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const [keyword, ...rest] = line.split(/\s+/);
    const value = rest.join(" ");
    if (/^host$/i.test(keyword)) {
      const aliases = value.split(/\s+/).filter((a) => a && !a.includes("*") && !a.includes("?"));
      current = aliases.length ? { alias: aliases[0], aliases } : null;
      if (current) hosts.push(current);
      continue;
    }
    if (!current) continue;
    if (/^hostname$/i.test(keyword)) current.hostname = value;
    else if (/^user$/i.test(keyword)) current.user = value;
    else if (/^port$/i.test(keyword)) current.port = Number(value) || 22;
    else if (/^identityfile$/i.test(keyword)) current.identityFile = value;
  }
  return hosts;
}

export function loadSshHosts() {
  const path = join(homedir(), ".ssh", "config");
  if (!existsSync(path)) return [];
  return parseSshConfig(readFileSync(path, "utf8"));
}

export function resolveHost(device, sshHosts = []) {
  if (device.host) return device.host;
  if (device.hostname) return device.hostname;
  const match = sshHosts.find((h) => h.alias === device.ssh || h.aliases?.includes(device.ssh));
  return match?.hostname ?? device.ssh;
}

export function tcpCheck(host, port = 22, timeoutMs = 4000) {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const socket = createConnection({ host, port });
    let settled = false;
    const finish = (ok, detail) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolvePromise({ ok, host, port, ms: Date.now() - started, detail });
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true, "connected"));
    socket.once("timeout", () => finish(false, `timeout after ${timeoutMs}ms`));
    socket.once("error", (error) => finish(false, error.code ?? String(error.message)));
  });
}

export async function sshCheck(device, { timeoutMs = 8000 } = {}) {
  const ssh = await which("ssh");
  if (!ssh) return { ok: false, detail: "ssh not installed" };
  const alias = device.ssh ?? device.name;
  const result = await run(
    ssh,
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "-o",
      "StrictHostKeyChecking=accept-new",
      alias,
      'printf "OK %s" "$(uname -n)"',
    ],
    { timeoutMs },
  );
  if (result.code === 0) {
    return { ok: true, detail: result.stdout.trim() || "connected", code: 0 };
  }
  return {
    ok: false,
    detail: (result.stderr || result.stdout).trim().split("\n")[0] || `ssh exit ${result.code}`,
    code: result.code,
  };
}

export async function runOn(device, command, { timeoutMs = 15000 } = {}) {
  const ssh = await which("ssh");
  if (!ssh) throw new Error("ssh not installed");
  const alias = device.ssh ?? device.name;
  return run(
    ssh,
    [
      "-o",
      "BatchMode=yes",
      "-o",
      "ConnectTimeout=5",
      "-o",
      "StrictHostKeyChecking=accept-new",
      alias,
      command,
    ],
    { timeoutMs },
  );
}

export async function checkDevice(device, sshHosts = []) {
  const host = resolveHost(device, sshHosts);
  const tcp = await tcpCheck(host, Number(device.port ?? 22), 4000);
  if (!tcp.ok) {
    return { ...device, host, tcp, ssh: { ok: false, detail: tcp.detail }, ok: false };
  }
  const ssh = await sshCheck(device);
  return { ...device, host, tcp, ssh, ok: ssh.ok };
}

export async function checkDevices(devices, { sshHosts = [], concurrency = 4 } = {}) {
  const results = [];
  const queue = [...devices];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (queue.length) {
      const device = queue.shift();
      results.push(await checkDevice(device, sshHosts));
    }
  });
  await Promise.all(workers);
  return results;
}

export function mergeDeviceList(projectDevices = [], sshHosts = [], { all = false } = {}) {
  const devices = [...projectDevices];
  if (!all) return devices;
  const known = new Set(devices.map((d) => d.ssh ?? d.name));
  for (const host of sshHosts) {
    if (known.has(host.alias)) continue;
    devices.push({
      name: host.alias,
      role: "SSH config host (not project-specific)",
      ssh: host.alias,
      host: host.hostname,
      user: host.user,
      port: host.port,
      primary: false,
      checks: ["ssh"],
    });
  }
  return devices;
}
