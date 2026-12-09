import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication } from "../src/server/campaigns/publications";
import { encryptToken } from "../src/server/auth/token-crypto";
import { DirectStatisticsScope } from "../src/server/statistics/direct-scope";
import { DirectStatisticsService } from "../src/server/statistics/direct";

let pool: Pool, clock: Date, fetcher: ReturnType<typeof createFetcher>, replies: Response[], onReport: (() => Promise<void>) | null;
const owners: string[] = [], accounts = new Map<string, { clientId: number; login: string }>();
const config = { clientId: "statistics-fixture", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
function createFetcher() {
  return vi.fn<typeof fetch>(async (input, options) => {
    const account = accounts.get(new Headers(options?.headers).get("Authorization")?.replace(/^Bearer /, "") ?? "");
    if (!account) throw Error("Unknown fixture token");
    const url = new URL(String(input));
    if (url.pathname.endsWith("/clients")) {
      const body = JSON.parse(String(options?.body));
      expect(body.method).toBe("get");
      return Response.json({ result: { Clients: [{ ClientId: account.clientId, Login: account.login, Currency: "RUB", Type: "CLIENT", Archived: "NO" }] } });
    }
    if (url.pathname.endsWith("/reports")) {
      await onReport?.();
      return replies.shift() ?? new Response(`Impressions\tClicks\tCost\n4\t2\t${account.clientId * 10000}\n`);
    }
    throw Error("Unexpected advertising operation");
  });
}
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
beforeEach(() => { clock = new Date("2026-11-18T10:00:00Z"); replies = []; onReport = null; accounts.clear(); fetcher = createFetcher(); });
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture(native = true, active = false) {
  const owner = `statistics-service-${randomUUID()}`, businessId = randomUUID(), connectionId = randomUUID(), planId = randomUUID(); owners.push(owner);
  const token = `fixture-${owner}`, account = { clientId: 123 + accounts.size, login: `statistics-${accounts.size}` };
  accounts.set(token, account);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Statistics test\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовая студия", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
  const envelope = encryptToken(JSON.stringify({ accessToken: token }), `${owner}:direct:tokens:${connectionId}`, config.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,$3,$4,'RUB','CLIENT','connected',$5,now())", [owner, connectionId, String(account.clientId), account.login, envelope]);
  const startsOn = active ? "2026-11-17" : "2026-11-01", endsOn = active ? "2026-11-24" : "2026-11-07";
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "5000", startsOn, endsOn });
  const campaignId = account.clientId + 1000;
  if (native) {
    const draftId = randomUUID(), executionId = randomUUID();
    const draft = await saveDraft(pool, owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Йога для начинающих"], texts: ["Занятия по записи на сайте."], href: "https://example.test" } });
    const approved = await approveDraft(pool, owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
    const publication = await preparePublication(pool, owner, { draftId, expectedRevision: approved.revision, connectionId, operationId: randomUUID() });
    await pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash) SELECT $1,owner_id,id,$2,source_hash,connection_id,connection_version,repeat('a',64) FROM campaign_publications WHERE id=$3", [executionId, randomUUID(), publication.id]);
    await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash,state,provider_id,dispatch_id,dispatched_at,verification) VALUES($1,$2,0,'search','create_campaign','service-fixture','{}',repeat('b',64),'verified',$3,$4,now(),$5)", [randomUUID(), executionId, campaignId, randomUUID(), JSON.stringify({ id: campaignId, matchesRequest: true, state: "OFF" })]);
  }
  const service = new DirectStatisticsService(pool, config, fetcher, () => clock);
  const period = { businessId, startsOn, endsOn: active ? "2026-11-18" : endsOn };
  return { owner, businessId, connectionId, planId, campaignId, account, service, period };
}

describe("Постоянное чтение расходов без денежных операций", () => {
  it("не запрашивает весь кабинет при пустом журнале и не выдаёт чужой бизнес", async () => {
    const f = await fixture(false);
    expect(await f.service.refresh(f.owner, f.period)).toMatchObject({ state: "no_campaigns", snapshot: null, cycleId: null });
    await expect(f.service.view(`other-${f.owner}`, f.period)).rejects.toMatchObject({ status: 404 });
    expect(await f.service.workNext()).toBe(false);
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("сохраняет обновление до сети и соблюдает задержки 201, 202 и готового ответа", async () => {
    const f = await fixture();
    const initial = await f.service.refresh(f.owner, f.period);
    expect(initial).toMatchObject({ state: "pending", snapshot: null, canReleaseBudget: false });
    expect(fetcher).not.toHaveBeenCalled();
    replies.push(new Response(null, { status: 201, headers: { retryIn: "4" } }), new Response(null, { status: 202, headers: { retryIn: "7" } }));
    await f.service.workNext();
    expect(await f.service.workNext()).toBe(false);
    clock = new Date(clock.getTime() + 4000); await f.service.workNext();
    clock = new Date(clock.getTime() + 7000); await f.service.workNext();
    expect(await f.service.view(f.owner, f.period)).toMatchObject({ state: "ready", cycleId: initial.cycleId, snapshot: { totals: { impressions: "4", clicks: "2", costKopecks: "123" } }, canReleaseBudget: false });
    const reportCalls = fetcher.mock.calls.filter(([url]) => String(url).endsWith("/reports"));
    expect(reportCalls).toHaveLength(3);
    expect(new Set(reportCalls.map(([, options]) => options?.body)).size).toBe(1);
    expect(JSON.parse(String(reportCalls[0]![1]?.body)).params.SelectionCriteria.Filter).toEqual([{ Field: "CampaignId", Operator: "IN", Values: [String(f.campaignId)] }]);
    expect((await pool.query("SELECT reserved_kopecks::text reserved,settled_kopecks::text settled FROM budget_plans WHERE id=$1", [f.planId])).rows[0]).toEqual({ reserved: "0", settled: "0" });
  });

  it("повторяет временную ошибку тем же отчётом без раннего запроса", async () => {
    const f = await fixture(); await f.service.refresh(f.owner, f.period);
    replies.push(new Response(null, { status: 503 }));
    await f.service.workNext();
    expect(await f.service.view(f.owner, f.period)).toMatchObject({ state: "pending", reasons: ["provider_error"], snapshot: null });
    const calls = fetcher.mock.calls.length;
    clock = new Date(clock.getTime() + 29999); expect(await f.service.workNext()).toBe(false); expect(fetcher).toHaveBeenCalledTimes(calls);
    clock = new Date(clock.getTime() + 1); await f.service.workNext();
    expect(await f.service.view(f.owner, f.period)).toMatchObject({ state: "ready", snapshot: { totals: { costKopecks: "123" } } });
  });

  it("не перестраивает старую неполную запись и позволяет новое обновление после отказа", async () => {
    const f = await fixture(), scope = await new DirectStatisticsScope(pool).read(f.owner, f.businessId), id = randomUUID();
    const specification = { startsOn: f.period.startsOn, endsOn: f.period.endsOn, currency: "RUB", campaignIds: [f.campaignId], connection: scope.connection };
    await pool.query("INSERT INTO direct_statistics_cycles(id,owner_id,business_id,starts_on,ends_on,source_hash,specification,state,created_at,deadline_at,next_check_at) VALUES($1,$2,$3,$4,$5,$6,$7,'pending',$8,$9,$8)", [id, f.owner, f.businessId, f.period.startsOn, f.period.endsOn, scope.sourceHash, JSON.stringify(specification), clock, new Date(clock.getTime() + 900000)]);
    expect(await f.service.workNext()).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await f.service.view(f.owner, f.period)).toMatchObject({ state: "failed", cycleId: id, reasons: ["provider_error"] });
    const next = await f.service.refresh(f.owner, f.period);
    expect(next.state).toBe("pending"); expect(next.cycleId).not.toBe(id);
  });

  it("закрывает устаревшую работу без сети и не блокирует другого владельца", async () => {
    const first = await fixture(), second = await fixture();
    const initial = await first.service.refresh(first.owner, first.period);
    clock = new Date(clock.getTime() + 1); await second.service.refresh(second.owner, second.period);
    await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [first.owner]);
    expect(await first.service.workNext()).toBe(true);
    expect(fetcher).not.toHaveBeenCalled();
    expect((await pool.query("SELECT state FROM direct_statistics_cycles WHERE id=$1", [initial.cycleId])).rows[0].state).toBe("failed");
    expect(await first.service.workNext()).toBe(true);
    expect(await second.service.view(second.owner, second.period)).toMatchObject({ state: "ready", snapshot: { totals: { costKopecks: "124" } } });
  });

  it("не сохраняет ответ после смены разрешения во время сетевого чтения", async () => {
    const f = await fixture(); const initial = await f.service.refresh(f.owner, f.period);
    onReport = async () => { await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]); };
    await f.service.workNext();
    expect(await f.service.view(f.owner, f.period)).toMatchObject({ state: "blocked", snapshot: null, reasons: ["direct_disconnected"] });
    expect((await pool.query("SELECT state FROM direct_statistics_cycles WHERE id=$1", [initial.cycleId])).rows[0].state).not.toBe("ready");
    const calls = fetcher.mock.calls.length;
    clock = new Date(clock.getTime() + 60000); await f.service.workNext();
    expect(fetcher).toHaveBeenCalledTimes(calls);
  });

  it("автоматически готовит свежие отчёты действующих бюджетов и сохраняет прежний итог при ожидании", async () => {
    const f = await fixture(true, true);
    expect(await f.service.scheduleActiveBudgets()).toBe(1);
    expect(await f.service.scheduleActiveBudgets()).toBe(0);
    expect(fetcher).not.toHaveBeenCalled();
    await f.service.workNext();
    const ready = await f.service.view(f.owner, f.period);
    expect(ready.state).toBe("ready");
    clock = new Date(clock.getTime() + 300001);
    expect(await f.service.scheduleActiveBudgets()).toBe(1);
    const pending = await f.service.view(f.owner, f.period);
    expect(pending).toMatchObject({ state: "pending", snapshot: ready.snapshot });
    expect(pending.cycleId).not.toBe(ready.cycleId);
  });
});
