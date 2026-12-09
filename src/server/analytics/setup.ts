import { z } from "zod";
import type { Pool } from "pg";
import { DomainError } from "../errors";
import { eligibleCounters, MetrikaConnections, type MetrikaConfiguration } from "../connections/metrika";
import { MetrikaClient } from "../integrations/metrika";
import { actionGoalRequest, counterCreationRequest, MetrikaManagement, MetrikaMutationRejected, type CreateMetrikaCounter, type CreateMetrikaGoal } from "../integrations/metrika-management";
import { AnalyticsOperations } from "./operations";

export const analyticsCommand=z.object({id:z.uuid(),sourceId:z.uuid(),kind:z.enum(["counter","check_goal","lead_goal","paid_goal"])}).strict();

/** All modifying requests pass through the durable claim. A sending/unknown operation only reads. */
export class AnalyticsSetup {
  private operations:AnalyticsOperations;
  private connections:MetrikaConnections;
  constructor(pool:Pool,config:MetrikaConfiguration,private fetcher:typeof fetch=fetch) {this.operations=new AnalyticsOperations(pool,config);this.connections=new MetrikaConnections(pool,config,fetcher);}
  // This screen configures website checks and leads; paid signals have their own workflow.
  async list(owner:string,business:string){return (await this.operations.list(owner,business)).filter(operation=>operation.kind!=="paid_goal");}

  private async connectCounter(owner:string,business:string,operation:Awaited<ReturnType<AnalyticsOperations["prepare"]>>) {
    if(operation.state!=="verified"||operation.providerId===null)return {...operation,connectionConfirmed:false};
    try {
      const state=await this.connections.state(owner,business);
      if(state.connection?.status==="connected") {
        if(Number(state.connection.counter_id)!==operation.providerId)return {...operation,connectionConfirmed:false,connectionMessage:"Подключён другой счётчик. Проверьте выбранный сайт."};
        const code=await this.connections.installation(owner,business);
        return {...operation,connectionConfirmed:code.counterId===operation.providerId};
      }
      await this.connections.refreshCounters(owner,business,operation.sourceId);
      const confirmed=await this.connections.confirm(owner,business,operation.sourceId,operation.providerId);
      return {...operation,connectionConfirmed:confirmed.connection?.status==="connected"&&Number(confirmed.connection.counter_id)===operation.providerId};
    }catch(error){if(error instanceof DomainError)return {...operation,connectionConfirmed:false,connectionMessage:"Счётчик создан. Подключите Метрику заново и выберите его."};throw error;}
  }
  async run(owner:string,business:string,value:z.infer<typeof analyticsCommand>) {
    const input=analyticsCommand.parse(value);
    const previous=(await this.operations.list(owner,business)).find(operation=>operation.id===input.id);
    if(previous&&previous.state==="verified"&&previous.kind==="counter") {
      if(input.kind!==previous.kind||input.sourceId!==previous.sourceId)throw new DomainError("Этот номер операции уже использован для другой настройки",409);
      return this.connectCounter(owner,business,previous);
    }
    const prepared=await this.operations.prepare(owner,business,input);
    if(["verified","rejected","conflict","stale"].includes(prepared.state))return prepared;
    const work=await this.operations.work(owner,business,input.id);
    const reader=new MetrikaClient({token:work.accessToken,fetcher:this.fetcher});
    const management=new MetrikaManagement({token:work.accessToken,fetcher:this.fetcher});
    let matches:number[];
    if(input.kind==="counter") {
      const payload=counterCreationRequest(work.request as CreateMetrikaCounter);
      // Same marker with changed settings must be verified or rejected, never followed by another POST.
      matches=(await reader.counters()).filter(counter=>counter.name===payload.counter.name).map(counter=>counter.id);
    }else{
      const goal=work.request as CreateMetrikaGoal;
      const counter=await reader.counter(goal.counterId);
      if(eligibleCounters([counter],work.website).length!==1)throw new DomainError("Сайт или права счётчика изменились. Проверьте подключение.",409);
      const payload=actionGoalRequest(goal);
      matches=(await reader.goals(goal.counterId)).filter(candidate=>candidate.type==="action"&&"conditions" in candidate&&candidate.conditions?.length===1&&candidate.conditions[0]?.type==="exact"&&candidate.conditions[0]?.url===payload.goal.conditions[0]!.url).map(candidate=>candidate.id);
    }
    let claimToken=work.claimToken;
    if(work.operation.state==="prepared")claimToken=(await this.operations.claim(owner,business,input.id,work.tokenHash)).claimToken;
    if(!claimToken)throw new DomainError("Не найдено право завершить настройку",409);
    if(matches.length>1)return this.operations.finish(owner,business,input.id,claimToken,{state:"conflict"});
    if(matches.length===0&&work.operation.state!=="prepared")return this.operations.finish(owner,business,input.id,claimToken,{state:"unknown"});
    let providerId=matches[0];
    let outcome:"verified"|"rejected"|"unknown"="verified";
    try {
      // Recheck the source after the claim. No transaction is held during either external request.
      await this.operations.work(owner,business,input.id);
      if(providerId===undefined) {
        const created=input.kind==="counter"?await management.createCounter(work.request as CreateMetrikaCounter):await management.createActionGoal(work.request as CreateMetrikaGoal);
        providerId=created.id;
      }
      if(input.kind==="counter")await management.verifyCounter(providerId,work.request as CreateMetrikaCounter);
      else await management.verifyActionGoal(providerId,work.request as CreateMetrikaGoal);

    } catch(error) {
      // Do not log or persist the raw provider error, credentials, or response body.
      // Only a documented rejection of the creating POST proves that it did not apply.
      outcome=providerId===undefined&&error instanceof MetrikaMutationRejected?"rejected":"unknown";
    }
    const result=await this.operations.finish(owner,business,input.id,claimToken,{state:outcome,providerId});
    return input.kind==="counter"&&result.state==="verified"?this.connectCounter(owner,business,result):result;
  }
}
