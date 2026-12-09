import { createHmac, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { encryptToken } from "../../src/server/auth/token-crypto";

/** Large read-side fixture, not a replacement for the mutation tests. All database constraints remain enabled. */
export async function customerPaginationFixture(pool: Pool, owner: string, business: string, initialLead: string, occurredAt: string, encryptionKey: string) {
  const url = pool.options.connectionString;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const hash = (purpose: string, value: unknown) => createHmac("sha256", Buffer.from(encryptionKey, "base64")).update(JSON.stringify(["customer-ledger:v1", purpose, value])).digest("hex");
  const people = Array.from({ length: 51 }, (_, index) => {
    const id = randomUUID(), reference = `номер-страницы-${index}`;
    return { id, seq: index, digest: hash(`person:${owner}:${business}:true`, reference), envelope: encryptToken(reference, `customer-ledger:person:${owner}:${business}:${id}`, encryptionKey) };
  });
  const leads = Array.from({ length: 51 }, () => {
    const id = randomUUID(), externalId = randomUUID();
    return { id, external_id: externalId, fingerprint: hash(`event:${owner}:${business}`, { externalId, occurredAt, testMode: true }),
      envelope: encryptToken(JSON.stringify({ clientId: null, yclid: null }), `customer-ledger:lead:${owner}:${business}:${id}`, encryptionKey) };
  });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO customer_ledger_people(id,owner_id,business_id,test_mode,reference_digest,reference_envelope,created_at)
      SELECT id,$1,$2,true,digest,envelope,clock_timestamp()-((51-seq)::text||' milliseconds')::interval
      FROM jsonb_to_recordset($3::jsonb) AS p(id uuid,seq integer,digest text,envelope text)`, [owner, business, JSON.stringify(people)]);
    await client.query(`INSERT INTO customer_ledger_leads(id,owner_id,business_id,test_mode,external_id,occurred_at,source,payload_envelope,event_fingerprint)
      SELECT p.id,$1,$2,true,p.external_id,$3,original.source,p.envelope,p.fingerprint
      FROM jsonb_to_recordset($4::jsonb) AS p(id uuid,external_id uuid,envelope text,fingerprint text)
      CROSS JOIN customer_ledger_leads original WHERE original.id=$5 AND original.owner_id=$1 AND original.business_id=$2`, [owner, business, occurredAt, JSON.stringify(leads), initialLead]);
    await client.query("SELECT set_config('shturman.fixture_owner',$1,true),set_config('shturman.fixture_business',$2,true),set_config('shturman.fixture_lead',$3,true)", [owner, business, initialLead]);
    await client.query(`DO $$ DECLARE l customer_ledger_leads; change_id uuid; next_status text; BEGIN
      SELECT * INTO STRICT l FROM customer_ledger_leads WHERE id=current_setting('shturman.fixture_lead')::uuid AND owner_id=current_setting('shturman.fixture_owner') AND business_id=current_setting('shturman.fixture_business')::uuid FOR UPDATE;
      FOR step IN 1..52 LOOP
        change_id:=gen_random_uuid(); next_status:=CASE WHEN step%2=1 THEN 'booked' ELSE 'new' END;
        INSERT INTO customer_ledger_changes(id,owner_id,business_id,test_mode,lead_id,revision,kind,before_status,after_status)
          VALUES(change_id,l.owner_id,l.business_id,l.test_mode,l.id,l.revision+1,'set_status',l.status,next_status);
        UPDATE customer_ledger_leads SET status=next_status,revision=l.revision+1,latest_change_id=change_id WHERE id=l.id RETURNING * INTO l;
      END LOOP;
    END $$`);
    await client.query("COMMIT");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); }
}
