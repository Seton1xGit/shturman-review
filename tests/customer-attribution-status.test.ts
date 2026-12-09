import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll,afterEach,beforeAll,expect,it } from "vitest";
import { migrate } from "../src/server/migrations";
import { CustomerAttributionEvidence } from "../src/server/analytics/customer-attribution-evidence";
import { attributionEvidenceFixture } from "./helpers/attribution-evidence-fixture";

const key=Buffer.alloc(32,32).toString("base64"),owners:string[]=[];let pool:Pool;
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate database required");pool=new Pool({connectionString:url,max:5});await migrate(pool,process.env.AUTH_SECRET??"");},120000);
afterEach(async()=>{await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});
afterAll(async()=>{await pool?.end();});
it("показывает только текущую собственную связь после настоящих двух проходов",async()=>{
  const f=await attributionEvidenceFixture(pool,owners,key),service=new CustomerAttributionEvidence(pool,key);
  const person=f.personId;
  expect(await service.readPersonStatus(f.owner,f.business,{personId:person,testMode:false})).toMatchObject({state:"checking",confirmed:false});
  for(let turn=0;turn<8;turn++)if(await f.evidence.step(await f.claim()))break;
  const result=await service.readPersonStatus(f.owner,f.business,{personId:person,testMode:false});
  expect(result).toMatchObject({businessId:f.business,personId:person,testMode:false,state:"confirmed",confirmed:true});
  expect(result.verifiedAt).toEqual(expect.any(String));
  expect(Object.keys(result).sort()).toEqual(["businessId","confirmed","personId","state","testMode","verifiedAt"].sort());
  expect(JSON.stringify(result)).not.toContain("9007199254740993");
  await expect(service.readPersonStatus(randomUUID(),f.business,{personId:person,testMode:false})).rejects.toMatchObject({status:404});
  await expect(service.readPersonStatus(f.owner,f.business,{personId:randomUUID(),testMode:false})).rejects.toMatchObject({status:404});
  await expect(service.readPersonStatus(f.owner,f.business,{personId:person,testMode:true})).rejects.toMatchObject({status:404});
  await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1",[f.owner]);
  expect(await service.readPersonStatus(f.owner,f.business,{personId:person,testMode:false})).toMatchObject({state:"stale",confirmed:false,verifiedAt:null});
},600000);
