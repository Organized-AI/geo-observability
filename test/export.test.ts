import { env as rawEnv, SELF } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { TenantDB } from "../src/lib/db";
import { parseCsv, today } from "../src/lib/util";

const env = rawEnv as unknown as Env;
const headers = { "content-type": "application/json", "x-tenant": "export-test" };
let projectId: string;

async function create(path: string, body: unknown) {
  const res = await SELF.fetch(`https://geo.test/api${path}`, { method: "POST", headers, body: JSON.stringify(body) });
  expect(res.status).toBe(201);
  return await res.json() as { id: string };
}

beforeAll(async () => {
  const tenant = await create("/tenants", { name: "Export test", slug: "export-test" });
  const project = await create("/projects", { name: "Export Co", domain: "export.test" });
  projectId = project.id;
  const prompt = await create(`/projects/${projectId}/prompts`, { text: "Best accounting software?", country: "US" });
  const tdb = new TenantDB(env.DB, tenant.id);
  const brand = await tdb.first<{ id: string }>("SELECT id FROM brands WHERE tenant_id = ?1 AND project_id = ?2 AND is_own = 1", projectId);
  for (let offset = 0; offset < 206; offset += 50) {
    const statements = [];
    for (let i = offset; i < Math.min(offset + 50, 206); i++) {
      const id = `export-run-${String(i).padStart(3, "0")}`;
      statements.push(tdb.prepare(
        "INSERT INTO runs (id, tenant_id, project_id, prompt_id, engine, country, run_date, status, channel, answer_excerpt) VALUES (?2, ?1, ?3, ?4, ?5, 'US', ?6, 'done', 'stub', ?7)",
        id, projectId, prompt.id, i === 205 ? "claude" : "chatgpt", today(), `Answer ${i}, with a quoted detail`,
      ));
      statements.push(tdb.prepare(
        "INSERT INTO mentions (run_id, tenant_id, brand_id, brand_name, rank, sentiment) VALUES (?2, ?1, ?3, 'Export Co', 1, 70)",
        id, brand!.id,
      ));
    }
    await tdb.batch(statements);
  }
});

describe("large chat reports and exports", () => {
  it("returns 200 answers with mentions and a cursor for the remaining answers", async () => {
    const res = await SELF.fetch(`https://geo.test/api/projects/${projectId}/chats?engine=chatgpt&limit=200`, { headers });
    expect(res.status).toBe(200);
    const page = await res.json() as { items: { run_id: string; mentions: { brand_name: string }[] }[]; next_cursor: string };
    expect(page.items).toHaveLength(200);
    expect(page.items.every((item) => item.mentions[0]?.brand_name === "Export Co")).toBe(true);
    const next = await SELF.fetch(`https://geo.test/api/projects/${projectId}/chats?engine=chatgpt&limit=200&cursor=${encodeURIComponent(page.next_cursor)}`, { headers });
    const rest = await next.json() as { items: { run_id: string }[]; next_cursor: null };
    expect(rest.items).toHaveLength(5);
    expect(rest.next_cursor).toBeNull();
    expect(new Set([...page.items, ...rest.items].map((item) => item.run_id)).size).toBe(205);
  });

  it("exports every filtered answer across page boundaries with a single CSV header", async () => {
    const res = await SELF.fetch(`https://geo.test/api/projects/${projectId}/export/chats.csv?engine=chatgpt`, { headers });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/csv");
    const [columns, ...rows] = parseCsv(await res.text());
    expect(rows).toHaveLength(205);
    expect(rows.every((row) => row[columns.indexOf("engine")] === "chatgpt")).toBe(true);
    expect(rows.every((row) => row[columns.indexOf("brands")] === "1. Export Co")).toBe(true);
    expect(new Set(rows.map((row) => row[columns.indexOf("excerpt")])).size).toBe(205);
  });
});
