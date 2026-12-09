import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { DirectBrowserConnections } from "../src/server/connections/direct-browser";
import { UnknownBrowserRpcOutcome } from "../src/server/integrations/direct-browser-rpc";

let pool:Pool;const owners:string[]=[];const key=Buffer.alloc(32,81).toString("base64");
beforeAll(async()=>{const url=process.env.TEST_DATABASE_URL;if(!url||!new URL(url).pathname.endsWith("_test")||url===process.env.DATABASE_URL)throw Error("Separate test database required");pool=new Pool({connectionString:url,max:5});await migrate(pool,process.env.AUTH_SECRET??"");});
afterAll(async()=>{if(pool){await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])',[owners]);await pool.end();}});
async function fixture(expired=false){
  const owner=randomUUID(),connection=randomUUID(),attempt=randomUUID();owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,false,now(),now())',[owner,`${owner}@example.test`]);
  const d=(await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected','fake-token',now()) RETURNING publication_version",[owner,connection])).rows[0];
  const store=new DirectBrowserConnections(pool,key);
  if(expired){await pool.query(`WITH stamp AS(SELECT clock_timestamp()-interval '11 minutes' AS at) INSERT INTO direct_browser_connections(id,owner_id,connection_id,connection_version,client_id,login,consent_version,consented_at,status,expires_at,created_at,updated_at) SELECT $1,$2,$3,$4,'12345','fixture-owner','direct-browser-v1',at,'pending',at+interval '10 minutes',at,at FROM stamp`,[attempt,owner,connection,d.publication_version]);}
  else await store.begin(owner,attempt,"direct-browser-v1");
  return {owner,connection,attempt,version:d.publication_version as string,store};
}
it("передаёт только текущий источник и не раскрывает секрет базы",async()=>{
  const f=await fixture();let calls=0;
  const value=await f.store.withLiveAttempt(f.owner,f.attempt,async binding=>{calls++;expect(binding).toMatchObject({owner:f.owner,attemptId:f.attempt,connectionId:f.connection,connectionVersion:f.version,clientId:"12345",login:"fixture-owner"});expect(JSON.stringify(binding)).not.toContain("fake-token");return {fixture:"result"};});
  expect(calls).toBe(1);expect(value).toEqual({fixture:"result"});
});
it("чужая попытка не вызывает исполнитель",async()=>{
  const f=await fixture(),other=await fixture();let calls=0;
  await expect(other.store.withLiveAttempt(other.owner,f.attempt,async()=>{calls++;})).rejects.toThrow();expect(calls).toBe(0);
});
it.each(["changed","expired"])("недействительный источник %s не вызывает исполнитель",async mode=>{
  const f=await fixture(mode==="expired");if(mode==="changed")await pool.query("UPDATE direct_connections SET tokens_envelope='changed-fake-token' WHERE owner_id=$1",[f.owner]);let calls=0;
  await expect(f.store.withLiveAttempt(f.owner,f.attempt,async()=>{calls++;})).rejects.toThrow();expect(calls).toBe(0);
});
it("отзыв ждёт начатую разрешённую команду и запрещает следующую",async()=>{
  const f=await fixture();let entered!:()=>void,release!:()=>void;const started=new Promise<void>(r=>entered=r),barrier=new Promise<void>(r=>release=r);
  const running=f.store.withLiveAttempt(f.owner,f.attempt,async()=>{entered();await barrier;return "finished-before-revocation";});
  await started;const revoker=await pool.connect();const pid=(await revoker.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;const revoked=revoker.query("UPDATE direct_connections SET tokens_envelope='concurrently-revoked' WHERE owner_id=$1",[f.owner]);
  try{
    let blocked=false;for(let i=0;i<30;i++){blocked=(await pool.query("SELECT cardinality(pg_blocking_pids($1))>0 AS blocked",[pid])).rows[0].blocked;if(blocked)break;await new Promise(r=>setTimeout(r,10));}
    expect(blocked).toBe(true);release();expect(await running).toBe("finished-before-revocation");await revoked;
    let calls=0;await expect(f.store.withLiveAttempt(f.owner,f.attempt,async()=>{calls++;})).rejects.toThrow();expect(calls).toBe(0);
  }finally{release();await Promise.allSettled([running,revoked]);revoker.release();}
});
it("не применяет ответ после истечения срока во время вызова",async()=>{
  const f=await fixture();await f.store.disconnect(f.owner);const attempt=randomUUID();
  await pool.query(`WITH stamp AS(SELECT clock_timestamp()-interval '9 minutes 58 seconds' AS at) INSERT INTO direct_browser_connections(id,owner_id,connection_id,connection_version,client_id,login,consent_version,consented_at,status,expires_at,created_at,updated_at) SELECT $1,$2,$3,$4,'12345','fixture-owner','direct-browser-v1',at,'pending',at+interval '10 minutes',at,at FROM stamp`,[attempt,f.owner,f.connection,f.version]);
  await expect(f.store.withLiveAttempt(f.owner,attempt,async()=>{await new Promise(r=>setTimeout(r,2200));return "late-result";})).rejects.toThrow();
});
it("при неизвестном исходе удерживает разрешение до безопасного срока",async()=>{
  const f=await fixture(),start=Date.now();
  await expect(f.store.withLiveAttempt(f.owner,f.attempt,async()=>{throw new UnknownBrowserRpcOutcome(Date.now()+120);})).rejects.toThrow();
  expect(Date.now()-start).toBeGreaterThanOrEqual(100);
});
