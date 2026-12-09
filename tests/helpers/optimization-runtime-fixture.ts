import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { vi } from "vitest";
import { campaignControlFixture } from "./campaign-control-fixture";
import { draftConfig } from "./financial-draft-fixture";
import { encryptToken } from "../../src/server/auth/token-crypto";
import { transaction } from "../../src/server/db";
import { CustomerLedger } from "../../src/server/analytics/customer-ledger";
import { CustomerHistory } from "../../src/server/analytics/customer-history";
import { CustomerProjections } from "../../src/server/analytics/customer-projections";
import { CustomerAttribution } from "../../src/server/analytics/customer-attribution";
import { CustomerAttributionDays } from "../../src/server/analytics/customer-attribution-days";
import { CustomerAttributionEvidence } from "../../src/server/analytics/customer-attribution-evidence";
import { MetrikaLogSnapshots } from "../../src/server/analytics/metrika-log-snapshots";
import { metrikaLogPlan } from "../../src/server/integrations/metrika-logs";
import { finishJob, type Job } from "../../src/server/jobs/store";
import { BusinessAcquisitionSettings } from "../../src/server/businesses/acquisition-settings";
import { shiftCalendarDay } from "../../src/server/optimization/cohort-policy";

/** Technical replay only. Ten distinct real ledger people, signed historical provider observations,
 * complete day exports and the ordinary evidence scanner. No substituted customer count. */
export async function optimizationRuntimeFixture(pool: Pool, owners: string[], amountRubles = "100") {
  const key = draftConfig.encryptionKey;
  const f = await campaignControlFixture(pool, owners, { elapsedDays: 12, configureAnalytics: async c => {
    await pool.query("UPDATE metrika_connections SET tokens_envelope=$3 WHERE owner_id=$1 AND business_id=$2", [c.owner, c.businessId,
      encryptToken(JSON.stringify({ accessToken: "optimization-fixture-token" }), `${c.owner}:metrika:${c.businessId}:tokens:${c.metrikaConnectionId}`, key)]);
    for (const [kind, suffix, goal] of [["lead_goal", "lead", 102], ["paid_goal", "first_paid", 103]] as const) {
      await pool.query(`INSERT INTO analytics_operations(id,business_id,owner_id,kind,source_id,website,target_counter_id,request_input,request_payload,request_hash,state,claim_token,source_token_hash,may_have_applied,provider_id,reason)
        VALUES($1,$2,$3,$4,$5,'https://example.test',123,$6,'{}',$7,'verified',$8,$7,true,$9,'verified')`,
      [randomUUID(), c.businessId, c.owner, kind, c.metrikaConnectionId, JSON.stringify({ eventName: `shturman_${suffix}_${c.businessId.replaceAll("-", "")}` }), "0".repeat(64), randomUUID(), goal]);
    }
  } });
  // Activate through the real controller too: changing provider memory alone would leave no owned launch proof.
  const launch = await f.worker.prepare(f.owner, { operationId: randomUUID(), executionId: f.executionId, campaignId: f.campaignId,
    kind: "launch", explanation: "Технический запуск для проверки автоматики." });
  if ((await f.worker.run(f.owner, launch.id)).state !== "verified") throw Error("Real technical controller must verify initial launch");
  f.mutations.splice(0);
  await new BusinessAcquisitionSettings(pool).save(f.owner, f.businessId, { operationId: randomUUID(), expectedRevision: 0, amountRubles });
  const ledger = new CustomerLedger(pool, key), history = new CustomerHistory(pool, key), projections = new CustomerProjections(pool, key);
  const checks = new CustomerAttribution(pool, key), queue = new CustomerAttributionDays(pool, key), logs = new MetrikaLogSnapshots(pool, key);
  const evidence = new CustomerAttributionEvidence(pool, key), paidDay = shiftCalendarDay(f.startsOn, 4), visitDay = shiftCalendarDay(f.startsOn, 3);
  const paidAt = `${paidDay}T09:00:00.000Z`, visitAt = `${visitDay}T09:00:00.000Z`;
  const rows: { personId: string; leadId: string; checkId: string; clientId: string; uploadId: string; visitId: string }[] = [];
  const claim = async (id: string) => (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [id, randomUUID()])).rows[0]!;
  for (let i = 0; i < 10; i++) {
    const clientId = (9007199254741000n + BigInt(i)).toString(), uploadId = (9007199254742000n + BigInt(i)).toString();
    const lead = await ledger.receive(f.owner, f.businessId, { operationId: randomUUID(), externalId: randomUUID(), testMode: false, occurredAt: visitAt, clientId });
    const paid = await ledger.change(f.owner, f.businessId, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt, customer: { reference: `opt-client-${i}` } });
    await history.change(f.owner, f.businessId, { action: "set_history", operationId: randomUUID(), personId: paid.customerId!, testMode: false, classification: "new", expectedRevision: 0, expectedFirstPayment: { leadId: paid.id, paidAt } });
    const prepared = await projections.prepare(f.owner, f.businessId, { personId: paid.customerId!, testMode: false });
    if (prepared.state === "not_eligible") throw Error("Own paid customer must be eligible");
    const job = await claim(prepared.jobId), attemptId = randomUUID(), changeId = randomUUID();
    await transaction(pool, async db => {
      const current = (await db.query("SELECT revision,current_input_id FROM customer_projections WHERE id=$1 FOR UPDATE", [prepared.id])).rows[0];
      const saved = (await db.query("SELECT input_hash FROM customer_projection_inputs WHERE id=$1", [current.current_input_id])).rows[0];
      await db.query("INSERT INTO customer_projection_attempts(id,projection_id,input_id,owner_id,business_id,attempt_no,job_id,lease_token,request_hash,permitted_at) VALUES($1,$2,$3,$4,$5,1,$6,$7,$8,$9)", [attemptId, prepared.id, current.current_input_id, f.owner, f.businessId, job.id, job.lease_token, saved.input_hash, new Date(Date.parse(paidAt) + 600000)]);
      await db.query("INSERT INTO customer_projection_changes(id,projection_id,owner_id,business_id,revision,before_state,before_input_id,after_state,after_input_id,reason) VALUES($1,$2,$3,$4,$5,'prepared',$6,'sending',$6,'sending')", [changeId, prepared.id, f.owner, f.businessId, current.revision + 1, current.current_input_id]);
      await db.query("UPDATE customer_projections SET state='sending',revision=revision+1,latest_change_id=$2,authorized_once=true,latest_attempt_id=$3 WHERE id=$1", [prepared.id, changeId, attemptId]);
    });
    await projections.observe(f.owner, f.businessId, attemptId, { kind: "uploaded", uploadId, source: "post" });
    const check = await checks.prepare(f.owner, f.businessId, prepared.id), active = await claim(check.jobId), permit = await checks.allowRead(active);
    const comment = (await pool.query("SELECT comment FROM customer_projection_inputs WHERE projection_id=$1", [prepared.id])).rows[0].comment as string;
    const response = { id: uploadId, create_time: new Date(Date.parse(paidAt) + 600000).toISOString(), source_quantity: 1, line_quantity: 1, comment, type: "BASIC", client_id_type: "CLIENT_ID", status: "PROCESSED" };
    const receiptHash = createHmac("sha256", Buffer.from(key, "base64")).update("customer-attribution:v1:").update(JSON.stringify([permit.id, "verified", response])).digest("hex");
    await pool.query("INSERT INTO customer_attribution_receipts(id,check_id,owner_id,business_id,read_id,kind,response,response_hash,observed_at) VALUES($1,$2,$3,$4,$5,'verified',$6,$7,$8)", [randomUUID(), check.id, f.owner, f.businessId, permit.id, JSON.stringify(response), receiptHash, new Date(Date.parse(paidAt) + 1200000)]);
    await checks.preflight(active);
    rows.push({ personId: paid.customerId!, leadId: paid.id, checkId: check.id, clientId, uploadId, visitId: (9007199254743000n + BigInt(i)).toString() });
  }
  for (const row of rows) {
    let plan = (await queue.advance(f.owner, f.businessId, row.checkId))!;
    for (let turn = 0; turn < 64 && plan.state !== "ready"; turn++) {
      const active = (await pool.query<{ id: string; job_id: string; day: string; source: "hits" | "visits" }>("SELECT id,job_id,day::text,source FROM metrika_log_exports WHERE business_id=$1 AND state<>'complete' ORDER BY day,source", [f.businessId])).rows;
      for (const day of active) {
        const job = await claim(day.job_id), selected = day.day === (day.source === "hits" ? paidDay : visitDay);
        const pieces = [];
        if (selected) {
          const fields = metrikaLogPlan({ day: day.day, source: day.source, timeZone: "Europe/Moscow" }, new Date()).fields;
          const values = rows.map((r, i) => day.source === "hits"
            ? [123, (9007199254744000n + BigInt(i)).toString(), r.visitId, r.clientId, `${paidDay} 12:00:00`, r.uploadId, "[103]"]
            : [123, r.visitId, r.clientId, `${visitDay} 12:00:00`, f.campaignId, 888, 999, "[103]"]);
          const text = fields.join("\t") + "\n" + values.map(v => v.join("\t")).join("\n") + "\n", bytes = Buffer.byteLength(text);
          pieces.push({ partNumber: 0, text, bytes, providerBytes: bytes, sha256: createHash("sha256").update(text).digest("hex") });
        }
        const record = { counterId: 123, requestId: (BigInt("0x" + randomUUID().replaceAll("-", "")) % 1000000000000000000n + 1n).toString(), day: day.day, timeZone: "Europe/Moscow", source: day.source, status: "processed" as const, size: pieces.reduce((n, p) => n + p.bytes, 0), parts: pieces.map(p => ({ partNumber: p.partNumber, bytes: p.bytes })) };
        const attempt = await logs.allowCreate(job); await logs.observeCreate(f.owner, f.businessId, attempt.id, record); await logs.acceptManifest(job, record);
        for (const part of pieces) await logs.savePart(job, part);
        await logs.publish(job); const cleaning = await logs.allowClean(job); await logs.observeClean(f.owner, f.businessId, cleaning.id, { ...record, status: "cleaned_by_user" });
        if (!await finishJob(pool, job)) throw Error("Own optimization log job lost");
      }
      plan = (await queue.advance(f.owner, f.businessId, row.checkId))!;
    }
    if (plan.state !== "ready") throw Error("Full historical day coverage required");
    const scan = await evidence.prepare(f.owner, f.businessId, plan.id);
    for (let turn = 0; turn < 16 && (await evidence.read(f.owner, f.businessId, scan.id)).state === "checking"; turn++) await evidence.step(await claim(scan.jobId));
    const final = await evidence.read(f.owner, f.businessId, scan.id);
    console.info(`Optimization technical fixture: checked customer ${rows.indexOf(row) + 1}/${rows.length}`);
    if (final.state !== "confirmed" || !final.current) throw Error(`Actual attribution not confirmed: ${JSON.stringify(final)}`);
  }
  const reports = { costMicros: 2000000000n, reads: 0 };
  const fetcher: typeof fetch = async (url, init) => {
    if (!String(url).endsWith("/reports")) return f.fetcher(url, init);
    reports.reads++; return new Response(`Impressions\tClicks\tCost\n1000\t100\t${reports.costMicros}\n`);
  };
  // Historical setup can take longer than a five-minute command lifetime on a small machine.
  // Exercise new operations with the current database clock; expired commands stay expired.
  const now = (await pool.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
  vi.setSystemTime(now);
  return { ...f, now, fetcher, reports, rows, ledger, history, paidAt };
}
