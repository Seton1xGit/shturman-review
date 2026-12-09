import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { encryptToken } from "../src/server/auth/token-crypto";

let pool: Pool;
const owners: string[] = [], key = Buffer.alloc(32, 19).toString("base64");
const occurredAt = "2026-11-29T10:00:00.000Z", paidAt = "2026-11-29T11:00:00.000Z";
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterAll(async () => { if (pool) { for (const id of owners) await pool.query('DELETE FROM "user" WHERE id=$1', [id]); await pool.end(); } });
async function fixture() {
  const owner = randomUUID(), business = randomUUID(), source = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Ledger fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Услуги','Город','https://ledger.example.test','Услуги')", [business, owner]);
  await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,verified_at) VALUES($1,$2,$3,81,'Сайт','ledger.example.test','Europe/Moscow','own','connected','fixture-envelope',now())", [business, owner, source]);
  await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'lead_goal',$4,'https://ledger.example.test',81,$5,'{}',$6,'verified',$7,$6,true,102,'verified')", [randomUUID(), business, owner, source, JSON.stringify({ eventName: `shturman_lead_${business.replaceAll("-", "")}` }), "0".repeat(64), randomUUID()]);
  const service = new CustomerLedger(pool, key);
  const receive = (extra: object = {}) => service.receive(owner, business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt, testMode: false, ...extra });
  const pay = (lead: { id: string; revision: number }, reference = "person-1", extra: object = {}) => service.change(owner, business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference }, ...extra });
  const summary = (extra: object = {}) => service.summary(owner, business, { startsOn: "2026-11-29", endsOn: "2026-11-29", testMode: false, ...extra });
  return { owner, business, source, service, receive, pay, summary };
}
describe("Постоянный учёт клиентов в PostgreSQL", () => {
  it("сохраняет настоящую заявку, источник и зашифрованные идентификаторы без денежных изменений", async () => {
    const f = await fixture(), lead = await f.receive({ clientId: "18446744073709551615", yclid: "9876543210123456789" });
    expect(lead).toMatchObject({ status: "new", revision: 1, attribution: "unknown", provenance: "website_reported" });
    const row = (await pool.query("SELECT * FROM customer_ledger_leads WHERE id=$1", [lead.id])).rows[0];
    expect(row.source.counterId).toBe("81"); expect(row.source.connectionId).toBe(f.source);
    expect(JSON.stringify(row)).not.toContain("18446744073709551615");
    expect((await pool.query("SELECT count(*) FROM budget_reservations r JOIN budget_plans p ON p.id=r.plan_id WHERE p.owner_id=$1", [f.owner])).rows[0].count).toBe("0");
  });
  it("повтор принятой команды после отключения возвращает ту же заявку", async () => {
    const f = await fixture(), input = { operationId: randomUUID(), externalId: randomUUID(), occurredAt, testMode: false };
    const a = await f.service.receive(f.owner, f.business, input);
    await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
    expect((await f.service.receive(f.owner, f.business, input)).id).toBe(a.id);
    await expect(f.receive()).rejects.toThrow();
  });
  it("два номера команд для одной заявки не создают дубликат; другое содержание отвергается", async () => {
    const f = await fixture(), externalId = randomUUID();
    const [a, b] = await Promise.all([f.receive({ externalId }), f.receive({ externalId })]); expect(a.id).toBe(b.id);
    await expect(f.receive({ externalId, clientId: "123" })).rejects.toThrow();
    expect((await f.service.list(f.owner, f.business, { testMode: false })).leads).toHaveLength(1);
  });
  it("один ключ не меняет смысл и бизнес", async () => {
    const f = await fixture(), operationId = randomUUID(), externalId = randomUUID(); await f.receive({ operationId, externalId });
    await expect(f.receive({ operationId, externalId: randomUUID() })).rejects.toThrow();
  });
  it("чужой владелец не читает и не меняет заявку", async () => {
    const f = await fixture(), foreign = await fixture(), lead = await f.receive();
    await expect(f.service.get(foreign.owner, f.business, lead.id)).rejects.toThrow();
    await expect(f.service.change(foreign.owner, foreign.business, { action: "set_status", operationId: randomUUID(), leadId: lead.id, expectedRevision: 1, status: "booked" })).rejects.toThrow();
  });
  it("две заявки и оплаты одного человека дают одного нового клиента", async () => {
    const f = await fixture(), a = await f.receive(), b = await f.receive();
    const [pa, pb] = await Promise.all([f.pay(a), f.pay(b)]); expect(pa.customerId).toBe(pb.customerId);
    expect(await f.summary()).toMatchObject({ leads: "2", paidLeads: "2", confirmedPeople: "1", newPeople: "1", adAttributedCustomers: null, costPerCustomer: null });
    expect((await pool.query("SELECT count(*) FROM customer_ledger_people WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
  });
  it("номер человека нормализуется, зашифрован и не попадает в историю", async () => {
    const f = await fixture(), a = await f.receive(), b = await f.receive();
    const pa = await f.pay(a, "  Ｃlient-Secret-001  "), pb = await f.pay(b, "Client-Secret-001"); expect(pa.customerId).toBe(pb.customerId);
    const stored = (await pool.query("SELECT * FROM customer_ledger_people WHERE id=$1", [pa.customerId])).rows[0];
    expect(JSON.stringify(stored)).not.toContain("Client-Secret-001");
    expect(JSON.stringify((await pool.query("SELECT * FROM audit_events WHERE owner_id=$1", [f.owner])).rows)).not.toContain("Client-Secret-001");
    expect((await f.service.people(f.owner, f.business, { testMode: false })).people[0]?.reference).toBe("Client-Secret-001");
  });
  it("одинаковый номер в двух бизнесах не объединяет людей", async () => {
    const a = await fixture(), b = await fixture();
    expect((await a.pay(await a.receive())).customerId).not.toBe((await b.pay(await b.receive())).customerId);
  });
  it("тестовые обращения и люди не загрязняют настоящую сводку", async () => {
    const f = await fixture(), a = await f.receive(), b = await f.receive({ testMode: true });
    expect((await f.pay(a)).customerId).not.toBe((await f.pay(b)).customerId);
    expect(await f.summary()).toMatchObject({ leads: "1", confirmedPeople: "1", newPeople: "1" });
    expect(await f.summary({ testMode: true })).toMatchObject({ leads: "1", confirmedPeople: "1", newPeople: "1" });
  });
  it("выбирает существующего человека и отвергает чужого или тестового", async () => {
    const f = await fixture(), other = await fixture(), a = await f.pay(await f.receive()), b = await f.receive();
    expect((await f.pay(b, "unused", { customer: { id: a.customerId } })).customerId).toBe(a.customerId);
    await expect(f.pay(await f.receive(), "unused", { customer: { id: (await other.pay(await other.receive())).customerId } })).rejects.toThrow();
    await expect(f.pay(await f.receive({ testMode: true }), "unused", { customer: { id: a.customerId } })).rejects.toThrow();
  });
  it("конкурирующие изменения одной версии не затираются", async () => {
    const f = await fixture(), a = await f.receive();
    const results = await Promise.allSettled(["booked", "lost"].map(status => f.service.change(f.owner, f.business, { action: "set_status", operationId: randomUUID(), leadId: a.id, expectedRevision: 1, status })));
    expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1); expect(results.filter(x => x.status === "rejected")).toHaveLength(1);
    expect((await f.service.get(f.owner, f.business, a.id)).revision).toBe(2);
  });
  it("повтор оплаты и возврата не дописывает историю; старый возврат отвергается", async () => {
    const f = await fixture(), a = await f.receive(), operationId = randomUUID();
    const paid = await f.pay(a, "p", { operationId }); expect((await f.pay(a, "p", { operationId })).revision).toBe(2);
    const undo = { action: "undo", operationId: randomUUID(), leadId: a.id, expectedRevision: 2, changeId: paid.latestChangeId };
    expect(await f.service.change(f.owner, f.business, undo)).toMatchObject({ status: "new", revision: 3, customerId: null });
    expect((await f.service.change(f.owner, f.business, undo)).revision).toBe(3);
    await expect(f.service.change(f.owner, f.business, { ...undo, operationId: randomUUID() })).rejects.toThrow();
    expect(await f.summary()).toMatchObject({ paidLeads: "0", confirmedPeople: "0", newPeople: "0" });
    expect((await f.service.history(f.owner, f.business, a.id)).changes).toHaveLength(2);
  });
  it("отмена первой оплаты оставляет одного человека при второй действующей оплате", async () => {
    const f = await fixture(), a = await f.pay(await f.receive()), b = await f.pay(await f.receive());
    await f.service.change(f.owner, f.business, { action: "undo", operationId: randomUUID(), leadId: a.id, expectedRevision: a.revision, changeId: a.latestChangeId });
    expect((await f.service.get(f.owner, f.business, b.id)).status).toBe("paid");
    expect(await f.summary()).toMatchObject({ paidLeads: "1", confirmedPeople: "1", newPeople: "1" });
  });
  it("поздняя оплата считается в когорте обращения, повторный человек не новый", async () => {
    const f = await fixture(), old = await f.receive({ occurredAt: "2026-11-28T10:00:00.000Z" }), recent = await f.receive();
    await f.pay(old, "same", { paidAt: "2026-11-28T11:00:00.000Z" }); await f.pay(recent, "same", { paidAt: "2026-11-30T11:00:00.000Z" });
    expect(await f.summary()).toMatchObject({ leads: "1", paidLeads: "1", confirmedPeople: "1", newPeople: "0" });
  });
  it("московская граница суток не подменяется датой UTC", async () => {
    const f = await fixture(); await f.receive({ occurredAt: "2026-11-28T21:00:00.000Z" }); await f.receive({ occurredAt: "2026-11-29T21:00:00.000Z" });
    expect((await f.summary()).leads).toBe("1");
  });
  it("будущие события, оплата раньше заявки и неверный период отвергаются", async () => {
    const f = await fixture(), a = await f.receive();
    await expect(f.receive({ occurredAt: "2099-01-01T00:00:00.000Z" })).rejects.toThrow();
    await expect(f.pay(a, "p", { paidAt: "2026-11-28T11:00:00.000Z" })).rejects.toThrow();
    await expect(f.summary({ startsOn: "2026-02-30" })).rejects.toThrow();
  });
  it("постраничный список не повторяет строки с одинаковым временем приёма", async () => {
    const f = await fixture(), first = await f.receive();
    // Two valid initial fixtures share the exact immutable timestamp of the real first receipt.
    for (let i = 0; i < 2; i++) {
      const id = randomUUID(), envelope = encryptToken(JSON.stringify({ clientId: null, yclid: null }), `customer-ledger:lead:${f.owner}:${f.business}:${id}`, key);
      await pool.query(`INSERT INTO customer_ledger_leads(id,owner_id,business_id,test_mode,external_id,occurred_at,received_at,source,payload_envelope,event_fingerprint)
        SELECT $2,owner_id,business_id,test_mode,$3,occurred_at,received_at,source,$4,$5 FROM customer_ledger_leads WHERE id=$1`, [first.id, id, randomUUID(), envelope, "1".repeat(64)]);
    }
    expect((await pool.query("SELECT count(DISTINCT received_at) FROM customer_ledger_leads WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
    const a = await f.service.list(f.owner, f.business, { testMode: false, limit: 2 });
    const b = await f.service.list(f.owner, f.business, { testMode: false, limit: 2, cursor: a.nextCursor });
    expect(new Set([...a.leads, ...b.leads].map(x => x.id)).size).toBe(3); expect(b.nextCursor).toBeNull();
    await expect(f.service.list(f.owner, f.business, { testMode: false, cursor: "bad" })).rejects.toThrow();
  });
  it("история идёт по версии, даже когда несколько изменений получили одно время", async () => {
    const f = await fixture(), lead = await f.receive(), client = await pool.connect();
    const ids = ["ffffffff-ffff-4fff-8fff-fffffffffff1", "ffffffff-ffff-4fff-8fff-fffffffffff2", "11111111-1111-4111-8111-111111111111"];
    try {
      await client.query("BEGIN"); let before = "new";
      for (let i = 0; i < ids.length; i++) {
        const after = i === 1 ? "lost" : "booked";
        await client.query(`INSERT INTO customer_ledger_changes(id,owner_id,business_id,test_mode,lead_id,revision,kind,before_status,after_status,created_at)
          VALUES($1,$2,$3,false,$4,$5,'set_status',$6,$7,'2026-11-29T12:00:00Z')`, [ids[i], f.owner, f.business, lead.id, i + 2, before, after]);
        await client.query("UPDATE customer_ledger_leads SET status=$2,revision=$3,latest_change_id=$4 WHERE id=$1", [lead.id, after, i + 2, ids[i]]); before = after;
      }
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; } finally { client.release(); }
    const a = await f.service.history(f.owner, f.business, lead.id, { limit: 2 });
    const b = await f.service.history(f.owner, f.business, lead.id, { limit: 2, cursor: a.nextCursor });
    expect([...a.changes, ...b.changes].map(value => value.revision)).toEqual([4, 3, 2]);
  });
  it("отключение аналитики не скрывает историю и не запрещает исправить результат", async () => {
    const f = await fixture(), a = await f.receive(); await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
    expect((await f.pay(a)).status).toBe("paid"); expect((await f.service.list(f.owner, f.business, { testMode: false })).leads).toHaveLength(1);
  });
  it("настоящая ошибка записи истории откатывает клиента, оплату и команду", async () => {
    const f = await fixture(), a = await f.receive(), fn = `ledger_failure_${f.owner.replaceAll("-", "")}`;
    await pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='customer_lead_changed' THEN RAISE EXCEPTION 'ledger fixture failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER ${fn} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
    try { await expect(f.pay(a)).rejects.toThrow("ledger fixture failure"); }
    finally { await pool.query(`DROP TRIGGER ${fn} ON audit_events; DROP FUNCTION ${fn}()`); }
    expect((await f.service.get(f.owner, f.business, a.id)).revision).toBe(1);
    expect((await pool.query("SELECT count(*) FROM customer_ledger_people WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("0");
    expect((await pool.query("SELECT count(*) FROM customer_ledger_commands WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
    expect((await f.pay(a)).status).toBe("paid");
  });
  it("база не разрешает переписать исходное событие, команды и чужие связи", async () => {
    const f = await fixture(), a = await f.pay(await f.receive()), other = await fixture(), b = await other.pay(await other.receive());
    await expect(pool.query("UPDATE customer_ledger_leads SET occurred_at=occurred_at-interval '1 second' WHERE id=$1", [a.id])).rejects.toThrow();
    await expect(pool.query("UPDATE customer_ledger_commands SET action='undo' WHERE lead_id=$1", [a.id])).rejects.toThrow();
    await expect(pool.query("UPDATE customer_ledger_leads SET customer_id=$2,revision=revision+1,latest_change_id=$3 WHERE id=$1", [a.id, b.customerId, b.latestChangeId])).rejects.toThrow();
  });
  it("не создаёт новую заявку сразу с оплатой без первоначального состояния", async () => {
    const f = await fixture(), paid = await f.pay(await f.receive());
    await expect(pool.query(`INSERT INTO customer_ledger_leads(id,owner_id,business_id,test_mode,external_id,occurred_at,source,payload_envelope,event_fingerprint,status,customer_id,paid_at)
      SELECT gen_random_uuid(),owner_id,business_id,test_mode,gen_random_uuid(),occurred_at,source,payload_envelope,event_fingerprint,status,customer_id,paid_at FROM customer_ledger_leads WHERE id=$1`, [paid.id])).rejects.toThrow();
  });
  it("изменённый сайт и истёкшее разрешение не принимают новые обращения", async () => {
    const f = await fixture();
    await pool.query("UPDATE metrika_connections SET token_expires_at=clock_timestamp()-interval '1 second' WHERE business_id=$1", [f.business]);
    await expect(f.receive()).rejects.toThrow();
    await pool.query("UPDATE metrika_connections SET token_expires_at=NULL WHERE business_id=$1", [f.business]);
    await pool.query("UPDATE businesses SET website='https://other.example.test' WHERE id=$1", [f.business]);
    await expect(f.receive()).rejects.toThrow();
    expect((await f.service.list(f.owner, f.business, { testMode: false })).leads).toHaveLength(0);
  });
  it("один браузер двух людей не объединяет клиентов, новый браузер не создаёт нового человека", async () => {
    const f = await fixture(), a = await f.pay(await f.receive({ clientId: "123" }), "one"), b = await f.pay(await f.receive({ clientId: "123" }), "two");
    expect(a.customerId).not.toBe(b.customerId);
    expect((await f.pay(await f.receive({ clientId: "456" }), "one")).customerId).toBe(a.customerId);
    expect(await f.summary()).toMatchObject({ paidLeads: "3", confirmedPeople: "2", newPeople: "2" });
  });
  it("удаление владельца удаляет его данные и не затрагивает другого", async () => {
    const f = await fixture(), other = await fixture(), a = await f.pay(await f.receive()), b = await other.pay(await other.receive());
    await pool.query('DELETE FROM "user" WHERE id=$1', [f.owner]);
    expect((await pool.query("SELECT count(*) FROM customer_ledger_leads WHERE id=$1", [a.id])).rows[0].count).toBe("0");
    expect((await other.service.get(other.owner, other.business, b.id)).status).toBe("paid");
  });
});
