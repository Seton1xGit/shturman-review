import type { Pool } from "pg";
import { vi } from "vitest";
import { CampaignExecutionStore } from "../../src/server/campaigns/execution-store";
import { CampaignExecutor } from "../../src/server/campaigns/execution";
import { CampaignControlWorker } from "../../src/server/campaigns/control-worker";
import { CampaignControlOperations } from "../../src/server/campaigns/control-operations";
import { parseDirectJson } from "../../src/server/integrations/direct-identifiers";
import { draftConfig,financialDraftFixture } from "./financial-draft-fixture";
import { preparationDirectProvider } from "./preparation-direct-provider";

export async function campaignControlFixture(pool:Pool,owners:string[],options:{elapsedDays?:number;configureAnalytics?:NonNullable<Parameters<typeof financialDraftFixture>[3]>["configureAnalytics"]}={}){
 const now=(await pool.query<{now:Date}>("SELECT clock_timestamp() now")).rows[0]!.now;
 const day=(date:Date)=>new Intl.DateTimeFormat("en-CA",{timeZone:"Europe/Moscow",year:"numeric",month:"2-digit",day:"2-digit"}).format(date);
 const elapsed=options.elapsedDays??0;if(!Number.isInteger(elapsed)||elapsed<0||elapsed>14)throw Error("Invalid fixture elapsed days");
 const startsOn=day(new Date(now.getTime()-elapsed*86400000)),endsOn=day(new Date(now.getTime()+6*86400000));
 vi.useFakeTimers({toFake:["Date"]});vi.setSystemTime(new Date(now.getTime()-(elapsed+1)*86400000));
 const source=await financialDraftFixture(pool,owners,["search"],{startsOn,endsOn,growthReserveBasisPoints:2000,configureAnalytics:options.configureAnalytics});
 const provider=preparationDirectProvider(),journal=new CampaignExecutionStore(pool),run=await journal.prepareFinancialDrafts(source.owner,source.input);
 const token=(await journal.claim(source.owner,run.id)).leaseToken,executor=new CampaignExecutor(pool,draftConfig,provider.fetcher);
 for(const step of run.steps)await executor.step(source.owner,run.id,step.id,token);
 const groups=await journal.prepareDraftGroup(source.owner,run.id,"search",token);
 await executor.step(source.owner,run.id,groups.steps.find(s=>s.kind==="create_draft_group")!.id,token);
 const content=await executor.prepareDraftContent(source.owner,run.id,"search",token);
 for(const kind of ["configure_autotargeting","create_draft_ad"])await executor.step(source.owner,run.id,content.steps.find(s=>s.kind===kind)!.id,token);
 await executor.verifyFinancialDrafts(source.owner,run.id,token);vi.setSystemTime(now);
 const campaigns=provider.campaigns,ads=provider.ads;
 for(const c of campaigns)c.Status="ACCEPTED";for(const a of ads)a.Status="ACCEPTED";
 const mutations:{service:string;method:string;params:unknown}[]=[];
 const control={lose:false,apply:true,before:undefined as undefined|(()=>Promise<void>)};
 const fetcher:typeof fetch=async(url,init)=>{
  const service=new URL(String(url)).pathname.split("/").at(-1)!,body=parseDirectJson(String(init?.body)) as {method:string;params:Record<string,unknown>};
  if(body.method==="get")return provider.fetcher(url,init);
  if(!["resume","update","suspend","moderate"].includes(body.method))throw Error("Unexpected control mutation");
  mutations.push({service,...body});await control.before?.();
  const selected=body.params.SelectionCriteria as {Ids:(string|number)[]}|undefined;
  const updates=body.params.Campaigns as {Id:number;UnifiedCampaign:{BiddingStrategy:{Search:unknown}}}[]|undefined;
  const id=selected?.Ids[0]??updates?.[0]?.Id;
  const campaign=campaigns.find(c=>String(c.Id)===String(id));
  if(control.apply){
   if(service==="campaigns" && body.method==="resume" && campaign){campaign.State="ON";for(const a of ads)if(a.CampaignId===campaign.Id && a.State!=="SUSPENDED")a.State="ON";}
   else if(service==="campaigns" && body.method==="suspend" && campaign){campaign.State="SUSPENDED";for(const a of ads)if(a.CampaignId===campaign.Id)a.State="OFF";}
   else if(service==="campaigns" && body.method==="update" && campaign){(campaign.UnifiedCampaign as {BiddingStrategy:{Search:unknown}}).BiddingStrategy.Search=structuredClone(updates![0]!.UnifiedCampaign.BiddingStrategy.Search);}
   else if(service==="ads" && body.method==="moderate"){const a=ads.find(a=>String(a.Id)===String(id));if(!a)throw Error("Unknown fixture ad");a.Status="ACCEPTED";for(const c of campaigns)if(c.Id===a.CampaignId)c.Status="ACCEPTED";}
   else throw Error("Control mutation does not match fixture objects");
  }
  if(control.lose)throw Error("Lost control reply after possible application");
  const key={resume:"ResumeResults",update:"UpdateResults",suspend:"SuspendResults",moderate:"ModerateResults"}[body.method as "resume"];
  return Response.json({result:{[key]:[{Id:id}]}});
 };
 vi.stubEnv("AD_SPENDING_ENABLED","true");
 vi.stubEnv("YANDEX_DIRECT_VERIFIED_TERMS",JSON.stringify({version:1,accounts:[{clientId:"123",policyId:"fixture-terms-not-production",countryId:225,currency:"RUB",type:"CLIENT",vatBasisPoints:2200,grossMultiplierBasisPoints:12200,verifiedOn:startsOn,validThrough:endsOn,evidenceUrl:"https://example.test/fixture-terms",evidenceSha256:"a".repeat(64),contractReference:"synthetic-contract"}]}));
 const worker=new CampaignControlWorker(pool,draftConfig,undefined,fetcher),store=new CampaignControlOperations(pool);
 return{...source,provider,mutations,control,fetcher,worker,store,executionId:run.id,campaignId:Number(campaigns[0]!.Id),now,startsOn,endsOn};
}
