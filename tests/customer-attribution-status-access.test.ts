import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll,afterEach,beforeAll,expect,it } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerAttributionEvidence } from "../src/server/analytics/customer-attribution-evidence";
import { projectionStatusFixture } from "./helpers/projection-status-fixture";
const key=Buffer.alloc(32,32).toString("base64"),owners:string[]=[];let pool:Pool;
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");pool=new Pool({connectionString:url,max:5});await migrate(pool,process.env.AUTH_SECRET??"");},120000);
afterEach(async()=>{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});
afterAll(async()=>{await pool?.end();});
it("без прохода сообщает ожидание, не создавая заданий и истории",async()=>{
  const f=await projectionStatusFixture(pool,owners,key),service=new CustomerAttributionEvidence(pool,key);
  const before=await pool.query("SELECT (SELECT count(*)::int FROM jobs WHERE owner_id=$1) jobs,(SELECT count(*)::int FROM audit_events WHERE owner_id=$1) audit",[f.owner]);
  expect(await service.readPersonStatus(f.owner,f.business,{personId:f.personId,testMode:false})).toEqual({businessId:f.business,personId:f.personId,testMode:false,state:"waiting",confirmed:false,verifiedAt:null});
  expect((await pool.query("SELECT (SELECT count(*)::int FROM jobs WHERE owner_id=$1) jobs,(SELECT count(*)::int FROM audit_events WHERE owner_id=$1) audit",[f.owner])).rows).toEqual(before.rows);
});
it("чужой человек, владелец, бизнес и режим закрыты",async()=>{
  const f=await projectionStatusFixture(pool,owners,key),other=await projectionStatusFixture(pool,owners,key),service=new CustomerAttributionEvidence(pool,key);
  for(const [owner,business,personId,testMode] of [[other.owner,f.business,f.personId,false],[f.owner,other.business,other.personId,false],[f.owner,f.business,other.personId,false],[f.owner,f.business,f.personId,true],[f.owner,randomUUID(),f.personId,false]] as const)
    await expect(service.readPersonStatus(owner,business,{personId,testMode})).rejects.toMatchObject({status:404});
});
it("собственная тестовая оплата не получает реального результата",async()=>{
  const f=await projectionStatusFixture(pool,owners,key,{testMode:true});
  expect(await new CustomerAttributionEvidence(pool,key).readPersonStatus(f.owner,f.business,{personId:f.personId,testMode:true})).toMatchObject({state:"inactive",confirmed:false,verifiedAt:null,testMode:true});
});
it("запрещает неподтверждённые поля, номера и режим по умолчанию",async()=>{
  const service=new CustomerAttributionEvidence(pool,key);
  for(const input of [{personId:randomUUID()},{personId:"foreign",testMode:false},{personId:randomUUID(),testMode:false,confirmed:true}])await expect(service.readPersonStatus("unowned",randomUUID(),input)).rejects.toThrow();
});
