import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication, readPublication } from "../src/server/campaigns/publications";

let pool: Pool;
const owner = `publication-${randomUUID()}`;
const outsider = `publication-${randomUUID()}`;
const copy = { titles: ["Маникюр и уход за руками"], texts: ["Условия и запись на сайте."], href: "https://example.org/booking" };
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  for (const id of [owner, outsider]) await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())', [id, "Publication fixture", `${id}@example.test`]);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','fixture-owner','RUB','CLIENT','connected','publication-private-envelope',now())", [owner, randomUUID()]);
});
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[owner, outsider]]); await pool.end(); } });

async function fixture(approved = true) {
  const businessId = randomUUID(), planId = randomUUID(), draftId = randomUUID();
  await createBusiness(pool, owner, { id: businessId, name: "Тестовый салон", services: "Маникюр и уход", city: "Екатеринбург", website: copy.href, offer: "Уход за руками по записи" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  const saved = await saveDraft(pool, owner, { id: draftId, planId, operationId: randomUUID(), expectedRevision: 0, copy });
  const draft = approved ? await approveDraft(pool, owner, { id: draftId, expectedRevision: saved.revision, operationId: randomUUID() }) : saved;
  const connection = await pool.query<{ id: string }>("SELECT id FROM direct_connections WHERE owner_id=$1", [owner]);
  return { businessId, planId, draftId, draft, input: { draftId, expectedRevision: draft.revision, connectionId: connection.rows[0]!.id, operationId: randomUUID() } };
}

describe("Сохранённое намерение создать рекламу", () => {
  it("сохраняет снимок без создания рекламы, резерва денег и секретов", async () => {
    const f = await fixture(); const result = await preparePublication(pool, owner, f.input);
    expect(result).toMatchObject({ businessId: f.businessId, planId: f.planId, draftId: f.draftId, draftRevision: f.draft.revision, connectionId: f.input.connectionId, clientId: "123", state: "prepared", canSpend: false });
    expect(result.snapshot).toMatchObject({ version: 1, draft: { copy, revision: f.draft.revision }, budget: { limitKopecks: "500000", startsOn: "2030-01-01", endsOn: "2030-01-07", currency: "RUB" } });
    expect(result.blockers).toEqual(["geography", "financial_rules", "analytics", "advertiser_details", "spending_approval"]);
    expect(JSON.stringify(result)).not.toMatch(/publication-private-envelope|tokens_envelope|source_hash/);
    expect(await readPublication(pool, owner, result.id)).toEqual(result);
    const plan = (await pool.query("SELECT reserved_kopecks,settled_kopecks FROM budget_plans WHERE id=$1", [f.planId])).rows[0];
    expect(plan).toEqual({ reserved_kopecks: "0", settled_kopecks: "0" });
    expect((await pool.query("SELECT count(*)::int n FROM budget_reservations WHERE plan_id=$1", [f.planId])).rows[0].n).toBe(0);
    const events = await pool.query("SELECT explanation,details FROM audit_events WHERE owner_id=$1 AND kind='campaign_publication_prepared' AND details->>'publicationId'=$2", [owner, result.id]);
    expect(events.rows).toHaveLength(1); expect(events.rows[0].explanation).toContain("не отправлена"); expect(JSON.stringify(events.rows)).not.toContain("publication-private-envelope");
  });
  it("повтор после потерянного ответа возвращает тот же результат и одну историю", async () => {
    const f = await fixture(); const first = await preparePublication(pool, owner, f.input);
    expect(await preparePublication(pool, owner, f.input)).toEqual(first);
    expect((await pool.query("SELECT count(*)::int n FROM audit_events WHERE owner_id=$1 AND event_key=$2", [owner, `publication:prepared:${first.id}`])).rows[0].n).toBe(1);
  });
  it("две одновременные одинаковые команды возвращают одно намерение", async () => {
    const f = await fixture(); const results = await Promise.all([preparePublication(pool, owner, f.input), preparePublication(pool, owner, f.input)]); expect(results[0]).toEqual(results[1]);
  });
  it("два разных номера операции не создают копии одной подготовки", async () => {
    const f = await fixture(); const results = await Promise.allSettled([preparePublication(pool, owner, f.input), preparePublication(pool, owner, { ...f.input, operationId: randomUUID() })]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1);
    expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409 } });
    expect((await pool.query("SELECT count(*)::int n FROM campaign_publications WHERE draft_id=$1", [f.draftId])).rows[0].n).toBe(1);
  });
  it("один номер операции с другим черновиком отклоняется", async () => {
    const first = await fixture(), second = await fixture(); await preparePublication(pool, owner, first.input);
    await expect(preparePublication(pool, owner, { ...second.input, operationId: first.input.operationId })).rejects.toMatchObject({ status: 409 });
  });
  it("чужой владелец не читает и не подготавливает намерение", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input);
    await expect(readPublication(pool, outsider, saved.id)).rejects.toMatchObject({ status: 404 });
    await expect(preparePublication(pool, outsider, f.input)).rejects.toMatchObject({ status: 404 });
  });
  it("требует подтверждённую текущую версию черновика", async () => {
    const unapproved = await fixture(false); await expect(preparePublication(pool, owner, unapproved.input)).rejects.toMatchObject({ status: 409 });
    const approved = await fixture(); await expect(preparePublication(pool, owner, { ...approved.input, expectedRevision: approved.draft.revision - 1 })).rejects.toMatchObject({ status: 409 });
  });
  it.each(["active", "paused", "closed"])("не подготавливает бюджет в состоянии %s", async status => {
    const f = await fixture(); await pool.query("UPDATE budget_plans SET status=$1 WHERE id=$2", [status, f.planId]);
    await expect(preparePublication(pool, owner, f.input)).rejects.toMatchObject({ status: 409 });
  });
  it("сохраняет прежний текст после правки и повтор возвращает устаревшую запись", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input);
    await saveDraft(pool, owner, { id: f.draftId, planId: f.planId, operationId: randomUUID(), expectedRevision: f.draft.revision, copy: { ...copy, titles: ["Новое предложение"] } });
    const old = await readPublication(pool, owner, saved.id); expect(old.state).toBe("stale"); expect(old.snapshot).toEqual(saved.snapshot);
    expect((await preparePublication(pool, owner, f.input)).state).toBe("stale");
  });
  it("изменение бизнеса снимает актуальность снимка", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input); await pool.query("UPDATE businesses SET offer='Другое предложение' WHERE id=$1", [f.businessId]); expect((await readPublication(pool, owner, saved.id)).state).toBe("stale");
  });
  it("изменение бюджета не исправляет старый снимок задним числом", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input); await pool.query("UPDATE budget_plans SET limit_kopecks=600000 WHERE id=$1", [f.planId]); const old = await readPublication(pool, owner, saved.id); expect(old.state).toBe("stale"); expect(old.snapshot.budget.limitKopecks).toBe("500000");
  });
  it("замена подключения не блокируется исторической записью и требует новой подготовки", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input); const replacement = randomUUID();
    await pool.query("UPDATE direct_connections SET id=$1 WHERE owner_id=$2", [replacement, owner]);
    expect((await readPublication(pool, owner, saved.id)).state).toBe("stale");
    await expect(preparePublication(pool, owner, { ...f.input, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    const next = await preparePublication(pool, owner, { ...f.input, connectionId: replacement, operationId: randomUUID() }); expect(next.id).not.toBe(saved.id); expect(next.state).toBe("prepared");
  });
  it("смена разрешения без смены номера подключения тоже делает снимок устаревшим", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input); await pool.query("UPDATE direct_connections SET tokens_envelope='another-fixture-envelope' WHERE owner_id=$1", [owner]); expect((await readPublication(pool, owner, saved.id)).state).toBe("stale");
  });
  it("отключение и истечение разрешения запрещают новую подготовку", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input);
    await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [owner]);
    expect((await readPublication(pool, owner, saved.id)).state).toBe("stale");
    await expect(preparePublication(pool, owner, { ...f.input, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await pool.query("UPDATE direct_connections SET status='connected',tokens_envelope='publication-private-envelope',token_expires_at=now()-interval '1 minute' WHERE owner_id=$1", [owner]);
    await expect(preparePublication(pool, owner, { ...f.input, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
    await pool.query("UPDATE direct_connections SET token_expires_at=NULL WHERE owner_id=$1", [owner]);
  });
  it("составной внешний ключ запрещает чужого владельца даже при прямой записи", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input);
    await expect(pool.query("INSERT INTO campaign_publications(id,operation_id,owner_id,plan_id,business_id,draft_id,draft_revision,connection_id,client_id,connection_source_hash,source_hash,snapshot) SELECT $1,$2,$3,plan_id,business_id,draft_id,draft_revision,connection_id,client_id,connection_source_hash,source_hash,snapshot FROM campaign_publications WHERE id=$4", [randomUUID(), randomUUID(), outsider, saved.id])).rejects.toMatchObject({ code: "23503" });
  });
  it("база не даёт переписать снимок уже сохранённого намерения", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input);
    await expect(pool.query("UPDATE campaign_publications SET snapshot=jsonb_set(snapshot,'{budget,limitKopecks}','\"1\"') WHERE id=$1", [saved.id])).rejects.toMatchObject({ code: "23514" });
    expect((await readPublication(pool, owner, saved.id)).snapshot).toEqual(saved.snapshot);
  });
  it("ошибка записи истории откатывает намерение целиком", async () => {
    const f = await fixture(); const suffix = randomUUID().replaceAll("-", ""); const name = `publication_failure_${suffix}`;
    await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${owner}' AND NEW.kind='campaign_publication_prepared' THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    try {
      await expect(preparePublication(pool, owner, f.input)).rejects.toThrow("fixture audit failure");
      expect((await pool.query("SELECT count(*)::int n FROM campaign_publications WHERE draft_id=$1", [f.draftId])).rows[0].n).toBe(0);
    } finally { await pool.query(`DROP TRIGGER ${name} ON audit_events`); await pool.query(`DROP FUNCTION ${name}()`); }
    expect((await preparePublication(pool, owner, f.input)).state).toBe("prepared");
  });
  it("возврат прежнего разрешения не оживляет старую подготовку", async () => {
    const f = await fixture(); const before = await pool.query("SELECT tokens_envelope FROM direct_connections WHERE owner_id=$1", [owner]); const saved = await preparePublication(pool, owner, f.input);
    await pool.query("UPDATE direct_connections SET status=\'disconnected\',tokens_envelope=NULL WHERE owner_id=$1", [owner]);
    await pool.query("UPDATE direct_connections SET status=\'connected\',tokens_envelope=$1 WHERE owner_id=$2", [before.rows[0].tokens_envelope, owner]);
    expect((await readPublication(pool, owner, saved.id)).state).toBe("stale");
    expect((await preparePublication(pool, owner, { ...f.input, operationId: randomUUID() })).id).not.toBe(saved.id);
  });
  it("внешний ключ отклоняет чужой бюджет при собственном допустимом подключении", async () => {
    const f = await fixture(); const saved = await preparePublication(pool, owner, f.input); const otherConnection = randomUUID(); const operation = randomUUID();
    await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,\'456\',\'fixture-outsider\',\'RUB\',\'CLIENT\',\'connected\',\'outsider-fixture-envelope\',now()) ON CONFLICT(owner_id) DO NOTHING", [outsider, otherConnection]);
    const error = await pool.query(`INSERT INTO campaign_publications(id,operation_id,owner_id,plan_id,business_id,draft_id,draft_revision,connection_id,client_id,connection_source_hash,source_hash,snapshot,connection_version)
      SELECT $1::uuid,$2::uuid,$3,p.plan_id,p.business_id,p.draft_id,p.draft_revision,c.id,c.client_id,encode(sha256(convert_to(c.tokens_envelope,\'UTF8\')),\'hex\'),encode(sha256(convert_to($2::text,\'UTF8\')),\'hex\'),p.snapshot,c.publication_version
      FROM campaign_publications p CROSS JOIN direct_connections c WHERE p.id=$4 AND c.owner_id=$3`, [randomUUID(), operation, outsider, saved.id]).catch(error => error);
    expect(error).toMatchObject({ code: "23503" }); expect(error.constraint).toMatch(/^campaign_publications_.*_fkey$/);
  });
  it("не принимает неизвестные параметры и неверные номера", async () => {
    const f = await fixture(); await expect(preparePublication(pool, owner, { ...f.input, canSpend: true })).rejects.toBeDefined(); await expect(preparePublication(pool, owner, { ...f.input, operationId: "invalid" })).rejects.toBeDefined();
  });
});
