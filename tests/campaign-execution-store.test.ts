import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, describe, it, expect } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication } from "../src/server/campaigns/publications";
import { CampaignExecutionStore } from "../src/server/campaigns/execution-store";

let pool: Pool, store: CampaignExecutionStore;
const owners: string[] = [];
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 6 }); store = new CampaignExecutionStore(pool);
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });
const request = (channel: "search" | "network" = "search") => {
  const enabled = { BiddingStrategyType: "WB_MAXIMUM_CLICKS", WbMaximumClicks: { CustomPeriodBudget: { SpendLimit: 300000000, StartDate: "2030-01-01", EndDate: "2030-01-07", AutoContinue: "NO" } } };
  const disabled = { BiddingStrategyType: "SERVING_OFF" };
  return { Campaigns: [{ Name: "Проверочная кампания", StartDate: "2030-01-01", EndDate: "2030-01-07", TimeZone: "Europe/Moscow", UnifiedCampaign: { BiddingStrategy: { Search: channel === "search" ? enabled : disabled, Network: channel === "network" ? enabled : disabled }, CounterIds: { Items: [123456] }, AttributionModel: "AUTO", Settings: [] } }] };
};
async function fixture(geography = true) {
  const owner = randomUUID(), businessId = randomUUID(), planId = randomUUID(), draftId = randomUUID(), connectionId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Execution fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовый салон", services: "Маникюр и уход", city: "Екатеринбург", website: "https://example.test", offer: "Уход за руками по записи" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  await saveDraft(pool, owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Маникюр и уход"], texts: ["Запись на сайте."], href: "https://example.test" } });
  await approveDraft(pool, owner, { id: draftId, expectedRevision: 1, operationId: randomUUID() });
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','fixture-execution','RUB','CLIENT','connected','execution-private-envelope',now())", [owner, connectionId]);
  if (geography) await pool.query("INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) SELECT $1,$2,1,publication_version,$3 FROM direct_connections WHERE owner_id=$2", [businessId, owner, JSON.stringify([{ id: 54, name: "Екатеринбург", parents: [] }])]);
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: 2, connectionId, operationId: randomUUID() });
  const input = { publicationId: publication.id, operationId: randomUUID(), campaigns: [{ channel: "search" as const, request: request() }] };
  return { owner, businessId, planId, draftId, publication, input };
}
async function ready() {
  const f = await fixture(), execution = await store.prepare(f.owner, f.input), claim = await store.claim(f.owner, execution.id);
  return { ...f, execution, token: claim.leaseToken, create: execution.steps[0]!, stop: execution.steps[1]! };
}
async function created(f: Awaited<ReturnType<typeof ready>>) {
  const sent = await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
  await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "applied", id: 1001 });
  await store.settle(f.owner, f.execution.id, f.create.id, f.token);
  await store.verify(f.owner, f.execution.id, f.create.id, f.token, { id: 1001, matchesRequest: true, state: "OFF" });
  return sent;
}

describe("Журнал создания рекламы на PostgreSQL", () => {
  it("сохраняет шаги и маркер без расхода, отправки и секретов", async () => {
    const f = await fixture(), result = await store.prepare(f.owner, f.input);
    expect(result.steps.map(step => step.state)).toEqual(["prepared", "prepared"]); expect(result.canSpend).toBe(false);
    expect(JSON.stringify(result)).not.toMatch(/execution-private-envelope|lease_token|request_hash|tokens/);
    const steps = (await pool.query("SELECT marker,params FROM campaign_execution_steps WHERE execution_id=$1 ORDER BY ordinal", [result.id])).rows;
    expect(steps[0].params.Campaigns[0].Name).toContain(result.id); expect(steps[1].params).toBeNull();
    expect((await pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0].reserved_kopecks).toBe("0");
  });
  it("повтор номера команды возвращает одно исполнение и одну историю", async () => {
    const f = await fixture(); const first = await store.prepare(f.owner, f.input);
    expect(await store.prepare(f.owner, f.input)).toEqual(first);
    expect((await pool.query("SELECT count(*)::int n FROM audit_events WHERE business_id=$1 AND kind='campaign_execution_prepared'", [f.businessId])).rows[0].n).toBe(1);
  });
  it("две одинаковые команды дают один результат", async () => {
    const f = await fixture(); const results = await Promise.all([store.prepare(f.owner, f.input), store.prepare(f.owner, f.input)]); expect(results[0]).toEqual(results[1]);
  });
  it("два номера команды не создают два исполнения одной подготовки", async () => {
    const f = await fixture(); const results = await Promise.allSettled([store.prepare(f.owner, f.input), store.prepare(f.owner, { ...f.input, operationId: randomUUID() })]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1); expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  });
  it("изменение параметров под старым номером запрещено", async () => {
    const f = await fixture(); await store.prepare(f.owner, f.input);
    const altered = structuredClone(f.input); altered.campaigns[0]!.request.Campaigns[0]!.Name = "Другое имя";
    await expect(store.prepare(f.owner, altered)).rejects.toMatchObject({ status: 409 });
  });
  it("чужой владелец не читает, не захватывает и не отменяет исполнение", async () => {
    const f = await ready(), other = randomUUID();
    await expect(store.read(other, f.execution.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.claim(other, f.execution.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.cancel(other, f.execution.id)).rejects.toMatchObject({ status: 404 });
    await expect(store.prepare(other, f.input)).rejects.toMatchObject({ status: 404 });
  });
  it("подготовка без точной географии недопустима", async () => {
    const f = await fixture(false); await expect(store.prepare(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
  });
  it("правка черновика делает подготовку недопустимой", async () => {
    const f = await fixture(); await saveDraft(pool, f.owner, { id: f.draftId, planId: f.planId, expectedRevision: 2, operationId: randomUUID(), copy: { titles: ["Изменённый маникюр"], texts: ["Запись на сайте."], href: "https://example.test" } });
    await expect(store.prepare(f.owner, f.input)).rejects.toMatchObject({ status: 409 });
  });
  it("отвергает посторонние поля и повтор канала", async () => {
    const f = await fixture(); await expect(store.prepare(f.owner, { ...f.input, token: "must-not-be-stored" })).rejects.toThrow();
    await expect(store.prepare(f.owner, { ...f.input, campaigns: [f.input.campaigns[0], f.input.campaigns[0]] })).rejects.toMatchObject({ status: 409 });
  });
  it("не допускает активную стратегию второго канала", async () => {
    const f = await fixture(); const altered = structuredClone(f.input); const c = altered.campaigns[0]!.request.Campaigns[0]!;
    c.UnifiedCampaign.BiddingStrategy.Network = c.UnifiedCampaign.BiddingStrategy.Search;
    await expect(store.prepare(f.owner, altered)).rejects.toMatchObject({ status: 409 });
  });
  it("только один обработчик получает право отправки", async () => {
    const f = await ready(); const results = await Promise.allSettled([store.dispatch(f.owner, f.execution.id, f.create.id, f.token), store.dispatch(f.owner, f.execution.id, f.create.id, f.token)]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1); expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  });
  it("захваченную работу нельзя захватить ещё раз до истечения срока", async () => {
    const f = await ready(); await expect(store.claim(f.owner, f.execution.id)).rejects.toMatchObject({ status: 409 });
  });
  it("истёкшая работа не разрешает новому процессу повторить создание", async () => {
    const f = await ready(); await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.execution.id]);
    const next = await store.claim(f.owner, f.execution.id);
    await expect(store.dispatch(f.owner, f.execution.id, f.create.id, next.leaseToken)).rejects.toMatchObject({ status: 409 });
  });
  it("поздний ответ сохраняется, а старый исполнитель не продвигает состояние", async () => {
    const f = await ready(), sent = await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await pool.query("UPDATE campaign_executions SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.execution.id]);
    const next = await store.claim(f.owner, f.execution.id);
    await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "applied", id: 1001 });
    await expect(store.settle(f.owner, f.execution.id, f.create.id, f.token)).rejects.toMatchObject({ status: 409 });
    expect((await store.settle(f.owner, f.execution.id, f.create.id, next.leaseToken)).steps[0]).toMatchObject({ state: "applied", providerId: 1001 });
  });
  it("нет ответа — неизвестный результат, а не разрешение повторить", async () => {
    const f = await ready(); await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    expect((await store.settle(f.owner, f.execution.id, f.create.id, f.token)).steps[0]!.state).toBe("unknown");
    await expect(store.dispatch(f.owner, f.execution.id, f.create.id, f.token)).rejects.toMatchObject({ status: 409 });
  });
  it("изменение результата имеет понятную историю и не дублирует её", async () => {
    const f = await ready(); await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await store.settle(f.owner, f.execution.id, f.create.id, f.token); await store.settle(f.owner, f.execution.id, f.create.id, f.token);
    const events = await pool.query("SELECT explanation FROM audit_events WHERE business_id=$1 AND kind='campaign_execution_result'", [f.businessId]);
    expect(events.rows).toHaveLength(1); expect(events.rows[0].explanation).toContain("сверка");
  });
  it("повтор наблюдения не создаёт копию факта", async () => {
    const f = await ready(), sent = await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "unknown" });
    await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "unknown" });
    expect((await pool.query("SELECT count(*)::int n FROM campaign_execution_observations WHERE step_id=$1", [f.create.id])).rows[0].n).toBe(1);
    await expect(store.observe(f.owner, f.execution.id, f.create.id, randomUUID(), { status: "applied", id: 1 })).rejects.toMatchObject({ status: 409 });
  });
  it("остановка ждёт чтения свойств созданной кампании", async () => {
    const f = await ready(), sent = await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "applied", id: 1001 }); await store.settle(f.owner, f.execution.id, f.create.id, f.token);
    await expect(store.dispatch(f.owner, f.execution.id, f.stop.id, f.token)).rejects.toMatchObject({ status: 409 });
  });
  it("запрос остановки привязан к подтверждённому номеру", async () => {
    const f = await ready(); await created(f); const stop = await store.dispatch(f.owner, f.execution.id, f.stop.id, f.token);
    expect(stop).toMatchObject({ service: "campaigns", method: "suspend", expectedCount: 1, params: { SelectionCriteria: { Ids: [1001] } } });
    await expect(store.verify(f.owner, f.execution.id, f.stop.id, f.token, { id: 1001, matchesRequest: true, state: "OFF" })).rejects.toMatchObject({ status: 409 });
    expect((await store.verify(f.owner, f.execution.id, f.stop.id, f.token, { id: 1001, matchesRequest: true, state: "SUSPENDED" })).steps[1]!.state).toBe("verified");
  });
  it("неизвестный add может быть подтверждён чтением, но не повторён", async () => {
    const f = await ready(); await store.dispatch(f.owner, f.execution.id, f.create.id, f.token); await store.settle(f.owner, f.execution.id, f.create.id, f.token);
    expect((await store.verify(f.owner, f.execution.id, f.create.id, f.token, { id: 1001, matchesRequest: true, state: "OFF" })).steps[0]!.state).toBe("verified");
  });
  it("конфликтующие поздние номера блокируют следующий шаг", async () => {
    const f = await ready(), sent = await created(f);
    await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "applied", id: 2002 });
    await expect(store.dispatch(f.owner, f.execution.id, f.stop.id, f.token)).rejects.toMatchObject({ status: 409 });
    expect((await store.settle(f.owner, f.execution.id, f.create.id, f.token)).steps[0]!.state).toBe("unknown");
    await expect(store.verify(f.owner, f.execution.id, f.create.id, f.token, { id: 1001, matchesRequest: true, state: "OFF" })).rejects.toMatchObject({ status: 409 });
  });
  it("неинформативный поздний ответ не отменяет подтверждённую проверку", async () => {
    const f = await ready(), sent = await created(f); await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "unknown" });
    expect((await store.settle(f.owner, f.execution.id, f.create.id, f.token)).steps[0]!.state).toBe("verified");
  });
  it("явный отказ остаётся отказом и не повторяется", async () => {
    const f = await ready(), sent = await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "rejected", codes: [8800] });
    expect((await store.settle(f.owner, f.execution.id, f.create.id, f.token)).steps[0]!.state).toBe("rejected");
    await expect(store.dispatch(f.owner, f.execution.id, f.create.id, f.token)).rejects.toMatchObject({ status: 409 });
  });
  it("явно отклонённое создание можно отменить и подготовить заново отдельной командой", async () => {
    const f = await ready(), sent = await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "rejected", codes: [8800] }); await store.settle(f.owner, f.execution.id, f.create.id, f.token);
    expect((await store.cancel(f.owner, f.execution.id)).steps.map(step => step.state)).toEqual(["rejected", "cancelled"]);
    expect((await store.prepare(f.owner, { ...f.input, operationId: randomUUID() })).id).not.toBe(f.execution.id);
  });
  it("отмена до отправки не оставляет доступных запросов", async () => {
    const f = await ready(); expect((await store.cancel(f.owner, f.execution.id)).steps.map(step => step.state)).toEqual(["cancelled", "cancelled"]);
    await expect(store.dispatch(f.owner, f.execution.id, f.create.id, f.token)).rejects.toMatchObject({ status: 409 });
  });
  it("после отмены до отправки можно создать новое исполнение без оживления старого", async () => {
    const f = await ready(); await store.cancel(f.owner, f.execution.id);
    const next = await store.prepare(f.owner, { ...f.input, operationId: randomUUID() }); expect(next.id).not.toBe(f.execution.id);
    expect((await store.prepare(f.owner, f.input)).steps.every(step => step.state === "cancelled")).toBe(true);
    await expect(store.claim(f.owner, f.execution.id)).rejects.toMatchObject({ status: 409 });
  });
  it("отмена после отправки оставляет необходимость остановить кампанию", async () => {
    const f = await ready(); await created(f); await store.cancel(f.owner, f.execution.id);
    expect((await store.dispatch(f.owner, f.execution.id, f.stop.id, f.token)).method).toBe("suspend");
  });
  it("частичный успех каналов сохраняется при неизвестном втором создании", async () => {
    const f = await fixture();
    const execution = await store.prepare(f.owner, { ...f.input, campaigns: [{ channel: "search", request: request("search") }, { channel: "network", request: request("network") }] });
    const claim = await store.claim(f.owner, execution.id), a = execution.steps[0]!, stop = execution.steps[1]!, b = execution.steps[2]!;
    await store.dispatch(f.owner, execution.id, a.id, claim.leaseToken);
    await store.verify(f.owner, execution.id, a.id, claim.leaseToken, { id: 1001, matchesRequest: true, state: "OFF" });
    await store.dispatch(f.owner, execution.id, stop.id, claim.leaseToken);
    await store.verify(f.owner, execution.id, stop.id, claim.leaseToken, { id: 1001, matchesRequest: true, state: "SUSPENDED" });
    await store.dispatch(f.owner, execution.id, b.id, claim.leaseToken);
    const result = await store.settle(f.owner, execution.id, b.id, claim.leaseToken);
    expect(result.steps.map(step => step.state)).toEqual(["verified", "verified", "unknown", "prepared"]);
  });
  it("не принимает неподтверждённое совпадение и посторонние сведения наблюдения", async () => {
    const f = await ready(), sent = await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await expect(store.verify(f.owner, f.execution.id, f.create.id, f.token, { id: 1001, matchesRequest: false, state: "OFF" })).rejects.toThrow();
    await expect(store.observe(f.owner, f.execution.id, f.create.id, sent.dispatchId, { status: "unknown", token: "do-not-store" })).rejects.toThrow();
  });
  it("изменённое подключение запрещает новую отправку", async () => {
    const f = await ready(); await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
    await expect(store.dispatch(f.owner, f.execution.id, f.create.id, f.token)).rejects.toMatchObject({ status: 409 });
  });
  it("база запрещает переписать запрос и вернуть отправку в начало", async () => {
    const f = await ready();
    await expect(pool.query("UPDATE campaign_execution_steps SET params='{}'::jsonb WHERE id=$1", [f.create.id])).rejects.toThrow("cannot be rewritten");
    await store.dispatch(f.owner, f.execution.id, f.create.id, f.token);
    await expect(pool.query("UPDATE campaign_execution_steps SET state='prepared',dispatch_id=NULL,dispatched_at=NULL WHERE id=$1", [f.create.id])).rejects.toThrow("cannot be rewritten");
  });
  it("блокировка владельца берётся до блокировки исполнения", async () => {
    const f = await ready(), tag = `execution-lock-${randomUUID()}`;
    const separate = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 1, application_name: tag });
    const blocker = await pool.connect(), probe = await pool.connect();
    let pending: Promise<unknown> | undefined;
    try {
      await blocker.query("BEGIN"); await blocker.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [f.owner]);
      pending = new CampaignExecutionStore(separate).cancel(f.owner, f.execution.id).catch(error => ({ failure: error }));
      let waiting = false;
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        waiting = (await probe.query("SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND wait_event_type='Lock'", [tag])).rowCount === 1;
        if (waiting) break; await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(waiting).toBe(true);
      await probe.query("BEGIN");
      expect((await probe.query("SELECT id FROM campaign_executions WHERE id=$1 FOR UPDATE NOWAIT", [f.execution.id])).rowCount).toBe(1);
    } finally {
      await probe.query("ROLLBACK"); await blocker.query("ROLLBACK"); probe.release(); blocker.release();
      if (pending) expect(await pending).not.toHaveProperty("failure"); await separate.end();
    }
  });
  it("ошибка истории отменяет фиксацию возможной отправки", async () => {
    const f = await ready(), name = `execution_audit_${f.owner.replaceAll("-", "")}`;
    await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='campaign_execution_dispatch_possible' THEN RAISE EXCEPTION 'Fixture audit unavailable'; END IF; RETURN NEW; END $$; CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try {
      await expect(store.dispatch(f.owner, f.execution.id, f.create.id, f.token)).rejects.toThrow("Fixture audit unavailable");
      expect((await store.read(f.owner, f.execution.id)).steps[0]!.state).toBe("prepared");
    } finally { await pool.query(`DROP TRIGGER ${name} ON audit_events; DROP FUNCTION ${name}()`); }
  });
});
