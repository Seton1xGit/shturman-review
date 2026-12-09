import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { encryptToken } from "../../src/server/auth/token-crypto";
import { CustomerLedger } from "../../src/server/analytics/customer-ledger";
import { CustomerHistory } from "../../src/server/analytics/customer-history";
import { CustomerProjections } from "../../src/server/analytics/customer-projections";
import type { Job } from "../../src/server/jobs/store";
import { leadCollectionFixture } from "./lead-collection-fixture";

export async function projectionStatusFixture(pool: Pool, owners: string[], key: string, options: { goal?: boolean; classification?: "new" | "existing" | "unknown"; testMode?: boolean; identifier?: boolean; website?: string } = {}) {
  const f = await leadCollectionFixture(pool, owners, options.website), ledger = new CustomerLedger(pool, key), history = new CustomerHistory(pool, key), service = new CustomerProjections(pool, key);
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-status-token" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  const testMode = options.testMode ?? false, paidAt = new Date(Date.now() - 3600000).toISOString();
  const lead = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), testMode, occurredAt: new Date(Date.now() - 7200000).toISOString(), ...(options.identifier === false ? {} : { clientId: "9007199254740993" }) });
  const paid = await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: "клиент-17" } });
  const personId = paid.customerId!;
  await history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId, testMode, classification: options.classification ?? "new", expectedRevision: 0, expectedFirstPayment: { leadId: paid.id, paidAt } });
  const eventName = `shturman_first_paid_${f.business.replaceAll("-", "")}`;
  if (options.goal !== false) await pool.query("INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason) VALUES($1,$2,$3,'paid_goal',$4,$5,81,$6,'{}',$7,'verified',$8,$7,true,103,'verified')", [randomUUID(), f.business, f.owner, f.connection, f.origin, JSON.stringify({ eventName }), "0".repeat(64), randomUUID()]);
  const prepare = async () => {
    const prepared = await service.prepare(f.owner, f.business, { personId, testMode });
    if (prepared.state === "not_eligible") throw Error("Expected eligible fixture");
    const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
    return { prepared, job };
  };
  const uploaded = async () => {
    const { prepared, job } = await prepare(), permission = await service.authorize(job);
    if (permission.kind !== "send") throw Error("Expected sending permission");
    await service.observe(f.owner, f.business, permission.attemptId, { kind: "uploaded", uploadId: "9007199254740993", source: "post" });
    return { prepared, job, attemptId: permission.attemptId };
  };
  return { ...f, ledger, history, service, testMode, paidAt, paid, personId, prepare, uploaded };
}
