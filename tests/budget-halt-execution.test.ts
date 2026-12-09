import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll,afterEach,beforeAll,expect,it } from "vitest";
import { migrate } from "../src/server/migrations";
import { BudgetHaltExecution } from "../src/server/campaigns/budget-halt-execution";
import { budgetStopFixture } from "./helpers/budget-stop-fixture";
let pool:Pool;const owners:string[]=[];
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");pool=new Pool({connectionString:url,max:6});await migrate(pool,process.env.AUTH_SECRET??"");},120000);
afterEach(async()=>{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});afterAll(async()=>{await pool?.end();});
type Fixture=Awaited<ReturnType<typeof budgetStopFixture>>;
async function reads(f:Fixture){
  const store=new BudgetHaltExecution(pool),job=await f.claim(),account=await store.permit(job,"777","account");
  expect(await store.transmit(job,account)).toBe(true);await store.receipt(account,{kind:"account_verified"});
  const read=await store.permit(job,"777","get",account.id);expect(await store.transmit(job,read)).toBe(true);await store.receipt(read,{kind:"observed",state:"ON"});
  return{store,job,account,read};
}
it("разрешение на запрос потребляется один раз даже двумя одновременными вызовами",async()=>{
  const f=await budgetStopFixture(pool,owners),s=new BudgetHaltExecution(pool),job=await f.claim(),a=await s.permit(job,"777","account");
  expect((await Promise.all([s.transmit(job,a),s.transmit(job,a)])).sort()).toEqual([false,true]);
  expect((await pool.query("SELECT count(*) FROM budget_halt_transmissions WHERE permit_id=$1",[a.id])).rows[0].count).toBe("1");
});
it("нельзя повторно использовать прежнее чтение для двух команд остановки",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f);await r.store.permit(r.job,"777","suspend",r.account.id,r.read.id);
  await expect(r.store.permit(r.job,"777","suspend",r.account.id,r.read.id)).rejects.toMatchObject({code:"23505"});
});
it("база отвергает чужую кампанию, пропущенную проверку кабинета и чтение перед остановкой",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f);
  const raw=(campaign:string,operation:string,account:string|null,read:string|null)=>pool.query(`INSERT INTO budget_halt_permits(id,owner_id,business_id,halt_id,job_id,lease_token,cycle_id,campaign_id,operation,account_read,previous_read)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,[randomUUID(),r.read.owner_id,r.read.business_id,r.read.halt_id,r.job.id,r.job.lease_token,r.read.cycle_id,campaign,operation,account,read]);
  await expect(raw("888","account",null,null)).rejects.toMatchObject({code:"23514",message:"Current own stop context required"});
  await expect(raw("777","get",randomUUID(),null)).rejects.toMatchObject({code:"23514",message:"Own recently verified account required"});
  await expect(raw("777","suspend",r.account.id,r.account.id)).rejects.toMatchObject({code:"23514",message:"Fresh own serving-state read required before stop"});
});
it("разрешение и факт неизменяемы, прямое ложное подтверждение невозможно",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f);
  await expect(pool.query("UPDATE budget_halt_permits SET campaign_id=888 WHERE id=$1",[r.read.id])).rejects.toMatchObject({code:"23514",message:"Budget stop facts and permits are immutable"});
  await expect(pool.query("UPDATE budget_halt_receipts SET state='SUSPENDED' WHERE permit_id=$1",[r.read.id])).rejects.toMatchObject({code:"23514",message:"Budget stop facts and permits are immutable"});
  await expect(pool.query("INSERT INTO budget_halt_confirmations(permit_id,owner_id,business_id,halt_id,campaign_id,state) VALUES($1,$2,$3,$4,777,'SUSPENDED')",[r.read.id,r.read.owner_id,r.read.business_id,r.read.halt_id])).rejects.toMatchObject({code:"23514",message:"Current own read required for confirmation"});
  await expect(r.store.receipt(r.read,{kind:"observed",state:"SUSPENDED"})).rejects.toMatchObject({status:409});
});
it("утрата права запрещает запрос, поздний ответ остаётся фактом без подтверждения",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f),read=await r.store.permit(r.job,"777","get",r.account.id);
  expect(await r.store.transmit(r.job,read)).toBe(true);
  await pool.query("UPDATE jobs SET lease_token=gen_random_uuid() WHERE id=$1",[r.job.id]);
  await r.store.receipt(read,{kind:"observed",state:"SUSPENDED"});
  await expect(r.store.confirm(r.job,read,"SUSPENDED")).rejects.toMatchObject({status:409});
  expect((await pool.query("SELECT state FROM budget_halt_receipts WHERE permit_id=$1",[read.id])).rows[0].state).toBe("SUSPENDED");
  expect((await pool.query("SELECT count(*) FROM budget_halt_confirmations WHERE owner_id=$1",[f.owner])).rows[0].count).toBe("0");
});
it("истёкшее право и новое неизвестное обновление запрещают следующее действие",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f),send=await r.store.permit(r.job,"777","suspend",r.account.id,r.read.id);
  await f.cycles.prepare(f.owner,f.period);
  expect(await r.store.transmit(r.job,send)).toBe(false);
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",[r.job.id]);
  await expect(r.store.permit(r.job,"777","account")).rejects.toMatchObject({status:409});
});
it("чужой владелец и подмена бюджета не получают разрешение",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f);
  await expect(r.store.next({...r.job,owner_id:randomUUID()})).rejects.toMatchObject({status:404});
  await expect(r.store.next({...r.job,payload:{action:"protective_stop",haltId:r.read.halt_id,planId:randomUUID()}})).rejects.toMatchObject({status:409});
});
it("отмена при сбое аудита не оставляет ложное подтверждение и позволяет безопасный повтор",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f),read=await r.store.permit(r.job,"777","get",r.account.id);
  expect(await r.store.transmit(r.job,read)).toBe(true);await r.store.receipt(read,{kind:"observed",state:"SUSPENDED"});
  const name=`stop_fault_${randomUUID().replaceAll("-","")}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='budget_campaign_stop_confirmed' THEN RAISE EXCEPTION 'fixture stop audit failure' USING ERRCODE='23514'; END IF; RETURN NEW; END $$; CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try{
    await expect(r.store.confirm(r.job,read,"SUSPENDED")).rejects.toMatchObject({code:"23514",message:"fixture stop audit failure"});
    expect((await pool.query("SELECT count(*) FROM budget_halt_confirmations WHERE owner_id=$1",[f.owner])).rows[0].count).toBe("0");
    expect((await pool.query("SELECT count(*) FROM audit_events WHERE owner_id=$1 AND kind='budget_campaign_stop_confirmed'",[f.owner])).rows[0].count).toBe("0");
  }finally{await pool.query(`DROP TRIGGER ${name} ON audit_events; DROP FUNCTION ${name}()`);}
  expect(await r.store.confirm(r.job,read,"SUSPENDED")).toBe(true);expect(await r.store.complete(r.job)).toBe(true);
});
it("остановка одной кампании не завершает задачу с двумя кампаниями",async()=>{
  const f=await budgetStopFixture(pool,owners,[777,778]),r=await reads(f),read=await r.store.permit(r.job,"777","get",r.account.id);
  expect(await r.store.transmit(r.job,read)).toBe(true);await r.store.receipt(read,{kind:"observed",state:"SUSPENDED"});expect(await r.store.confirm(r.job,read,"SUSPENDED")).toBe(true);
  expect(await r.store.complete(r.job)).toBe(false);expect(await r.store.next(r.job)).toMatchObject({kind:"campaign",campaignId:"778"});
});

it("SQL запрещает удалять время готового отчёта, а неизменённый отчёт сохраняет действующий допуск",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f);
  const before=(await pool.query("SELECT snapshot FROM direct_statistics_cycles WHERE id=$1",[r.read.cycle_id])).rows[0].snapshot;
  expect(before.fetchedAt).toEqual(expect.any(String));
  await expect(pool.query("UPDATE direct_statistics_cycles SET snapshot=snapshot-'fetchedAt' WHERE id=$1",[r.read.cycle_id])).rejects.toMatchObject({code:"23514",message:"A report cycle identity or completed result cannot be rewritten"});
  expect((await pool.query("SELECT snapshot FROM direct_statistics_cycles WHERE id=$1",[r.read.cycle_id])).rows[0].snapshot).toEqual(before);
  expect(await r.store.permit(r.job,"777","suspend",r.account.id,r.read.id)).toMatchObject({operation:"suspend",cycle_id:r.read.cycle_id});
});

it("SQL не оставляет разрешение отправки без собственной истории",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f);
  await expect(pool.query(`INSERT INTO budget_halt_permits(id,owner_id,business_id,halt_id,job_id,lease_token,cycle_id,campaign_id,operation,account_read,previous_read)
    VALUES($1,$2,$3,$4,$5,$6,$7,777,'suspend',$8,$9)`,[randomUUID(),r.read.owner_id,r.read.business_id,r.read.halt_id,r.job.id,r.job.lease_token,r.read.cycle_id,r.account.id,r.read.id])).rejects.toMatchObject({code:"23514",message:"Own stop action audit required"});
  expect((await pool.query("SELECT count(*) FROM budget_halt_permits WHERE owner_id=$1 AND operation='suspend'",[f.owner])).rows[0].count).toBe("0");
});

it("новый готовый отчёт без времени получения не допускает защитную команду",async()=>{
  const f=await budgetStopFixture(pool,owners),r=await reads(f);
  expect((await pool.query("SELECT budget_halt_context_is_current($1,$2) AS current",[r.read.halt_id,r.read.cycle_id])).rows[0].current).toBe(true);
  const incompleteId=randomUUID();
  await pool.query(`INSERT INTO direct_statistics_cycles(id,owner_id,business_id,starts_on,ends_on,source_hash,specification,state,created_at,deadline_at,snapshot)
    SELECT $1,owner_id,business_id,starts_on,ends_on,source_hash,specification,'ready',clock_timestamp(),clock_timestamp()+interval '1 hour',snapshot-'fetchedAt'
    FROM direct_statistics_cycles WHERE id=$2`,[incompleteId,r.read.cycle_id]);
  expect((await pool.query("SELECT budget_halt_context_is_current($1,$2) AS current",[r.read.halt_id,incompleteId])).rows[0].current).toBe(false);
  await expect(pool.query(`INSERT INTO budget_halt_permits(id,owner_id,business_id,halt_id,job_id,lease_token,cycle_id,campaign_id,operation)
    VALUES($1,$2,$3,$4,$5,$6,$7,777,'account')`,[randomUUID(),r.read.owner_id,r.read.business_id,r.read.halt_id,r.job.id,r.job.lease_token,incompleteId])).rejects.toMatchObject({code:"23514",message:"Current own stop context required"});
});
