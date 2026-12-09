import { z } from "zod";
import { DomainError } from "../errors";
import { todayInTimeZone } from "../campaigns/budget-plan";

type ErrorCode="unauthorized"|"forbidden"|"quota"|"unavailable"|"invalid_response";
export class MetrikaError extends DomainError {
  constructor(readonly code:ErrorCode,readonly retryAfterSeconds?:number) {
    super({unauthorized:"Подключите Метрику заново",forbidden:"Нет доступа к выбранному счётчику",quota:"Метрика просит подождать перед следующим запросом",unavailable:"Метрика временно не отвечает",invalid_response:"Метрика вернула неполный или неподходящий ответ"}[code],{unauthorized:401,forbidden:403,quota:429,unavailable:502,invalid_response:502}[code]);
    this.name="MetrikaError";
  }
}
const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const count=z.number().finite().nonnegative().max(Number.MAX_SAFE_INTEGER);
const counterSchema=z.object({id,name:z.string().min(1).max(1000),status:z.enum(["Active","Deleted"]),permission:z.enum(["own","edit","view","analyst","view_access_filter","analyst_access_filter"]),site:z.string().max(2048).optional(),site2:z.object({site:z.string().max(2048)}).optional(),owner_login:z.string().max(256).optional(),time_zone_name:z.string().max(100).optional()});
export type MetrikaCounter = z.infer<typeof counterSchema>;
const counterPage=z.object({rows:z.number().int().min(0).max(100000),counters:z.array(counterSchema).max(1000)});
const goalSchema=z.object({id,name:z.string().min(1).max(1000),type:z.string().min(1).max(100),status:z.string().max(100).optional(),conditions:z.unknown().optional()});
const conditions=z.array(z.object({type:z.string().min(1).max(100),url:z.string().max(16384)}));
const criteriaSchema=z.object({counterId:id,goalId:id,campaignId:id,startsOn:z.iso.date(),endsOn:z.iso.date()}).strict();
const values=z.tuple([count,count,count,count]);
const reportSchema=z.object({
  query:z.object({ids:z.array(id),dimensions:z.array(z.string()),metrics:z.array(z.string()),date1:z.iso.date(),date2:z.iso.date(),timezone:z.string(),filters:z.string(),limit:z.number().int().positive(),offset:z.number().int().positive()}),
  data:z.array(z.object({dimensions:z.tuple([z.object({name:z.iso.date()})]),metrics:values})).max(1000),
  totals:values,total_rows:z.number().int().nonnegative(),total_rows_rounded:z.boolean(),sampled:z.boolean(),sample_share:z.number().min(0).max(1),data_lag:z.number().int().nonnegative(),
});
const eventCriteria=z.object({
  counterId:id,goalId:id,startsOn:z.iso.date(),endsOn:z.iso.date(),
  entryUrl:z.url().max(2048).refine(value=>{
    try{const url=new URL(value);return ["http:","https:"].includes(url.protocol)&&!url.username&&!url.password&&!url.hash&&!/[\u0000-\u001f\u007f]/u.test(value);}catch{return false;}
  }),
}).strict();
const eventReportSchema=reportSchema.extend({
  data:z.array(z.object({dimensions:z.tuple([]).default([]),metrics:values})).max(1),
});
type EventReportInput=z.infer<typeof eventCriteria>;
type ReportInput=z.infer<typeof criteriaSchema>;
function checked<T>(schema:z.ZodType<T>,data:unknown):T {
  const parsed=schema.safeParse(data);
  if (!parsed.success) throw new MetrikaError("invalid_response");
  return parsed.data;
}
function measures([visits,goalReaches,goalUsers,goalVisits]:z.infer<typeof values>) {
  return {visits,goalReaches,goalUsers,goalVisits};
}
const maxBytes=2*1024*1024;
export async function boundedJson(response:Response):Promise<unknown> {
  const reader=response.body?.getReader();
  if (!reader) throw new MetrikaError("invalid_response");
  const parts:Uint8Array[]=[]; let size=0;
  try {
    if (Number(response.headers.get("Content-Length"))>maxBytes) throw new MetrikaError("invalid_response");
    while(true) {
      const chunk=await reader.read();
      if(chunk.done) break;
      size+=chunk.value.byteLength;
      if(size>maxBytes) throw new MetrikaError("invalid_response");
      parts.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch { await reader.cancel().catch(()=>undefined); throw new MetrikaError("invalid_response"); }
  finally { reader.releaseLock(); }
}

export function validateMetrikaToken(token:string):void {
  if (!token || token.length>4096 || /\s|[\u0000-\u001f\u007f]/u.test(token)) throw new DomainError("Нет действующего разрешения Метрики");
}

export const metrikaFlag=z.union([z.boolean(),z.literal(0),z.literal(1)]).transform(Boolean);

/** Read-only direct API client. Does not grant access, install tags, upload data or spend money. */
export class MetrikaClient {
  #token:string;
  #fetcher:typeof fetch;
  #now:()=>Date;
  constructor(options:{token:string;fetcher?:typeof fetch;now?:()=>Date}) {
    validateMetrikaToken(options.token);
    this.#token=options.token; this.#fetcher=options.fetcher ?? fetch; this.#now=options.now ?? (()=>new Date());
  }
  async #get(path:string,query:Record<string,string>):Promise<unknown> {
    const url=new URL(path,"https://api-metrika.yandex.net");
    url.search=new URLSearchParams(query).toString();
    let response:Response;
    try { response=await this.#fetcher(url,{method:"GET",headers:{Authorization:`OAuth ${this.#token}`,Accept:"application/json"},signal:AbortSignal.timeout(15000),cache:"no-store",redirect:"error"}); }
    catch { throw new MetrikaError("unavailable"); }
    if(response.status!==200) {
      await response.body?.cancel().catch(()=>undefined);
      if(response.status===401)throw new MetrikaError("unauthorized");
      if(response.status===403)throw new MetrikaError("forbidden");
      if(response.status===429) {
        const seconds=Number(response.headers.get("Retry-After"));
        throw new MetrikaError("quota",Number.isSafeInteger(seconds) && seconds>0 ? Math.min(seconds,3600) : 60);
      }
      throw new MetrikaError("unavailable");
    }
    return boundedJson(response);
  }
  async counters() {
    const found:z.infer<typeof counterSchema>[]=[]; const seen=new Set<number>(); let total:number|undefined;
    for(let page=0;page<100;page++) {
      const result=checked(counterPage,await this.#get("/management/v1/counters",{offset:String(found.length+1),per_page:"1000"}));
      if(total!==undefined && result.rows!==total)throw new MetrikaError("invalid_response");
      total=result.rows;
      if(found.length+result.counters.length>total || (result.counters.length===0 && found.length<total))throw new MetrikaError("invalid_response");
      for(const counter of result.counters) {
        if(seen.has(counter.id))throw new MetrikaError("invalid_response");
        seen.add(counter.id); found.push(counter);
      }
      if(found.length===total)return found;
    }
    throw new MetrikaError("invalid_response");
  }

  /** Reads the provider installation code as text; never executes it. */
  async counter(counterId:number) {
    const expected=id.parse(counterId);
    const result=checked(z.object({counter:counterSchema.extend({code:z.string().min(1).max(65536).refine(value=>value.trim().length>0),autogoals_enabled:metrikaFlag.optional(),code_options:z.object({visor:metrikaFlag,clickmap:metrikaFlag}).optional()})}),await this.#get(`/management/v1/counter/${expected}`,{}));
    if(result.counter.id!==expected) throw new MetrikaError("invalid_response");
    if(result.counter.status!=="Active" || !["own","edit"].includes(result.counter.permission)) throw new MetrikaError("forbidden");
    return result.counter;
  }
  async goals(counterId:number) {
    const validId=id.parse(counterId);
    const result=checked(z.object({goals:z.array(goalSchema).max(10000)}),await this.#get(`/management/v1/counter/${validId}/goals`,{useDeleted:"false"}));
    const seen=new Set<number>();
    return result.goals.map(goal=>{
      if(seen.has(goal.id))throw new MetrikaError("invalid_response");
      seen.add(goal.id);
      const {conditions:raw,...base}=goal;
      return goal.type==="action" ? {...base,conditions:checked(conditions,raw)} : base;
    });
  }

  /** Exact entry-URL segment. A caller must bind it to a fresh verification session. */
  async eventReport(input:EventReportInput) {
    const data=eventCriteria.parse(input),startedAt=this.#now();
    const days=(Date.parse(data.endsOn)-Date.parse(data.startsOn))/86400000+1;
    if(days<1||days>90||data.endsOn>todayInTimeZone("Europe/Moscow",startedAt))throw new DomainError("Выберите прошедший или текущий период не длиннее 90 дней");
    const metrics=["ym:s:visits",`ym:s:goal${data.goalId}reaches`,`ym:s:goal${data.goalId}users`,`ym:s:goal${data.goalId}visits`];
    const escaped=data.entryUrl.replaceAll("\\","\\\\").replaceAll("'","\\'");
    const filters=`ym:s:startURL=='${escaped}'`;
    const query={ids:String(data.counterId),metrics:metrics.join(","),filters,date1:data.startsOn,date2:data.endsOn,timezone:"+03:00",accuracy:"full",limit:"100",offset:"1"};
    const body=checked(eventReportSchema,await this.#get("/stat/v1/data",query)),echo=body.query;
    if(echo.ids.length!==1||echo.ids[0]!==data.counterId||echo.date1!==data.startsOn||echo.date2!==data.endsOn||echo.timezone!==query.timezone||echo.filters!==filters||echo.dimensions.length!==0||JSON.stringify(echo.metrics)!==JSON.stringify(metrics)||echo.limit!==100||echo.offset!==1||body.total_rows<body.data.length)throw new MetrikaError("invalid_response");
    const row=body.data[0];
    if(row?row.metrics.some((value,index)=>value!==body.totals[index]):body.totals.some(value=>value!==0))throw new MetrikaError("invalid_response");
    const reasons:string[]=[];
    if(body.sampled||(body.sample_share!==1&&!(body.total_rows===0&&body.sample_share===0)))reasons.push("sampled");
    if(body.total_rows!==body.data.length)reasons.push("incomplete");
    if(body.total_rows_rounded)reasons.push("rounded");
    const fetchedAt=this.#now(),usableUntil=new Date(startedAt.getTime()+(3600-body.data_lag)*1000);
    if(usableUntil.getTime()<=fetchedAt.getTime())reasons.push("stale");
    const totals=measures(body.totals),reliable=reasons.length===0;
    return {request:data,query,totals,eventObserved:reliable&&totals.visits>0&&totals.goalReaches>0&&totals.goalUsers>0&&totals.goalVisits>0,quality:{reliable,reasons},fetchedAt:fetchedAt.toISOString(),dataLagSeconds:body.data_lag,usableUntil:reliable?usableUntil.toISOString():null};
  }
  async report(input:ReportInput) {
    const data=criteriaSchema.parse(input);
    const now=this.#now();
    const days=(Date.parse(data.endsOn)-Date.parse(data.startsOn))/86400000+1;
    if(days<1 || days>90 || data.endsOn>todayInTimeZone("Europe/Moscow",now))throw new DomainError("Выберите прошедший или текущий период не длиннее 90 дней");
    const metrics=["ym:s:visits",`ym:s:goal${data.goalId}reaches`,`ym:s:goal${data.goalId}users`,`ym:s:goal${data.goalId}visits`];
    const filters=`ym:s:automaticDirectClickOrder=='${data.campaignId}'`;
    const query={ids:String(data.counterId),metrics:metrics.join(","),dimensions:"ym:s:date",filters,date1:data.startsOn,date2:data.endsOn,timezone:"+03:00",attribution:"automatic",accuracy:"full",limit:"1000",offset:"1"};
    const body=checked(reportSchema,await this.#get("/stat/v1/data",query));
    const echo=body.query;
    if(echo.ids.length!==1 || echo.ids[0]!==data.counterId || echo.date1!==data.startsOn || echo.date2!==data.endsOn || echo.timezone!==query.timezone || echo.filters!==filters || JSON.stringify(echo.dimensions)!==JSON.stringify(["ym:s:date"]) || JSON.stringify(echo.metrics)!==JSON.stringify(metrics) || echo.limit!==1000 || echo.offset!==1 || body.total_rows<body.data.length)throw new MetrikaError("invalid_response");
    const seen=new Set<string>();
    const rows=body.data.map(row=>{
      const date=row.dimensions[0].name;
      if(seen.has(date) || date<data.startsOn || date>data.endsOn)throw new MetrikaError("invalid_response");
      seen.add(date); return {date,...measures(row.metrics)};
    });
    const reasons:string[]=[];
    if(body.sampled || (body.sample_share!==1 && !(body.total_rows===0 && body.sample_share===0)))reasons.push("sampled");
    if(body.total_rows!==rows.length)reasons.push("incomplete");
    if(body.total_rows_rounded)reasons.push("rounded");
    const fetchedAt=this.#now();
    const usableUntil=new Date(now.getTime()+(3600-body.data_lag)*1000);
    if(usableUntil.getTime()<=fetchedAt.getTime())reasons.push("stale");
    return {request:data,query,rows,totals:measures(body.totals),fetchedAt:fetchedAt.toISOString(),dataLagSeconds:body.data_lag,quality:{usableForOptimization:reasons.length===0,reasons},usableUntil:reasons.length ? null : usableUntil.toISOString()};
  }
}
