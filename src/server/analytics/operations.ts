import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { decryptToken } from "../auth/token-crypto";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import type { MetrikaConfiguration } from "../connections/metrika";
import { counterCreationRequest, actionGoalRequest, type CreateMetrikaCounter, type CreateMetrikaGoal } from "../integrations/metrika-management";

const command=z.object({id:z.uuid(),sourceId:z.uuid(),kind:z.enum(["counter","check_goal","lead_goal","paid_goal"])}).strict();
type Command=z.infer<typeof command>;
type State="prepared"|"sending"|"unknown"|"verified"|"rejected"|"conflict"|"stale";
type Operation={id:string;business_id:string;owner_id:string;kind:Command["kind"];source_id:string;website:string;target_counter_id:string|null;request_input:CreateMetrikaCounter|CreateMetrikaGoal;request_payload:unknown;request_hash:string;state:State;claim_token:string|null;source_token_hash:string|null;may_have_applied:boolean;provider_id:string|null;reason:string;updated_at:Date};
const digest=(value:string)=>createHash("sha256").update(value).digest("hex");
function canonical(value:unknown):string {
  if(value!==null&&typeof value==="object"&&!Array.isArray(value))return `{${Object.entries(value).sort(([a],[b])=>a.localeCompare(b,"en")).map(([key,item])=>`${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
  if(Array.isArray(value))return `[${value.map(canonical).join(",")}]`;
  return JSON.stringify(value);
}
const fingerprint=(input:unknown,payload:unknown,website:string,source:string)=>digest(canonical({input,payload,website,source}));
const view=(row:Operation)=>({id:row.id,kind:row.kind,sourceId:row.source_id,website:row.website,eventName:row.kind==="counter"?null:(row.request_input as CreateMetrikaGoal).eventName,state:row.state,reason:row.reason,counterId:row.target_counter_id===null?null:Number(row.target_counter_id),providerId:row.provider_id===null?null:Number(row.provider_id),mayHaveApplied:row.may_have_applied,message:explanations[row.state],updatedAt:row.updated_at.toISOString()});
const explanations:Record<State,string>={prepared:"Подготовлена настройка аналитики. Изменение ещё не отправлялось.",sending:"Отправляем настройку в Метрику. Повторное создание заблокировано.",unknown:"Ответ Метрики не подтверждён. Изменение могло сохраниться; сначала проверяем результат.",verified:"Настройка аналитики подтверждена отдельным чтением Метрики. Установка на сайте ещё не проверена.",rejected:"Метрика отклонила настройку. Автоматического повтора не будет.",conflict:"В Метрике найдено несколько подходящих настроек. Нужна проверка, произвольный вариант не выбран.",stale:"Сайт или подключение изменились. Старый результат не применяется к новому подключению."};

/** Credentials returned by work/claim stay inside the server. Never serialize them in an API response. */
export class AnalyticsOperations {
  constructor(private pool:Pool,private config:MetrikaConfiguration) {}
  private async business(client:PoolClient,owner:string,business:string) {
    const row=(await client.query<{name:string;website:string}>("SELECT name,website FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE",[business,owner])).rows[0];
    if(!row)throw new DomainError("Бизнес не найден",404);return row;
  }
  private async source(client:PoolClient,owner:string,business:string,input:Command,site:{name:string;website:string}) {
    let envelope:string;let counterId:number|null=null;
    if(input.kind==="counter") {
      const existing=await client.query("SELECT 1 FROM metrika_connections WHERE business_id=$1 AND owner_id=$2 AND status='connected'",[business,owner]);
      if(existing.rowCount)throw new DomainError("Счётчик уже подключён. Используйте его настройку.",409);
      const row=(await client.query<{tokens_envelope:string}>("SELECT tokens_envelope FROM metrika_connection_attempts WHERE business_id=$1 AND owner_id=$2 AND id=$3 AND state='review' AND expires_at>clock_timestamp() AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR UPDATE",[business,owner,input.sourceId])).rows[0];
      if(!row)throw new DomainError("Подключение изменилось или истекло. Подключите Метрику заново.",409);envelope=row.tokens_envelope;
    } else {
      const row=(await client.query<{tokens_envelope:string;counter_id:string;site:string}>("SELECT tokens_envelope,counter_id::text,site FROM metrika_connections WHERE business_id=$1 AND owner_id=$2 AND id=$3 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR UPDATE",[business,owner,input.sourceId])).rows[0];
      if(!row)throw new DomainError("Подключение изменилось или истекло. Подключите Метрику заново.",409);
      const domain=(website:string)=>counterCreationRequest({name:"Проверка",website,operationId:input.id}).counter.site2.site;
      if(domain(site.website)!==domain(row.site.includes("://")?row.site:`https://${row.site}`))throw new DomainError("Адрес сайта не совпадает со счётчиком",409);
      envelope=row.tokens_envelope;counterId=Number(row.counter_id);
    }
    const requestInput=counterId===null?{name:site.name.slice(0,150),website:site.website,operationId:input.id}:{counterId,name:input.kind==="check_goal"?"Проверка установки — Штурман":input.kind==="paid_goal"?"Первый оплаченный новый клиент — Штурман":"Обращение — Штурман",eventName:`shturman_${input.kind==="check_goal"?"check":input.kind==="paid_goal"?"first_paid":"lead"}_${business.replaceAll("-","")}`};
    const payload=counterId===null?counterCreationRequest(requestInput as CreateMetrikaCounter):actionGoalRequest(requestInput as CreateMetrikaGoal);
    return {envelope,counterId,requestInput,payload,hash:fingerprint(requestInput,payload,site.website,input.sourceId)};
  }
  async prepare(owner:string,business:string,value:Command) {
    const input=command.parse(value);
    return transaction(this.pool,async client=>{
      const site=await this.business(client,owner,business);const source=await this.source(client,owner,business,input,site);
      const previous=(await client.query<Operation>("SELECT * FROM analytics_operations WHERE id=$1",[input.id])).rows[0];
      if(previous) {
        if(previous.owner_id!==owner||previous.business_id!==business||previous.kind!==input.kind||previous.request_hash!==source.hash)throw new DomainError("Этот номер операции уже использован для другой настройки",409);
        return view(previous);
      }
      const duplicate=await client.query("SELECT 1 FROM analytics_operations WHERE business_id=$1 AND source_id=$2 AND kind=$3",[business,input.sourceId,input.kind]);
      if(duplicate.rowCount)throw new DomainError("Такая настройка уже подготовлена. Проверьте её результат.",409);
      const result=await client.query<Operation>("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *",[input.id,business,owner,input.kind,input.sourceId,site.website,source.counterId,JSON.stringify(source.requestInput),JSON.stringify(source.payload),source.hash]);
      await recordEvent(client,owner,business,`analytics:${input.id}:prepared`,"analytics_setup_prepared",explanations.prepared,{operationId:input.id,kind:input.kind});
      return view(result.rows[0]!);
    }).catch(error=>{if((error as {code?:string}).code==="23505")throw new DomainError("Номер или назначение операции уже используются",409);throw error;});
  }
  private async current(client:PoolClient,owner:string,business:string,id:string) {
    const site=await this.business(client,owner,business);
    const row=(await client.query<Operation>("SELECT * FROM analytics_operations WHERE id=$1 AND owner_id=$2 AND business_id=$3 FOR UPDATE",[id,owner,business])).rows[0];
    if(!row)throw new DomainError("Настройка не найдена",404);
    const source=await this.source(client,owner,business,{id:row.id,kind:row.kind,sourceId:row.source_id},site);
    if(row.request_hash!==source.hash||row.website!==site.website)throw new DomainError("Сайт или параметры настройки изменились",409);
    return {row,source};
  }
  async work(owner:string,business:string,id:string) {
    z.uuid().parse(id);
    return transaction(this.pool,async client=>{
      const {row,source}=await this.current(client,owner,business,id);
      if(!["prepared","sending","unknown"].includes(row.state))throw new DomainError(explanations[row.state],409);
      const tokenHash=digest(source.envelope);
      if(row.source_token_hash&&row.source_token_hash!==tokenHash)throw new DomainError("Разрешение изменилось. Старый результат требует проверки.",409);
      const tokens=JSON.parse(decryptToken(source.envelope,`${owner}:metrika:${business}:tokens:${row.source_id}`,this.config.encryptionKey)) as {accessToken:string};
      return {operation:view(row),website:row.website,request:row.request_input,payload:row.request_payload,tokenHash,accessToken:tokens.accessToken,claimToken:row.claim_token};
    });
  }
  async claim(owner:string,business:string,id:string,expectedTokenHash:string) {
    return transaction(this.pool,async client=>{
      const {row,source}=await this.current(client,owner,business,id);
      if(row.state!=="prepared"||digest(source.envelope)!==expectedTokenHash)throw new DomainError("Настройка уже отправлена или подключение изменилось. Сначала проверьте результат.",409);
      const blocked=await client.query("SELECT 1 FROM analytics_operations WHERE business_id=$1 AND id<>$2 AND kind=$3 AND may_have_applied AND ((kind='counter' AND (state<>'verified' OR request_payload->'counter'->'site2'->>'site'=$5)) OR (kind<>'counter' AND target_counter_id=$4 AND state<>'verified'))",[business,id,row.kind,row.target_counter_id,row.kind==="counter"?(row.request_payload as {counter:{site2:{site:string}}}).counter.site2.site:null]);
      if(blocked.rowCount)throw new DomainError("Результат прежней настройки ещё не выяснен. Повторное создание заблокировано.",409);
      const claimToken=randomUUID();
      const changed=await client.query<Operation>("UPDATE analytics_operations SET state='sending',reason='sending',claim_token=$2,source_token_hash=$3,may_have_applied=true,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[id,claimToken,expectedTokenHash]);
      await recordEvent(client,owner,business,`analytics:${id}:sending`,"analytics_setup_sending",explanations.sending,{operationId:id,kind:row.kind});
      return {operation:view(changed.rows[0]!),claimToken};
    });
  }
  async finish(owner:string,business:string,id:string,claimToken:string,outcome:{state:"unknown"|"verified"|"rejected"|"conflict";providerId?:number}) {
    if(outcome.providerId!==undefined)z.number().int().positive().max(Number.MAX_SAFE_INTEGER).parse(outcome.providerId);
    if(outcome.state==="verified"&&outcome.providerId===undefined)throw new DomainError("Нужен подтверждённый номер настройки",400);
    return transaction(this.pool,async client=>{
      await this.business(client,owner,business);
      const row=(await client.query<Operation>("SELECT * FROM analytics_operations WHERE id=$1 AND owner_id=$2 AND business_id=$3 FOR UPDATE",[id,owner,business])).rows[0];
      if(!row)throw new DomainError("Настройка не найдена",404);
      if(row.claim_token!==claimToken)throw new DomainError("Ответ не принадлежит этой операции",409);
      if(!["sending","unknown"].includes(row.state)) {
        if(row.state===outcome.state&&(outcome.providerId===undefined||Number(row.provider_id)===outcome.providerId))return view(row);
        throw new DomainError("Результат настройки уже изменился",409);
      }
      let state:State=outcome.state;
      try {const current=await this.current(client,owner,business,id);if(digest(current.source.envelope)!==row.source_token_hash)state="stale";}
      catch(error){if(error instanceof DomainError&&[400,404,409].includes(error.status))state="stale";else throw error;}
      const reason=state==="stale"?"source_changed":state;
      const changed=await client.query<Operation>("UPDATE analytics_operations SET state=$2,reason=$3,provider_id=COALESCE($4,provider_id),may_have_applied=$5,updated_at=clock_timestamp() WHERE id=$1 RETURNING *",[id,state,reason,outcome.providerId??null,outcome.state!=="rejected"]);
      await recordEvent(client,owner,business,`analytics:${id}:${state}`,`analytics_setup_${state}`,explanations[state],{operationId:id,kind:row.kind,providerId:outcome.providerId??null});
      return view(changed.rows[0]!);
    });
  }
  async list(owner:string,business:string) {
    const rows=await this.pool.query<Operation>("SELECT * FROM analytics_operations WHERE owner_id=$1 AND business_id=$2 ORDER BY created_at,id",[owner,business]);return rows.rows.map(view);
  }
}
