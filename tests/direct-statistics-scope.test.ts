import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication } from "../src/server/campaigns/publications";
import { DirectStatisticsScope } from "../src/server/statistics/direct-scope";

let pool: Pool;
const owners: string[] = [];
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 3 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => {
  if (pool) {
    await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]);
    await pool.end();
  }
}, 30000);

async function fixture() {
  const owner = `statistics-${randomUUID()}`, businessId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())', [owner, "Statistics fixture", `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовая студия", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','statistics-fixture','RUB','CLIENT','connected','private-statistics-fixture',now())", [owner, randomUUID()]);
  return { owner, businessId, budgetIndex: 0, scope: new DirectStatisticsScope(pool) };
}

async function campaign(f: Awaited<ReturnType<typeof fixture>>, providerId: number | null = 1001, state = "verified", proof?: unknown) {
  const planId = randomUUID(), draftId = randomUUID(), executionId = randomUUID(), stepId = randomUUID();
  const firstDay = Date.now() + (2 + f.budgetIndex++ * 7) * 86400000;
  const startsOn = new Date(firstDay).toISOString().slice(0, 10);
  const endsOn = new Date(firstDay + 6 * 86400000).toISOString().slice(0, 10);
  await createBudget(pool, f.owner, f.businessId, { id: planId, amountRubles: "5000", startsOn, endsOn });
  const draft = await saveDraft(pool, f.owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Йога для начинающих"], texts: ["Занятия по записи на сайте."], href: "https://example.test" } });
  const approved = await approveDraft(pool, f.owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
  const connection = (await pool.query<{ id: string }>("SELECT id FROM direct_connections WHERE owner_id=$1", [f.owner])).rows[0]!;
  const publication = await preparePublication(pool, f.owner, { draftId, expectedRevision: approved.revision, connectionId: connection.id, operationId: randomUUID() });
  await pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash) SELECT $1,owner_id,id,$2,source_hash,connection_id,connection_version,repeat('a',64) FROM campaign_publications WHERE id=$3", [executionId, randomUUID(), publication.id]);
  const dispatched = !["prepared", "cancelled"].includes(state);
  const verification = proof === undefined ? (state === "verified" ? { id: providerId, matchesRequest: true, state: "OFF" } : null) : proof;
  await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash,state,provider_id,dispatch_id,dispatched_at,verification) VALUES($1,$2,0,'search','create_campaign','statistics-fixture','{}',repeat('b',64),$3,$4,$5,$6,$7)", [stepId, executionId, state, providerId, dispatched ? randomUUID() : null, dispatched ? new Date() : null, verification === null ? null : JSON.stringify(verification)]);
  return { planId, executionId, stepId, publicationId: publication.id };
}

describe("Принадлежность кампаний для расходов на настоящей PostgreSQL", () => {
  it("отличает пустой журнал от нулевого расхода и не выдаёт весь кабинет", async () => {
    const f = await fixture();
    const result = await f.scope.read(f.owner, f.businessId);
    expect(result).toMatchObject({ state: "empty", campaignIds: [], canReadReport: false, reasons: [] });
    expect(result).not.toHaveProperty("totals");
    expect(result.sourceHash).toMatch(/^[a-f0-9]{64}$/);
  }, 30000);

  it("собирает уникальные номера из разных бюджетов, включая неактивные исполнения", async () => {
    const f = await fixture();
    const older = await campaign(f, 1005);
    await pool.query("UPDATE campaign_executions SET active=false,cancel_requested=true WHERE id=$1", [older.executionId]);
    await campaign(f, 1001);
    await campaign(f, 1005);
    const result = await f.scope.read(f.owner, f.businessId);
    expect(result).toMatchObject({ state: "ready", campaignIds: [1001, 1005], canReadReport: true, reasons: [] });
    expect(await f.scope.read(f.owner, f.businessId)).toEqual(result);
  }, 30000);

  it("не смешивает бизнесы и не открывает чужому владельцу даже наличие бизнеса", async () => {
    const first = await fixture(), second = await fixture();
    await campaign(first, 1001); await campaign(second, 2001);
    expect((await first.scope.read(first.owner, first.businessId)).campaignIds).toEqual([1001]);
    await expect(first.scope.read(second.owner, first.businessId)).rejects.toMatchObject({ status: 404 });
    await expect(first.scope.read(first.owner, randomUUID())).rejects.toMatchObject({ status: 404 });
  }, 30000);

  it.each(["prepared", "cancelled", "rejected"])("не считает не созданным объектом шаг %s", async state => {
    const f = await fixture(); await campaign(f, null, state);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "empty", campaignIds: [], canReadReport: false });
  }, 30000);

  it.each(["dispatch_possible", "applied", "unknown"])("не выдаёт неполный общий расход при %s", async state => {
    const f = await fixture(); await campaign(f, 1001); await campaign(f, state === "applied" ? 1002 : null, state);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", campaignIds: [], canReadReport: false, reasons: ["unresolved_campaigns"] });
  }, 30000);

  it("не игнорирует новое неразобранное наблюдение у проверенной кампании", async () => {
    const f = await fixture(), root = await campaign(f);
    const first = await f.scope.read(f.owner, f.businessId);
    await pool.query("UPDATE campaign_execution_steps SET observations_pending=true WHERE id=$1", [root.stepId]);
    const next = await f.scope.read(f.owner, f.businessId);
    expect(next).toMatchObject({ state: "blocked", campaignIds: [], reasons: ["unresolved_campaigns"] });
    expect(next.sourceHash).not.toBe(first.sourceHash);
  }, 30000);

  it.each([
    { id: 1002, matchesRequest: true, state: "OFF" },
    { id: 1001, matchesRequest: false, state: "OFF" },
    {},
  ])("отвергает неподходящее доказательство %j", async proof => {
    const f = await fixture(); await campaign(f, 1001, "verified", proof);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", campaignIds: [], reasons: ["unresolved_campaigns"] });
  }, 30000);

  it("не теряет старую кампанию при новой версии разрешения того же кабинета", async () => {
    const f = await fixture(); await campaign(f);
    const first = await f.scope.read(f.owner, f.businessId);
    await pool.query("UPDATE direct_connections SET id=$2,tokens_envelope='replacement-private-fixture' WHERE owner_id=$1", [f.owner, randomUUID()]);
    const next = await f.scope.read(f.owner, f.businessId);
    expect(next).toMatchObject({ state: "ready", campaignIds: [1001] });
    expect(next.sourceHash).not.toBe(first.sourceHash);
    expect(next.connection!.connectionVersion).not.toBe(first.connection!.connectionVersion);
  }, 30000);

  it("не скрывает кампании прежнего другого кабинета новым подключением", async () => {
    const f = await fixture(); await campaign(f);
    await pool.query("UPDATE direct_connections SET client_id='456' WHERE owner_id=$1", [f.owner]);
    await campaign(f, 2001);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", campaignIds: [], reasons: ["different_account"] });
  }, 30000);

  it("отвергает отключённое и истёкшее разрешение", async () => {
    const f = await fixture(); await campaign(f);
    await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", campaignIds: [], reasons: ["direct_disconnected"] });
    await pool.query("UPDATE direct_connections SET status='connected',tokens_envelope='replacement-private-fixture',token_expires_at=now()-interval '1 minute' WHERE owner_id=$1", [f.owner]);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", campaignIds: [], reasons: ["direct_expired"] });
  }, 30000);

  it("не читает отчёт при отсутствии подключения или другой валюте", async () => {
    const f = await fixture();
    await pool.query("UPDATE direct_connections SET currency='USD' WHERE owner_id=$1", [f.owner]);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", reasons: ["unsupported_currency"], campaignIds: [] });
    await pool.query("DELETE FROM direct_connections WHERE owner_id=$1", [f.owner]);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", reasons: ["direct_disconnected"], campaignIds: [] });
  }, 30000);

  it("сохраняет точный предельный номер кампании и не меняет денежные записи", async () => {
    const f = await fixture(), root = await campaign(f, Number.MAX_SAFE_INTEGER);
    const before = (await pool.query("SELECT reserved_kopecks::text,settled_kopecks::text,(SELECT count(*) FROM audit_events WHERE owner_id=$2)::int AS events FROM budget_plans WHERE id=$1", [root.planId, f.owner])).rows;
    expect((await f.scope.read(f.owner, f.businessId)).campaignIds).toEqual([Number.MAX_SAFE_INTEGER]);
    expect((await pool.query("SELECT reserved_kopecks::text,settled_kopecks::text,(SELECT count(*) FROM audit_events WHERE owner_id=$2)::int AS events FROM budget_plans WHERE id=$1", [root.planId, f.owner])).rows).toEqual(before);
  }, 30000);

  it("прекращает полный отчёт при превышении ограниченного журнала", async () => {
    const f = await fixture(), root = await campaign(f);
    await pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash,active) SELECT gen_random_uuid(),owner_id,publication_id,gen_random_uuid(),source_hash,connection_id,connection_version,request_hash,false FROM campaign_executions CROSS JOIN generate_series(1,10000) WHERE id=$1", [root.executionId]);
    await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash) SELECT gen_random_uuid(),id,0,'search','create_campaign','limit-fixture','{}',repeat('b',64) FROM campaign_executions WHERE publication_id=$1 AND id<>$2", [root.publicationId, root.executionId]);
    expect(await f.scope.read(f.owner, f.businessId)).toMatchObject({ state: "blocked", campaignIds: [], reasons: ["inventory_limit"] });
  }, 30000);

  it("отвергает неправильный номер бизнеса до чтения", async () => {
    const f = await fixture();
    await expect(f.scope.read(f.owner, "not-a-business")).rejects.toMatchObject({ status: 400 });
  }, 30000);
});
