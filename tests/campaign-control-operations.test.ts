import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll,afterEach,beforeAll,expect,it,vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { campaignControlFixture } from "./helpers/campaign-control-fixture";
let pool:Pool;const owners:string[]=[];
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url || !new URL(url).pathname.endsWith("_test") || url===process.env.DATABASE_URL)throw Error("Separate database required");pool=new Pool({connectionString:url,max:5});await migrate(pool,process.env.AUTH_SECRET??"");},120000);
afterEach(async()=>{vi.useRealTimers();vi.unstubAllEnvs();await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners.splice(0)]);});
afterAll(async()=>{await pool?.end();});
const command=(f:Awaited<ReturnType<typeof campaignControlFixture>>,kind:"launch"|"increase"|"stop"|"moderate",extra:Record<string,unknown>={})=>({operationId:randomUUID(),executionId:f.executionId,campaignId:f.campaignId,kind,explanation:"Проверка управления собственной кампанией",...extra});

it("launches once with a real financial gate, activates the period, and permits subsequent control",async()=>{
 const f=await campaignControlFixture(pool,owners),input=command(f,"launch"),prepared=await f.worker.prepare(f.owner,input);
 expect(f.mutations).toEqual([]);expect((await f.worker.run(f.owner,prepared.id)).state).toBe("verified");
 expect(f.mutations.map(m=>m.method)).toEqual(["resume"]);
 expect((await pool.query("SELECT status FROM budget_plans WHERE id=$1",[f.planId])).rows[0].status).toBe("active");
 expect((await f.worker.prepare(f.owner,input)).id).toBe(prepared.id);await f.worker.run(f.owner,prepared.id);expect(f.mutations).toHaveLength(1);
 const stopped=await f.worker.prepare(f.owner,command(f,"stop"));expect((await f.worker.run(f.owner,stopped.id)).state).toBe("verified");
 expect(f.mutations.map(m=>m.method)).toEqual(["resume","suspend"]);
});

it("reports the most recent verified stop instead of an old launch",async()=>{
 const f=await campaignControlFixture(pool,owners);
 const launch=await f.worker.prepare(f.owner,command(f,"launch"));
 await f.worker.run(f.owner,launch.id);
 expect((await f.store.targets(f.owner,f.businessId))[0]?.launchConfirmed).toBe(true);
 const stop=await f.worker.prepare(f.owner,command(f,"stop"));
 await f.worker.run(f.owner,stop.id);
 expect((await f.store.targets(f.owner,f.businessId))[0]?.launchConfirmed).toBe(false);
});
it("does not send any mutation without verified account terms",async()=>{const f=await campaignControlFixture(pool,owners);vi.stubEnv("YANDEX_DIRECT_VERIFIED_TERMS","");const p=await f.worker.prepare(f.owner,command(f,"launch"));expect((await f.worker.run(f.owner,p.id)).state).toBe("prepared");expect(f.mutations).toEqual([]);});
it("does not send a new resume after a lost response",async()=>{const f=await campaignControlFixture(pool,owners),p=await f.worker.prepare(f.owner,command(f,"launch"));f.control.lose=true;expect((await f.worker.run(f.owner,p.id)).state).toBe("unknown");f.control.lose=false;expect((await f.worker.run(f.owner,p.id)).state).toBe("verified");expect(f.mutations.map(m=>m.method)).toEqual(["resume"]);});

it("leaves an uncertain unobserved write unresolved instead of retrying it",async()=>{
 const f=await campaignControlFixture(pool,owners),p=await f.worker.prepare(f.owner,command(f,"launch"));
 f.control.apply=false;f.control.lose=true;
 expect((await f.worker.run(f.owner,p.id)).state).toBe("unknown");
 f.control.lose=false;
 expect((await f.worker.run(f.owner,p.id)).state).toBe("unknown");
 expect((await f.worker.run(f.owner,p.id)).state).toBe("unknown");
 expect(f.mutations.map(m=>m.method)).toEqual(["resume"]);
 expect((await pool.query("SELECT transmitted_at FROM campaign_control_operations WHERE id=$1",[p.id])).rows[0].transmitted_at).toBeInstanceOf(Date);
});
it("continues from actual ad approval into one separately admitted launch",async()=>{
 const f=await campaignControlFixture(pool,owners);f.provider.ads[0]!.Status="DRAFT";
 const p=await f.worker.prepare(f.owner,command(f,"moderate"));
 const child=await f.worker.run(f.owner,p.id);
 expect(child.kind).toBe("launch");expect(child.state).toBe("prepared");
 expect(f.mutations.map(m=>m.method)).toEqual(["moderate"]);
 expect((await f.worker.run(f.owner,child.id)).state).toBe("verified");
 expect((await f.worker.run(f.owner,p.id)).id).toBe(child.id);
 expect(f.mutations.map(m=>m.method)).toEqual(["moderate","resume"]);
 expect((await f.store.history(f.owner,f.businessId)).filter(item=>item.kind==="launch")).toHaveLength(1);
});
it("does not dispatch after the cabinet token changes",async()=>{
 const f=await campaignControlFixture(pool,owners),p=await f.worker.prepare(f.owner,command(f,"launch"));
 await pool.query("UPDATE direct_connections SET tokens_envelope='changed-fixture-envelope' WHERE owner_id=$1",[f.owner]);
 await expect(f.worker.run(f.owner,p.id)).rejects.toThrow();
 expect(f.mutations).toEqual([]);
 expect((await f.store.read(f.owner,p.id)).state).not.toBe("verified");
});
it("cancels expired preparation before any transport permission is used",async()=>{
 const f=await campaignControlFixture(pool,owners),p=await f.worker.prepare(f.owner,command(f,"launch"));
 vi.setSystemTime(new Date(f.now.getTime()+6*60000));
 expect((await f.worker.run(f.owner,p.id)).state).toBe("cancelled");
 expect(f.mutations).toEqual([]);
});
it("rejects control of another owner's prepared campaign",async()=>{const f=await campaignControlFixture(pool,owners);await expect(f.worker.prepare("other-owner",command(f,"launch"))).rejects.toThrow();expect(f.mutations).toEqual([]);});
it("stops a running owned campaign while paid actions are disabled",async()=>{const f=await campaignControlFixture(pool,owners);f.provider.campaigns[0]!.State="ON";f.provider.ads[0]!.State="ON";vi.stubEnv("AD_SPENDING_ENABLED","false");const p=await f.worker.prepare(f.owner,command(f,"stop"));expect((await f.worker.run(f.owner,p.id)).state).toBe("verified");expect(f.mutations.map(m=>m.method)).toEqual(["suspend"]);});
it("does not require ad approval to stop the owned campaign",async()=>{const f=await campaignControlFixture(pool,owners);f.provider.campaigns[0]!.State="ON";f.provider.ads[0]!.Status="REJECTED";vi.stubEnv("AD_SPENDING_ENABLED","false");const p=await f.worker.prepare(f.owner,command(f,"stop"));expect((await f.worker.run(f.owner,p.id)).state).toBe("verified");expect(f.mutations.map(m=>m.method)).toEqual(["suspend"]);});

it("does not claim a campaign with an individually suspended ad is ready to launch",async()=>{const f=await campaignControlFixture(pool,owners);f.provider.ads[0]!.State="SUSPENDED";await expect(f.worker.prepare(f.owner,command(f,"launch"))).rejects.toThrow();expect(f.mutations).toEqual([]);});
it("does not claim launch verified when its ad was suspended during dispatch",async()=>{const f=await campaignControlFixture(pool,owners),p=await f.worker.prepare(f.owner,command(f,"launch"));f.control.before=async()=>{f.provider.ads[0]!.State="SUSPENDED";};expect((await f.worker.run(f.owner,p.id)).state).not.toBe("verified");expect(f.mutations.map(m=>m.method)).toEqual(["resume"]);await f.worker.run(f.owner,p.id);expect(f.mutations).toHaveLength(1);});
it("increases and restores within the same period without releasing its full reservation",async()=>{
 const f=await campaignControlFixture(pool,owners),launch=await f.worker.prepare(f.owner,command(f,"launch"));await f.worker.run(f.owner,launch.id);
 const campaign=f.provider.campaigns[0]!,before=structuredClone(campaign.UnifiedCampaign) as {BiddingStrategy:{Search:{WbMaximumClicks:{CustomPeriodBudget:{SpendLimit:number;StartDate:string;EndDate:string;AutoContinue:string}}}}};
 const initial=before.BiddingStrategy.Search.WbMaximumClicks.CustomPeriodBudget;
 const growth=await f.worker.prepare(f.owner,command(f,"increase",{targetSpendLimitMicros:initial.SpendLimit+100000000}));expect((await f.worker.run(f.owner,growth.id)).state).toBe("verified");
 const restored=await f.worker.restore(f.owner,growth.id,randomUUID());expect((await f.worker.run(f.owner,restored.id)).state).toBe("verified");
 expect((campaign.UnifiedCampaign as typeof before).BiddingStrategy.Search.WbMaximumClicks.CustomPeriodBudget).toEqual(initial);
 const money=(await pool.query("SELECT amount_kopecks::text,released_at FROM budget_reservations WHERE plan_id=$1",[f.planId])).rows;
 expect(money).toEqual([{amount_kopecks:"1000000",released_at:null}]);expect(f.mutations.map(m=>m.method)).toEqual(["resume","update","update"]);
 expect((await f.store.history(f.owner,f.businessId)).filter(r=>r.state==="verified")).toHaveLength(3);
});
it("refuses an increase exceeding the already reserved total",async()=>{const f=await campaignControlFixture(pool,owners),growth=await f.worker.prepare(f.owner,command(f,"increase",{targetSpendLimitMicros:10000000000}));expect((await f.worker.run(f.owner,growth.id)).state).toBe("prepared");expect(f.mutations).toEqual([]);});
it("cancels a prepared action without touching the provider",async()=>{const f=await campaignControlFixture(pool,owners),p=await f.worker.prepare(f.owner,command(f,"launch"));expect((await f.store.cancel(f.owner,p.id)).state).toBe("cancelled");expect((await f.worker.run(f.owner,p.id)).state).toBe("cancelled");expect(f.mutations).toEqual([]);});
it("keeps repeated preparation idempotent and rejects a conflicting command",async()=>{const f=await campaignControlFixture(pool,owners),input=command(f,"launch");const [a,b]=await Promise.all([f.worker.prepare(f.owner,input),f.worker.prepare(f.owner,input)]);expect(a.id).toBe(b.id);await expect(f.worker.prepare(f.owner,{...input,kind:"stop"})).rejects.toThrow();expect(f.mutations).toEqual([]);});
it("rolls back a verified result together with its audit when the database write fails",async()=>{
 const f=await campaignControlFixture(pool,owners),p=await f.worker.prepare(f.owner,command(f,"launch"));
 // Cause a real database error only for this fixture owner; never substitute the transaction.
 const functionName="fixture_control_audit_"+randomUUID().replaceAll("-","");
 await pool.query(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='campaign_control_result' THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END $$`);
 await pool.query(`CREATE TRIGGER ${functionName} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${functionName}()`);
 try{
  await expect(f.worker.run(f.owner,p.id)).rejects.toThrow();
  expect((await pool.query("SELECT status FROM budget_plans WHERE id=$1",[f.planId])).rows[0].status).toBe("draft");
  expect((await f.store.read(f.owner,p.id)).state).not.toBe("verified");
 }finally{await pool.query(`DROP TRIGGER ${functionName} ON audit_events`);await pool.query(`DROP FUNCTION ${functionName}()`);}
 expect((await f.worker.run(f.owner,p.id)).state).toBe("verified");expect(f.mutations.map(m=>m.method)).toEqual(["resume"]);
});
