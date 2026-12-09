import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { transaction } from "../src/server/db";
import { todayInTimeZone } from "../src/server/campaigns/budget-plan";
import { DirectStatisticsScope } from "../src/server/statistics/direct-scope";
import { CohortCustomers } from "../src/server/optimization/customers";
import { shiftCalendarDay } from "../src/server/optimization/cohort-policy";
import { attributionEvidenceFixture } from "./helpers/attribution-evidence-fixture";

const owners: string[] = [], key = Buffer.alloc(32, 83).toString("base64"); let pool: Pool;
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });
async function fixture(complete = true) {
  const f = await attributionEvidenceFixture(pool, owners, key);
  if (complete) for (let turn = 0; turn < 8 && (await f.evidence.read(f.owner, f.business, f.scan.id)).state === "checking"; turn++) await f.evidence.step(await f.claim());
  if (complete) expect(await f.evidence.read(f.owner, f.business, f.scan.id)).toMatchObject({ state: "confirmed", current: true });
  const day = todayInTimeZone("Europe/Moscow", new Date(f.paidAt));
  const scope = await new DirectStatisticsScope(pool).read(f.owner, f.business);
  const input = { businessId: f.business, campaignId: "777", startsOn: day, endsOn: day, timeZone: "Europe/Moscow", scopeHash: scope.sourceHash };
  // Only the cohort's evaluation time is injected. Real database receipts, ownership and source checks are unchanged.
  const now = new Date(`${shiftCalendarDay(day, 8)}T09:00:00Z`), service = new CohortCustomers(pool, key);
  const read = (owner = f.owner, value = input, at = now) => transaction(pool, db => service.readWithin(db, owner, value, at));
  return { ...f, input, now, read };
}
it("counts the confirmed first payment once and produces a stable proof", async () => {
  const f = await fixture(), first = await f.read();
  expect(first).toMatchObject({ state: "ready", newPaid: 1, reason: null });
  expect(await f.read()).toEqual(first);
  expect(JSON.stringify(first)).not.toContain("9007199254740993");
});
it("never treats an unfinished scan as zero customers", async () => {
  const f = await fixture(false);
  expect(await f.read()).toMatchObject({ state: "waiting", newPaid: null, reason: "customer_evidence_incomplete" });
});
it("excludes a confirmed existing customer without waiting forever for a new-customer proof", async () => {
  const f = await fixture(), page = await f.history.read(f.owner, f.business, { personId: f.personId, testMode: false });
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId, testMode: false,
    classification: "existing", expectedRevision: page.person.revision, expectedFirstPayment: page.person.firstPayment });
  expect(await f.read()).toMatchObject({ state: "ready", newPaid: 0 });
});
it("does not keep using a first-payment proof after history was made uncertain", async () => {
  const f = await fixture(), page = await f.history.read(f.owner, f.business, { personId: f.personId, testMode: false });
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId, testMode: false,
    classification: "unknown", expectedRevision: page.person.revision, expectedFirstPayment: page.person.firstPayment });
  expect(await f.read()).toMatchObject({ state: "waiting", newPaid: null });
});
it("waits until the full seven-calendar-day payment window has closed", async () => {
  const f = await fixture();
  expect(await f.read(f.owner, f.input, new Date(`${shiftCalendarDay(f.input.endsOn, 7)}T09:00:00Z`)))
    .toMatchObject({ state: "waiting", newPaid: null, reason: "payment_window_open" });
});
it("does not disclose foreign customers or use a campaign outside the current owned scope", async () => {
  const f = await fixture();
  await expect(f.read(randomUUID())).rejects.toMatchObject({ status: 404 });
  expect(await f.read(f.owner, { ...f.input, campaignId: "778" })).toMatchObject({ state: "stale", newPaid: null });
});
it("invalidates evidence when the advertising account changes", async () => {
  const f = await fixture(); await pool.query("UPDATE direct_connections SET client_id='999' WHERE owner_id=$1", [f.owner]);
  expect(await f.read()).toMatchObject({ state: "stale", newPaid: null });
});
it("keeps a still-owned attribution valid when another verified own campaign is added", async () => {
  const f = await fixture();
  const e = (await pool.query("SELECT execution_id FROM campaign_execution_steps WHERE provider_id=777 AND execution_id IN (SELECT id FROM campaign_executions WHERE owner_id=$1)", [f.owner])).rows[0];
  await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash,state,provider_id,dispatch_id,dispatched_at,verification) VALUES($1,$2,1,'network','create_campaign','cohort-second-own','{}',repeat('b',64),'verified',778,$3,now(),$4)",
    [randomUUID(), e.execution_id, randomUUID(), JSON.stringify({ id: 778, matchesRequest: true, state: "OFF" })]);
  expect(await f.evidence.read(f.owner, f.business, f.scan.id)).toMatchObject({ state: "confirmed", current: true });
  const scope = await new DirectStatisticsScope(pool).read(f.owner, f.business);
  expect(await f.read(f.owner, { ...f.input, scopeHash: scope.sourceHash })).toMatchObject({ state: "ready", newPaid: 1 });
});
