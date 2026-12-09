import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication } from "../src/server/campaigns/publications";
import { DirectStatisticsCycles } from "../src/server/statistics/direct-cycles";

let pool: Pool;
const owner = `report-cycles-${randomUUID()}`, other = `report-other-${randomUUID()}`, businessId = randomUUID();
let clock = new Date("2026-11-18T00:00:00Z");
let store: DirectStatisticsCycles;
let day = 0;
const input = () => ({ businessId, startsOn: `2026-11-${String(++day).padStart(2, "0")}`, endsOn: `2026-11-${String(day).padStart(2, "0")}` });
const snapshot = (costKopecks = "9007199254740993") => ({
  fetchedAt: clock.toISOString(), includesVAT: true as const, includesSubscriptionDiscount: true as const,
  preliminary: true as const, totals: { impressions: "100", clicks: "2", costKopecks },
});

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 4 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  for (const id of [owner, other]) await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())', [id, "Report test", `${id}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовая студия", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "По записи" });
  const connectionId = randomUUID(), planId = randomUUID(), draftId = randomUUID(), executionId = randomUUID();
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','report-test','RUB','CLIENT','connected','private-test',now())", [owner, connectionId]);
  const startsOn = new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10);
  const endsOn = new Date(Date.now() + 8 * 86400000).toISOString().slice(0, 10);
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "5000", startsOn, endsOn });
  const draft = await saveDraft(pool, owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Йога для начинающих"], texts: ["Занятия по записи на сайте."], href: "https://example.test" } });
  const approved = await approveDraft(pool, owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: approved.revision, connectionId, operationId: randomUUID() });
  await pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash) SELECT $1,owner_id,id,$2,source_hash,connection_id,connection_version,repeat('a',64) FROM campaign_publications WHERE id=$3", [executionId, randomUUID(), publication.id]);
  await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash,state,provider_id,dispatch_id,dispatched_at,verification) VALUES($1,$2,0,'search','create_campaign','report-test','{}',repeat('b',64),'verified',1001,$3,now(),$4)", [randomUUID(), executionId, randomUUID(), JSON.stringify({ id: 1001, matchesRequest: true, state: "OFF" })]);
  store = new DirectStatisticsCycles(pool, () => clock);
}, 60000);

afterEach(() => { clock = new Date("2026-11-18T00:00:00Z"); });
afterAll(async () => {
  if (pool) {
    await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, other]]);
    await pool.end();
  }
}, 30000);

describe("Сохранённые обновления отчётов на настоящей PostgreSQL", () => {
  it("объединяет одновременные подготовки и выдаёт работу только одному обработчику", async () => {
    const period = input();
    const ids = await Promise.all([store.prepare(owner, period), store.prepare(owner, period)]);
    expect(ids[0]).toBe(ids[1]);
    const claims = await Promise.all([store.claim(owner, ids[0]), store.claim(owner, ids[0])]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({ cycleId: ids[0], specification: { campaignIds: [1001], currency: "RUB", connection: { clientId: "123" } } });
  });

  it("после перезапуска сохраняет номер и не повторяет запрос до разрешённого времени", async () => {
    const period = input(), id = await store.prepare(owner, period), claim = await store.claim(owner, id);
    await store.settle(owner, id, claim!.leaseId, { state: "pending", retryAfterSeconds: 30 });
    const restarted = new DirectStatisticsCycles(pool, () => clock);
    expect(await restarted.prepare(owner, period)).toBe(id);
    clock = new Date(clock.getTime() + 29999);
    expect(await restarted.claim(owner, id)).toBeNull();
    clock = new Date(clock.getTime() + 1);
    expect(await restarted.claim(owner, id)).toMatchObject({ cycleId: id, specification: claim!.specification });
  });

  it("возвращает право обработки после сбоя и отвергает ответ прежнего обработчика", async () => {
    const id = await store.prepare(owner, input()), first = await store.claim(owner, id);
    clock = new Date(clock.getTime() + 60000);
    const second = await store.claim(owner, id);
    expect(second!.leaseId).not.toBe(first!.leaseId);
    await expect(store.settle(owner, id, first!.leaseId, { state: "ready", snapshot: snapshot() })).rejects.toThrow("Срок обработки");
    await store.settle(owner, id, second!.leaseId, { state: "ready", snapshot: snapshot() });
  });

  it("хранит точные суммы, сохраняет предыдущий снимок и заменяет итог вместо сложения", async () => {
    const period = input(), id = await store.prepare(owner, period), claim = await store.claim(owner, id);
    await store.settle(owner, id, claim!.leaseId, { state: "ready", snapshot: snapshot() });
    expect((await store.read(owner, period)).latest!.snapshot!.totals.costKopecks).toBe("9007199254740993");
    clock = new Date(clock.getTime() + 1);
    const nextId = await store.prepare(owner, period);
    expect(nextId).not.toBe(id);
    const next = await store.claim(owner, nextId);
    await store.settle(owner, nextId, next!.leaseId, { state: "pending", retryAfterSeconds: 1, providerError: true });
    expect((await store.read(owner, period)).previousSnapshot!.totals.costKopecks).toBe("9007199254740993");
    clock = new Date(clock.getTime() + 1000);
    const retry = await store.claim(owner, nextId);
    await store.settle(owner, nextId, retry!.leaseId, { state: "ready", snapshot: snapshot("0") });
    expect((await store.read(owner, period)).latest!.snapshot!.totals.costKopecks).toBe("0");
  });

  it("завершает просроченную работу явной ошибкой и создаёт новый номер", async () => {
    const period = input(), id = await store.prepare(owner, period);
    clock = new Date(clock.getTime() + 900000);
    expect(await store.claim(owner, id)).toBeNull();
    expect((await store.read(owner, period)).latest).toMatchObject({ state: "failed", reason: "report_expired", snapshot: null });
    expect(await store.prepare(owner, period)).not.toBe(id);
  });

  it("не разрешает читать, получать или завершать чужую работу", async () => {
    const period = input(), id = await store.prepare(owner, period), claim = await store.claim(owner, id);
    await expect(store.read(other, period)).rejects.toThrow("Бизнес не найден");
    await expect(store.claim(other, id)).rejects.toThrow("Обновление не найдено");
    await expect(store.settle(other, id, claim!.leaseId, { state: "ready", snapshot: snapshot() })).rejects.toThrow("Обновление не найдено");
  });

  it("отвергает неверную задержку и неточную сумму без завершения работы", async () => {
    const period = input(), id = await store.prepare(owner, period), claim = await store.claim(owner, id);
    await expect(store.settle(owner, id, claim!.leaseId, { state: "pending", retryAfterSeconds: 0 })).rejects.toThrow("Некорректная задержка");
    await expect(store.settle(owner, id, claim!.leaseId, { state: "ready", snapshot: snapshot("1.5") })).rejects.toThrow("неполную статистику");
    expect((await store.read(owner, period)).latest).toMatchObject({ state: "pending", snapshot: null });
  });

  it("запрещает переписать исходные параметры и уже полученный результат в базе", async () => {
    const id = await store.prepare(owner, input()), claim = await store.claim(owner, id);
    await expect(pool.query("UPDATE direct_statistics_cycles SET source_hash=repeat('f',64) WHERE id=$1", [id])).rejects.toMatchObject({ code: "23514" });
    await store.settle(owner, id, claim!.leaseId, { state: "ready", snapshot: snapshot() });
    await expect(pool.query("UPDATE direct_statistics_cycles SET snapshot='{}' WHERE id=$1", [id])).rejects.toMatchObject({ code: "23514" });
  });

  it("не меняет денежные резервы и подтверждённые расходы", async () => {
    const readMoney = async () => (await pool.query("SELECT to_jsonb(p) AS budget,(SELECT jsonb_agg(r ORDER BY r.id) FROM budget_reservations r WHERE r.plan_id=p.id) AS reservations FROM budget_plans p WHERE owner_id=$1 ORDER BY p.id", [owner])).rows;
    const before = await readMoney(), id = await store.prepare(owner, input()), claim = await store.claim(owner, id);
    await store.settle(owner, id, claim!.leaseId, { state: "ready", snapshot: snapshot("100") });
    expect(await readMoney()).toEqual(before);
  });

  it("после смены подключения не принимает прежний ответ и не выдаёт его как актуальный", async () => {
    const period = input(), id = await store.prepare(owner, period), claim = await store.claim(owner, id);
    await pool.query("UPDATE direct_connections SET tokens_envelope=$2 WHERE owner_id=$1", [owner, `renewed-${randomUUID()}`]);
    await expect(store.settle(owner, id, claim!.leaseId, { state: "ready", snapshot: snapshot() })).rejects.toThrow("Кабинет или список");
    expect((await store.read(owner, period)).latest).toBeNull();
    expect(await store.prepare(owner, period)).not.toBe(id);
  });
});

it("сохраняет полный запрос и формат денег до выдачи обработчику", async () => {
  const period = input(), id = await store.prepare(owner, period);
  const row = (await pool.query<{ specification: { report?: unknown } }>("SELECT specification FROM direct_statistics_cycles WHERE id=$1 AND owner_id=$2", [id, owner])).rows[0]!;
  expect(row.specification.report).toMatchObject({
    version: 1, cycleId: id, request: { startsOn: period.startsOn, endsOn: period.endsOn, currency: "RUB", campaignIds: [1001] },
    params: { ReportName: expect.stringMatching(/^shturman-cost-v1-[a-f0-9]{32}$/), FieldNames: ["Impressions", "Clicks", "Cost"], IncludeVAT: "YES", IncludeSubscriptionDiscount: "YES" },
    transport: { version: 1, headers: { returnMoneyInMicros: "true", skipReportHeader: "true", skipReportSummary: "true" } },
  });
  const claim = await store.claim(owner, id);
  expect(claim!.specification).toHaveProperty("report", row.specification.report);
});
