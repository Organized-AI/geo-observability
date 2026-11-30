"use strict";

const $ = (id) => document.getElementById(id);
const STORAGE = "tokenDistrict.v1";

const state = {
  days: 7,
  gateway: "all",
  theme: "dark",
  sound: false,
  flow: true,
  focus: false,
  summary: null,
  sort: { key: "cost", dir: "desc" },
  lastUnlocked: new Set(),
  firstAchievementRender: true,
  kpiValues: new Map(),
};

let source = null;
let audio = null;

// ── formatting ──────────────────────────────────────────────────────────────

const fmt = {
  int(value) {
    return Number(value || 0).toLocaleString("en-US");
  },
  compact(value) {
    return new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 }).format(Number(value || 0));
  },
  usd(value) {
    const n = Number(value || 0);
    const small = n > 0 && n < 1;
    return n.toLocaleString("en-US", {
      style: "currency",
      currency: "USD",
      minimumFractionDigits: small ? 4 : 2,
      maximumFractionDigits: small ? 4 : 2,
    });
  },
  micros(value) {
    return fmt.usd(Number(value || 0) / 1_000_000);
  },
  bytes(value) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "—";
    const units = ["B", "KiB", "MiB", "GiB", "TiB"];
    let v = n;
    let i = 0;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i++;
    }
    return `${v.toFixed(v >= 10 ? 1 : 2)} ${units[i]}`;
  },
  pct(value) {
    const n = Number(value);
    return Number.isFinite(n) ? `${Math.round(n)}%` : "—";
  },
  temp(value) {
    const n = Number(value);
    return Number.isFinite(n) ? `${n.toFixed(1)} °C` : "—";
  },
  time(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime())
      ? "—"
      : date.toLocaleString("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  },
  duration(ms) {
    const n = Number(ms);
    if (!Number.isFinite(n)) return "—";
    return n >= 1000 ? `${(n / 1000).toFixed(2)} s` : `${Math.round(n)} ms`;
  },
  traceTime(ns) {
    const ms = Number(ns) / 1_000_000;
    return Number.isFinite(ms) ? fmt.time(new Date(ms).toISOString()) : "—";
  },
  date(iso) {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "—" : date.toLocaleDateString("en-US", { month: "short", day: "numeric" });
  },
};

function formatValue(format, value) {
  const n = Number(value);
  switch (format) {
    case "usd": return fmt.usd(n);
    case "micros": return fmt.micros(n);
    case "compact": return fmt.compact(n);
    case "bytes": return fmt.bytes(n);
    case "pct": return fmt.pct(n);
    case "temp": return fmt.temp(n);
    case "duration": return fmt.duration(n);
    default: return fmt.int(n);
  }
}

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);
}

function banner(message, tone = "") {
  return `<div class="banner ${tone}">${esc(message)}</div>`;
}

// ── preferences ─────────────────────────────────────────────────────────────

function loadPrefs() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE) || "{}");
  } catch {
    return {};
  }
}

function savePrefs() {
  try {
    localStorage.setItem(
      STORAGE,
      JSON.stringify({
        days: state.days,
        gateway: state.gateway,
        theme: state.theme,
        sound: state.sound,
        flow: state.flow,
        focus: state.focus,
        lastUnlocked: [...state.lastUnlocked],
      }),
    );
  } catch {
    // private mode / quota
  }
}

// ── achievements + progression ──────────────────────────────────────────────

const LEVELS = [0, 100, 250, 450, 700, 1000, 1400, 1900, 2500, 3200];
const TITLES = ["Token Scout", "Gateway Runner", "Trace Hunter", "Pi Ranger", "Cost Whisperer", "Signal Keeper", "District Captain", "Observability Legend"];

function streakOf(data) {
  const days = data?.aiGateway?.byDay ?? [];
  if (!days.length) return 0;
  let index = days.length - 1;
  // Grace: if today is empty, start from yesterday.
  if ((days[index]?.requests || 0) === 0) index--;
  let count = 0;
  for (; index >= 0; index--) {
    if ((days[index]?.requests || 0) > 0) count++;
    else break;
  }
  return count;
}

function costPerMillion(data) {
  const totals = data?.aiGateway?.totals;
  if (!totals?.totalTokens) return 0;
  return (totals.cost / totals.totalTokens) * 1_000_000;
}

function readinessOf(data) {
  const pi = data?.pi;
  const app = data?.appUsage;
  const ai = data?.aiGateway;
  const signals = [
    { id: "pi", label: "Pi online", ok: Boolean(pi?.reachable && pi.targets?.length && pi.targets.every((t) => t.up)) },
    { id: "gateway", label: "Gateway traffic", ok: (ai?.totals?.requests || 0) > 0 },
    { id: "app", label: "App runs", ok: (app?.totals?.runs || 0) > 0 },
    { id: "live", label: "Real run", ok: (app?.byEngine || []).some((r) => r.channel !== "stub" && r.runs > 0) },
    { id: "traces", label: "Traces in Tempo", ok: Boolean(pi?.reachable && pi.app?.totalSpans > 0) },
    { id: "logs", label: "Logs in Loki", ok: Boolean(pi?.reachable && pi.loki?.entries > 0) },
    { id: "queue", label: "Queues clear", ok: Boolean(pi?.reachable && pi.app?.queue?.length && pi.app.queue.every((q) => q.size === 0)) },
  ];
  return { signals, done: signals.filter((s) => s.ok).length, total: signals.length };
}

const ACHIEVEMENTS = [
  { id: "pi-guardian", icon: "🛡️", title: "Pi Guardian", desc: "All Prometheus targets are up.", points: 50, test: (d) => Boolean(d.pi?.reachable && d.pi.targets?.length && d.pi.targets.every((t) => t.up)), progress: (d) => `${d.pi?.targets?.filter((t) => t.up).length ?? 0}/${d.pi?.targets?.length ?? 0} targets`, hint: "Bring every Pi target up: node-exporter, collector, Tempo, Loki, Prometheus, Grafana." },
  { id: "gateway-flow", icon: "🌊", title: "Gateway Flow", desc: "AI Gateway has traffic in this range.", points: 40, test: (d) => (d.aiGateway?.totals?.requests || 0) > 0, progress: (d) => `${fmt.int(d.aiGateway?.totals?.requests)} requests`, hint: "Route at least one request through an AI Gateway." },
  { id: "million-tokens", icon: "🔋", title: "Million Tokens", desc: "One million tokens observed.", points: 60, test: (d) => (d.aiGateway?.totals?.totalTokens || 0) >= 1e6, progress: (d) => `${fmt.compact(d.aiGateway?.totals?.totalTokens)} tokens`, hint: "Observe 1,000,000 tokens through AI Gateway in the selected range." },
  { id: "cost-hunter", icon: "🎯", title: "Cost Hunter", desc: "Cost is tracked, not guessed.", points: 30, test: (d) => (d.aiGateway?.totals?.cost || 0) > 0, progress: (d) => fmt.usd(d.aiGateway?.totals?.cost), hint: "Get a non-zero AI Gateway cost." },
  { id: "first-trace", icon: "🛰️", title: "First Trace", desc: "The Worker exported a span to Tempo.", points: 80, test: (d) => Boolean(d.pi?.reachable && d.pi.app?.totalSpans > 0), progress: (d) => `${fmt.int(d.pi?.app?.totalSpans)} spans`, hint: "Set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS, then run a pass." },
  { id: "log-runner", icon: "🪵", title: "Log Runner", desc: "Loki received a log stream.", points: 50, test: (d) => Boolean(d.pi?.reachable && d.pi.loki?.entries > 0), progress: (d) => `${fmt.int(d.pi?.loki?.entries)} entries`, hint: "Send Worker logs to the Pi Collector." },
  { id: "zero-queue", icon: "🧊", title: "Zero Queue", desc: "Collector queues are empty.", points: 30, test: (d) => Boolean(d.pi?.reachable && d.pi.app?.queue?.length && d.pi.app.queue.every((q) => q.size === 0)), progress: (d) => `${d.pi?.app?.queue?.filter((q) => q.size === 0).length ?? 0}/${d.pi?.app?.queue?.length ?? 0} clear`, hint: "Drain the Tempo and Loki exporter queues." },
  { id: "streak-3", icon: "🔥", title: "Hot Streak", desc: "Three days of gateway traffic.", points: 40, test: (d) => streakOf(d) >= 3, progress: (d) => `${streakOf(d)} days`, hint: "Keep AI Gateway traffic flowing for three consecutive days." },
  { id: "streak-7", icon: "🌋", title: "Week of Fire", desc: "Seven days of gateway traffic.", points: 70, test: (d) => streakOf(d) >= 7, progress: (d) => `${streakOf(d)} days`, hint: "Seven consecutive days with AI Gateway traffic." },
  { id: "app-live", icon: "⚡", title: "App Live", desc: "A real, non-stub run completed.", points: 60, test: (d) => (d.appUsage?.byEngine || []).some((r) => r.channel !== "stub" && r.runs > 0), progress: (d) => `${(d.appUsage?.byEngine || []).filter((r) => r.channel !== "stub").reduce((n, r) => n + r.runs, 0)} live runs`, hint: "Add a provider key and run one real pass." },
  { id: "model-explorer", icon: "🧠", title: "Model Explorer", desc: "Three or more models in play.", points: 30, test: (d) => (d.aiGateway?.byModel || []).length >= 3, progress: (d) => `${(d.aiGateway?.byModel || []).length} models`, hint: "Use at least three models through AI Gateway." },
  { id: "gateway-collector", icon: "🧭", title: "Gateway Collector", desc: "Two or more gateways observed.", points: 30, test: (d) => (d.aiGateway?.byGateway || []).length >= 2, progress: (d) => `${(d.aiGateway?.byGateway || []).length} gateways`, hint: "Route traffic through at least two AI Gateways." },
  { id: "efficiency", icon: "🪙", title: "Efficiency", desc: "Cost per 1M tokens is under $0.20.", points: 40, test: (d) => (d.aiGateway?.totals?.totalTokens || 0) >= 1e6 && costPerMillion(d) < 0.2, progress: (d) => `${fmt.usd(costPerMillion(d))} / 1M`, hint: "Keep blended cost under $0.20 per million tokens." },
  { id: "cold-storage", icon: "💾", title: "Cold Storage", desc: "More than 1 TiB free on the Pi.", points: 20, test: (d) => (d.pi?.host?.diskAvailable || 0) > 1e12, progress: (d) => fmt.bytes(d.pi?.host?.diskAvailable), hint: "Keep at least 1 TiB free on the NVMe." },
  { id: "cool-head", icon: "❄️", title: "Cool Head", desc: "CPU temperature under 60°C.", points: 20, test: (d) => Number.isFinite(d.pi?.host?.cpuTemperature) && d.pi.host.cpuTemperature < 60, progress: (d) => fmt.temp(d.pi?.host?.cpuTemperature), hint: "Keep the Pi CPU under 60°C." },
  { id: "observability-ready", icon: "🏁", title: "Observability Ready", desc: "All seven readiness signals are green.", points: 100, test: (d) => readinessOf(d).done === readinessOf(d).total, progress: (d) => `${readinessOf(d).done}/${readinessOf(d).total} signals`, hint: "Complete every readiness signal." },
];

function progressOf(data) {
  const unlocked = ACHIEVEMENTS.filter((achievement) => achievement.test(data));
  const xp =
    unlocked.reduce((total, achievement) => total + achievement.points, 0) +
    Math.floor((data.aiGateway?.totals?.totalTokens || 0) / 1_000_000) * 5 +
    streakOf(data) * 10 +
    readinessOf(data).done * 4;
  let level = 1;
  for (let index = 0; index < LEVELS.length; index++) {
    if (xp >= LEVELS[index]) level = index + 1;
  }
  const current = LEVELS[level - 1] ?? 0;
  const next = LEVELS[level] ?? current + 500;
  return {
    xp,
    level,
    title: TITLES[Math.min(level - 1, TITLES.length - 1)],
    current,
    next,
    pct: next > current ? Math.min(100, ((xp - current) / (next - current)) * 100) : 100,
    unlocked,
  };
}

function questOf(data) {
  if (!data.pi?.reachable) {
    return { title: "Bring the Pi online", sub: "The observability host is unreachable.", cmd: "ssh pi5-tail 'docker compose ps'" };
  }
  if ((data.pi.app?.totalSpans || 0) === 0) {
    return { title: "Send the first trace to Tempo", sub: "Set the Worker OTLP endpoint and headers.", cmd: "npx wrangler secret put OTEL_EXPORTER_OTLP_TRACES_ENDPOINT" };
  }
  if ((data.appUsage?.byEngine || []).every((r) => r.channel === "stub")) {
    return { title: "Run one real pass", sub: "Add a provider key, then run a pass in the portal.", cmd: "node harness/cli.mjs secrets set app/OPENAI_API_KEY" };
  }
  if ((data.aiGateway?.totals?.requests || 0) === 0) {
    return { title: "Route one request through AI Gateway", sub: "The selected gateway has no traffic.", cmd: "node harness/cli.mjs cf whoami" };
  }
  if ((data.pi.loki?.entries || 0) === 0) {
    return { title: "Send one log stream to Loki", sub: "Worker logs are not reaching the Pi yet.", cmd: "npx wrangler secret put OTEL_EXPORTER_OTLP_HEADERS" };
  }
  const queue = (data.pi.app?.queue || []).reduce((total, row) => total + row.size, 0);
  if (queue > 0) {
    return { title: "Drain the collector queue", sub: `${queue} items waiting. Check Tempo and Loki.`, cmd: "ssh pi5-tail 'docker compose logs --tail=50 otel-collector'" };
  }
  return { title: "Keep the streak alive", sub: "All signals green. Inspect a model or a trace.", cmd: "node harness/cli.mjs dashboard --open" };
}

// ── transport ───────────────────────────────────────────────────────────────

function setStatus(kind, label) {
  const el = $("status");
  el.dataset.state = kind;
  el.querySelector(".label").textContent = label;
}

function syncUrl() {
  const params = new URLSearchParams();
  params.set("days", String(state.days));
  params.set("gateway", state.gateway);
  history.replaceState(null, "", `${location.pathname}?${params.toString()}`);
}

function reconnect() {
  syncUrl();
  savePrefs();
  state.kpiValues.clear();
  connect();
  load();
}

async function load() {
  setStatus("loading", "Loading");
  try {
    const response = await fetch(`/api/summary?days=${state.days}&gateway=${encodeURIComponent(state.gateway)}`);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    render(await response.json());
    setStatus("live", "Live");
    $("error").hidden = true;
  } catch (error) {
    setStatus("error", "Error");
    $("error").hidden = false;
    $("error").textContent = String(error.message || error);
  }
}

function connect() {
  if (source) source.close();
  source = new EventSource(`/api/stream?days=${state.days}&gateway=${encodeURIComponent(state.gateway)}`);
  source.onopen = () => setStatus("live", "Live");
  source.onmessage = (event) => {
    try {
      render(JSON.parse(event.data));
      setStatus("live", "Live");
      $("error").hidden = true;
    } catch {
      setStatus("error", "Bad data");
    }
  };
  source.onerror = () => setStatus("reconnecting", "Reconnecting");
}

// ── rendering ───────────────────────────────────────────────────────────────

function render(data) {
  state.summary = data;
  updateGatewayOptions(data);
  renderMission(data);
  renderKpis(data);
  renderCallout(data);
  renderPipeline(data);
  renderTokens(data.aiGateway);
  renderCost(data.aiGateway);
  renderModels(data.aiGateway);
  renderGateways(data.aiGateway);
  renderApp(data.appUsage);
  renderPi(data.pi);
  renderAchievements(data);
  renderLinks(data.links);
  $("generated").textContent = `Updated ${fmt.time(data.generatedAt)} · ${data.range.days} days · ${data.gateway}`;
}

function gatewayEntry(id) {
  return (state.summary?.registry ?? []).find((row) => row.id === id) ?? null;
}

function gatewayLabel(id) {
  if (id === "all") return "All gateways";
  const entry = gatewayEntry(id);
  if (!entry) return id;
  return `${entry.label} · ${id}${entry.tracked ? "" : " (ignored)"}`;
}

function updateGatewayOptions(data) {
  const select = $("gateway");
  const ids = new Set(["all", state.gateway]);
  for (const entry of data.registry ?? []) ids.add(entry.id);
  for (const row of data.aiGateway?.byGateway ?? []) ids.add(row.gateway);
  const ordered = [...ids]
    .filter(Boolean)
    .sort((a, b) => (a === "all" ? -1 : b === "all" ? 1 : gatewayLabel(a).localeCompare(gatewayLabel(b))));
  const signature = ordered.join("|");
  if (select.dataset.signature !== signature) {
    select.textContent = "";
    for (const id of ordered) select.add(new Option(gatewayLabel(id), id));
    select.dataset.signature = signature;
  }
  select.value = state.gateway;
}

function animateValues(root, prefix = "kpi") {
  for (const el of root.querySelectorAll(".value[data-value]")) {
    const target = Number(el.dataset.value);
    if (!Number.isFinite(target)) continue;
    const format = el.dataset.format || "int";
    const key = `${prefix}:${el.dataset.key || "value"}`;
    const from = state.kpiValues.get(key) ?? 0;
    if (from === target) {
      el.textContent = formatValue(format, target);
      continue;
    }
    const start = performance.now();
    const duration = 650;
    const tick = (now) => {
      const t = Math.min(1, (now - start) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      el.textContent = formatValue(format, from + (target - from) * eased);
      if (t < 1) requestAnimationFrame(tick);
      else el.textContent = formatValue(format, target);
    };
    requestAnimationFrame(tick);
    state.kpiValues.set(key, target);
  }
}

function kpi({ label, value, hint, inspect, format = "int", spark = "" }) {
  const numeric = typeof value === "number" && Number.isFinite(value);
  return `<button type="button" class="kpi" data-inspect="${esc(inspect)}">
    <p class="label">${esc(label)}</p>
    <p class="value" ${numeric ? `data-value="${value}" data-format="${format}" data-key="${esc(label)}"` : ""}>${esc(numeric ? formatValue(format, value) : value)}</p>
    <p class="hint">${esc(hint ?? "")}</p>
    ${spark ? `<div class="spark">${spark}</div>` : ""}
  </button>`;
}

function sparkline(rows, key) {
  const values = (rows || []).map((row) => Number(row[key] || 0));
  if (values.length < 2) return "";
  const max = Math.max(1, ...values);
  const width = 120;
  const height = 18;
  const step = width / (values.length - 1);
  const path = values.map((value, index) => `${index ? "L" : "M"}${(index * step).toFixed(1)},${(height - (value / max) * height).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true"><path d="${path}"/></svg>`;
}

function renderMission(data) {
  const progress = progressOf(data);
  const readiness = readinessOf(data);
  const streak = streakOf(data);
  const quest = questOf(data);
  const pct = Math.round((readiness.done / readiness.total) * 100);
  $("mission").innerHTML = `
    <button type="button" class="mission-card" data-inspect="achievements">
      <p class="eyebrow">OPERATOR LEVEL</p>
      <div class="level-row"><span class="level-badge">LV ${progress.level}</span><span class="level-title">${esc(progress.title)}</span></div>
      <div class="xp"><span style="width:${progress.pct.toFixed(1)}%"></span></div>
      <p class="muted">${fmt.int(progress.xp)} XP · ${fmt.int(progress.next)} to next rank</p>
    </button>
    <button type="button" class="mission-card" data-inspect="readiness">
      <p class="eyebrow">READINESS</p>
      <div class="readiness-row">
        <div class="ring" style="--pct:${pct}"><span>${pct}%</span></div>
        <div><p class="big">${readiness.done}/${readiness.total}</p><p class="muted">signals green</p></div>
      </div>
    </button>
    <button type="button" class="mission-card streak" data-inspect="streak">
      <p class="eyebrow">GATEWAY STREAK</p>
      <p class="big">🔥 ${streak} day${streak === 1 ? "" : "s"}</p>
      <p class="muted">Consecutive days with traffic</p>
    </button>
    <div class="mission-card quest">
      <p class="eyebrow">NEXT QUEST</p>
      <p class="quest-title">${esc(quest.title)}</p>
      <p class="muted">${esc(quest.sub)}</p>
      <button type="button" class="copy" data-copy="${esc(quest.cmd)}">Copy command</button>
    </div>`;
}

function renderKpis(data) {
  const ai = data.aiGateway;
  const app = data.appUsage;
  const totals = ai.ok ? ai.totals : null;
  const tokens = totals?.totalTokens ?? 0;
  const cost = totals?.cost ?? 0;
  const cpm = tokens ? (cost / tokens) * 1_000_000 : 0;
  const runs = app.ok ? app.totals.runs : 0;
  const rangeHint = data.range?.from && data.range?.to ? `${data.range.from.slice(5)} → ${data.range.to.slice(5)}` : `${data.range?.days ?? 7} days`;
  $("kpis").innerHTML = [
    kpi({ label: "AI Gateway requests", value: totals?.requests ?? 0, hint: rangeHint, inspect: "gateway", spark: sparkline(ai.byDay, "requests") }),
    kpi({ label: "Tokens in", value: totals?.tokensIn ?? 0, format: "compact", hint: fmt.int(totals?.tokensIn), inspect: "tokens" }),
    kpi({ label: "Tokens out", value: totals?.tokensOut ?? 0, format: "compact", hint: fmt.int(totals?.tokensOut), inspect: "tokens" }),
    kpi({ label: "Total tokens", value: tokens, format: "compact", hint: "AI Gateway view", inspect: "tokens" }),
    kpi({ label: "Gateway cost", value: cost, format: "usd", hint: "Billed estimate", inspect: "cost" }),
    kpi({ label: "Cost / 1M tokens", value: cpm, format: "usd", hint: "Blended efficiency", inspect: "efficiency" }),
    kpi({ label: "App runs", value: runs, hint: app.ok ? `D1 estimate ${fmt.micros(app.totals.cost_micros)}` : "unavailable", inspect: "app", spark: sparkline(app.byDay, "runs") }),
  ].join("");
  animateValues($("kpis"), "kpi");
}

function renderCallout(data) {
  const messages = [];
  if (!data.aiGateway.ok) messages.push(`AI Gateway analytics failed: ${data.aiGateway.error}`);
  else if (data.gateway !== "all" && data.aiGateway.totals.requests === 0) {
    messages.push(`No AI Gateway traffic for “${data.gateway}” in this range. Select “All gateways” or click another gateway row.`);
  }
  if (data.appUsage.ok && data.appUsage.totals.runs > 0) {
    const stub = (data.appUsage.byEngine || []).filter((row) => row.channel === "stub").reduce((n, row) => n + row.runs, 0);
    if (stub === data.appUsage.totals.runs) {
      messages.push(`All ${fmt.int(data.appUsage.totals.runs)} app runs are stub runs. They never call AI Gateway, so D1 cost is an estimate.`);
    }
  }
  if (data.pi.reachable && !data.pi.app.exporting) {
    messages.push("The Pi is healthy but no application spans are arriving. Check OTEL_EXPORTER_OTLP_TRACES_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS on the Worker, then that the hostname resolves.");
  }
  const box = $("callout");
  if (!messages.length) {
    box.hidden = true;
    box.innerHTML = "";
    return;
  }
  box.hidden = false;
  box.innerHTML = messages.map((message) => `<p>${esc(message)}</p>`).join("");
}

function renderPipeline(data) {
  const ai = data.aiGateway;
  const pi = data.pi;
  const app = data.appUsage;
  const requests = ai.ok ? ai.totals.requests : 0;
  const cost = ai.ok ? ai.totals.cost : 0;
  const tokens = ai.ok ? ai.totals.totalTokens : 0;
  const runs = app.ok ? app.totals.runs : 0;
  const queue = (pi.app?.queue || []).reduce((total, row) => total + row.size, 0);
  const traces = pi.tempo?.traces?.length ?? 0;
  const entries = pi.loki?.entries ?? 0;
  const targets = pi.targets || [];
  const up = targets.filter((target) => target.up).length;
  const datasources = pi.grafana?.datasources || [];

  const nodes = [
    { id: "gateway", step: "01", name: "AI Gateway", metric: fmt.compact(requests), sub: `${fmt.usd(cost)} · ${fmt.compact(tokens)} tok`, status: requests > 0 ? "ok" : "idle" },
    { id: "app", step: "02", name: "Worker runs", metric: fmt.int(runs), sub: `${fmt.micros(app.totals?.cost_micros)} est.`, status: runs > 0 ? "ok" : "idle" },
    { id: "collector", step: "03", name: "Collector", metric: queue ? `${queue} queued` : "0 queued", sub: pi.reachable ? "OTLP ingress" : "unreachable", status: !pi.reachable ? "bad" : queue ? "warn" : "ok" },
    { id: "tempo", step: "04", name: "Tempo", metric: `${traces} traces`, sub: "trace store", status: !pi.reachable ? "bad" : traces ? "ok" : "idle" },
    { id: "loki", step: "05", name: "Loki", metric: `${entries} logs`, sub: "log store", status: !pi.reachable ? "bad" : entries ? "ok" : "idle" },
    { id: "prometheus", step: "06", name: "Prometheus", metric: `${up}/${targets.length}`, sub: "targets up", status: !pi.reachable ? "bad" : up === targets.length && targets.length ? "ok" : "warn" },
    { id: "grafana", step: "07", name: "Grafana", metric: datasources.length ? `${datasources.length} ds` : "—", sub: pi.grafana?.healthy ? "healthy" : "down", status: !pi.reachable ? "bad" : pi.grafana?.healthy ? "ok" : "warn" },
  ];

  $("districtMeta").textContent = `${data.range.days} days · ${data.gateway}`;
  $("pipeline").innerHTML = nodes
    .map(
      (node, index) =>
        `${index ? `<span class="link" aria-hidden="true"><span class="packet"></span></span>` : ""}` +
        `<button type="button" class="node" data-inspect="${node.id}">
          <div class="node-head"><span class="node-step">${node.step}</span><span class="node-name">${esc(node.name)}</span><span class="led ${node.status}"></span></div>
          <p class="node-metric">${esc(node.metric)}</p>
          <p class="node-sub">${esc(node.sub)}</p>
        </button>`,
    )
    .join("");
}

function renderTokens(ai) {
  const box = $("tokensChart");
  if (!ai.ok) {
    box.innerHTML = banner(ai.error);
    return;
  }
  const rows = ai.byDay || [];
  if (!rows.length) {
    box.innerHTML = banner("No token data in this range.");
    return;
  }
  const W = 720;
  const H = 210;
  const m = { left: 52, right: 12, top: 12, bottom: 28 };
  const plotW = W - m.left - m.right;
  const plotH = H - m.top - m.bottom;
  const max = Math.max(1, ...rows.map((row) => row.tokensIn + row.tokensOut));
  const step = plotW / rows.length;
  const barW = Math.max(2, Math.min(28, step * 0.62));
  const y = (value) => m.top + plotH - (value / max) * plotH;
  const labelEvery = Math.ceil(rows.length / 7);

  let svg = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Input and output tokens per day">`;
  for (const fraction of [0, 0.5, 1]) {
    const value = max * fraction;
    const lineY = y(value);
    svg += `<line class="gridline" x1="${m.left}" x2="${W - m.right}" y1="${lineY}" y2="${lineY}"></line>`;
    svg += `<text x="${m.left - 8}" y="${lineY + 3}" text-anchor="end">${esc(fmt.compact(value))}</text>`;
  }
  rows.forEach((row, index) => {
    const x = m.left + index * step + (step - barW) / 2;
    const inH = (row.tokensIn / max) * plotH;
    const outH = (row.tokensOut / max) * plotH;
    const yIn = m.top + plotH - inH;
    const yOut = yIn - outH;
    const title = `${row.date}: ${fmt.int(row.tokensIn)} in, ${fmt.int(row.tokensOut)} out, ${fmt.usd(row.cost)}`;
    svg += `<g><title>${esc(title)}</title>`;
    if (inH > 0) svg += `<rect class="bar-in" x="${x}" y="${yIn}" width="${barW}" height="${inH}" rx="2"></rect>`;
    if (outH > 0) svg += `<rect class="bar-out" x="${x}" y="${yOut}" width="${barW}" height="${outH}" rx="2"></rect>`;
    svg += `<rect class="bar-hit" data-day="${esc(row.date)}" x="${m.left + index * step}" y="${m.top}" width="${step}" height="${plotH}" role="button" tabindex="0" aria-label="${esc(title)}"></rect>`;
    svg += `</g>`;
    if (index % labelEvery === 0) {
      svg += `<text x="${x + barW / 2}" y="${H - 8}" text-anchor="middle">${esc(row.date.slice(5))}</text>`;
    }
  });
  svg += `</svg>`;
  box.innerHTML = svg;

  for (const hit of box.querySelectorAll(".bar-hit")) {
    const day = hit.dataset.day;
    hit.addEventListener("mouseenter", (event) => showTip(event, tipForDay(day)));
    hit.addEventListener("mousemove", moveTip);
    hit.addEventListener("mouseleave", hideTip);
    hit.addEventListener("click", () => inspect(`day:${day}`));
    hit.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        inspect(`day:${day}`);
      }
    });
  }
}

function tipForDay(day) {
  const row = state.summary?.aiGateway?.byDay?.find((item) => item.date === day);
  if (!row) return esc(day);
  return `<strong>${esc(day)}</strong><br>${fmt.int(row.requests)} req · ${fmt.compact(row.tokensIn)} in · ${fmt.compact(row.tokensOut)} out<br>${fmt.usd(row.cost)}`;
}

function renderCost(ai) {
  const box = $("costChart");
  if (!ai.ok) {
    box.innerHTML = banner(ai.error);
    $("costTotal").textContent = "";
    return;
  }
  const rows = (ai.byModel || []).slice(0, 8);
  if (!rows.length) {
    box.innerHTML = banner("No model cost in this range.");
    $("costTotal").textContent = "";
    return;
  }
  const max = Math.max(1, ...rows.map((row) => row.cost));
  box.innerHTML = rows
    .map((row) => {
      const name = `${row.provider || "?"} / ${row.model || "?"}`;
      const key = `${row.gateway}|${row.provider}|${row.model}`;
      return `<button type="button" class="hbar" data-model="${esc(key)}">
        <span class="name" title="${esc(name)}">${esc(name)}</span>
        <span class="track"><span class="fill" style="width:${((row.cost / max) * 100).toFixed(1)}%"></span></span>
        <span class="num">${esc(fmt.usd(row.cost))}</span>
      </button>`;
    })
    .join("");
  $("costTotal").textContent = fmt.usd(ai.totals.cost);
}

function renderModels(ai) {
  const box = $("modelsTable");
  if (!ai.ok) {
    box.innerHTML = banner(ai.error);
    return;
  }
  const rows = ai.byModel || [];
  if (!rows.length) {
    box.innerHTML = banner("No model rows in this range.");
    return;
  }
  const filter = ($("modelSearch")?.value || "").toLowerCase();
  const filtered = filter
    ? rows.filter((row) => `${row.gateway} ${row.provider} ${row.model}`.toLowerCase().includes(filter))
    : rows;
  const { key, dir } = state.sort;
  const sorted = [...filtered].sort((a, b) => {
    const left = a[key];
    const right = b[key];
    const result = typeof left === "string" ? String(left).localeCompare(String(right)) : Number(left) - Number(right);
    return dir === "asc" ? result : -result;
  });
  const top = [...rows].sort((a, b) => b.cost - a.cost).slice(0, 3).map((row) => `${row.gateway}|${row.provider}|${row.model}`);
  const medal = ["🥇", "🥈", "🥉"];
  const arrow = (column) => (state.sort.key === column ? (state.sort.dir === "asc" ? " ▲" : " ▼") : "");
  const body = sorted
    .map((row) => {
      const rowKey = `${row.gateway}|${row.provider}|${row.model}`;
      const place = top.indexOf(rowKey);
      return `<tr data-model="${esc(rowKey)}">
        <td>${esc(row.gateway)}</td>
        <td>${esc(row.provider)}</td>
        <td>${place >= 0 ? `<span class="medal">${medal[place]}</span>` : ""}${esc(row.model)}</td>
        <td class="num">${esc(fmt.int(row.requests))}</td>
        <td class="num">${esc(fmt.compact(row.tokensIn))}</td>
        <td class="num">${esc(fmt.compact(row.tokensOut))}</td>
        <td class="num">${esc(fmt.usd(row.cost))}</td>
      </tr>`;
    })
    .join("");
  box.innerHTML = `<table><thead><tr>
    <th data-sort="gateway">Gateway${arrow("gateway")}</th>
    <th data-sort="provider">Provider${arrow("provider")}</th>
    <th data-sort="model">Model${arrow("model")}</th>
    <th class="num" data-sort="requests">Requests${arrow("requests")}</th>
    <th class="num" data-sort="tokensIn">In${arrow("tokensIn")}</th>
    <th class="num" data-sort="tokensOut">Out${arrow("tokensOut")}</th>
    <th class="num" data-sort="cost">Cost${arrow("cost")}</th>
  </tr></thead><tbody>${body}</tbody></table>`;

  for (const th of box.querySelectorAll("th[data-sort]")) {
    th.addEventListener("click", () => {
      const column = th.dataset.sort;
      if (state.sort.key === column) state.sort.dir = state.sort.dir === "asc" ? "desc" : "asc";
      else {
        state.sort.key = column;
        state.sort.dir = ["gateway", "provider", "model"].includes(column) ? "asc" : "desc";
      }
      renderModels(ai);
    });
  }
}

function renderGateways(ai) {
  const box = $("gatewaysTable");
  if (!ai.ok) {
    box.innerHTML = banner(ai.error);
    return;
  }
  const rows = ai.byGateway || [];
  if (!rows.length) {
    box.innerHTML = banner("No gateway rows in this range.");
    $("gatewayMeta").textContent = "";
    return;
  }
  const body = rows
    .map((row) => {
      const active = state.gateway === row.gateway ? " highlight" : "";
      const entry = gatewayEntry(row.gateway);
      const name = entry
        ? `<span class="gw-label">${esc(entry.label)}</span><span class="muted"> · ${esc(row.gateway)}</span>`
        : esc(row.gateway);
      const ignored = entry && !entry.tracked ? ' <span class="chip warn"><span class="dot"></span>ignored</span>' : "";
      return `<tr class="${active.trim()}" data-gateway-row="${esc(row.gateway)}">
        <td>${name}${ignored}</td>
        <td class="num">${esc(fmt.int(row.requests))}</td>
        <td class="num">${esc(fmt.compact(row.tokens))}</td>
        <td class="num">${esc(fmt.usd(row.cost))}</td>
      </tr>`;
    })
    .join("");
  box.innerHTML = `<table><thead><tr><th>Gateway</th><th class="num">Req</th><th class="num">Tokens</th><th class="num">Cost</th></tr></thead><tbody>${body}</tbody></table>`;
  const tracked = rows.filter((row) => gatewayEntry(row.gateway)?.tracked !== false).length;
  $("gatewayMeta").textContent = `${rows.length} active · ${tracked} tracked`;
}

function renderApp(app) {
  const box = $("appUsage");
  if (!app.ok) {
    box.innerHTML = banner(app.error);
    $("appMeta").textContent = "";
    return;
  }
  const totals = app.totals;
  const rows = app.byEngine || [];
  const stub = rows.filter((row) => row.channel === "stub").reduce((total, row) => total + row.runs, 0);
  $("appMeta").textContent = `${fmt.int(totals.runs)} runs · ${fmt.int(stub)} stub`;
  const body = rows
    .map((row) => {
      const tone = row.channel === "stub" ? "warn" : "ok";
      return `<tr>
        <td>${esc(row.engine)}</td>
        <td>${esc(row.model)}</td>
        <td><span class="chip ${tone}"><span class="dot"></span>${esc(row.channel)}</span></td>
        <td class="num">${esc(fmt.int(row.runs))}</td>
        <td class="num">${esc(fmt.compact(row.tokens_in))}</td>
        <td class="num">${esc(fmt.compact(row.tokens_out))}</td>
        <td class="num">${esc(fmt.micros(row.cost_micros))}</td>
      </tr>`;
    })
    .join("");
  box.innerHTML = [
    `<div class="kpis compact">`,
    kpi({ label: "Runs", value: totals.runs, hint: app.local ? "Local D1" : "Remote D1", inspect: "app" }),
    kpi({ label: "Tokens in", value: totals.tokens_in, format: "compact", inspect: "app" }),
    kpi({ label: "Tokens out", value: totals.tokens_out, format: "compact", inspect: "app" }),
    kpi({ label: "Estimated cost", value: totals.cost_micros, format: "micros", hint: "App pricing table", inspect: "app" }),
    `</div>`,
    rows.length
      ? `<div class="table-wrap"><table><thead><tr><th>Engine</th><th>Model</th><th>Channel</th><th class="num">Runs</th><th class="num">In</th><th class="num">Out</th><th class="num">Cost</th></tr></thead><tbody>${body}</tbody></table></div>`
      : banner("No completed runs in this range."),
  ].join("");
  animateValues(box, "app");
}

function renderPi(pi) {
  const statusBox = $("piStatus");
  const vitalsBox = $("piVitals");
  const hostBox = $("piHost");
  const spansBox = $("piSpans");
  const collectorBox = $("piCollector");
  const tempoBox = $("piTempo");
  const lokiBox = $("piLoki");
  const grafanaBox = $("piGrafana");

  if (!pi.reachable) {
    $("piMeta").textContent = "unreachable";
    statusBox.innerHTML = banner(pi.error || "Pi unreachable", "warn");
    vitalsBox.innerHTML = "";
    hostBox.innerHTML = "";
    spansBox.innerHTML = banner("No Pi telemetry.");
    collectorBox.innerHTML = "";
    tempoBox.innerHTML = "";
    lokiBox.innerHTML = "";
    grafanaBox.innerHTML = "";
    return;
  }

  const host = pi.host;
  $("piMeta").textContent = `${pi.targets.length} targets · ${fmt.int(host.series)} series`;
  statusBox.innerHTML = pi.targets
    .map((target) => `<button type="button" class="chip ${target.up ? "ok" : "bad"}" data-inspect="prometheus"><span class="dot"></span>${esc(target.job)}</button>`)
    .join("");

  const memoryPct = host.memoryTotal ? ((host.memoryTotal - host.memoryAvailable) / host.memoryTotal) * 100 : 0;
  const diskPct = host.diskTotal ? ((host.diskTotal - host.diskAvailable) / host.diskTotal) * 100 : 0;
  const tempPct = Number.isFinite(host.cpuTemperature) ? Math.min(100, host.cpuTemperature) : 0;
  vitalsBox.innerHTML = [
    vital("CPU", host.cpuPercent, fmt.pct(host.cpuPercent), host.cpuPercent > 80),
    vital("Memory", memoryPct, fmt.pct(memoryPct), memoryPct > 85),
    vital("NVMe", diskPct, fmt.pct(diskPct), diskPct > 85),
    vital("CPU temp", tempPct, fmt.temp(host.cpuTemperature), host.cpuTemperature > 70),
  ].join("");

  hostBox.innerHTML = [
    kpi({ label: "CPU", value: host.cpuPercent, format: "pct", hint: "5 min average", inspect: "pi" }),
    kpi({ label: "Memory", value: host.memoryAvailable, format: "bytes", hint: `${fmt.pct(memoryPct)} used`, inspect: "pi" }),
    kpi({ label: "NVMe free", value: host.diskAvailable, format: "bytes", hint: `${fmt.pct(diskPct)} used`, inspect: "pi" }),
    kpi({ label: "CPU temp", value: host.cpuTemperature, format: "temp", hint: "thermal zone", inspect: "pi" }),
    kpi({ label: "NVMe temp", value: host.nvmeTemperature, format: "temp", hint: "composite", inspect: "pi" }),
    kpi({ label: "Series", value: host.series, hint: "Prometheus head", inspect: "prometheus" }),
  ].join("");
  animateValues(hostBox, "pi");

  if (!pi.app.exporting) {
    spansBox.innerHTML = banner(
      "No application spans exported yet. The Pi is healthy, but the Worker has no OTLP endpoint configured, or the endpoint does not resolve. Set OTEL_EXPORTER_OTLP_TRACES_ENDPOINT and OTEL_EXPORTER_OTLP_HEADERS, confirm the hostname resolves, then run a pass.",
      "warn",
    );
  } else {
    const rows = pi.app.spans.map((row) => `<tr><td>${esc(row.outcome)}</td><td class="num">${esc(fmt.int(row.count))}</td></tr>`).join("");
    const engines = (pi.app.engines || []).map((row) => `<tr><td>${esc(row.engine)}</td><td>${esc(row.outcome)}</td><td class="num">${esc(fmt.int(row.count))}</td></tr>`).join("");
    spansBox.innerHTML =
      `<table><thead><tr><th>Outcome</th><th class="num">Spans</th></tr></thead><tbody>${rows}</tbody></table>` +
      (engines ? `<div class="table-wrap" style="margin-top:10px"><table><thead><tr><th>Engine</th><th>Outcome</th><th class="num">Spans</th></tr></thead><tbody>${engines}</tbody></table></div>` : "") +
      `<p class="muted small">p95 ${pi.app.p95Seconds === null ? "—" : `${(pi.app.p95Seconds * 1000).toFixed(0)} ms`} · received ${fmt.int(pi.app.received)} · sent ${fmt.int(pi.app.sent)}</p>`;
  }

  const queueRows = (pi.app.queue || []).map((row) => `<tr><td>${esc(row.exporter)}</td><td>${esc(row.dataType)}</td><td class="num">${esc(fmt.int(row.size))}</td></tr>`).join("");
  collectorBox.innerHTML = queueRows
    ? `<table><thead><tr><th>Exporter</th><th>Data</th><th class="num">Queue</th></tr></thead><tbody>${queueRows}</tbody></table>`
    : banner("No collector queue metrics.");

  const traces = pi.tempo.traces || [];
  tempoBox.innerHTML = traces.length
    ? `<div class="table-wrap"><table><thead><tr><th>Started</th><th>Service</th><th>Trace</th><th class="num">Duration</th></tr></thead><tbody>${traces
        .map((trace) => `<tr><td>${esc(fmt.traceTime(trace.startTimeUnixNano))}</td><td>${esc(trace.service)}</td><td>${esc(trace.name)}</td><td class="num">${esc(fmt.duration(trace.durationMs))}</td></tr>`)
        .join("")}</tbody></table></div>`
    : banner("No Tempo traces for geo-observability yet.");

  const loki = pi.loki;
  lokiBox.innerHTML =
    loki.entries > 0
      ? `<p class="muted small">${fmt.int(loki.streams)} streams · ${fmt.int(loki.entries)} entries in the last hour</p>` +
        loki.latest.map((stream) => `<div class="banner"><strong>${esc(Object.entries(stream.labels || {}).map(([key, value]) => `${key}=${value}`).join(" "))}</strong><br>${esc(stream.last)}</div>`).join("")
      : banner("No Loki log streams for geo-observability yet.");

  const datasources = pi.grafana.datasources || [];
  grafanaBox.innerHTML = [
    `<span class="chip ${pi.grafana.healthy ? "ok" : "bad"}"><span class="dot"></span>Grafana ${esc(pi.grafana.version || "health")}</span>`,
    ...datasources.map((source) => `<span class="chip"><span class="dot"></span>${esc(source.name)} · ${esc(source.type)}</span>`),
  ].join("");
}

function vital(label, pct, value, warn) {
  const width = Math.max(0, Math.min(100, Number(pct) || 0));
  return `<div class="vital ${warn ? "warn" : ""}"><span>${esc(label)}</span><span class="bar"><span style="width:${width.toFixed(1)}%"></span></span><span class="val">${esc(value)}</span></div>`;
}

function renderAchievements(data) {
  const progress = progressOf(data);
  const unlocked = new Set(progress.unlocked.map((achievement) => achievement.id));
  $("achCount").textContent = `${unlocked.size} / ${ACHIEVEMENTS.length} unlocked · ${fmt.int(progress.xp)} XP`;
  $("achievements").innerHTML = ACHIEVEMENTS.map((achievement) => {
    const on = unlocked.has(achievement.id);
    return `<button type="button" class="achievement ${on ? "unlocked" : "locked"}" data-achievement="${achievement.id}">
      <div class="icon">${on ? achievement.icon : "🔒"}</div>
      <p class="title">${esc(achievement.title)}</p>
      <p class="desc">${esc(achievement.desc)}</p>
      <p class="points">${on ? `+${achievement.points} XP` : esc(achievement.progress(data))}</p>
    </button>`;
  }).join("");
  syncAchievements(unlocked);
}

function syncAchievements(unlocked) {
  if (state.firstAchievementRender) {
    state.lastUnlocked = new Set(unlocked);
    state.firstAchievementRender = false;
    savePrefs();
    return;
  }
  const fresh = [...unlocked].filter((id) => !state.lastUnlocked.has(id));
  if (fresh.length) {
    for (const id of fresh) {
      const achievement = ACHIEVEMENTS.find((item) => item.id === id);
      if (!achievement) continue;
      toast(achievement.icon, `Achievement unlocked: ${achievement.title}`, `+${achievement.points} XP`);
    }
    burst(110);
    if (state.sound) chime();
  }
  state.lastUnlocked = new Set(unlocked);
  savePrefs();
}

function renderLinks(links) {
  if (!links) return;
  $("links").innerHTML = [
    ["Grafana", links.grafana],
    ["Prometheus", links.prometheus],
    ["Tempo", links.tempo],
    ["Loki", links.loki],
  ]
    .map(([label, href]) => `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(label)}</a>`)
    .join("");
  $("tunnel").textContent = links.tunnel;
}

// ── drawer ──────────────────────────────────────────────────────────────────

function inspect(target) {
  const data = state.summary;
  if (!data) return;
  const [kind, ...rest] = target.split(":");
  if (kind === "gateway") return drawerGateways(data);
  if (kind === "tokens") return drawerTokens(data);
  if (kind === "cost") return drawerCost(data);
  if (kind === "app") return drawerApp(data);
  if (kind === "efficiency") return drawerEfficiency(data);
  if (kind === "streak") return drawerStreak(data);
  if (kind === "readiness") return drawerReadiness(data);
  if (kind === "achievements") return drawerAchievements(data);
  if (kind === "pi") return drawerPi(data);
  if (kind === "collector") return drawerCollector(data);
  if (kind === "tempo") return drawerTempo(data);
  if (kind === "loki") return drawerLoki(data);
  if (kind === "prometheus") return drawerPrometheus(data);
  if (kind === "grafana") return drawerGrafana(data);
  if (kind === "day") return drawerDay(data, rest[0]);
  if (kind === "model") return drawerModel(data, rest.join(":"));
  if (kind === "achievement") return drawerAchievement(data, rest[0]);
}

function openDrawer(title, html) {
  $("drawerTitle").textContent = title;
  $("drawerBody").innerHTML = html;
  $("drawer").hidden = false;
  $("backdrop").hidden = false;
  requestAnimationFrame(() => {
    $("drawer").classList.add("open");
    $("backdrop").classList.add("open");
  });
  document.body.classList.add("drawer-open");
}

function closeDrawer() {
  $("drawer").classList.remove("open");
  $("backdrop").classList.remove("open");
  document.body.classList.remove("drawer-open");
  setTimeout(() => {
    if (!$("drawer").classList.contains("open")) {
      $("drawer").hidden = true;
      $("backdrop").hidden = true;
    }
  }, 220);
}

function table(headers, rows) {
  if (!rows.length) return banner("No rows for this view.");
  const head = headers.map((header) => (typeof header === "string" ? { label: header } : header));
  const fit = head.length <= 4 ? "table-fit" : "";
  return `<div class="table-wrap ${fit}"><table><thead><tr>${head
    .map((header) => `<th class="${header.num ? "num" : ""}">${esc(header.label)}</th>`)
    .join("")}</tr></thead><tbody>${rows
    .map((row) => `<tr>${row.map((cell, index) => `<td class="${head[index]?.num ? "num" : ""}">${cell}</td>`).join("")}</tr>`)
    .join("")}</tbody></table></div>`;
}

function drawerGateways(data) {
  const ai = data.aiGateway;
  openDrawer(
    "Gateway leaderboard",
    table(
      ["Gateway", { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Cost", num: true }],
      (ai.byGateway || []).map((row) => [esc(row.gateway), esc(fmt.int(row.requests)), esc(fmt.compact(row.tokens)), esc(fmt.usd(row.cost))]),
    ),
  );
}

function drawerTokens(data) {
  const ai = data.aiGateway;
  openDrawer(
    "Tokens by day",
    table(
      ["Date", { label: "Requests", num: true }, { label: "In", num: true }, { label: "Out", num: true }, { label: "Cost", num: true }],
      (ai.byDay || []).map((row) => [esc(row.date), esc(fmt.int(row.requests)), esc(fmt.compact(row.tokensIn)), esc(fmt.compact(row.tokensOut)), esc(fmt.usd(row.cost))]),
    ),
  );
}

function drawerCost(data) {
  const ai = data.aiGateway;
  openDrawer(
    "Cost by model",
    table(
      ["Gateway", "Provider", "Model", { label: "Cost", num: true }],
      (ai.byModel || []).slice(0, 40).map((row) => [esc(row.gateway), esc(row.provider), esc(row.model), esc(fmt.usd(row.cost))]),
    ),
  );
}

function drawerApp(data) {
  const app = data.appUsage;
  openDrawer(
    "App usage · D1",
    app.ok
      ? table(
          ["Engine", "Model", "Channel", { label: "Runs", num: true }, { label: "In", num: true }, { label: "Out", num: true }, { label: "Cost", num: true }],
          (app.byEngine || []).map((row) => [esc(row.engine), esc(row.model), esc(row.channel), esc(fmt.int(row.runs)), esc(fmt.compact(row.tokens_in)), esc(fmt.compact(row.tokens_out)), esc(fmt.micros(row.cost_micros))]),
        )
      : banner(app.error),
  );
}

function drawerEfficiency(data) {
  const ai = data.aiGateway;
  const tokens = ai.totals?.totalTokens || 0;
  const cost = ai.totals?.cost || 0;
  const cpm = tokens ? (cost / tokens) * 1_000_000 : 0;
  openDrawer(
    "Cost efficiency",
    `<div class="kpis">${kpi({ label: "Cost / 1M", value: cpm, format: "usd", inspect: "efficiency" })}${kpi({ label: "Tokens", value: tokens, format: "compact", inspect: "tokens" })}${kpi({ label: "Cost", value: cost, format: "usd", inspect: "cost" })}</div>
     <p>Blended cost per million tokens = total AI Gateway cost ÷ total tokens × 1,000,000. Cache reads, provider mix and model choice move this number. Under $0.20 earns the Efficiency badge.</p>
     <p class="muted small">The app's D1 estimate is separate; it uses the local pricing table and may include stub runs.</p>`,
  );
}

function drawerStreak(data) {
  const days = data.aiGateway?.byDay || [];
  const rows = days.filter((row) => row.requests > 0).map((row) => [esc(row.date), esc(fmt.int(row.requests)), esc(fmt.compact(row.tokensIn + row.tokensOut)), esc(fmt.usd(row.cost))]);
  openDrawer(
    "Gateway streak",
    `<p>Current streak: <strong>${streakOf(data)} day(s)</strong>. A day counts when AI Gateway has at least one request. Today can be empty without breaking the streak; yesterday must have traffic.</p>` +
      table(["Date", { label: "Requests", num: true }, { label: "Tokens", num: true }, { label: "Cost", num: true }], rows),
  );
}

function drawerReadiness(data) {
  const readiness = readinessOf(data);
  openDrawer(
    "Observability readiness",
    `<p>${readiness.done} of ${readiness.total} signals are green.</p>` +
      `<div class="chips">${readiness.signals
        .map((signal) => `<span class="chip ${signal.ok ? "ok" : "bad"}"><span class="dot"></span>${esc(signal.label)}</span>`)
        .join("")}</div>`,
  );
}

function drawerAchievements(data) {
  const progress = progressOf(data);
  openDrawer(
    "Operator progression",
    `<div class="kpis">${kpi({ label: "Level", value: progress.level, inspect: "achievements" })}${kpi({ label: "XP", value: progress.xp, inspect: "achievements" })}${kpi({ label: "Next rank", value: progress.next, inspect: "achievements" })}</div>
     <p>Level ${progress.level} · ${esc(progress.title)}. XP comes from unlocked achievements, observed tokens, streak days and readiness signals.</p>` +
      table(["Achievement", { label: "XP", num: true }, "Status"], ACHIEVEMENTS.map((achievement) => [esc(achievement.title), esc(String(achievement.points)), achievement.test(data) ? "✅ unlocked" : `🔒 ${esc(achievement.progress(data))}`])),
  );
}

function drawerPi(data) {
  const pi = data.pi;
  if (!pi.reachable) return openDrawer("Pi 5", banner(pi.error || "unreachable", "warn"));
  openDrawer(
    "Pi 5 vitals",
    `<div class="kpis">${kpi({ label: "CPU", value: pi.host.cpuPercent, format: "pct", inspect: "pi" })}${kpi({ label: "Memory free", value: pi.host.memoryAvailable, format: "bytes", inspect: "pi" })}${kpi({ label: "NVMe free", value: pi.host.diskAvailable, format: "bytes", inspect: "pi" })}${kpi({ label: "CPU temp", value: pi.host.cpuTemperature, format: "temp", inspect: "pi" })}</div>` +
      table(["Target", "State"], pi.targets.map((target) => [esc(target.job), target.up ? "✅ up" : "❌ down"])) +
      table(["Exporter", "Data", { label: "Queue", num: true }], (pi.app.queue || []).map((row) => [esc(row.exporter), esc(row.dataType), esc(fmt.int(row.size))])),
  );
}

function drawerCollector(data) {
  const pi = data.pi;
  if (!pi.reachable) return openDrawer("Collector", banner("Pi unreachable", "warn"));
  openDrawer(
    "Collector queues",
    table(["Exporter", "Data", { label: "Queue", num: true }], (pi.app.queue || []).map((row) => [esc(row.exporter), esc(row.dataType), esc(fmt.int(row.size))])) +
      `<p class="muted small">Received ${fmt.int(pi.app.received)} spans · sent ${fmt.int(pi.app.sent)} · p95 ${pi.app.p95Seconds === null ? "—" : `${(pi.app.p95Seconds * 1000).toFixed(0)} ms`}.</p>`,
  );
}

function drawerTempo(data) {
  const traces = data.pi?.tempo?.traces || [];
  openDrawer(
    "Tempo traces",
    traces.length
      ? table(["Started", "Service", "Trace", { label: "Duration", num: true }], traces.map((trace) => [esc(fmt.traceTime(trace.startTimeUnixNano)), esc(trace.service), esc(trace.name), esc(fmt.duration(trace.durationMs))]))
      : banner("No Tempo traces for geo-observability yet."),
  );
}

function drawerLoki(data) {
  const loki = data.pi?.loki;
  openDrawer(
    "Loki logs",
    loki?.entries
      ? table(["Stream", { label: "Entries", num: true }, "Last line"], (loki.latest || []).map((stream) => [esc(Object.entries(stream.labels || {}).map(([key, value]) => `${key}=${value}`).join(" ")), esc(fmt.int(stream.count)), esc(stream.last)]))
      : banner("No Loki log streams for geo-observability yet."),
  );
}

function drawerPrometheus(data) {
  const targets = data.pi?.targets || [];
  openDrawer("Prometheus targets", table(["Job", "Instance", "State"], targets.map((target) => [esc(target.job), esc(target.instance || "—"), target.up ? "✅ up" : "❌ down"])));
}

function drawerGrafana(data) {
  const grafana = data.pi?.grafana;
  openDrawer(
    "Grafana",
    `<p>Version ${esc(grafana?.version || "—")} · ${grafana?.healthy ? "healthy" : "unhealthy"}.</p>` +
      table(["Datasource", "Type", "Default"], (grafana?.datasources || []).map((source) => [esc(source.name), esc(source.type), source.isDefault ? "yes" : "no"])),
  );
}

function drawerDay(data, day) {
  const ai = data.aiGateway?.byDay?.find((row) => row.date === day);
  const app = data.appUsage?.byDay?.find((row) => row.date === day);
  openDrawer(
    `Day detail · ${day}`,
    `<div class="kpis">
      ${kpi({ label: "Requests", value: ai?.requests ?? 0, inspect: "gateway" })}
      ${kpi({ label: "Tokens in", value: ai?.tokensIn ?? 0, format: "compact", inspect: "tokens" })}
      ${kpi({ label: "Tokens out", value: ai?.tokensOut ?? 0, format: "compact", inspect: "tokens" })}
      ${kpi({ label: "Cost", value: ai?.cost ?? 0, format: "usd", inspect: "cost" })}
    </div>` +
      `<p>App runs that day: <strong>${fmt.int(app?.runs ?? 0)}</strong> · estimated ${fmt.micros(app?.cost_micros ?? 0)}.</p>`,
  );
}

function drawerModel(data, key) {
  const row = (data.aiGateway?.byModel || []).find((model) => `${model.gateway}|${model.provider}|${model.model}` === key);
  if (!row) return openDrawer("Model", banner("Model not found."));
  openDrawer(
    `${row.provider} / ${row.model}`,
    `<div class="kpis">
      ${kpi({ label: "Requests", value: row.requests, inspect: "gateway" })}
      ${kpi({ label: "Tokens", value: row.tokens, format: "compact", inspect: "tokens" })}
      ${kpi({ label: "Cost", value: row.cost, format: "usd", inspect: "cost" })}
      ${kpi({ label: "Cost / 1M", value: row.tokens ? (row.cost / row.tokens) * 1e6 : 0, format: "usd", inspect: "efficiency" })}
    </div><p class="muted">Gateway ${esc(row.gateway)} · input ${fmt.int(row.tokensIn)} · output ${fmt.int(row.tokensOut)}.</p>`,
  );
}

function drawerAchievement(data, id) {
  const achievement = ACHIEVEMENTS.find((item) => item.id === id);
  if (!achievement) return openDrawer("Achievement", banner("Achievement not found."));
  const on = achievement.test(data);
  openDrawer(
    achievement.title,
    `<p style="font-size:42px;line-height:1;margin:0">${on ? achievement.icon : "🔒"}</p>
     <p>${esc(achievement.desc)}</p>
     <div class="chips"><span class="chip ${on ? "ok" : "warn"}"><span class="dot"></span>${on ? "Unlocked" : "Locked"}</span><span class="chip">+${achievement.points} XP</span><span class="chip">${esc(achievement.progress(data))}</span></div>
     <p class="muted small">${esc(achievement.hint)}</p>`,
  );
}

// ── tooltip, toasts, sound, confetti ────────────────────────────────────────

function showTip(event, html) {
  const tip = $("chartTip");
  tip.innerHTML = html;
  tip.hidden = false;
  moveTip(event);
}

function moveTip(event) {
  const tip = $("chartTip");
  if (tip.hidden) return;
  const pad = 12;
  const rect = tip.getBoundingClientRect();
  let x = event.clientX + 14;
  let y = event.clientY + 14;
  if (x + rect.width > window.innerWidth - pad) x = event.clientX - rect.width - 14;
  if (y + rect.height > window.innerHeight - pad) y = event.clientY - rect.height - 14;
  tip.style.left = `${Math.max(pad, x)}px`;
  tip.style.top = `${Math.max(pad, y)}px`;
}

function hideTip() {
  $("chartTip").hidden = true;
}

function toast(icon, title, sub = "") {
  const el = document.createElement("div");
  el.className = "toast";
  el.innerHTML = `<span class="toast-icon">${esc(icon)}</span><div><div class="toast-title">${esc(title)}</div><div class="toast-sub">${esc(sub)}</div></div>`;
  $("toasts").append(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    setTimeout(() => el.remove(), 250);
  }, 4200);
}

function ensureAudio() {
  if (!audio) {
    const AudioCtor = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtor) return null;
    audio = new AudioCtor();
  }
  if (audio.state === "suspended") audio.resume();
  return audio;
}

function beep(freq = 440, duration = 0.06, type = "sine", gain = 0.03) {
  const context = ensureAudio();
  if (!context) return;
  const oscillator = context.createOscillator();
  const volume = context.createGain();
  oscillator.type = type;
  oscillator.frequency.value = freq;
  volume.gain.setValueAtTime(gain, context.currentTime);
  volume.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + duration);
  oscillator.connect(volume).connect(context.destination);
  oscillator.start();
  oscillator.stop(context.currentTime + duration);
}

function chime() {
  beep(660, 0.09, "sine", 0.035);
  setTimeout(() => beep(880, 0.12, "sine", 0.03), 90);
}

function burst(count = 140) {
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const canvas = $("confetti");
  const context = canvas.getContext("2d");
  const rect = canvas.getBoundingClientRect();
  const colors = ["#c6ff3d", "#3ee8ff", "#ff4fd8", "#ffb020", "#7dff9b"];
  const particles = [];
  for (let index = 0; index < count; index++) {
    particles.push({
      x: rect.width * (0.35 + Math.random() * 0.3),
      y: rect.height * (0.15 + Math.random() * 0.1),
      vx: (Math.random() - 0.5) * 9,
      vy: -Math.random() * 9 - 2,
      size: 4 + Math.random() * 6,
      color: colors[Math.floor(Math.random() * colors.length)],
      rotation: Math.random() * Math.PI,
      spin: (Math.random() - 0.5) * 0.25,
      life: 1,
    });
  }
  let frame = 0;
  const step = () => {
    context.clearRect(0, 0, rect.width, rect.height);
    let alive = false;
    for (const particle of particles) {
      particle.vy += 0.22;
      particle.vx *= 0.995;
      particle.x += particle.vx;
      particle.y += particle.vy;
      particle.rotation += particle.spin;
      particle.life -= 0.008;
      if (particle.life <= 0) continue;
      alive = true;
      context.save();
      context.globalAlpha = Math.max(0, particle.life);
      context.translate(particle.x, particle.y);
      context.rotate(particle.rotation);
      context.fillStyle = particle.color;
      context.fillRect(-particle.size / 2, -particle.size / 2, particle.size, particle.size * 0.6);
      context.restore();
    }
    frame++;
    if (alive && frame < 220) requestAnimationFrame(step);
    else context.clearRect(0, 0, rect.width, rect.height);
  };
  requestAnimationFrame(step);
}

// ── controls ────────────────────────────────────────────────────────────────

function toggleSound() {
  state.sound = !state.sound;
  const button = document.querySelector('[data-action="sound"]');
  button.classList.toggle("is-on", state.sound);
  button.setAttribute("aria-pressed", String(state.sound));
  if (state.sound) {
    ensureAudio();
    beep(660, 0.08);
  }
  savePrefs();
}

function toggleTheme() {
  state.theme = state.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = state.theme;
  document.querySelector('[data-action="theme"]').textContent = state.theme === "dark" ? "Light" : "Dark";
  savePrefs();
}

function toggleFlow() {
  state.flow = !state.flow;
  document.body.classList.toggle("flow-off", !state.flow);
  document.querySelector('[data-action="flow"]').classList.toggle("is-on", state.flow);
  savePrefs();
}

function toggleFocus() {
  state.focus = !state.focus;
  document.body.classList.toggle("focus-mode", state.focus);
  document.querySelector('[data-action="focus"]').classList.toggle("is-on", state.focus);
  savePrefs();
}

function celebrate() {
  burst(190);
  if (state.sound) chime();
  toast("🎉", "Celebration", "Momentum is a feature.");
}

function pulse() {
  document.body.classList.add("pulse");
  setTimeout(() => document.body.classList.remove("pulse"), 600);
  load();
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast("📋", "Copied", text.length > 80 ? `${text.slice(0, 80)}…` : text);
    if (state.sound) beep(520, 0.05);
  } catch {
    toast("⚠️", "Copy failed", "Select and copy manually.");
  }
}

function setGateway(gateway) {
  state.gateway = gateway;
  $("gateway").value = gateway;
  if (![...$("gateway").options].some((option) => option.value === gateway)) {
    $("gateway").add(new Option(gateway, gateway));
  }
  reconnect();
}

function cycleGateway() {
  const options = [...$("gateway").options].map((option) => option.value);
  const index = Math.max(0, options.indexOf(state.gateway));
  setGateway(options[(index + 1) % options.length]);
}

// ── boot ────────────────────────────────────────────────────────────────────

function readUrl() {
  const params = new URLSearchParams(location.search);
  const days = Number(params.get("days"));
  if ([7, 14, 30, 90].includes(days)) state.days = days;
  if (params.get("gateway")) state.gateway = params.get("gateway");
}

function applyPrefs() {
  const prefs = loadPrefs();
  if (!new URLSearchParams(location.search).has("days") && [7, 14, 30, 90].includes(prefs.days)) state.days = prefs.days;
  if (!new URLSearchParams(location.search).has("gateway") && typeof prefs.gateway === "string") state.gateway = prefs.gateway;
  if (prefs.theme === "light" || prefs.theme === "dark") state.theme = prefs.theme;
  if (typeof prefs.sound === "boolean") state.sound = prefs.sound;
  if (typeof prefs.flow === "boolean") state.flow = prefs.flow;
  if (typeof prefs.focus === "boolean") state.focus = prefs.focus;
  if (Array.isArray(prefs.lastUnlocked)) {
    state.lastUnlocked = new Set(prefs.lastUnlocked);
    state.firstAchievementRender = false;
  }
}

function bind() {
  $("days").addEventListener("change", (event) => {
    state.days = Number(event.target.value);
    reconnect();
  });
  $("gateway").addEventListener("change", (event) => {
    state.gateway = event.target.value;
    reconnect();
  });
  $("refresh").addEventListener("click", () => {
    pulse();
    if (state.sound) beep(520, 0.05);
  });
  $("modelSearch").addEventListener("input", () => {
    if (state.summary) renderModels(state.summary.aiGateway);
  });
  $("drawerClose").addEventListener("click", closeDrawer);
  $("backdrop").addEventListener("click", closeDrawer);
  $("copyTunnel").addEventListener("click", () => copy($("tunnel").textContent || ""));

  for (const button of document.querySelectorAll("[data-action]")) {
    button.addEventListener("click", () => {
      const action = button.dataset.action;
      if (state.sound) beep(480, 0.04);
      if (action === "pulse") pulse();
      if (action === "flow") toggleFlow();
      if (action === "focus") toggleFocus();
      if (action === "celebrate") celebrate();
      if (action === "sound") toggleSound();
      if (action === "theme") toggleTheme();
    });
  }

  document.addEventListener("click", (event) => {
    const copyEl = event.target.closest("[data-copy]");
    if (copyEl) {
      event.preventDefault();
      copy(copyEl.dataset.copy);
      return;
    }
    const achievementEl = event.target.closest("[data-achievement]");
    if (achievementEl) {
      event.preventDefault();
      inspect(`achievement:${achievementEl.dataset.achievement}`);
      return;
    }
    const dayEl = event.target.closest("[data-day]");
    if (dayEl) {
      event.preventDefault();
      inspect(`day:${dayEl.dataset.day}`);
      return;
    }
    const modelEl = event.target.closest("[data-model]");
    if (modelEl) {
      event.preventDefault();
      inspect(`model:${modelEl.dataset.model}`);
      return;
    }
    const gatewayRow = event.target.closest("[data-gateway-row]");
    if (gatewayRow) {
      event.preventDefault();
      setGateway(gatewayRow.dataset.gatewayRow);
      return;
    }
    const inspectEl = event.target.closest("[data-inspect]");
    if (inspectEl) {
      event.preventDefault();
      inspect(inspectEl.dataset.inspect);
    }
  });

  document.addEventListener("keydown", (event) => {
    if (event.target.matches("input, select, textarea")) return;
    if (event.key === "Escape") {
      closeDrawer();
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "r") pulse();
    if (key === "f") toggleFocus();
    if (key === "c") celebrate();
    if (key === "s") toggleSound();
    if (key === "g") cycleGateway();
    if (["1", "2", "3", "4"].includes(key)) {
      const days = [7, 14, 30, 90][Number(key) - 1];
      state.days = days;
      $("days").value = String(days);
      reconnect();
    }
  });

  window.addEventListener("resize", () => {
    const canvas = $("confetti");
    canvas.width = window.innerWidth;
    canvas.height = window.innerHeight;
  });
}

function boot() {
  applyPrefs();
  readUrl();
  document.documentElement.dataset.theme = state.theme;
  $("days").value = String(state.days);
  $("gateway").value = state.gateway;
  document.querySelector('[data-action="theme"]').textContent = state.theme === "dark" ? "Light" : "Dark";
  document.querySelector('[data-action="sound"]').classList.toggle("is-on", state.sound);
  document.querySelector('[data-action="sound"]').setAttribute("aria-pressed", String(state.sound));
  document.querySelector('[data-action="flow"]').classList.toggle("is-on", state.flow);
  document.body.classList.toggle("flow-off", !state.flow);
  document.body.classList.toggle("focus-mode", state.focus);
  document.querySelector('[data-action="focus"]').classList.toggle("is-on", state.focus);
  const canvas = $("confetti");
  canvas.width = window.innerWidth;
  canvas.height = window.innerHeight;
  bind();
  load();
  connect();
}

boot();
