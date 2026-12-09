import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBudget, createBusiness, reserveBudget } from "../src/server/businesses/store";
import { approveDraft, saveDraft } from "../src/server/campaigns/drafts";
import { preparePublication } from "../src/server/campaigns/publications";
import { CampaignFinancialPlans } from "../src/server/campaigns/financial-plans";
import { CampaignExecutor } from "../src/server/campaigns/execution";
import { CampaignExecutionStore } from "../src/server/campaigns/execution-store";
import { encryptToken } from "../src/server/auth/token-crypto";
import type { DirectFinancialSnapshot } from "../src/server/integrations/direct-financials";

let pool: Pool;
const owners: string[] = [];
const config = { clientId: "financial-fixture", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
const copy = { titles: ["Йога рядом с домом"], texts: ["Занятия для начинающих. Запишитесь на пробное занятие."], href: "https://example.test" };
const options = { now: () => new Date("2026-11-18T10:00:00Z") };
function financials(): DirectFinancialSnapshot {
  return { clientId: "123", countryId: 225, currency: "RUB", type: "CLIENT", vat: { raw: 22, unit: "unverified" }, channels: ["search", "network"], limits: { minDailyBudgetForPeriodMicros: 300000000n, maxDailyBudgetForPeriodMicros: 10000000000000n, minimumWeeklySpendLimitMicros: 300000000n } };
}
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 8 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterAll(async () => {
  if (pool) {
    await pool.query('DELETE FROM "user" WHERE id=ANY($1)', [owners]);
    await pool.end();
  }
});
async function fixture(geography = true) {
  const owner = `financial-${randomUUID()}`, businessId = randomUUID(), planId = randomUUID(), draftId = randomUUID(), connectionId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())', [owner, "Financial fixture", `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовая студия", services: "Йога для начинающих", city: "Екатеринбург", website: copy.href, offer: "Запись на занятие" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "1000", startsOn: "2026-11-19", endsOn: "2026-11-25" });
  const draft = await saveDraft(pool, owner, { id: draftId, planId, operationId: randomUUID(), expectedRevision: 0, copy });
  const approved = await approveDraft(pool, owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
  const envelope = encryptToken(JSON.stringify({ accessToken: "financial-fixture-token" }), `${owner}:direct:tokens:${connectionId}`, config.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','financial-fixture','RUB','CLIENT','connected',$3,now())", [owner, connectionId, envelope]);
  if (geography) await pool.query("INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) SELECT $1,$2,1,publication_version,$3 FROM direct_connections WHERE owner_id=$2", [businessId, owner, JSON.stringify([{ id: 54, name: "Екатеринбург", parents: [] }])]);
  await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,verified_at) VALUES($1,$2,$3,123,'Тестовый счётчик','https://example.test','Asia/Yekaterinburg','own','connected','private-metrika-fixture',now())", [businessId, owner, randomUUID()]);
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: approved.revision, connectionId, operationId: randomUUID() });
  return { owner, businessId, planId, draftId, connectionId, publication, input: { publicationId: publication.id, operationId: randomUUID() } };
}
async function ledger(planId: string) {
  return (await pool.query<{ reserved: string; settled: string; active: string; plans: string }>(`SELECT reserved_kopecks::text reserved,settled_kopecks::text settled,
    (SELECT count(*)::text FROM budget_reservations r WHERE r.plan_id=p.id AND released_at IS NULL) active,
    (SELECT count(*)::text FROM campaign_financial_plans f WHERE f.plan_id=p.id) plans FROM budget_plans p WHERE id=$1`, [planId])).rows[0];
}

describe("Расчёт рекламы и общий резерв", () => {
  it("сохраняет точный расчёт и весь предел, не выдаёт разрешение на показы", async () => {
    const reader = vi.fn(async () => financials()), store = new CampaignFinancialPlans(pool, reader, options), f = await fixture();
    const result = await store.prepare(f.owner, f.input);
    expect(result).toMatchObject({ publicationId: f.publication.id, planId: f.planId, reservedKopecks: "100000", state: "awaiting_charges", canSpend: false });
    expect(result.snapshot.plan.taxBasisPoints).toBe(2200);
    expect(result.snapshot.plan.limitKopecks).toBe("100000");
    expect(result.snapshot.financials.limits.minDailyBudgetForPeriodMicros).toBe("300000000");
    expect(result.snapshot.admission).toEqual({ canSpend: false, otherCharges: "unverified" });
    expect(result.snapshot.requests).toHaveLength(2);
    expect(JSON.stringify(result)).not.toMatch(/private-metrika-fixture|financial-fixture-token|tokens_envelope|source_hash/);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(await ledger(f.planId)).toEqual({ reserved: "100000", settled: "0", active: "1", plans: "1" });
  });
  it("повтор возвращает тот же расчёт без нового чтения и резерва", async () => {
    const f = await fixture(), reader = vi.fn(async () => financials()), store = new CampaignFinancialPlans(pool, reader, options);
    const first = await store.prepare(f.owner, f.input), second = await store.prepare(f.owner, f.input);
    expect(second).toEqual(first); expect(reader).toHaveBeenCalledTimes(1);
    expect(await ledger(f.planId)).toEqual({ reserved: "100000", settled: "0", active: "1", plans: "1" });
  });
  it("одновременный повтор создаёт один расчёт и один резерв", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => financials(), options);
    const results = await Promise.all([store.prepare(f.owner, f.input), store.prepare(f.owner, f.input)]);
    expect(results[0].id).toBe(results[1].id);
    expect(await ledger(f.planId)).toEqual({ reserved: "100000", settled: "0", active: "1", plans: "1" });
  });
  it("две разные операции не получают одни деньги", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => financials(), options);
    const results = await Promise.allSettled([f.input, { ...f.input, operationId: randomUUID() }].map(input => store.prepare(f.owner, input)));
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(result => result.status === "rejected")).toHaveLength(1);
    expect(await ledger(f.planId)).toEqual({ reserved: "100000", settled: "0", active: "1", plans: "1" });
  });
  it("при ошибке после выделения денег отменяет резерв и историю", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => financials(), options);
    const rejection = `financial_fixture_${randomUUID().replaceAll("-", "")}`;
    let installed = false;
    await pool.query(`CREATE FUNCTION public.${rejection}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.owner_id = TG_ARGV[0] THEN RAISE EXCEPTION 'financial fixture rejection'; END IF;
        RETURN NEW;
      END$$`);
    try {
      const ownerLiteral = f.owner.replaceAll("'", "''");
      await pool.query(`CREATE TRIGGER ${rejection} BEFORE INSERT ON campaign_financial_plans FOR EACH ROW EXECUTE FUNCTION public.${rejection}('${ownerLiteral}')`);
      installed = true;
      await expect(store.prepare(f.owner, f.input)).rejects.toThrow("financial fixture rejection");
      expect(await ledger(f.planId)).toEqual({ reserved: "0", settled: "0", active: "0", plans: "0" });
      const remains = (await pool.query<{ reservations: number; events: number }>(`SELECT
        (SELECT count(*)::int FROM budget_reservations WHERE plan_id=$1) reservations,
        (SELECT count(*)::int FROM audit_events WHERE owner_id=$2 AND kind IN ('budget_reserved','campaign_financial_plan_prepared')) events`,
        [f.planId, f.owner])).rows[0]!;
      expect(remains).toEqual({ reservations: 0, events: 0 });
    } finally {
      try {
        if (installed) await pool.query(`DROP TRIGGER ${rejection} ON campaign_financial_plans`);
      } finally { await pool.query(`DROP FUNCTION public.${rejection}()`); }
    }
    const first = await store.prepare(f.owner, f.input);
    expect(first.canSpend).toBe(false);
    await store.cancel(f.owner, first.id);
    await expect(reserveBudget(pool, f.owner, f.planId, first.reservationId, 100000n)).rejects.toMatchObject({ status: 409 });
    expect(await ledger(f.planId)).toEqual({ reserved: "0", settled: "0", active: "0", plans: "1" });
  });
  it("не допускает чужого владельца к сохранению, чтению и отмене", async () => {
    const f = await fixture(), other = await fixture(), reader = vi.fn(async () => financials()), store = new CampaignFinancialPlans(pool, reader, options);
    await expect(store.prepare(other.owner, f.input)).rejects.toMatchObject({ status: 404 });
    expect(reader).not.toHaveBeenCalled();
    const result = await store.prepare(f.owner, f.input);
    await expect(store.read(other.owner, result.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.cancel(other.owner, result.id)).rejects.toMatchObject({ status: 404 });
  });
  it("не принимает старую подготовку без географии", async () => {
    const f = await fixture(false), reader = vi.fn(async () => financials()), store = new CampaignFinancialPlans(pool, reader, options);
    await expect(store.prepare(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
    expect(reader).not.toHaveBeenCalled();
  });
  it.each([
    ["сумма", "UPDATE budget_plans SET limit_kopecks=200000 WHERE id=$1", "planId"],
    ["дата", "UPDATE budget_plans SET ends_on='2026-11-26' WHERE id=$1", "planId"],
    ["описание", "UPDATE businesses SET offer='Другое предложение' WHERE id=$1", "businessId"],
    ["текст", "UPDATE campaign_drafts SET revision=revision+1 WHERE id=$1", "draftId"],
    ["география", "UPDATE business_direct_regions SET revision=revision+1 WHERE business_id=$1", "businessId"],
    ["кабинет", "UPDATE direct_connections SET tokens_envelope='changed-fixture-token' WHERE id=$1", "connectionId"],
    ["счётчик", "UPDATE metrika_connections SET counter_id=456 WHERE business_id=$1", "businessId"],
    ["часовой пояс", "UPDATE metrika_connections SET time_zone_name='Europe/Moscow' WHERE business_id=$1", "businessId"],
    ["разрешение аналитики", "UPDATE metrika_connections SET tokens_envelope='changed-metrika-fixture' WHERE business_id=$1", "businessId"],
    ["адрес сайта", "UPDATE businesses SET website='https://other.example.test' WHERE id=$1", "businessId"],
  ] as const)("не сохраняет резерв, если во время чтения изменилась %s", async (_name, sql, key) => {
    const f = await fixture();
    const store = new CampaignFinancialPlans(pool, async () => { await pool.query(sql, [f[key]]); return financials(); }, options);
    await expect(store.prepare(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
    expect(await ledger(f.planId)).toEqual({ reserved: "0", settled: "0", active: "0", plans: "0" });
  });
  it("не сохраняет протухшее чтение", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => { await pool.query("SELECT pg_sleep(0.01)"); return financials(); }, { ...options, maxReadMs: 1 });
    await expect(store.prepare(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
    expect(await ledger(f.planId)).toEqual({ reserved: "0", settled: "0", active: "0", plans: "0" });
  });
  it.each([null, 0.22, 20])("не резервирует при неподтверждённом НДС %s", async raw => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => ({ ...financials(), vat: { raw, unit: "unverified" } }), options);
    await expect(store.prepare(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
    expect(await ledger(f.planId)).toEqual({ reserved: "0", settled: "0", active: "0", plans: "0" });
  });
  it("отвергает ответ другого кабинета", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => ({ ...financials(), clientId: "999" }), options);
    await expect(store.prepare(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
  });
  it("не принимает от вызывающего кода ставку и готовые запросы", async () => {
    const f = await fixture(), reader = vi.fn(async () => financials()), store = new CampaignFinancialPlans(pool, reader, options);
    await expect(store.prepare(f.owner, { ...f.input, taxBasisPoints: 0, requests: [] })).rejects.toThrow();
    expect(reader).not.toHaveBeenCalled();
  });
  it("сохраняет первоначальный снимок и резерв при устаревании", async () => {
    const f = await fixture(), reader = vi.fn(async () => financials()), store = new CampaignFinancialPlans(pool, reader, options);
    const first = await store.prepare(f.owner, f.input);
    await pool.query("UPDATE businesses SET offer='Изменённое предложение' WHERE id=$1", [f.businessId]);
    const stale = await store.prepare(f.owner, f.input);
    expect(stale.id).toBe(first.id); expect(stale.state).toBe("stale"); expect(stale.snapshot).toEqual(first.snapshot);
    expect(reader).toHaveBeenCalledTimes(1);
    expect(await ledger(f.planId)).toEqual({ reserved: "100000", settled: "0", active: "1", plans: "1" });
  });
  it("ранняя отмена освобождает деньги ровно один раз и позволяет новую подготовку", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => financials(), options);
    const first = await store.prepare(f.owner, f.input);
    const results = await Promise.all([store.cancel(f.owner, first.id), store.cancel(f.owner, first.id)]);
    expect(results.map(result => result.state)).toEqual(["cancelled", "cancelled"]);
    expect((await store.prepare(f.owner, f.input)).state).toBe("cancelled");
    expect(await ledger(f.planId)).toEqual({ reserved: "0", settled: "0", active: "0", plans: "1" });
    const second = await store.prepare(f.owner, { ...f.input, operationId: randomUUID() });
    expect(second.id).not.toBe(first.id);
    expect(await ledger(f.planId)).toEqual({ reserved: "100000", settled: "0", active: "1", plans: "2" });
  });
  it("не освобождает деньги после появления исполнения, даже без отправки", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => financials(), options);
    const result = await store.prepare(f.owner, f.input);
    await new CampaignExecutionStore(pool).prepare(f.owner, { publicationId: f.publication.id, operationId: randomUUID(), campaigns: result.snapshot.requests.map((request, index) => ({ channel: index === 0 ? "search" : "network", request })) });
    await expect(store.cancel(f.owner, result.id)).rejects.toMatchObject({ status: 409 });
    expect(await ledger(f.planId)).toEqual({ reserved: "100000", settled: "0", active: "1", plans: "1" });
  });
  it("база запрещает переписать снимок, владельца и возродить отменённый резерв", async () => {
    const f = await fixture(), store = new CampaignFinancialPlans(pool, async () => financials(), options);
    const result = await store.prepare(f.owner, f.input);
    await expect(pool.query("UPDATE campaign_financial_plans SET snapshot='{}' WHERE id=$1", [result.id])).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE campaign_financial_plans SET owner_id='foreign-owner' WHERE id=$1", [result.id])).rejects.toMatchObject({ code: "23514" });
    await store.cancel(f.owner, result.id);
    await expect(pool.query("UPDATE budget_reservations SET released_at=NULL WHERE id=$1", [result.reservationId])).rejects.toMatchObject({ code: "23514" });
    await expect(pool.query("UPDATE campaign_financial_plans SET cancelled_at=NULL WHERE id=$1", [result.id])).rejects.toMatchObject({ code: "23514" });
  });
  it("исполнитель читает прямой API и не отправляет рекламных изменений", async () => {
    const f = await fixture(), calls: string[] = [];
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      const body = JSON.parse(String(init?.body)); calls.push(`${String(url).split("/").at(-1)}:${body.method}`);
      if (body.method !== "get") throw Error("Advertising mutation is forbidden in preparation");
      if (String(url).endsWith("/clients")) return Response.json({ result: { Clients: [{ ClientId: 123, Login: "financial-fixture", Currency: "RUB", Type: "CLIENT", Archived: "NO", CountryId: 225, VatRate: 22, ForbiddenPlatform: "NONE", AvailableCampaignTypes: ["UNIFIED_CAMPAIGN"], Grants: [] }] } });
      if (String(url).endsWith("/dictionaries")) return Response.json({ result: { Currencies: [{ Currency: "RUB", Properties: [{ Name: "MinDailyBudgetForPeriod", Value: "300000000" }, { Name: "MaxDailyBudgetForPeriod", Value: "10000000000000" }, { Name: "MinimumWeeklySpendLimit", Value: "300000000" }] }] } });
      throw Error("Unexpected platform read");
    });
    vi.useFakeTimers({ now: new Date("2026-11-18T10:00:00Z"), toFake: ["Date"] });
    try {
      const result = await new CampaignExecutor(pool, config, fetcher).prepareFinancialPlan(f.owner, f.input);
      expect(result.canSpend).toBe(false);
      expect(calls).toEqual(["clients:get", "clients:get", "dictionaries:get"]);
    } finally { vi.useRealTimers(); }
  });
});
