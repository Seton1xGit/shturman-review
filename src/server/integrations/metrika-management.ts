import { z } from "zod";
import { DomainError } from "../errors";
import { boundedJson, validateMetrikaToken, metrikaFlag as flag, MetrikaClient } from "./metrika";

const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const counterInput=z.object({name:z.string().trim().min(1).max(150),website:z.string().min(1).max(2048),operationId:z.uuid()}).strict();
const goalInput=z.object({counterId:id,name:z.string().trim().min(1).max(255),eventName:z.string().regex(/^shturman_[a-z0-9_]{1,118}$/)}).strict();
export type CreateMetrikaCounter=z.infer<typeof counterInput>;
export type CreateMetrikaGoal=z.infer<typeof goalInput>;
type RejectionCode="invalid_request"|"unauthorized"|"forbidden"|"not_found"|"quota";

export class UnknownMetrikaMutationError extends DomainError {
  readonly outcome="unknown" as const;
  constructor() {
    super("Метрика могла сохранить изменение. Нужно сверить состояние перед повтором.",502);
    this.name="UnknownMetrikaMutationError";
  }
}
export class MetrikaMutationRejected extends DomainError {
  readonly outcome="rejected" as const;
  constructor(readonly code:RejectionCode,readonly retryAfterSeconds?:number) {
    super({invalid_request:"Метрика отклонила параметры настройки",unauthorized:"Подключите Метрику заново",forbidden:"Нет разрешения менять этот счётчик",not_found:"Счётчик больше не найден",quota:"Метрика просит подождать перед следующим запросом"}[code],{invalid_request:400,unauthorized:401,forbidden:403,not_found:404,quota:429}[code]);
    this.name="MetrikaMutationRejected";
  }
}
function siteHost(website:string):string {
  try {
    const url=new URL(website);
    if(!["http:","https:"].includes(url.protocol)||url.username||url.password||url.port||!url.hostname||url.hostname.length>255||url.hostname.includes(":")) throw new Error();
    return url.hostname.toLowerCase().replace(/\.$/,"");
  } catch {throw new DomainError("Укажите адрес сайта без пароля и нестандартного порта",400);}
}
export function counterCreationRequest(input:CreateMetrikaCounter) {
  const valid=counterInput.parse(input);
  return {counter:{name:`${valid.name} — Штурман ${valid.operationId}`,site2:{site:siteHost(valid.website)},time_zone_name:"Europe/Moscow",autogoals_enabled:false,code_options:{visor:0,clickmap:0}}};
}
export function actionGoalRequest(input:CreateMetrikaGoal) {
  const valid=goalInput.parse(input);
  return {goal:{name:valid.name,type:"action" as const,conditions:[{type:"exact" as const,url:valid.eventName}]}};
}
const createdCounter=z.object({counter:z.object({id,name:z.string(),status:z.literal("Active"),permission:z.literal("own"),site2:z.object({site:z.string()}),time_zone_name:z.literal("Europe/Moscow"),autogoals_enabled:flag,code_options:z.object({visor:flag,clickmap:flag})})});
const createdGoal=z.object({goal:z.object({id,name:z.string(),type:z.literal("action"),conditions:z.tuple([z.object({type:z.literal("exact"),url:z.string()})]),status:z.enum(["Active","active"]).optional()})});

/** One request per call. Caller must persist intent and reconcile unknown outcomes before another POST. */
export class MetrikaManagement {
  #token:string;
  #fetcher:typeof fetch;
  constructor(options:{token:string;fetcher?:typeof fetch}) {
    validateMetrikaToken(options.token);
    this.#token=options.token;this.#fetcher=options.fetcher??fetch;
  }
  async #post(path:string,body:unknown):Promise<unknown> {
    let response:Response;
    try {
      response=await this.#fetcher(new URL(path,"https://api-metrika.yandex.net"),{method:"POST",headers:{Authorization:`OAuth ${this.#token}`,"Content-Type":"application/json",Accept:"application/json"},body:JSON.stringify(body),cache:"no-store",redirect:"error",signal:AbortSignal.timeout(15000)});
    } catch {throw new UnknownMetrikaMutationError();}
    if(response.status!==200) {
      await response.body?.cancel().catch(()=>undefined);
      const rejected:Partial<Record<number,RejectionCode>>={400:"invalid_request",401:"unauthorized",403:"forbidden",404:"not_found",429:"quota"};
      const code=rejected[response.status];
      if(code) {
        const delay=Number(response.headers.get("Retry-After"));
        throw new MetrikaMutationRejected(code,code==="quota" ? Number.isSafeInteger(delay)&&delay>0 ? Math.min(delay,3600) : 60 : undefined);
      }
      throw new UnknownMetrikaMutationError();
    }
    try {return await boundedJson(response);} catch {throw new UnknownMetrikaMutationError();}
  }
  async createCounter(input:CreateMetrikaCounter) {
    const body=counterCreationRequest(input);
    const result=createdCounter.safeParse(await this.#post("/management/v1/counters",body));
    if(!result.success) throw new UnknownMetrikaMutationError();
    const counter=result.data.counter;
    let sameSite=false;
    try {sameSite=siteHost(`https://${counter.site2.site}`)===body.counter.site2.site;} catch {}
    if(counter.name!==body.counter.name||!sameSite||counter.autogoals_enabled||counter.code_options.visor||counter.code_options.clickmap) throw new UnknownMetrikaMutationError();
    return {id:counter.id,name:counter.name,site:body.counter.site2.site,timeZone:counter.time_zone_name,configurationVerified:false as const};
  }

  async verifyCounter(counterId:number,input:CreateMetrikaCounter) {
    const expected=counterCreationRequest(input).counter;
    const counter=await new MetrikaClient({token:this.#token,fetcher:this.#fetcher}).counter(counterId);
    const site=counter.site2?.site ?? counter.site;
    let sameSite=false;try {sameSite=!!site&&siteHost(`https://${site}`)===expected.site2.site;} catch {}
    if(counter.name!==expected.name||counter.permission!=="own"||!sameSite||counter.time_zone_name!=="Europe/Moscow"||counter.autogoals_enabled!==false||counter.code_options?.visor!==false||counter.code_options?.clickmap!==false) throw new DomainError("Параметры счётчика не подтверждены. Нужна сверка настройки.",409);
    return {id:counter.id,name:counter.name,site:expected.site2.site,timeZone:counter.time_zone_name,code:counter.code,configurationVerified:true as const};
  }
  async verifyActionGoal(goalId:number,input:CreateMetrikaGoal) {
    id.parse(goalId);const expected=goalInput.parse(input);
    const goals=await new MetrikaClient({token:this.#token,fetcher:this.#fetcher}).goals(expected.counterId);
    const matches=goals.filter(goal=>goal.id===goalId&&goal.name===expected.name&&goal.type==="action"&&"conditions" in goal&&goal.conditions?.length===1&&goal.conditions[0]?.type==="exact"&&goal.conditions[0]?.url===expected.eventName&&(!goal.status||["Active","active"].includes(goal.status)));
    if(matches.length!==1) throw new DomainError("Цель не подтверждена. Нужна сверка настройки.",409);
    return {id:goalId,eventName:expected.eventName,configurationVerified:true as const};
  }
  async createActionGoal(input:CreateMetrikaGoal) {
    const valid=goalInput.parse(input);const body=actionGoalRequest(valid);
    const result=createdGoal.safeParse(await this.#post(`/management/v1/counter/${valid.counterId}/goals`,body));
    if(!result.success||result.data.goal.name!==body.goal.name||result.data.goal.conditions[0].url!==valid.eventName) throw new UnknownMetrikaMutationError();
    return {id:result.data.goal.id,name:result.data.goal.name,eventName:valid.eventName,configurationVerified:false as const};
  }
}
