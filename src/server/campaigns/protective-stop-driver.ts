import type { Pool } from "pg";
import type { DirectConfiguration } from "../connections/direct";
import { verifiedDirectClient } from "../connections/direct-client";
import { DirectCampaignInventory } from "../integrations/direct-campaign-inventory";
import { mutateDirect } from "../integrations/direct-mutation";
import { parseDirectJson } from "../integrations/direct-identifiers";
import type { Job } from "../jobs/store";
import type { StopReceipt } from "./budget-halt-execution";

export type ProtectivePermit = { id: string; campaign_id: string; operation: "account" | "get" | "suspend" };
export type ProtectiveStore<P extends ProtectivePermit> = {
  next(job: Job): Promise<{ kind: "blocked" } | { kind: "complete" } | { kind: "campaign"; campaignId: string; source: { connectionId: string; connectionVersion: string; clientId: string; currency: string } }>;
  permit(job: Job, campaign: string, operation: ProtectivePermit["operation"], accountRead?: string, previousRead?: string): Promise<P>;
  transmit(job: Job, permit: P): Promise<boolean>;
  receipt(permit: P, result: StopReceipt): Promise<void>;
  confirm(job: Job, permit: P, state: "SUSPENDED" | "ENDED" | "ARCHIVED"): Promise<boolean>;
  complete(job: Job): Promise<boolean>;
  defer(job: Job, seconds?: number): Promise<boolean>;
};

/** Shared bounded account/get/suspend/get protocol; each store supplies its own immutable proof. */
export async function driveProtectiveStop<P extends ProtectivePermit>(pool: Pool, store: ProtectiveStore<P>, config: DirectConfiguration | null, fetcher: typeof fetch, options: { signal?: AbortSignal }, job: Job): Promise<boolean> {

    let active:P|null=null,retryAfter=60;
    const guarded:typeof fetch=async(input,init)=>{
      options.signal?.throwIfAborted();
      if(!active)throw Error("No current own request permit");
      const request=active,url=new URL(String(input)),body=parseDirectJson(String(init?.body)) as {method?:string;params?:{SelectionCriteria?:{Ids?:unknown[]}}};
      const account=request.operation==="account",method=request.operation==="suspend"?"suspend":"get";
      if(url.origin!=="https://api.direct.yandex.com"||url.pathname!==`/json/v501/${account?"clients":"campaigns"}`||url.search||init?.method!=="POST"||body.method!==method)throw Error("Request does not match protective permit");
      if(!account){const ids=body.params?.SelectionCriteria?.Ids;if(!Array.isArray(ids)||ids.length!==1||String(ids[0])!==request.campaign_id)throw Error("Foreign stop target");}
      if(!await store.transmit(job,request))throw Error("Stop permission expired or consumed");
      options.signal?.throwIfAborted();
      const signal=options.signal?AbortSignal.any([options.signal,...(init?.signal?[init.signal]:[])]):init?.signal;
      const response=await fetcher(input,{...init,signal});
      const header=response.headers.get("Retry-After");
      if(header){const seconds=/^\d+$/.test(header)?Number(header):Math.ceil((Date.parse(header)-Date.now())/1000);if(Number.isFinite(seconds)&&seconds>0)retryAfter=Math.min(3600,Math.max(retryAfter,seconds));}
      return response;
    };
    try{
      if(!config)throw Error("Direct is not configured");
      for(let turn=0;turn<5;turn++){
        options.signal?.throwIfAborted();
        const work=await store.next(job);
        if(work.kind==="complete")return store.complete(job);
        if(work.kind==="blocked"){await store.defer(job,60);return false;}
        active=await store.permit(job,work.campaignId,"account");
        const account=active;
        const client=await verifiedDirectClient(pool,job.owner_id,work.source,config,guarded);
        await store.receipt(account,{kind:"account_verified"});active=null;
        const inventory=new DirectCampaignInventory(client);
        active=await store.permit(job,work.campaignId,"get",account.id);
        let state=await inventory.stateById(work.campaignId),read=active;
        await store.receipt(read,{kind:"observed",state:state.state});active=null;
        if(state.state==="ON"||state.state==="OFF"){
          active=await store.permit(job,work.campaignId,"suspend",account.id,read.id);
          const result=(await mutateDirect(client,"campaigns","suspend",{SelectionCriteria:{Ids:[work.campaignId]}},1))[0]!;
          const kind=result.status==="applied"&&String(result.id)!==work.campaignId?"unknown":result.status;
          await store.receipt(active,{kind});active=null;
          if(kind!=="applied"){await store.defer(job,retryAfter);return false;}
          active=await store.permit(job,work.campaignId,"get",account.id);
          state=await inventory.stateById(work.campaignId);read=active;
          await store.receipt(read,{kind:"observed",state:state.state});active=null;
        }
        if(state.state==="ON"||state.state==="OFF"){await store.defer(job,retryAfter);return false;}
        if(!await store.confirm(job,read,state.state)){await store.defer(job,retryAfter);return false;}
      }
      // Avoid monopolizing the worker when the owned campaign set is large.
      if((await store.next(job)).kind==="complete")return store.complete(job);
      await store.defer(job,1);return false;
    }catch{
      // Persist late/unknown facts even when the lease or connection was revoked.
      if(active)await store.receipt(active,{kind:"unknown"});
      if(!options.signal?.aborted){try{await store.defer(job,retryAfter);}catch{/* A different worker owns the task now. */}}
      return false;
    }
}
