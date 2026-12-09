import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { AnalyticsOperations } from "../src/server/analytics/operations";
import { AnalyticsSetup, analyticsCommand } from "../src/server/analytics/setup";
import { analyticsOperation, checkOperationScope } from "../src/lib/analytics-setup";

const config = { clientId: "fixture-app", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
const owners: string[] = []; let pool: Pool;
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString: database, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });

async function fixture() {
  const owner = randomUUID(), business = randomUUID(), sourceId = randomUUID(), id = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Paid goal fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Уход','Город','https://salon.example.test','Услуги')", [business, owner]);
  const envelope = encryptToken(JSON.stringify({ accessToken: "fixture-private-paid-goal-token" }), `${owner}:metrika:${business}:tokens:${sourceId}`, config.encryptionKey);
  await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,token_expires_at,verified_at) VALUES($1,$2,$3,81,'Мой сайт','salon.example.test','Europe/Moscow','own','connected',$4,now()+interval '1 hour',now())", [business, owner, sourceId, envelope]);
  const goals: Array<{ id: number; name: string; type: string; conditions: Array<{ type: string; url: string }> }> = [];
  const writes: unknown[] = [], provider = { loseAfterCreate: false };
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === "POST") {
      if (path !== "/management/v1/counter/81/goals") throw Error("Unexpected paid goal mutation");
      const body = JSON.parse(String(init.body)); writes.push(body); const goal = { ...body.goal, id: 101 }; goals.push(goal);
      if (provider.loseAfterCreate) throw Error("Private response lost");
      return Response.json({ goal });
    }
    if (path === "/management/v1/counter/81/goals") return Response.json({ goals });
    if (path === "/management/v1/counter/81") return Response.json({ counter: { id: 81, name: "Мой сайт", site2: { site: "salon.example.test" }, status: "Active", permission: "own", time_zone_name: "Europe/Moscow", code: "<script>fixture</script>", autogoals_enabled: false, code_options: { visor: 0, clickmap: 0 } } });
    throw Error("Unexpected paid goal read");
  });
  return { owner, business, sourceId, id, goals, writes, provider, fetcher, input: { id, sourceId, kind: "paid_goal" as const }, operations: new AnalyticsOperations(pool, config), setup: new AnalyticsSetup(pool, config, fetcher) };
}

describe("Отдельная цель подтверждённого нового клиента", () => {
  it("принимает отдельное назначение во входной схеме", () => {
    expect(analyticsCommand.safeParse({ id: randomUUID(), sourceId: randomUUID(), kind: "paid_goal" }).success).toBe(true);
  });
  it("сохраняет отдельное событие, не подменяя цель обращения", async () => {
    const f = await fixture(), paid = await f.operations.prepare(f.owner, f.business, f.input);
    expect(paid.kind).toBe("paid_goal"); expect(paid.eventName).toBe(`shturman_first_paid_${f.business.replaceAll("-", "")}`);
    const saved = (await pool.query("SELECT request_input,request_payload FROM analytics_operations WHERE id=$1", [f.id])).rows[0];
    expect(saved.request_input.name).toBe("Первый оплаченный новый клиент — Штурман");
    expect(saved.request_payload.goal.conditions).toEqual([{ type: "exact", url: paid.eventName }]);
    const lead = await f.operations.prepare(f.owner, f.business, { ...f.input, id: randomUUID(), kind: "lead_goal" });
    expect(lead.eventName).toBe(`shturman_lead_${f.business.replaceAll("-", "")}`);
    expect(lead.eventName).not.toBe(paid.eventName);
  });
  it("создаёт и проверяет цель через настоящий код клиента без отправки оплат", async () => {
    const f = await fixture(), result = await f.setup.run(f.owner, f.business, f.input);
    expect(result).toEqual(expect.objectContaining({ state: "verified", kind: "paid_goal", counterId: 81, providerId: 101 }));
    expect(f.writes).toHaveLength(1);
    expect(f.goals).toEqual([expect.objectContaining({ conditions: [{ type: "exact", url: `shturman_first_paid_${f.business.replaceAll("-", "")}` }] })]);
    expect(await f.setup.run(f.owner, f.business, f.input)).toEqual(result);
    expect(f.writes).toHaveLength(1);
  });
  it("после потери ответа сверяет существующую цель без второго создания", async () => {
    const f = await fixture(); f.provider.loseAfterCreate = true;
    expect((await f.setup.run(f.owner, f.business, f.input)).state).toBe("unknown");
    f.provider.loseAfterCreate = false;
    expect((await f.setup.run(f.owner, f.business, f.input)).state).toBe("verified");
    expect(f.writes).toHaveLength(1);
  });
  it("не создаёт вторую цель при двух совпадающих событиях", async () => {
    const f = await fixture(), event = `shturman_first_paid_${f.business.replaceAll("-", "")}`;
    for (const id of [101, 102]) f.goals.push({ id, name: "Первый оплаченный новый клиент — Штурман", type: "action", conditions: [{ type: "exact", url: event }] });
    expect((await f.setup.run(f.owner, f.business, f.input)).state).toBe("conflict"); expect(f.writes).toHaveLength(0);
  });
  it("хранит оплату отдельно от списка настройки обращений", async () => {
    const f = await fixture(); await f.operations.prepare(f.owner, f.business, f.input);
    expect(await f.setup.list(f.owner, f.business)).toEqual([]);
    expect(await f.operations.list(f.owner, f.business)).toEqual([expect.objectContaining({ kind: "paid_goal" })]);
  });
  it("чужой владелец не получает доступ к подготовке", async () => {
    const f = await fixture(); await expect(f.operations.prepare(randomUUID(), f.business, f.input)).rejects.toThrow();
    expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("не меняет назначение ранее подготовленной операции", async () => {
    const f = await fixture(); await f.operations.prepare(f.owner, f.business, f.input);
    await expect(f.operations.prepare(f.owner, f.business, { ...f.input, kind: "lead_goal" })).rejects.toThrow();
    await expect(pool.query("UPDATE analytics_operations SET kind='lead_goal' WHERE id=$1", [f.id])).rejects.toThrow();
  });
  it("проверяет бизнес и тип события в публичном результате", async () => {
    const f = await fixture(), operation = analyticsOperation.parse(await f.operations.prepare(f.owner, f.business, f.input));
    const context = { businessId: f.business, sourceId: f.sourceId, website: "https://salon.example.test", kind: "paid_goal" as const, counterId: 81 };
    expect(checkOperationScope(operation, context)).toEqual(operation);
    expect(() => checkOperationScope({ ...operation, eventName: `shturman_lead_${f.business.replaceAll("-", "")}` }, context)).toThrow();
    expect(() => checkOperationScope(operation, { ...context, businessId: randomUUID() })).toThrow();
  });
});
