import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { attributionHistoryFixture } from "./attribution-history-fixture";
import { CustomerAttributionEvidence } from "../../src/server/analytics/customer-attribution-evidence";
import { createBudget } from "../../src/server/businesses/store";
import { saveDraft, approveDraft } from "../../src/server/campaigns/drafts";
import { preparePublication } from "../../src/server/campaigns/publications";
import { metrikaLogPlan } from "../../src/server/integrations/metrika-logs";
import { finishJob, type Job } from "../../src/server/jobs/store";

function localTime(value: number) {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(value);
  const part = (key: string) => parts.find(p => p.type === key)!.value;
  return `${part("year")}-${part("month")}-${part("day")} ${part("hour")}:${part("minute")}:${part("second")}`;
}
/** No real ad/payment traffic: native storage receives artificial provider observations. */
export async function attributionEvidenceFixture(pool: Pool, owners: string[], key: string, hitParts = 1, useSchedule = false) {
  const f = await attributionHistoryFixture(pool, owners, key), evidence = new CustomerAttributionEvidence(pool, key);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','evidence-fixture','RUB','CLIENT','connected','fixture-direct-envelope',now())", [f.owner, randomUUID()]);
  const planId = randomUUID(), draftId = randomUUID(), first = Date.now() + 2 * 86400000;
  await createBudget(pool, f.owner, f.business, { id: planId, amountRubles: "5000", startsOn: new Date(first).toISOString().slice(0, 10), endsOn: new Date(first + 6 * 86400000).toISOString().slice(0, 10) });
  const draft = await saveDraft(pool, f.owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Услуги по записи"], texts: ["Запишитесь на удобное время на сайте."], href: f.origin } });
  const approved = await approveDraft(pool, f.owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
  const connection = (await pool.query("SELECT id FROM direct_connections WHERE owner_id=$1", [f.owner])).rows[0];
  const publication = await preparePublication(pool, f.owner, { draftId, expectedRevision: approved.revision, connectionId: connection.id, operationId: randomUUID() });
  const execution = randomUUID();
  await pool.query("INSERT INTO campaign_executions(id,owner_id,publication_id,operation_id,source_hash,connection_id,connection_version,request_hash) SELECT $1,owner_id,id,$2,source_hash,connection_id,connection_version,repeat('a',64) FROM campaign_publications WHERE id=$3", [execution, randomUUID(), publication.id]);
  await pool.query("INSERT INTO campaign_execution_steps(id,execution_id,ordinal,channel,kind,marker,params,params_hash,state,provider_id,dispatch_id,dispatched_at,verification) VALUES($1,$2,0,'search','create_campaign','evidence-fixture','{}',repeat('b',64),'verified',777,$3,now(),$4)", [randomUUID(), execution, randomUUID(), JSON.stringify({ id: 777, matchesRequest: true, state: "OFF" })]);
  const hitTime = localTime(Date.parse(f.paidAt)), visitTime = localTime(Date.parse(f.paidAt) - 3600000);
  let plan = (await f.queue.advance(f.owner, f.business, f.check.id))!;
  for (let turn = 0; turn < 64 && plan.state !== "ready"; turn++) {
    const active = (await pool.query<{ id: string; job_id: string; day: string; source: "hits" | "visits" }>("SELECT id,job_id,day::text,source FROM metrika_log_exports WHERE business_id=$1 AND state<>'complete' ORDER BY day,source", [f.business])).rows;
    for (const row of active) {
      const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [row.job_id, randomUUID()])).rows[0]!;
      const selected = row.day === (row.source === "hits" ? hitTime : visitTime).slice(0, 10), pieces = [];
      if (selected) for (let partNumber = 0; partNumber < (row.source === "hits" ? hitParts : 1); partNumber++) {
        const fields = metrikaLogPlan({ day: row.day, source: row.source, timeZone: "Europe/Moscow" }, new Date()).fields;
        const values = row.source === "hits" ? [81, (9007199254741100n + BigInt(partNumber)).toString(), "9007199254740995", "9007199254740993", hitTime, "9007199254740993", "[103]"]
          : [81, "9007199254740995", "9007199254740993", visitTime, 777, 888, 999, "[103]"];
        const text = fields.join("\t") + "\n" + values.join("\t") + "\n", bytes = Buffer.byteLength(text);
        pieces.push({ partNumber, text, bytes, providerBytes: bytes, sha256: createHash("sha256").update(text).digest("hex") });
      }
      const record = { counterId: 81, requestId: (BigInt("0x" + randomUUID().replaceAll("-", "")) % 1000000000000000000n + 1n).toString(), day: row.day, timeZone: "Europe/Moscow", source: row.source, status: "processed" as const, size: pieces.reduce((n, p) => n + p.bytes, 0), parts: pieces.map(p => ({ partNumber: p.partNumber, bytes: p.bytes })) };
      const attempt = await f.logs.allowCreate(job); await f.logs.observeCreate(f.owner, f.business, attempt.id, record); await f.logs.acceptManifest(job, record);
      for (const part of pieces) await f.logs.savePart(job, part);
      await f.logs.publish(job); const cleaning = await f.logs.allowClean(job); await f.logs.observeClean(f.owner, f.business, cleaning.id, { ...record, status: "cleaned_by_user" });
      if (!await finishJob(pool, job)) throw Error("Own fixture log job lost");
    }
    plan = (await f.queue.advance(f.owner, f.business, f.check.id))!;
  }
  if (plan.state !== "ready") throw Error("Full historical fixture coverage required");
  await pool.query("UPDATE jobs SET state='succeeded',lease_token=NULL,lease_until=NULL,finished_at=clock_timestamp() WHERE owner_id=$1 AND state IN ('running','pending')", [f.owner]);
  let prepared: { id: string; jobId: string };
  if (useSchedule) {
    await evidence.schedule(4);
    prepared = (await pool.query<{ id: string; jobId: string }>('SELECT id,job_id AS "jobId" FROM customer_attribution_scans WHERE day_plan_id=$1', [plan.id])).rows[0]!;
    if (!prepared) throw Error("Automatic evidence schedule did not prepare its own scan");
  } else prepared = await evidence.prepare(f.owner, f.business, plan.id);
  const claim = async () => (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  return { ...f, evidence, evidencePlan: plan, scan: prepared, claim };
}
