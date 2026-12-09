import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { DirectBrowserConnections } from "../src/server/connections/direct-browser";

let pool: Pool;
const owners: string[] = [];
const key = Buffer.alloc(32, 71).toString("base64");
const browserState = { cookies: [{ name: "fake", value: "fake-browser-secret" }], origins: [] };
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
});
afterAll(async () => {
  if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); }
});
async function fixture() {
  const owner = randomUUID(), connectionId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$1,$2,false,now(),now())', [owner, `${owner}@example.test`]);
  const connection = (await pool.query(`INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at)
    VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected','fake-api-envelope',now()) RETURNING publication_version`, [owner, connectionId])).rows[0];
  return { owner, connectionId, connectionVersion: connection.publication_version as string, store: new DirectBrowserConnections(pool, key), id: randomUUID() };
}
const consent = "direct-browser-v1";
function proof(f: Awaited<ReturnType<typeof fixture>>) {
  return { connectionId: f.connectionId, connectionVersion: f.connectionVersion, clientId: "12345", login: "fixture-owner", state: browserState, expiresAt: new Date(Date.now() + 60 * 60 * 1000) };
}

it("начинает только с явным согласием, не раскрывает состояние", async () => {
  const f = await fixture();
  await expect(f.store.begin(f.owner, f.id, "wrong-policy")).rejects.toThrow();
  const begun = await f.store.begin(f.owner, f.id, consent);
  expect(begun.status).toBe("pending"); expect(begun.id).toBe(f.id);
  expect(await f.store.readUsableState(f.owner, f.id)).toBeNull();
  expect(JSON.stringify(await f.store.state(f.owner))).not.toContain("envelope");
  expect((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE owner_id=$1 AND kind='direct_browser_pending'", [f.owner])).rows[0].n).toBe(1);
});
it("одновременный повтор начала создаёт одну попытку и одну историю", async () => {
  const f = await fixture();
  await Promise.all([f.store.begin(f.owner, f.id, consent), f.store.begin(f.owner, f.id, consent)]);
  expect((await pool.query("SELECT count(*)::int AS n FROM direct_browser_connections WHERE owner_id=$1", [f.owner])).rows[0].n).toBe(1);
  expect((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE owner_id=$1", [f.owner])).rows[0].n).toBe(1);
});
it("новое начало отзывает прежний браузер и оставляет историю", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent);
  const next = randomUUID(); await f.store.begin(f.owner, next, consent);
  expect((await f.store.state(f.owner)).current?.id).toBe(next);
  expect((await pool.query("SELECT status FROM direct_browser_connections WHERE id=$1", [f.id])).rows[0].status).toBe("revoked");
});
it("сохраняет подтверждённое внутренней службой состояние зашифрованным", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent);
  await f.store.completeFromVerifiedBrowser(f.owner, f.id, proof(f));
  expect((await f.store.state(f.owner)).current?.status).toBe("connected");
  expect(await f.store.readUsableState(f.owner, f.id)).toEqual(browserState);
  const row = (await pool.query("SELECT state_envelope FROM direct_browser_connections WHERE id=$1", [f.id])).rows[0];
  expect(row.state_envelope).not.toContain("fake-browser-secret");
  expect(JSON.stringify(await f.store.state(f.owner))).not.toContain("fake-browser-secret");
  expect(JSON.stringify((await pool.query("SELECT details FROM audit_events WHERE owner_id=$1", [f.owner])).rows)).not.toContain("fake-browser-secret");
});
it.each(["login", "clientId", "connectionId", "connectionVersion"] as const)("отвергает другой %s в ответе внутренней службы", async field => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent);
  await expect(f.store.completeFromVerifiedBrowser(f.owner, f.id, { ...proof(f), [field]: randomUUID() })).rejects.toThrow();
  expect((await f.store.state(f.owner)).current?.status).toBe("pending");
});
it("чужой владелец не читает и не подтверждает попытку", async () => {
  const f = await fixture(), other = await fixture(); await f.store.begin(f.owner, f.id, consent);
  expect(await other.store.readUsableState(other.owner, f.id)).toBeNull();
  await expect(other.store.completeFromVerifiedBrowser(other.owner, f.id, proof(f))).rejects.toThrow();
  expect((await other.store.state(other.owner)).current).toBeNull();
});
it("смена разрешения API сразу отзывает браузер и удаляет секрет", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent); await f.store.completeFromVerifiedBrowser(f.owner, f.id, proof(f));
  await pool.query("UPDATE direct_connections SET tokens_envelope='another-fake-envelope' WHERE owner_id=$1", [f.owner]);
  expect(await f.store.readUsableState(f.owner, f.id)).toBeNull();
  const row = (await pool.query("SELECT status,state_envelope FROM direct_browser_connections WHERE id=$1", [f.id])).rows[0];
  expect(row).toEqual({ status: "revoked", state_envelope: null });
});
it("отзыв API снимает ещё не завершённую попытку", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent);
  await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  await expect(f.store.completeFromVerifiedBrowser(f.owner, f.id, proof(f))).rejects.toThrow();
  expect((await pool.query("SELECT status FROM direct_browser_connections WHERE id=$1", [f.id])).rows[0].status).toBe("revoked");
});
it("повтор подтверждения не продлевает срок и не переписывает состояние", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent); const p = proof(f);
  await f.store.completeFromVerifiedBrowser(f.owner, f.id, p);
  const before = (await pool.query("SELECT expires_at,state_envelope FROM direct_browser_connections WHERE id=$1", [f.id])).rows[0];
  await f.store.completeFromVerifiedBrowser(f.owner, f.id, p);
  expect((await pool.query("SELECT expires_at,state_envelope FROM direct_browser_connections WHERE id=$1", [f.id])).rows[0]).toEqual(before);
});
it("не подтверждает срок больше суток или прошедший срок", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent);
  for (const expiresAt of [new Date(0), new Date(Date.now() + 2 * 86400000)]) await expect(f.store.completeFromVerifiedBrowser(f.owner, f.id, { ...proof(f), expiresAt })).rejects.toThrow();
});
it("отключение удаляет секрет, не удаляя историю", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent); await f.store.completeFromVerifiedBrowser(f.owner, f.id, proof(f));
  await f.store.disconnect(f.owner); await f.store.disconnect(f.owner);
  expect(await f.store.readUsableState(f.owner, f.id)).toBeNull();
  expect((await pool.query("SELECT state_envelope,status FROM direct_browser_connections WHERE id=$1", [f.id])).rows[0]).toEqual({ state_envelope: null, status: "revoked" });
  expect((await pool.query("SELECT count(*)::int AS n FROM audit_events WHERE owner_id=$1 AND kind='direct_browser_revoked'", [f.owner])).rows[0].n).toBe(1);
});
it("SQL не позволяет переписывать источник, секрет или удалять историю", async () => {
  const f = await fixture(); await f.store.begin(f.owner, f.id, consent); await f.store.completeFromVerifiedBrowser(f.owner, f.id, proof(f));
  for (const query of ["UPDATE direct_browser_connections SET connection_version=gen_random_uuid() WHERE id=$1", "UPDATE direct_browser_connections SET state_envelope='foreign' WHERE id=$1", "DELETE FROM direct_browser_connections WHERE id=$1"]) await expect(pool.query(query, [f.id])).rejects.toMatchObject({ code: "23514" });
});
it("настоящая ошибка записи истории отменяет попытку", async () => {
  const f = await fixture(), trigger = `browser_audit_${randomUUID().replaceAll("-", "")}`;
  try {
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='direct_browser_pending' THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    await expect(f.store.begin(f.owner, f.id, consent)).rejects.toThrow("fixture audit failure");
    expect((await pool.query("SELECT count(*)::int AS n FROM direct_browser_connections WHERE owner_id=$1", [f.owner])).rows[0].n).toBe(0);
  } finally { await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_events`); await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`); }
  expect((await f.store.begin(f.owner, f.id, consent)).status).toBe("pending");
});

it("истёкшая попытка не выглядит новой при повторе начала", async () => {
  const f = await fixture();
  await pool.query(`WITH stamp AS (SELECT clock_timestamp()-interval '11 minutes' AS at)
    INSERT INTO direct_browser_connections(id,owner_id,connection_id,connection_version,client_id,login,consent_version,consented_at,status,expires_at,created_at,updated_at)
    SELECT $1,$2,$3,$4,'12345','fixture-owner','direct-browser-v1',at,'pending',at+interval '10 minutes',at,at FROM stamp`, [f.id,f.owner,f.connectionId,f.connectionVersion]);
  expect((await f.store.state(f.owner)).current).toBeNull();
  await expect(f.store.completeFromVerifiedBrowser(f.owner,f.id,proof(f))).rejects.toThrow();
  expect((await f.store.begin(f.owner,f.id,consent)).status).toBe("expired");
  expect((await pool.query("SELECT status FROM direct_browser_connections WHERE id=$1",[f.id])).rows[0].status).toBe("expired");
});
it("сохраняет большое состояние целиком через настоящую базу", async () => {
  const f=await fixture(); await f.store.begin(f.owner,f.id,consent);
  const large={cookies:[{name:"large",value:"Ж🌿".repeat(30000)}],origins:[],extra:{nested:"preserved"}};
  await f.store.completeFromVerifiedBrowser(f.owner,f.id,{...proof(f),state:large});
  expect(await f.store.readUsableState(f.owner,f.id)).toEqual(large);
});
it("повтор с другим состоянием не переписывает сохранённый вход", async () => {
  const f=await fixture(); await f.store.begin(f.owner,f.id,consent); const p=proof(f);
  await f.store.completeFromVerifiedBrowser(f.owner,f.id,p);
  await expect(f.store.completeFromVerifiedBrowser(f.owner,f.id,{...p,state:{cookies:[],origins:[]}})).rejects.toThrow();
  expect(await f.store.readUsableState(f.owner,f.id)).toEqual(browserState);
});
it("срок браузера не превышает срока разрешения API", async () => {
  const f=await fixture();
  await pool.query("UPDATE direct_connections SET token_expires_at=clock_timestamp()+interval '10 minutes' WHERE owner_id=$1",[f.owner]);
  f.connectionVersion=(await pool.query("SELECT publication_version FROM direct_connections WHERE owner_id=$1",[f.owner])).rows[0].publication_version;
  await f.store.begin(f.owner,f.id,consent);
  await expect(f.store.completeFromVerifiedBrowser(f.owner,f.id,proof(f))).rejects.toThrow();
});
it("удаление API-подключения отзывает состояние без удаления истории", async () => {
  const f=await fixture(); await f.store.begin(f.owner,f.id,consent); await f.store.completeFromVerifiedBrowser(f.owner,f.id,proof(f));
  await pool.query("DELETE FROM direct_connections WHERE owner_id=$1",[f.owner]);
  expect(await f.store.readUsableState(f.owner,f.id)).toBeNull();
  expect((await pool.query("SELECT status,state_envelope FROM direct_browser_connections WHERE id=$1",[f.id])).rows[0]).toEqual({status:"revoked",state_envelope:null});
});
it("ошибка истории подтверждения не сохраняет секрет и допускает повтор", async () => {
  const f=await fixture(); await f.store.begin(f.owner,f.id,consent); const trigger=`browser_confirm_audit_${randomUUID().replaceAll("-","")}`;
  try {
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='direct_browser_connected' THEN RAISE EXCEPTION 'fixture confirmation audit failure'; END IF; RETURN NEW; END $$`);
    await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    await expect(f.store.completeFromVerifiedBrowser(f.owner,f.id,proof(f))).rejects.toThrow("fixture confirmation audit failure");
    expect((await pool.query("SELECT status,state_envelope,completion_hash FROM direct_browser_connections WHERE id=$1",[f.id])).rows[0]).toEqual({status:"pending",state_envelope:null,completion_hash:null});
  } finally {await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_events`);await pool.query(`DROP FUNCTION IF EXISTS ${trigger}()`);}
  expect((await f.store.completeFromVerifiedBrowser(f.owner,f.id,proof(f))).status).toBe("connected");
});

it("истечение подтверждённого сеанса проверяется по часам базы без работника", async () => {
  const f=await fixture(); await f.store.begin(f.owner,f.id,consent);
  await f.store.completeFromVerifiedBrowser(f.owner,f.id,{...proof(f),expiresAt:new Date(Date.now()+2000)});
  expect(await f.store.readUsableState(f.owner,f.id)).toEqual(browserState);
  await new Promise(resolve=>setTimeout(resolve,2200));
  expect(await f.store.readUsableState(f.owner,f.id)).toBeNull();
  expect((await f.store.state(f.owner)).current).toBeNull();
});
it("одновременный отзыв API и подтверждение не оставляют действующего браузера", async () => {
  const f=await fixture(); await f.store.begin(f.owner,f.id,consent);
  const results=await Promise.allSettled([
    f.store.completeFromVerifiedBrowser(f.owner,f.id,proof(f)),
    pool.query("UPDATE direct_connections SET tokens_envelope='concurrently-changed-envelope' WHERE owner_id=$1",[f.owner])
  ]);
  expect(results[1]!.status).toBe("fulfilled");
  expect(await f.store.readUsableState(f.owner,f.id)).toBeNull();
  expect((await pool.query("SELECT status,state_envelope FROM direct_browser_connections WHERE id=$1",[f.id])).rows[0]).toEqual({status:"revoked",state_envelope:null});
});
