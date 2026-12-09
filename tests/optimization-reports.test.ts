import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { OptimizationReports } from "../src/server/optimization/reports";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";
import { draftConfig } from "./helpers/financial-draft-fixture";

let pool: Pool; const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 4 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { vi.useRealTimers(); vi.unstubAllEnvs(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });
async function fixture(options: { elapsedDays?: number } = {}) {
  const f = await campaignControlFixture(pool, owners, options), calls: unknown[] = [], control = { pending: false, fail: false, before: null as null | (() => Promise<void>) };
  const fetcher: typeof fetch = async (url, init) => {
    if (!String(url).endsWith("/reports")) return f.fetcher(url, init);
    const body = JSON.parse(String(init?.body)); calls.push(body);
    await control.before?.(); if (control.fail) throw Error("Synthetic report failure");
    return control.pending ? new Response("", { status: 201, headers: { retryIn: "1" } })
      : new Response("Impressions\tClicks\tCost\n100\t10\t200000000\n");
  };
  const service = new OptimizationReports(pool, draftConfig, fetcher), input = { executionId: f.executionId, campaignId: f.campaignId, purpose: "total" as const };
  return { ...f, calls, control, reports: service, reportInput: input };
}
it("keeps total spend in its own exact stable read-only report", async () => {
  const f = await fixture(), record = await f.reports.prepare(f.owner, f.reportInput); expect(record.state).toBe("pending");
  if (!("id" in record)) throw Error("Expected persistent report");
  expect((await f.reports.prepare(f.owner, f.reportInput))).toEqual(record);
  const saved = await f.reports.poll(f.owner, record.id); expect(saved.state).toBe("ready");
  expect(saved.snapshot).toMatchObject({ includesVAT: true, includesSubscriptionDiscount: true, preliminary: true, canReleaseBudget: false,
    totals: { costKopecks: "20000", clicks: "10", impressions: "100" } });
  expect(f.calls).toHaveLength(1); expect(f.mutations).toEqual([]);
  expect((f.calls[0] as { params: { SelectionCriteria: unknown } }).params.SelectionCriteria).toMatchObject({
    Filter: [{ Field: "CampaignId", Operator: "IN", Values: [String(f.campaignId)] }], DateFrom: f.startsOn, DateTo: f.startsOn });
});
it("reuses the exact request after the provider asks to wait", async () => {
  const f = await fixture(), record = await f.reports.prepare(f.owner, f.reportInput); if (!("id" in record)) throw Error("Expected report");
  f.control.pending = true; expect((await f.reports.poll(f.owner, record.id)).state).toBe("pending");
  f.control.pending = false; expect((await f.reports.poll(f.owner, record.id)).state).toBe("ready");
  expect(f.calls).toHaveLength(2); expect(f.calls[1]).toEqual(f.calls[0]); expect(f.mutations).toEqual([]);
});
it("does not turn a failed read into zero expense", async () => {
  const f = await fixture(), record = await f.reports.prepare(f.owner, f.reportInput); if (!("id" in record)) throw Error("Expected report");
  f.control.fail = true; expect(await f.reports.poll(f.owner, record.id)).toMatchObject({ state: "pending", snapshot: null, reason: "provider_error" });
});
it("keeps a mature campaign cohort separate from total budget costs", async () => {
  const f = await fixture({ elapsedDays: 12 }), record = await f.reports.prepare(f.owner, { ...f.reportInput, purpose: "cohort" });
  if (!("id" in record)) throw Error("Expected mature cohort report");
  expect((await f.reports.poll(f.owner, record.id)).state).toBe("ready");
  const saved = (await pool.query("SELECT request FROM optimization_reports WHERE id=$1", [record.id])).rows[0].request;
  expect(saved.request.campaignIds).toEqual([f.campaignId]);
  expect(saved.request.startsOn).toBe(new Date(Date.parse(f.startsOn) + 2 * 86400000).toISOString().slice(0, 10));
  expect(saved.request.endsOn).toBe(new Date(Date.parse(new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow" }).format(f.now)) - 8 * 86400000).toISOString().slice(0, 10));
  expect(f.mutations).toEqual([]);
});
it("serializes simultaneous preparation and provider polling", async () => {
  const f = await fixture();
  const records = await Promise.all([f.reports.prepare(f.owner, f.reportInput), f.reports.prepare(f.owner, f.reportInput)]);
  if (!("id" in records[0]!) || !("id" in records[1]!)) throw Error("Expected reports");
  expect(records[0]!.id).toBe(records[1]!.id);
  await Promise.all([f.reports.poll(f.owner, records[0]!.id), f.reports.poll(f.owner, records[0]!.id)]);
  expect(f.calls).toHaveLength(1);
});

it("does not produce a cohort report before its payment window closes", async () => {
  const f = await fixture(); expect(await f.reports.prepare(f.owner, { ...f.reportInput, purpose: "cohort" })).toMatchObject({ state: "waiting" });
  expect(f.calls).toEqual([]);
});
it("refuses foreign ownership and campaign identifiers", async () => {
  const f = await fixture(), record = await f.reports.prepare(f.owner, f.reportInput); if (!("id" in record)) throw Error("Expected report");
  await expect(f.reports.read(randomUUID(), record.id)).rejects.toMatchObject({ status: 404 });
  await expect(f.reports.prepare(f.owner, { ...f.reportInput, campaignId: f.campaignId + 9999 })).rejects.toMatchObject({ status: 409 });
  expect(f.calls).toEqual([]);
});
it("does not accept an old report after the source changed while it was fetched", async () => {
  const f = await fixture(), record = await f.reports.prepare(f.owner, f.reportInput); if (!("id" in record)) throw Error("Expected report");
  f.control.before = async () => { await pool.query("UPDATE businesses SET offer=offer||' changed' WHERE id=$1", [f.businessId]); };
  expect(await f.reports.poll(f.owner, record.id)).toMatchObject({ state: "stale", snapshot: null });
  expect((await pool.query("SELECT state,snapshot FROM optimization_reports WHERE id=$1", [record.id])).rows[0]).toMatchObject({ state: "stale", snapshot: null });
});
it("protects request identity and the final provider result from rewriting", async () => {
  const f = await fixture(), record = await f.reports.prepare(f.owner, f.reportInput); if (!("id" in record)) throw Error("Expected report");
  await expect(pool.query("UPDATE optimization_reports SET request='{}' WHERE id=$1", [record.id])).rejects.toMatchObject({ code: "23514" });
  await f.reports.poll(f.owner, record.id);
  await expect(pool.query("UPDATE optimization_reports SET snapshot='{}' WHERE id=$1", [record.id])).rejects.toMatchObject({ code: "23514" });
});
