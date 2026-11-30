// Deterministic knowledge files generated from harness/project.json.
// These contain no secrets and are safe to commit.

const line = (cells) => `| ${cells.join(" | ")} |`;
const header = (cells) => [line(cells), line(cells.map(() => "---"))].join("\n");
const list = (items) => items.map((item) => `- ${item}`).join("\n");

export function renderStatus(project) {
  const out = [];
  out.push(`# ${project.project.name} — status`);
  out.push("");
  out.push(`> Generated from \`harness/project.json\` (updated ${project.updated}). Do not edit by hand; run \`node harness/cli.mjs sync\`.`);
  out.push("");
  out.push(project.project.summary);
  out.push("");
  out.push("## Stack");
  out.push(list(project.project.stack));
  out.push("");
  out.push("## Environments");
  out.push(header(["Environment", "Worker", "Account", "Zone", "URL"]));
  for (const [name, env] of Object.entries(project.environments)) {
    out.push(line([name, `\`${env.worker}\``, `\`${env.account.id}\``, env.zone?.name ?? "—", env.url ?? "—"]));
  }
  out.push("");
  for (const [name, env] of Object.entries(project.environments)) {
    out.push(`### ${name}`);
    out.push(header(["Resource", "Name", "ID"]));
    const r = env.resources;
    out.push(line(["D1", r.d1.name, `\`${r.d1.id}\``]));
    out.push(line(["KV", r.kv.name, `\`${r.kv.id}\``]));
    out.push(line(["R2", r.r2.name, "—"]));
    out.push(line(["Queues", r.queues.join(", "), "—"]));
    out.push(line(["Workflows", r.workflows.join(", "), "—"]));
    out.push(line(["Analytics Engine", r.analyticsEngine.join(", "), "—"]));
    out.push(line(["AI Gateway", r.aiGateway, "—"]));
    if (env.live?.note) {
      out.push("");
      out.push(`**Live note:** ${env.live.note}`);
    }
    out.push("");
  }
  const site = project.site;
  if (site) {
    out.push("## Harness site");
    out.push(`- Worker: \`${site.worker}\` — ${site.url}`);
    out.push(`- Harness page: ${site.url}/`);
    out.push(`- Token dashboard: ${site.url}${site.pages?.tokens ?? "/tokens"}`);
    out.push(`- Build: \`${site.build}\``);
    out.push(`- Deploy: \`npx wrangler deploy --config ${site.config}\``);
    out.push(`- Refresh the edge snapshot: \`node harness/cli.mjs dashboard --push\``);
    out.push("");
  }
  const gateways = project.gateways ?? [];
  if (gateways.length) {
    out.push("## AI Gateways");
    out.push("| Gateway | Label | Environment | Tracked | Tags |");
    out.push("| --- | --- | --- | --- | --- |");
    for (const gateway of gateways) {
      out.push(
        `| \`${gateway.id}\` | ${gateway.label ?? ""} | ${gateway.environment ?? "unknown"} | ${gateway.tracked === false ? "no" : "yes"} | ${(gateway.tags ?? []).join(", ") || "—"} |`,
      );
    }
    out.push("");
    if (project.gatewayRules?.length) {
      out.push(`Unregistered ids fall back to rules: ${project.gatewayRules.map((rule) => `\`${rule.match}\``).join(", ")}.`);
      out.push("");
    }
    const classifier = project.classifier ?? {};
    out.push(
      `Classification: \`node harness/cli.mjs gateways classify\` proposes with the ${classifier.model ?? "decision"} model through \`${classifier.provider ?? "direct"}\`; proposals only reach \`project.json\` through \`gateways apply\`.`,
    );
    out.push("");
  }
  out.push("## Verification");
  out.push(`- Gate: \`${project.project.verification.gate}\` — ${project.project.verification.gateSteps.join(", ")}`);
  out.push(`- E2E: \`${project.project.verification.e2e}\``);
  out.push(`- Observability smoke: \`${project.project.verification.observabilitySmoke}\``);
  out.push(`- UI: ${project.project.verification.ui}`);
  out.push("");
  out.push("## Read first");
  out.push(list(project.docs.readFirst.map((doc) => `\`${doc}\``)));
  out.push("");
  out.push("## Commands");
  for (const [name, command] of Object.entries(project.commands ?? {})) {
    out.push(`- **${name}**: \`${command}\``);
  }
  out.push("");
  return out.join("\n");
}

export function renderObservability(project) {
  const o = project.observability;
  const out = [];
  out.push(`# Observability — how it works`);
  out.push("");
  out.push(`> Generated from \`harness/project.json\`. Runbook: \`${o.docs.runbook}\`.`);
  out.push("");
  out.push(o.model);
  out.push("");
  out.push("## Flow");
  out.push(o.flow.map((step, index) => `${index + 1}. ${step}`).join("\n"));
  out.push("");
  out.push("## Application export");
  out.push(header(["Property", "Value"]));
  out.push(line(["Service name", `\`${o.appExport.serviceName}\``]));
  out.push(line(["Source", `\`${o.appExport.traceSource}\``]));
  out.push(line(["Spans", o.appExport.spans.join("; ")]));
  out.push(line(["Trace id", o.appExport.traceId]));
  out.push(line(["Secrets", o.appExport.secrets.map((s) => `\`${s}\``).join(", ")]));
  out.push(line(["Alternatives", o.appExport.alternatives.map((s) => `\`${s}\``).join(", ")]));
  out.push("");
  out.push("Rules:");
  out.push(list(o.appExport.rules));
  out.push("");
  out.push("## Native Cloudflare export");
  out.push(header(["Property", "Value"]));
  out.push(line(["Status", o.nativeExport.status]));
  out.push(line(["Trace sampling", String(o.nativeExport.tracesSampling)]));
  out.push(line(["Log sampling", String(o.nativeExport.logsSampling)]));
  out.push(line(["Persist Cloudflare copy", String(o.nativeExport.persist)]));
  out.push(line(["Redact query string", String(o.nativeExport.redactQueryString)]));
  out.push(line(["Trace destination", `\`${o.nativeExport.destinations.traces}\``]));
  out.push(line(["Log destination", `\`${o.nativeExport.destinations.logs}\``]));
  out.push(line(["Endpoint base", o.nativeExport.destinations.endpointBase]));
  out.push("");
  out.push(o.nativeExport.note);
  out.push("");
  out.push("## Host");
  const h = o.host;
  out.push(header(["Property", "Value"]));
  out.push(line(["Host", `\`${h.name}\` via \`${h.ssh}\`${h.tailscaleIp ? ` (${h.tailscaleIp})` : ""}`]));
  out.push(line(["Hardware", `${h.ramGb}GB RAM, ${h.nvme}`]));
  out.push(line(["Checkout", `\`${h.checkout}\``]));
  out.push(line(["Service", `\`${h.service}\``]));
  out.push(line(["Profiles / restart", `${h.profiles} / ${h.restartPolicy}`]));
  out.push(line(["State root", `\`${h.stateRoot}\``]));
  out.push(line(["Containers", h.containers.join(", ")]));
  out.push("");
  out.push("Ports (local to the Pi):");
  out.push(header(["Service", "Address"]));
  for (const [service, address] of Object.entries(h.ports)) out.push(line([service, `\`${address}\``]));
  out.push("");
  out.push("Retention:");
  out.push(header(["Data", "Policy"]));
  for (const [data, policy] of Object.entries(h.retention)) out.push(line([data, policy]));
  out.push("");
  out.push(`**Memory:** ${h.memory.note}`);
  out.push("");
  out.push("## Tunnel");
  const t = o.tunnel;
  out.push(header(["Property", "Value"]));
  out.push(line(["Name", `\`${t.name}\``]));
  out.push(line(["ID", `\`${t.id}\``]));
  out.push(line(["Status", t.status]));
  out.push(line(["Public hostname", `\`${t.publicHostname}\``]));
  out.push(line(["Origin", `\`${t.origin}\``]));
  out.push(line(["DNS record", t.dnsRecord]));
  out.push(line(["Auth", t.auth]));
  out.push("");
  out.push("## Credentials on the host");
  out.push(`Directory: \`${o.secretsOnHost.dir}\``);
  out.push(list(o.secretsOnHost.files.map((f) => `\`${f}\``)));
  out.push("");
  out.push(o.secretsOnHost.rule);
  out.push("");
  out.push("## Verified");
  out.push(list(o.verified.map((v) => `${v.date} — ${v.fact}`)));
  out.push("");
  out.push("## Open");
  out.push(list(o.open));
  out.push("");
  out.push("## References");
  out.push(list(Object.entries(o.docs).map(([name, path]) => `${name}: \`${path}\``)));
  out.push("");
  out.push("## Token use dashboard");
  out.push("`node harness/cli.mjs dashboard --open` combines AI Gateway token usage with Prometheus, Tempo, Loki and Grafana health from this host. See `harness/README.md`.");
  if (project.site) {
    out.push("");
    out.push(`The deployed copy at ${project.site.url}${project.site.pages?.tokens ?? "/tokens"} renders the same dashboard from the last snapshot pushed with \`node harness/cli.mjs dashboard --push\`. Credentials stay on the operator machine.`);
  }
  out.push("");
  return out.join("\n");
}

export function renderNext(project) {
  const out = [];
  out.push("# What is needed next");
  out.push("");
  out.push("> Generated from `harness/project.json`. `harness status` checks blockers live.");
  out.push("");
  const groups = [
    ["ready", "Ready now"],
    ["blocked", "Blocked"],
    ["open", "Open"],
  ];
  for (const [status, label] of groups) {
    const steps = (project.next ?? []).filter((step) => step.status === status);
    if (!steps.length) continue;
    out.push(`## ${label}`);
    out.push("");
    for (const step of steps) {
      out.push(`### ${step.title}`);
      out.push(`\`${step.id}\` · status: **${step.status}**`);
      out.push("");
      out.push(step.why);
      out.push("");
      if (step.blockedBy?.length) out.push(`Blocked by: ${step.blockedBy.map((id) => `\`${id}\``).join(", ")}`);
      if (step.blocks?.length) out.push(`Blocks: ${step.blocks.map((id) => `\`${id}\``).join(", ")}`);
      if (step.blockedBy?.length || step.blocks?.length) out.push("");
      out.push("```sh");
      out.push(step.how);
      out.push("```");
      out.push("");
    }
  }
  return out.join("\n");
}

export function renderCredentials(project) {
  const out = [];
  out.push("# Credentials");
  out.push("");
  out.push("> Generated from `harness/project.json`. Values never appear here.");
  out.push("");
  out.push(header(["Key", "Kind", "Required", "Storage", "Purpose"]));
  for (const c of project.credentials) {
    out.push(line([`\`${c.key}\``, c.kind, c.required ? "yes" : "no", c.storage, c.purpose]));
  }
  out.push("");
  out.push("## Token profiles");
  out.push("");
  for (const [name, profile] of Object.entries(project.tokenProfiles)) {
    out.push(`### ${name}`);
    out.push(profile.purpose);
    out.push("");
    for (const policy of profile.policies) {
      out.push(`- ${policy.scope}: ${policy.permissions.join(", ")}`);
    }
    out.push("");
  }
  out.push("## Commands");
  out.push("```sh");
  out.push("node harness/cli.mjs cf login               # one-time OAuth, no manual token");
  out.push("node harness/cli.mjs cf scopes              # granted scopes");
  out.push("node harness/cli.mjs cf whoami              # auth sources + capability matrix");
  out.push("node harness/cli.mjs cf obs ensure --apply  # create the two destinations");
  out.push("node harness/cli.mjs cf dns ensure-otel --apply");
  out.push("node harness/cli.mjs cf token create --profile ci --dry-run");
  out.push("node harness/cli.mjs cf token create --profile ci --apply");
  out.push("node harness/cli.mjs secrets set <key>      # other credentials (hidden prompt)");
  out.push("node harness/cli.mjs secrets list");
  out.push("```");
  out.push("");
  return out.join("\n");
}

export function renderAll(project) {
  return {
    "STATUS.md": renderStatus(project),
    "OBSERVABILITY.md": renderObservability(project),
    "NEXT.md": renderNext(project),
    "CREDENTIALS.md": renderCredentials(project),
  };
}
