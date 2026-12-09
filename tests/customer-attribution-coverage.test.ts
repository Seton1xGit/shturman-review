import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { attributionHistoryFixture, completeHistoricalEmpty } from "./helpers/attribution-history-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 64).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it("полный исторический период становится ready только после всех собственных полных поколений", async () => {
  const f = await attributionHistoryFixture(pool, owners, key);
  expect((await f.checks.read(f.owner, f.business, f.check.id)).period!.processedObservedAt).toBe(new Date(f.past + 3600000).toISOString());
  let plan = (await f.queue.advance(f.owner, f.business, f.check.id))!;
  expect(plan.required).toBeGreaterThan(40);
  const canonical = (await f.checks.read(f.owner, f.business, f.check.id)).period!;
  expect(plan.period).toEqual({ hits: canonical.hits, visits: canonical.visits });
  for (let turn = 0; turn < 64 && !plan.enumerationDone; turn++) {
    expect(plan.state).toBe("collecting");
    const active = (await pool.query<{ id: string }>("SELECT id FROM metrika_log_exports WHERE business_id=$1 AND state<>'complete' ORDER BY id", [f.business])).rows;
    expect(active.length).toBeGreaterThan(0); expect(active.length).toBeLessThanOrEqual(2);
    for (const row of active) await completeHistoricalEmpty(pool, f, row.id);
    plan = (await f.queue.advance(f.owner, f.business, f.check.id))!;
  }
  expect(plan.enumerationDone).toBe(true);
  // The final pair exists but has not been downloaded yet: cursor completion alone is insufficient.
  expect(plan.state).toBe("collecting"); expect(plan.complete).toBeLessThan(plan.required);
  const remaining = (await pool.query<{ id: string }>("SELECT id FROM metrika_log_exports WHERE business_id=$1 AND state<>'complete'", [f.business])).rows;
  for (const row of remaining) await completeHistoricalEmpty(pool, f, row.id);
  const ready = await f.queue.read(f.owner, f.business, plan.id);
  expect(ready).toMatchObject({ state: "ready", current: true, enumerationDone: true, required: plan.required, mapped: plan.required, complete: plan.required });

  // Publishing a newer generation must remove old coverage without rewriting the saved mapping.
  const selected = (await pool.query("SELECT export_id,source,day::text FROM customer_attribution_days WHERE plan_id=$1 ORDER BY day,source LIMIT 1", [plan.id])).rows[0];
  const replacement = await f.logs.prepare(f.owner, f.business, { id: randomUUID(), day: selected.day, source: selected.source, refresh: true });
  expect((await f.queue.read(f.owner, f.business, plan.id)).state).toBe("ready");
  await completeHistoricalEmpty(pool, f, replacement.id);
  expect(await f.queue.read(f.owner, f.business, plan.id)).toMatchObject({ state: "attention", mapped: plan.required, complete: plan.required - 1 });
  expect((await pool.query("SELECT export_id FROM customer_attribution_days WHERE plan_id=$1 AND source=$2 AND day=$3", [plan.id, selected.source, selected.day])).rows[0].export_id).toBe(selected.export_id);
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
  expect(await f.queue.read(f.owner, f.business, plan.id)).toMatchObject({ state: "stale", current: false, complete: 0, mapped: plan.required });
}, 600000);
