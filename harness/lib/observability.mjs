// Read-only checks for the Pi observability stack.
import { runOn } from "./devices.mjs";

export const STACK_SCRIPT = `
echo "@@host"; uname -n
echo "@@arch"; uname -m
echo "@@uptime"; uptime | sed 's/^ *//'
echo "@@mount"; findmnt -no TARGET,SOURCE,FSTYPE /srv/nvme 2>/dev/null || echo "not-mounted"
echo "@@disk"; df -B1 /srv/nvme 2>/dev/null | tail -1
echo "@@mem"; free -b | awk '/^MemTotal/{t=$2}/^MemAvailable/{a=$7}END{print t, a}'
echo "@@temp"; (vcgencmd measure_temp 2>/dev/null || echo "temp=na")
echo "@@load"; cat /proc/loadavg 2>/dev/null
echo "@@cgroup"; (grep -qw memory /sys/fs/cgroup/cgroup.controllers 2>/dev/null && echo enabled || echo disabled)
echo "@@systemd"; systemctl is-active geo-observability-monitoring.service 2>/dev/null || echo inactive
echo "@@containers"; docker ps --format '{{.Names}}|{{.Status}}' 2>/dev/null || echo "docker=unavailable"
echo "@@health"
for entry in "collector|13133|/" "prometheus|19090|/-/ready" "tempo|3200|/ready" "loki|3100|/ready" "grafana|3000|/api/health"; do
  name=\${entry%%|*}; rest=\${entry#*|}; port=\${rest%%|*}; path=\${rest#*|}
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:\${port}\${path}" 2>/dev/null || echo 000)
  if [ "$code" != 200 ]; then sleep 1; code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 "http://127.0.0.1:\${port}\${path}" 2>/dev/null || echo 000); fi
  echo "\${name}|\${port}|\${code}"
done
echo "@@end"
`;

export function parseStackOutput(text) {
  const sections = {};
  let current = null;
  for (const line of String(text).split(/\r?\n/)) {
    const marker = line.match(/^@@(\w+)$/);
    if (marker) {
      current = marker[1];
      sections[current] = [];
      continue;
    }
    if (current) sections[current].push(line);
  }

  const one = (name) => (sections[name] ?? []).join("\n").trim();
  const lines = (name) => (sections[name] ?? []).filter(Boolean);

  const disk = (() => {
    const parts = one("disk").split(/\s+/);
    if (parts.length < 4) return null;
    const total = Number(parts[1]);
    const used = Number(parts[2]);
    const available = Number(parts[3]);
    return { total, used, available, percent: total ? Math.round((used / total) * 100) : null, raw: one("disk") };
  })();

  const memory = (() => {
    const [total, available] = one("mem").split(/\s+/).map(Number);
    if (!total) return null;
    return { total, available, used: total - available, percent: Math.round(((total - available) / total) * 100) };
  })();

  const temperature = (() => {
    const match = one("temp").match(/temp=([\d.]+)/);
    return match ? Number(match[1]) : null;
  })();

  const containers = lines("containers").map((line) => {
    const [name, ...status] = line.split("|");
    return { name, status: status.join("|") };
  });

  const health = lines("health").map((line) => {
    const [name, port, code] = line.split("|");
    const numeric = Number(code);
    return { name, port: Number(port), code: numeric, ok: numeric >= 200 && numeric < 400 };
  });

  return {
    host: one("host"),
    arch: one("arch"),
    uptime: one("uptime"),
    mount: one("mount"),
    disk,
    memory,
    temperature,
    load: one("load"),
    memoryCgroup: one("cgroup") || "unknown",
    systemd: one("systemd") || "unknown",
    containers,
    health,
    raw: text,
  };
}

export async function checkStack(device, { timeoutMs = 30000 } = {}) {
  const result = await runOn(device, STACK_SCRIPT, { timeoutMs });
  if (result.code !== 0) {
    return {
      ok: false,
      error: (result.stderr || result.stdout).trim() || `ssh exit ${result.code}`,
      code: result.code,
    };
  }
  const parsed = parseStackOutput(result.stdout);
  const servicesOk = parsed.health.length > 0 && parsed.health.every((h) => h.ok);
  return { ok: true, ...parsed, servicesOk };
}

export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return "?";
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index++;
  }
  return `${value.toFixed(value >= 10 ? 1 : 2)} ${units[index]}`;
}
