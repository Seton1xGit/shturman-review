import { randomUUID } from "node:crypto";
import { Pool } from "pg";

export async function leadCollectionFixture(pool: Pool, owners: string[], website = "https://collection.example.test") {
  const owner = randomUUID(), business = randomUUID(), connection = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Collection fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await pool.query("INSERT INTO businesses(id,owner_id,name,services,city,website,offer) VALUES($1,$2,'Салон','Услуги','Город',$3,'Услуги')", [business, owner, website]);
  await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,verified_at) VALUES($1,$2,$3,81,'Сайт',$4,'Europe/Moscow','own','connected','collection-fixture-envelope',now())", [business, owner, connection, new URL(website).hostname]);
  const eventName = `shturman_lead_${business.replaceAll("-", "")}`;
  await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'lead_goal',$4,$5,81,$6,'{}',$7,'verified',$8,$7,true,102,'verified')", [randomUUID(), business, owner, connection, website, JSON.stringify({ eventName }), "0".repeat(64), randomUUID()]);
  return { owner, business, connection, origin: new URL(website).origin, eventName };
}
