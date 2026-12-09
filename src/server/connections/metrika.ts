import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { encryptToken, decryptToken } from "../auth/token-crypto";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { authorizationLink, exchangeCode, newVerifier, type OAuthConfiguration, type OAuthTokens } from "../integrations/yandex-oauth";
import { MetrikaClient, type MetrikaCounter } from "../integrations/metrika";

const configSchema = z.object({ clientId:z.string().trim().min(1).max(255),clientSecret:z.string().min(1).max(2048),encryptionKey:z.string().regex(/^[A-Za-z0-9+/]{43}=$/) });
export type MetrikaConfiguration = OAuthConfiguration & { encryptionKey:string };
export function metrikaConfiguration(env:Readonly<Record<string,string|undefined>>=process.env):MetrikaConfiguration|null {
  const parsed=configSchema.safeParse({clientId:env.YANDEX_METRIKA_CLIENT_ID,clientSecret:env.YANDEX_METRIKA_CLIENT_SECRET,encryptionKey:env.TOKEN_ENCRYPTION_KEY});
  return parsed.success ? parsed.data : null;
}
export type CounterChoice = { id:number; name:string; site:string; timeZone:string; permission:"own"|"edit" };
type Attempt = { id:string; state:string; counters:CounterChoice[]|null; expires_at:Date; tokens_envelope:string; token_expires_at:Date|null };
type Connection = { id:string; counter_id:string; counter_name:string; site:string; time_zone_name:string; status:string; expired:boolean };
const purpose=(owner:string,business:string,id:string,kind:string)=>`${owner}:metrika:${business}:${kind}:${id}`;
async function lockBusiness(client:PoolClient,owner:string,business:string) {
  const row=await client.query<{website:string}>('SELECT website FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE',[business,owner]);
  if (!row.rows[0]) throw new DomainError("Бизнес не найден",404);
  return row.rows[0];
}
function host(value:string):string|null {
  try {
    const url=new URL(value.includes("://") ? value : `https://${value}`);
    if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.port) return null;
    return url.hostname.toLowerCase().replace(/\.$/,"");
  } catch { return null; }
}
export function eligibleCounters(counters:MetrikaCounter[],website:string):CounterChoice[] {
  const expected=host(website);
  if (!expected) return [];
  return counters.flatMap(counter=>{
    const site=counter.site2?.site ?? counter.site;
    if (counter.status!=="Active" || !["own","edit"].includes(counter.permission) || !site || host(site)!==expected || !counter.time_zone_name) return [];
    try { new Intl.DateTimeFormat("ru-RU",{timeZone:counter.time_zone_name}).format(); } catch { return []; }
    return [{id:counter.id,name:counter.name,site,timeZone:counter.time_zone_name,permission:counter.permission as "own"|"edit"}];
  });
}

export class MetrikaConnections {
  constructor(private readonly pool:Pool,private readonly config:MetrikaConfiguration|null,private readonly fetcher:typeof fetch=fetch) {}
  private settings() {
    if (!this.config) throw new DomainError("Подключение Метрики ещё не настроено",503);
    return this.config;
  }
  async state(owner:string,business:string) {
    const connection=await this.pool.query<Connection>(`SELECT id,counter_id::text,counter_name,site,time_zone_name,status,COALESCE(token_expires_at<=clock_timestamp(),false) expired FROM metrika_connections WHERE owner_id=$1 AND business_id=$2`,[owner,business]);
    const attempt=await this.pool.query<Pick<Attempt,"id"|"state"|"counters">>(`SELECT id,state,counters FROM metrika_connection_attempts WHERE owner_id=$1 AND business_id=$2 AND expires_at>clock_timestamp() AND state IN ('pending','exchanging','review')`,[owner,business]);
    return {configured:this.config!==null,connection:connection.rows[0]??null,attempt:attempt.rows[0]??null};
  }

  async installation(owner:string,business:string) {
    const config=this.settings();
    const result=await this.pool.query<{id:string;counter_id:string;tokens_envelope:string;website:string}>(`SELECT c.id,c.counter_id::text,c.tokens_envelope,b.website FROM metrika_connections c JOIN businesses b ON b.id=c.business_id AND b.owner_id=c.owner_id WHERE c.owner_id=$1 AND c.business_id=$2 AND c.status=\'connected\' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())`,[owner,business]);
    const connection=result.rows[0];
    if(!connection) throw new DomainError("Подключите действующий счётчик вашего сайта",409);
    const tokens=JSON.parse(decryptToken(connection.tokens_envelope,purpose(owner,business,connection.id,"tokens"),config.encryptionKey)) as OAuthTokens;
    const counter=await new MetrikaClient({token:tokens.accessToken,fetcher:this.fetcher}).counter(Number(connection.counter_id));
    const matched=eligibleCounters([counter],connection.website)[0];
    if(!matched) throw new DomainError("Адрес сайта или права счётчика изменились. Проверьте подключение аналитики.",409);
    // A disconnect, reconnect, expiry or website edit during the request invalidates this result.
    const current=await this.pool.query(`SELECT 1 FROM metrika_connections c JOIN businesses b ON b.id=c.business_id AND b.owner_id=c.owner_id WHERE c.owner_id=$1 AND c.business_id=$2 AND c.id=$3 AND c.status=\'connected\' AND c.counter_id=$4 AND c.tokens_envelope=$5 AND b.website=$6 AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())`,[owner,business,connection.id,connection.counter_id,connection.tokens_envelope,connection.website]);
    if(!current.rowCount) throw new DomainError("Подключение изменилось. Получите код счётчика заново.",409);
    return {connectionId:connection.id,counterId:matched.id,name:matched.name,site:matched.site,timeZone:matched.timeZone,code:counter.code,checkedAt:new Date().toISOString(),installationVerified:false as const};
  }

  /** Live read-only verification; never trusts the saved connected flag alone. */
  async sourceHealth(owner: string, business: string, expected: { counterId: string; timeZone: string; goals: { provider_id: string; event_name: string | null }[] }) {
    const config = this.settings(), counter = await this.installation(owner, business);
    if (String(counter.counterId) !== expected.counterId || counter.timeZone !== expected.timeZone || !expected.goals.length) {
      throw new DomainError("Счётчик или условия аналитики изменились.", 409);
    }
    const row = (await this.pool.query<{ id: string; tokens_envelope: string; website: string }>("SELECT c.id,c.tokens_envelope,b.website FROM metrika_connections c JOIN businesses b ON b.id=c.business_id AND b.owner_id=c.owner_id WHERE c.owner_id=$1 AND c.business_id=$2 AND c.id=$3 AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())",
      [owner, business, counter.connectionId])).rows[0];
    if (!row) throw new DomainError("Доступ к аналитике изменился.", 409);
    const tokens = JSON.parse(decryptToken(row.tokens_envelope, purpose(owner, business, row.id, "tokens"), config.encryptionKey)) as OAuthTokens;
    const goals = await new MetrikaClient({ token: tokens.accessToken, fetcher: this.fetcher }).goals(counter.counterId);
    for (const goal of expected.goals) {
      const matched = goals.filter(g => String(g.id) === goal.provider_id && g.status === "Active");
      if (matched.length !== 1) throw new DomainError("Не удалось подтвердить цель аналитики.", 409);
      if (goal.event_name) {
        const g = matched[0]!, conditions = "conditions" in g && Array.isArray(g.conditions) ? g.conditions : [];
        const condition = conditions.length === 1 ? z.object({ type: z.literal("exact"), url: z.literal(goal.event_name) }).safeParse(conditions[0]) : null;
        if (g.type !== "action" || !condition?.success) throw new DomainError("Условия цели аналитики изменились.", 409);
      }
    }
    if (!(await this.pool.query("SELECT 1 FROM metrika_connections c JOIN businesses b ON b.id=c.business_id AND b.owner_id=c.owner_id WHERE c.owner_id=$1 AND c.business_id=$2 AND c.id=$3 AND c.status='connected' AND c.counter_id=$4 AND c.tokens_envelope=$5 AND b.website=$6 AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())",
      [owner, business, row.id, counter.counterId, row.tokens_envelope, row.website])).rowCount) throw new DomainError("Подключение аналитики изменилось во время проверки.", 409);
    return { verified: true as const };
  }
  async begin(owner:string,business:string) {
    const config=this.settings(); const id=randomUUID(); const verifier=newVerifier();
    const envelope=encryptToken(verifier,purpose(owner,business,id,"verifier"),config.encryptionKey);
    await transaction(this.pool,async client=>{
      await lockBusiness(client,owner,business);
      await client.query(`INSERT INTO metrika_connection_attempts(business_id,owner_id,id,state,verifier_envelope,expires_at) VALUES($1,$2,$3,'pending',$4,clock_timestamp()+interval '10 minutes') ON CONFLICT(business_id) DO UPDATE SET id=excluded.id,state='pending',verifier_envelope=excluded.verifier_envelope,tokens_envelope=NULL,counters=NULL,token_expires_at=NULL,expires_at=excluded.expires_at,created_at=now()`,[business,owner,id,envelope]);
    });
    return {attemptId:id,authorizationUrl:authorizationLink(config.clientId,verifier,"metrika")};
  }
  async redeem(owner:string,business:string,id:string,code:string) {
    const config=this.settings();
    const claimed=await this.pool.query<{verifier_envelope:string;website:string}>(`WITH candidate AS (SELECT a.business_id,a.verifier_envelope,b.website FROM metrika_connection_attempts a JOIN businesses b ON b.id=a.business_id AND b.owner_id=a.owner_id WHERE a.owner_id=$1 AND a.business_id=$2 AND a.id=$3 AND a.state='pending' AND a.expires_at>clock_timestamp() FOR UPDATE OF a) UPDATE metrika_connection_attempts a SET state='exchanging',verifier_envelope=NULL FROM candidate c WHERE a.business_id=c.business_id RETURNING c.verifier_envelope,c.website`,[owner,business,id]);
    const attempt=claimed.rows[0];
    if (!attempt) throw new DomainError("Попытка истекла или уже использована. Начните подключение заново.",409);
    try {
      const verifier=decryptToken(attempt.verifier_envelope,purpose(owner,business,id,"verifier"),config.encryptionKey);
      const tokens=await exchangeCode(config,code,verifier,this.fetcher,"metrika");
      const counters=eligibleCounters(await new MetrikaClient({token:tokens.accessToken,fetcher:this.fetcher}).counters(),attempt.website);
      const expires=tokens.expiresIn===0 ? null : new Date(Date.now()+tokens.expiresIn*1000);
      if (expires && !Number.isFinite(expires.getTime())) throw new DomainError("Яндекс вернул неверный срок разрешения",502);
      const sealed=encryptToken(JSON.stringify(tokens),purpose(owner,business,id,"tokens"),config.encryptionKey);
      const saved=await this.pool.query(`UPDATE metrika_connection_attempts SET state='review',tokens_envelope=$4,counters=$5,token_expires_at=$6 WHERE owner_id=$1 AND business_id=$2 AND id=$3 AND state='exchanging' AND expires_at>clock_timestamp()`,[owner,business,id,sealed,JSON.stringify(counters),expires]);
      if (!saved.rowCount) throw new DomainError("Попытка изменилась или истекла. Начните подключение заново.",409);
      return {attemptId:id,counters};
    } catch(error) {
      await this.pool.query(`UPDATE metrika_connection_attempts SET state='failed',verifier_envelope=NULL,tokens_envelope=NULL,counters=NULL,token_expires_at=NULL WHERE owner_id=$1 AND business_id=$2 AND id=$3`,[owner,business,id]);
      throw error;
    }
  }

  async refreshCounters(owner:string,business:string,id:string) {
    const config=this.settings();
    const row=await this.pool.query<{tokens_envelope:string;website:string}>(`SELECT a.tokens_envelope,b.website FROM metrika_connection_attempts a JOIN businesses b ON b.id=a.business_id AND b.owner_id=a.owner_id WHERE a.owner_id=$1 AND a.business_id=$2 AND a.id=$3 AND a.state=\'review\' AND a.expires_at>clock_timestamp() AND (a.token_expires_at IS NULL OR a.token_expires_at>clock_timestamp())`,[owner,business,id]);
    const attempt=row.rows[0];if(!attempt) throw new DomainError("Попытка истекла или изменилась. Начните подключение заново.",409);
    const tokens=JSON.parse(decryptToken(attempt.tokens_envelope,purpose(owner,business,id,"tokens"),config.encryptionKey)) as OAuthTokens;
    const counters=eligibleCounters(await new MetrikaClient({token:tokens.accessToken,fetcher:this.fetcher}).counters(),attempt.website);
    const saved=await this.pool.query(`UPDATE metrika_connection_attempts a SET counters=$4 FROM businesses b WHERE a.owner_id=$1 AND a.business_id=$2 AND a.id=$3 AND a.state=\'review\' AND a.tokens_envelope=$5 AND a.expires_at>clock_timestamp() AND (a.token_expires_at IS NULL OR a.token_expires_at>clock_timestamp()) AND b.id=a.business_id AND b.owner_id=a.owner_id AND b.website=$6`,[owner,business,id,JSON.stringify(counters),attempt.tokens_envelope,attempt.website]);
    if(!saved.rowCount) throw new DomainError("Подключение или сайт изменились. Начните подключение заново.",409);
    return {attemptId:id,counters};
  }
  async confirm(owner:string,business:string,id:string,counterId:number) {
    const config=this.settings();
    // Read outside the transaction; recheck the exact attempt under the business lock after the network call.
    const row=await this.pool.query<Attempt>(`SELECT id,state,counters,expires_at,tokens_envelope,token_expires_at FROM metrika_connection_attempts WHERE owner_id=$1 AND business_id=$2 AND id=$3 AND state='review' AND expires_at>clock_timestamp() AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())`,[owner,business,id]);
    const attempt=row.rows[0];
    if (!attempt) {
      const current=await this.state(owner,business);
      if (current.connection?.id===id && current.connection.counter_id===String(counterId) && current.connection.status==="connected" && !current.connection.expired) return current;
      throw new DomainError("Нет проверенного счётчика. Начните подключение заново.",409);
    }
    const tokens=JSON.parse(decryptToken(attempt.tokens_envelope,purpose(owner,business,id,"tokens"),config.encryptionKey)) as OAuthTokens;
    const counters=await new MetrikaClient({token:tokens.accessToken,fetcher:this.fetcher}).counters();
    await transaction(this.pool,async client=>{
      const currentBusiness=await lockBusiness(client,owner,business);
      const locked=await client.query<Attempt>(`SELECT id,state,counters,expires_at,tokens_envelope,token_expires_at FROM metrika_connection_attempts WHERE owner_id=$1 AND business_id=$2 AND id=$3 AND state='review' AND expires_at>clock_timestamp() AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR UPDATE`,[owner,business,id]);
      if (!locked.rows[0] || locked.rows[0].tokens_envelope!==attempt.tokens_envelope) throw new DomainError("Попытка изменилась. Начните подключение заново.",409);
      const counter=eligibleCounters(counters,currentBusiness.website).find(item=>item.id===counterId);
      if (!counter || !attempt.counters?.some(item=>item.id===counterId)) throw new DomainError("Счётчик недоступен или относится к другому сайту. Проверьте адрес сайта и доступ в Метрике.",409);
      await client.query(`INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,token_expires_at,verified_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'connected',$9,$10,clock_timestamp()) ON CONFLICT(business_id) DO UPDATE SET id=excluded.id,counter_id=excluded.counter_id,counter_name=excluded.counter_name,site=excluded.site,time_zone_name=excluded.time_zone_name,permission=excluded.permission,status='connected',tokens_envelope=excluded.tokens_envelope,token_expires_at=excluded.token_expires_at,verified_at=excluded.verified_at,updated_at=now()`,[business,owner,id,counter.id,counter.name,counter.site,counter.timeZone,counter.permission,attempt.tokens_envelope,attempt.token_expires_at]);
      await client.query(`UPDATE metrika_connection_attempts SET state='confirmed',tokens_envelope=NULL,token_expires_at=NULL,counters=NULL WHERE owner_id=$1 AND business_id=$2 AND id=$3`,[owner,business,id]);
      await recordEvent(client,owner,business,`metrika:connected:${id}`,"metrika_connected",`Подключена аналитика сайта: ${counter.name}. Приём обращений с сайта ещё нужно проверить.`,{counterId:counter.id,site:counter.site});
    });
    return this.state(owner,business);
  }
  async disconnect(owner:string,business:string) {
    await transaction(this.pool,async client=>{
      await lockBusiness(client,owner,business);
      await client.query('DELETE FROM metrika_connection_attempts WHERE owner_id=$1 AND business_id=$2',[owner,business]);
      const result=await client.query<{id:string}>(`UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL,token_expires_at=NULL,updated_at=now() WHERE owner_id=$1 AND business_id=$2 AND status='connected' RETURNING id`,[owner,business]);
      if (result.rows[0]) await recordEvent(client,owner,business,`metrika:disconnected:${result.rows[0].id}`,"metrika_disconnected","Доступ к аналитике удалён из сервиса. Счётчик на сайте продолжает работать; разрешение Яндекса можно отозвать в Яндекс ID.",{});
    });
    return this.state(owner,business);
  }
}
