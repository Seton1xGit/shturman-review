import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { DirectClient } from "../src/server/integrations/yandex-direct";
import { DirectPeriodControl, periodControlRequest } from "../src/server/integrations/direct-period-control";
import type { ExecutionCampaign } from "../src/server/campaigns/execution-store";

const expected: ExecutionCampaign={Name:"Fixture · sht:control:search",StartDate:"2030-01-01",EndDate:"2030-01-07",TimeZone:"Europe/Moscow",UnifiedCampaign:{BiddingStrategy:{Search:{BiddingStrategyType:"WB_MAXIMUM_CLICKS",WbMaximumClicks:{CustomPeriodBudget:{SpendLimit:2100000000,StartDate:"2030-01-01",EndDate:"2030-01-07",AutoContinue:"NO"}}},Network:{BiddingStrategyType:"SERVING_OFF"}},CounterIds:{Items:[123]},AttributionModel:"AUTO",Settings:[{Option:"ALTERNATIVE_TEXTS_ENABLED",Value:"NO"}]}};
afterEach(()=>vi.unstubAllEnvs());
function fixture(options:{apply?:boolean;lose?:boolean;reject?:boolean}={}){
 const current=structuredClone(expected);let state="SUSPENDED";
 const calls:{service:string;method:string;params:Record<string,unknown>}[]=[];
 const fetcher:typeof fetch=async(url,init)=>{
  const service=new URL(String(url)).pathname.split("/").at(-1)!,body=JSON.parse(String(init?.body));calls.push({service,...body});
  if(service!=="campaigns")throw Error("Unexpected service");
  if(body.method==="get")return Response.json({result:{Campaigns:[{...structuredClone(current),Id:101,Type:"UNIFIED_CAMPAIGN",Currency:"RUB",State:state,Status:"ACCEPTED",Statistics:{Clicks:5,Impressions:100},UnifiedCampaign:{...structuredClone(current.UnifiedCampaign),PackageBiddingStrategy:null}}]}});
  if(options.reject)return Response.json({result:{[body.method==="update"?"UpdateResults":body.method==="resume"?"ResumeResults":"SuspendResults"]:[{Errors:[{Code:123,Message:"Fixture rejection"}]}]}});
  if(options.apply!==false){
   if(body.method==="resume")state="ON";
   else if(body.method==="suspend")state="SUSPENDED";
   else if(body.method==="update")current.UnifiedCampaign.BiddingStrategy.Search=structuredClone(body.params.Campaigns[0].UnifiedCampaign.BiddingStrategy.Search);
   else throw Error("Unexpected mutation");
  }
  if(options.lose)throw Error("Lost response after possible application");
  const key={resume:"ResumeResults",update:"UpdateResults",suspend:"SuspendResults"}[body.method as "resume"];
  return Response.json({result:{[key]:[{Id:101}]}});
 };
 const permit=vi.fn(async()=>{}),clock={now:new Date("2030-01-02T09:00:00Z")};
 const adapter=new DirectPeriodControl(new DirectClient({token:"fixture-not-real",fetcher}),permit,()=>clock.now);
 const command=(kind:"launch"|"increase"|"restore"|"stop",targetSpendLimitMicros?:number)=>({operationId:randomUUID(),campaignId:101,kind,expected:structuredClone(current),...(targetSpendLimitMicros===undefined?{}:{targetSpendLimitMicros})});
 return{adapter,permit,calls,clock,command,setState:(value:string)=>{state=value;},change:()=>{current.Name="Changed externally";}};
}
it("does not send a mutation during preparation",async()=>{const f=fixture();await f.adapter.prepare(f.command("launch"));expect(f.calls.map(c=>c.method)).toEqual(["get"]);expect(f.permit).not.toHaveBeenCalled();});
it("launches once and verifies actual provider state",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture(),plan=await f.adapter.prepare(f.command("launch"));expect(await f.adapter.send(plan)).toEqual({state:"verified",requestHash:plan.requestHash});expect(f.permit).toHaveBeenCalledOnce();expect(f.calls.filter(c=>c.method==="resume")).toHaveLength(1);expect(await f.adapter.send(plan)).toMatchObject({state:"verified"});expect(f.calls.filter(c=>c.method==="resume")).toHaveLength(1);});
it("does not call resume when spending is disabled",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","false");const f=fixture(),plan=await f.adapter.prepare(f.command("launch"));await expect(f.adapter.send(plan)).rejects.toThrow();expect(f.permit).not.toHaveBeenCalled();expect(f.calls.every(c=>c.method==="get")).toBe(true);});
it("does not send after a denied persistent permit",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture();f.permit.mockRejectedValueOnce(Error("Denied"));await expect(f.adapter.send(await f.adapter.prepare(f.command("launch")))).rejects.toThrow("Denied");expect(f.calls.every(c=>c.method==="get")).toBe(true);});
it("increases only the original period limit and reads back the result",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture(),plan=await f.adapter.prepare(f.command("increase",2200000000));expect(await f.adapter.send(plan)).toMatchObject({state:"verified"});expect(f.calls.find(c=>c.method==="update")?.params).toEqual({Campaigns:[{Id:101,UnifiedCampaign:{BiddingStrategy:{Search:{BiddingStrategyType:"WB_MAXIMUM_CLICKS",WbMaximumClicks:{CustomPeriodBudget:{SpendLimit:2200000000,StartDate:"2030-01-01",EndDate:"2030-01-07",AutoContinue:"NO"}}}}}}]});expect(plan.before).toEqual(expected);});
it("reports pending instead of treating update success as verification",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture({apply:false}),plan=await f.adapter.prepare(f.command("increase",2200000000));expect(await f.adapter.send(plan)).toMatchObject({state:"pending"});});
it("preserves unknown outcome after transport loss without retrying",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture({lose:true}),plan=await f.adapter.prepare(f.command("launch"));expect(await f.adapter.send(plan)).toMatchObject({state:"unknown"});expect(f.calls.filter(c=>c.method==="resume")).toHaveLength(1);expect(await f.adapter.observe(plan)).toBe("target");expect(f.calls.filter(c=>c.method==="resume")).toHaveLength(1);});
it("refuses externally changed settings before mutation",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture(),plan=await f.adapter.prepare(f.command("launch"));f.change();await expect(f.adapter.send(plan)).rejects.toThrow();expect(f.permit).not.toHaveBeenCalled();});
it("rejects a rewritten request fingerprint",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture(),plan=await f.adapter.prepare(f.command("increase",2200000000));plan.after.Name="Forged";await expect(f.adapter.send(plan)).rejects.toThrow();expect(f.permit).not.toHaveBeenCalled();});
it("does not send after plan expiry",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture(),plan=await f.adapter.prepare(f.command("launch"));f.clock.now=new Date(Date.parse(plan.expiresAt));await expect(f.adapter.send(plan)).rejects.toThrow();expect(f.permit).not.toHaveBeenCalled();});
it("does not launch before the agreed period",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture(),plan=await f.adapter.prepare(f.command("launch"));f.clock.now=new Date("2029-12-31T12:00:00Z");await expect(f.adapter.send(plan)).rejects.toThrow();expect(f.permit).not.toHaveBeenCalled();});
it.each([2100000000,2000000000])("does not accept an increase to %s",async amount=>{const f=fixture();await expect(f.adapter.prepare(f.command("increase",amount))).rejects.toThrow();});
it("restores a different previous limit without changing dates",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","true");const f=fixture(),plan=await f.adapter.prepare(f.command("restore",2000000000));expect(periodControlRequest(plan).method).toBe("update");expect(await f.adapter.send(plan)).toMatchObject({state:"verified"});});
it("permits protective suspension while spending is off",async()=>{vi.stubEnv("AD_SPENDING_ENABLED","false");const f=fixture();f.setState("ON");const plan=await f.adapter.prepare(f.command("stop"));expect(await f.adapter.send(plan)).toMatchObject({state:"verified"});expect(f.calls.filter(c=>c.method==="suspend")).toHaveLength(1);});
