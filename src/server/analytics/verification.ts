import {createHash,randomUUID} from "node:crypto";
import {verificationSnippet} from "../../lib/analytics-verification";
import type {Pool,PoolClient} from "pg";
import {transaction} from "../db";
import {DomainError} from "../errors";
import {decryptToken} from "../auth/token-crypto";
import {eligibleCounters,type MetrikaConfiguration} from "../connections/metrika";
import {MetrikaClient,MetrikaError} from "../integrations/metrika";
import {todayInTimeZone} from "../campaigns/budget-plan";

type Context={website:string;site_version:string;connection_id:string;counter_id:string;tokens_envelope:string;operation_id:string;goal_id:string;event_name:string};
type Verification={id:string;business_id:string;owner_id:string;connection_id:string;source_hash:string;operation_id:string;counter_id:string;goal_id:string;event_name:string;website:string;entry_url:string;state:"waiting"|"confirmed";claim_id:string|null;next_check_at:Date;checked_at:Date|null;result:unknown;error_code:string|null;created_at:Date;expires_at:Date;live:boolean};
const hash=(value:string)=>createHash("sha256").update(value).digest("hex");
const sourceHash=(context:Context)=>hash(JSON.stringify([context.tokens_envelope,context.site_version]));
const same=(row:Verification,context:Context|null)=>!!context&&row.connection_id===context.connection_id&&row.source_hash===sourceHash(context)&&row.operation_id===context.operation_id&&String(row.counter_id)===String(context.counter_id)&&String(row.goal_id)===String(context.goal_id)&&row.website===context.website&&row.event_name===context.event_name;

/** Persists isolated installation checks. Never uploads conversions or counts customers. */
export class AnalyticsVerification {
 constructor(private pool:Pool,private config:MetrikaConfiguration,private fetcher:typeof fetch=fetch){}
 private async context(db:Pool|PoolClient,owner:string,business:string):Promise<Context|null>{
  const owned=await db.query("SELECT 1 FROM businesses WHERE id=$1 AND owner_id=$2",[business,owner]);
  if(!owned.rowCount)throw new DomainError("Бизнес не найден",404);
  const row=(await db.query<Context>(`SELECT b.website,b.analytics_site_version AS site_version,c.id AS connection_id,c.counter_id::text,c.tokens_envelope,o.id AS operation_id,o.provider_id::text AS goal_id,o.request_input->>'eventName' AS event_name FROM businesses b JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id JOIN analytics_operations o ON o.business_id=b.id AND o.owner_id=b.owner_id AND o.source_id=c.id AND o.website=b.website AND o.target_counter_id=c.counter_id AND o.kind='check_goal' AND o.state='verified' WHERE b.id=$1 AND b.owner_id=$2 AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())`,[business,owner])).rows[0];
  if(!row||row.event_name!==`shturman_check_${business.replaceAll("-","")}`)return null;
  return row;
 }
 private async latest(db:Pool|PoolClient,owner:string,business:string){return (await db.query<Verification>("SELECT *,expires_at>clock_timestamp() AS live FROM analytics_verifications WHERE owner_id=$1 AND business_id=$2 ORDER BY created_at DESC,id DESC LIMIT 1",[owner,business])).rows[0]??null;}
 private view(row:Verification|null,context:Context|null){
  if(!row)return {verification:null};
  const state=!same(row,context)?"stale":row.state==="confirmed"?"confirmed":!row.live?"expired":"waiting";
  const code=state==="waiting"?verificationSnippet(row.id,Number(row.counter_id),row.event_name):null;
  return {verification:{id:row.id,connectionId:row.connection_id,counterId:Number(row.counter_id),goalId:Number(row.goal_id),website:row.website,entryUrl:row.entry_url,state,code,createdAt:row.created_at.toISOString(),expiresAt:row.expires_at.toISOString(),checkedAt:row.checked_at?.toISOString()??null,nextCheckAt:row.next_check_at.toISOString(),result:row.result,errorCode:row.error_code}};
 }
 async state(owner:string,business:string){const context=await this.context(this.pool,owner,business);return this.view(await this.latest(this.pool,owner,business),context);}
 async begin(owner:string,business:string){
  return transaction(this.pool,async db=>{
   const locked=await db.query("SELECT 1 FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE",[business,owner]);if(!locked.rowCount)throw new DomainError("Бизнес не найден",404);
   const context=await this.context(db,owner,business);if(!context)throw new DomainError("Подключите счётчик и подготовьте правило проверки установки",409);
   const previous=await this.latest(db,owner,business);
   if(previous&&same(previous,context)&&(previous.live||previous.state==="confirmed"))return this.view(previous,context);
   const id=randomUUID(),url=new URL(context.website);url.hash="";url.searchParams.set("shturman_check",id);
   if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.href.length>2048)throw new DomainError("Проверьте адрес сайта",409);
   const row=(await db.query<Verification>(`INSERT INTO analytics_verifications(id,business_id,owner_id,connection_id,source_hash,operation_id,counter_id,goal_id,event_name,website,entry_url) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING *,true AS live`,[id,business,owner,context.connection_id,sourceHash(context),context.operation_id,context.counter_id,context.goal_id,context.event_name,context.website,url.href])).rows[0]!;
   return this.view(row,context);
  });
 }
 async check(owner:string,business:string,id:string){
  const current=await this.context(this.pool,owner,business),row=await this.latest(this.pool,owner,business);
  if(!row||row.id!==id)throw new DomainError("Проверка не найдена",404);
  if(!same(row,current)||!row.live||row.state==="confirmed")return this.view(row,current);
  const context=current!,claim=randomUUID();
  const acquired=await this.pool.query("UPDATE analytics_verifications SET claim_id=$4,next_check_at=clock_timestamp()+interval '60 seconds' WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND state='waiting' AND expires_at>clock_timestamp() AND next_check_at<=clock_timestamp() RETURNING id",[id,owner,business,claim]);
  if(!acquired.rowCount)return this.state(owner,business);
  let result:Awaited<ReturnType<MetrikaClient["eventReport"]>>|null=null,errorCode:string|null=null,retryAfter=0;
  try{
   const tokens=JSON.parse(decryptToken(context.tokens_envelope,`${owner}:metrika:${business}:tokens:${context.connection_id}`,this.config.encryptionKey)) as {accessToken:string};
   const client=new MetrikaClient({token:tokens.accessToken,fetcher:this.fetcher});
   const counter=await client.counter(Number(context.counter_id));
   if(!eligibleCounters([counter],context.website).length)throw new DomainError("Настройки счётчика изменились",409);
   const goals=await client.goals(Number(context.counter_id)),goal=goals.find(goal=>goal.id===Number(context.goal_id));
   if(!goal||goal.type!=="action"||!("conditions" in goal)||goal.conditions?.length!==1||goal.conditions[0]?.type!=="exact"||goal.conditions[0]?.url!==context.event_name)throw new DomainError("Правило проверки изменилось",409);
   result=await client.eventReport({counterId:Number(context.counter_id),goalId:Number(context.goal_id),entryUrl:row.entry_url,startsOn:todayInTimeZone("Europe/Moscow",row.created_at),endsOn:todayInTimeZone("Europe/Moscow",new Date())});
  }catch(error){errorCode=error instanceof MetrikaError?error.code:error instanceof DomainError&&error.status===409?"configuration_changed":"unavailable";if(error instanceof MetrikaError&&error.code==="quota")retryAfter=error.retryAfterSeconds??60;}
  return transaction(this.pool,async db=>{
   await db.query("SELECT 1 FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE",[business,owner]);
   const after=await this.context(db,owner,business);
   if(same(row,after))await db.query("UPDATE analytics_verifications SET state=$5,checked_at=clock_timestamp(),result=$6,error_code=$7,claim_id=NULL,next_check_at=GREATEST(next_check_at,clock_timestamp()+$8*interval '1 second') WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND claim_id=$4 AND state='waiting' AND expires_at>clock_timestamp()",[id,owner,business,claim,result?.eventObserved&&!errorCode?"confirmed":"waiting",result?JSON.stringify({totals:result.totals,quality:result.quality,fetchedAt:result.fetchedAt,dataLagSeconds:result.dataLagSeconds}):null,errorCode,retryAfter]);
   return this.view(await this.latest(db,owner,business),after);
  });
 }
}
