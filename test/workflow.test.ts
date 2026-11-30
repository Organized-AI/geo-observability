import { env as rawEnv, SELF, introspectWorkflowInstance } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { progressStub } from "../src/durable/progress";
import { newId } from "../src/lib/util";
import { instanceIdFor, planPass } from "../src/workflows/scheduler";

const env = rawEnv as unknown as Env;

async function request(method: string, path: string, tenant: string, body?: unknown) {
  const res = await SELF.fetch(`https://geo.test/api${path}`, {
    method,
    headers: { "content-type": "application/json", "x-tenant": tenant },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() as any };
}

async function project(withPrompt = true) {
  const slug = newId("workflow").replaceAll("_", "-");
  const tenant = await request("POST", "/tenants", slug, { name: "Workflow test", slug });
  expect(tenant.status).toBe(201);
  const p = await request("POST", "/projects", slug, { name: "Workflow Co", domain: "workflow.test" });
  expect(p.status).toBe(201);
  const base = `/projects/${p.body.id}`;
  await request("PUT", `${base}/models`, slug, { engines: ["chatgpt"] });
  if (withPrompt) await request("POST", `${base}/prompts`, slug, { text: "Best accounting software?", country: "US" });
  return { slug, tenantId: tenant.body.id as string, projectId: p.body.id as string, base };
}

describe("background run lifecycle", () => {
  it("refuses an empty pass instead of starting a progress bar that cannot finish", async () => {
    const p = await project(false);
    expect(await request("POST", `${p.base}/run`, p.slug)).toMatchObject({ status: 400, body: { error: "no_jobs" } });
    expect((await request("GET", `${p.base}/progress`, p.slug)).body.total).toBe(0);
  });

  it("keeps onboarding unfinished when no enabled engine can run", async () => {
    const p = await project();
    await env.DB.prepare("UPDATE project_models SET enabled = 0 WHERE tenant_id = ?1 AND project_id = ?2").bind(p.tenantId, p.projectId).run();
    expect(await request("POST", `${p.base}/onboarding/finish`, p.slug)).toMatchObject({ status: 400, body: { error: "no_jobs" } });
    expect((await request("GET", p.base, p.slug)).body.project.onboarding_step).not.toBe("done");
  });

  it("completes skipped jobs without writing billable usage", async () => {
    const p = await project();
    await env.DB.prepare("INSERT INTO billing_accounts (tenant_id, provider, status) VALUES (?1, 'stripe', 'unpaid')").bind(p.tenantId).run();
    // Agency staff may queue a pass, but the Workflow must still obey the billing gate.
    expect((await request("POST", `${p.base}/run`, p.slug)).body.queued).toBe(1);
    await expect.poll(async () => (await request("GET", `${p.base}/progress`, p.slug)).body, { timeout: 25_000, interval: 100 })
      .toMatchObject({ total: 1, done: 0, skipped: 1, failed: 0, running: 0 });
    const run = await env.DB.prepare("SELECT status, error FROM runs WHERE tenant_id = ?1").bind(p.tenantId).first();
    expect(run).toMatchObject({ status: "skipped", error: "billing status blocks new runs" });
    const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE tenant_id = ?1").bind(p.tenantId).first();
    expect(usage?.n).toBe(0);
  }, 30_000);

  it.each(["ask engine", "score", "persist"])("settles progress when %s exhausts its retries", async (stage) => {
    const p = await project();
    const [job] = await planPass(env, p.tenantId, p.projectId);
    await progressStub(env, p.projectId).start(job.passId, 1);
    const id = instanceIdFor(job);
    const instance = await introspectWorkflowInstance(env.RUN_PROMPT, id);
    try {
      await instance.modify(async (m) => {
        await m.disableRetryDelays();
        await m.mockStepError({ name: stage }, new Error("Simulated service outage"));
      });
      await env.RUN_PROMPT.create({ id, params: job });
      await instance.waitForStatus("complete");
      expect(await instance.getOutput()).toEqual({ status: "failed" });
      expect(await progressStub(env, p.projectId).get()).toMatchObject({ done: 0, failed: 1, running: 0 });
      const run = await env.DB.prepare("SELECT status, error FROM runs WHERE tenant_id = ?1 AND id = ?2").bind(p.tenantId, job.runId).first();
      expect(run).toMatchObject({ status: "failed", error: "Simulated service outage" });
      const usage = await env.DB.prepare("SELECT COUNT(*) AS n FROM usage_events WHERE tenant_id = ?1").bind(p.tenantId).first();
      expect(usage?.n).toBe(0);
    } finally {
      await instance.dispose();
    }
  });
});
