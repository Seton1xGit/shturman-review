import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { CustomerLedger } from "../src/server/analytics/customer-ledger";
import { CustomerHistory } from "../src/server/analytics/customer-history";
import { CustomerProjections } from "../src/server/analytics/customer-projections";
import type { Job } from "../src/server/jobs/store";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 39).toString("base64"), paidAt = "2026-11-29T11:00:00.123Z";
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => { if (pool) { for (const owner of owners) await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); } });
async function fixture() {
  const f = await leadCollectionFixture(pool, owners), ledger = new CustomerLedger(pool, key), history = new CustomerHistory(pool, key), service = new CustomerProjections(pool, key);
  const envelope = encryptToken(JSON.stringify({ accessToken: "fixture-projection-access-token" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key);
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, envelope]);
  const lead = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), testMode: false, occurredAt: "2026-11-29T10:00:00.000Z", clientId: "9007199254740993" });
  const paid = await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: "customer" } });
  const personId = paid.customerId!;
  await history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId, testMode: false, classification: "new", expectedRevision: 0, expectedFirstPayment: { leadId: paid.id, paidAt } });
  await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'paid_goal',$4,$5,81,$6,'{}',$7,'verified',$8,$7,true,103,'verified')", [randomUUID(), f.business, f.owner, f.connection, f.origin, JSON.stringify({ eventName: `shturman_first_paid_${f.business.replaceAll("-", "")}` }), "0".repeat(64), randomUUID()]);
  const prepared = await service.prepare(f.owner, f.business, { personId, testMode: false }); if (prepared.state === "not_eligible") throw Error("Expected preparation");
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  return { ...f, ledger, history, service, prepared, job, personId, paid };
}
it("разрешает один POST, повтор того же задания направляет только на сверку", async () => {
  const f = await fixture(), first = await f.service.authorize(f.job);
  expect(first.kind).toBe("send"); expect(first).toEqual(expect.objectContaining({ counterId: 81, comment: expect.stringMatching(/^Sp[0-9a-f]{32}$/) }));
  expect((await f.service.authorize(f.job)).kind).toBe("reconcile");
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("1");
});
it("не выдаёт разрешение истёкшей или заменённой задаче", async () => {
  const f = await fixture();
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
  await expect(f.service.authorize(f.job)).rejects.toThrow();
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("0");
});
it("перед разрешением повторно проверяет оплату", async () => {
  const f = await fixture();
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: f.paid.id, expectedRevision: f.paid.revision, paidAt: "2026-11-29T12:00:00.456Z", customer: { id: f.personId } });
  expect((await f.service.authorize(f.job)).kind).toBe("canceled");
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("0");
});
it("сохраняет поздний ответ без живого права и не создаёт вторую отправку", async () => {
  const f = await fixture(), permission = await f.service.authorize(f.job); if (permission.kind !== "send") throw Error("Expected permission");
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
  expect(await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "uploaded", uploadId: "9007199254740993", source: "post" })).toEqual(expect.objectContaining({ state: "uploaded" }));
  expect(await f.service.prepare(f.owner, f.business, { personId: f.personId, testMode: false })).toEqual(expect.objectContaining({ state: "uploaded", generation: 1 }));
});
it("не понижает известный успех из-за поздней ошибки", async () => {
  const f = await fixture(), permission = await f.service.authorize(f.job); if (permission.kind !== "send") throw Error("Expected permission");
  await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "uploaded", uploadId: "123", source: "post" });
  expect((await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "unknown", source: "post" })).state).toBe("uploaded");
});
it("два разных номера результата дают конфликт, а не произвольный успех", async () => {
  const f = await fixture(), permission = await f.service.authorize(f.job); if (permission.kind !== "send") throw Error("Expected permission");
  await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "uploaded", uploadId: "123", source: "post" });
  expect((await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "uploaded", uploadId: "124", source: "journal" })).state).toBe("conflict");
});
it("после изменения истории сохраняет факт ответа как неподходящий", async () => {
  const f = await fixture(), permission = await f.service.authorize(f.job); if (permission.kind !== "send") throw Error("Expected permission");
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId, testMode: false, classification: "existing", expectedRevision: 1, expectedFirstPayment: { leadId: f.paid.id, paidAt } });
  expect((await f.service.observe(f.owner, f.business, permission.attemptId, { kind: "uploaded", uploadId: "123", source: "post" })).state).toBe("stale");
  expect(await f.service.prepare(f.owner, f.business, { personId: f.personId, testMode: false })).toEqual(expect.objectContaining({ generation: 1, state: "stale" }));
});
it("новая отправка после явного отказа требует нового права задачи", async () => {
  const f = await fixture(), first = await f.service.authorize(f.job); if (first.kind !== "send") throw Error("Expected permission");
  await f.service.observe(f.owner, f.business, first.attemptId, { kind: "rejected", source: "post" });
  expect((await f.service.authorize(f.job)).kind).toBe("done");
  const next = (await pool.query<Job>("UPDATE jobs SET lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds',attempts=attempts+1 WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [f.job.id, randomUUID()])).rows[0]!;
  const second = await f.service.authorize(next); expect(second.kind).toBe("send");
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("2");
});
it("SQL не разрешает допуск с устаревшей историей в обход сервиса", async () => {
  const f = await fixture();
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId, testMode: false, classification: "existing", expectedRevision: 1, expectedFirstPayment: { leadId: f.paid.id, paidAt } });
  const client = await pool.connect(), attemptId = randomUUID(), changeId = randomUUID();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO customer_projection_attempts(id,projection_id,input_id,owner_id,business_id,attempt_no,job_id,lease_token,request_hash) SELECT $1,$2,id,$3,$4,1,$5,$6,input_hash FROM customer_projection_inputs WHERE id=$7", [attemptId, f.prepared.id, f.owner, f.business, f.job.id, f.job.lease_token, f.prepared.inputId]);
    await client.query("INSERT INTO customer_projection_changes(id,projection_id,owner_id,business_id,revision,before_state,before_input_id,after_state,after_input_id,reason) VALUES($1,$2,$3,$4,2,'prepared',$5,'sending',$5,'sending')", [changeId, f.prepared.id, f.owner, f.business, f.prepared.inputId]);
    await client.query("UPDATE customer_projections SET state='sending',authorized_once=true,latest_attempt_id=$2,revision=2,latest_change_id=$3 WHERE id=$1", [f.prepared.id, attemptId, changeId]);
    await expect(client.query("COMMIT")).rejects.toThrow("Customer projection permission source is stale");
  } finally { await client.query("ROLLBACK"); client.release(); }
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("0");
});
it("истечение права во время ожидания подключения не оставляет разрешения", async () => {
  const f = await fixture(), blocker = await pool.connect();
  let handled: Promise<{ ok: boolean; error?: unknown }> | undefined;
  try {
    await pool.query("UPDATE jobs SET lease_until=clock_timestamp()+interval '5 seconds' WHERE id=$1", [f.job.id]);
    await blocker.query("BEGIN"); const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]!.pid;
    await blocker.query("SELECT business_id FROM metrika_connections WHERE business_id=$1 FOR UPDATE", [f.business]);
    handled = f.service.authorize(f.job).then(() => ({ ok: true }), error => ({ ok: false, error }));
    let observed = false;
    for (let i = 0; i < 100; i++) {
      const row = (await pool.query<{ n: string }>("SELECT count(*)::text n FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))", [pid])).rows[0]!;
      if (row.n !== "0") { observed = true; break; }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(observed).toBe(true);
    await pool.query("SELECT pg_sleep(GREATEST(0,EXTRACT(EPOCH FROM lease_until-clock_timestamp()))::double precision+0.05) FROM jobs WHERE id=$1", [f.job.id]);
    await blocker.query("COMMIT");
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  if (!handled) throw Error("Authorization was not started");
  expect((await handled).ok).toBe(false);
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("0");
});
it("ошибка записи допуска не расходует право отправки", async () => {
  const f = await fixture(), name = `permit_fail_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='customer_projection_sending' THEN RAISE EXCEPTION 'Expected permission fixture failure'; END IF; RETURN NEW; END; $$`);
  try {
    await pool.query(`CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}()`);
    await expect(f.service.authorize(f.job)).rejects.toThrow("Expected permission fixture failure");
    expect((await pool.query("SELECT authorized_once,state,latest_attempt_id FROM customer_projections WHERE id=$1", [f.prepared.id])).rows[0]).toEqual({ authorized_once: false, state: "prepared", latest_attempt_id: null });
    expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("0");
  } finally { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON audit_events`); await pool.query(`DROP FUNCTION ${name}()`); }
  expect((await f.service.authorize(f.job)).kind).toBe("send");
});
it("заменённое право и чужой владелец не расходуют допуск", async () => {
  const f = await fixture(), lease = randomUUID();
  await expect(f.service.authorize({ ...f.job, owner_id: randomUUID() })).rejects.toThrow();
  await pool.query("UPDATE jobs SET lease_token=$2 WHERE id=$1", [f.job.id, lease]);
  await expect(f.service.authorize(f.job)).rejects.toThrow();
  expect((await pool.query("SELECT count(*)::text n FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].n).toBe("0");
  expect((await f.service.authorize({ ...f.job, lease_token: lease })).kind).toBe("send");
});
it("не принимает чужой результат и запрещает изменение права в базе", async () => {
  const f = await fixture(), permission = await f.service.authorize(f.job); if (permission.kind !== "send") throw Error("Expected permission");
  await expect(f.service.observe(randomUUID(), f.business, permission.attemptId, { kind: "unknown", source: "post" })).rejects.toThrow();
  await expect(pool.query("UPDATE customer_projection_attempts SET request_hash=$2 WHERE id=$1", [permission.attemptId, "0".repeat(64)])).rejects.toThrow();
  await expect(pool.query("UPDATE customer_projections SET authorized_once=false WHERE id=$1", [f.prepared.id])).rejects.toThrow();
});
