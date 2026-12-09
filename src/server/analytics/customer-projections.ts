import { createHash, createHmac, randomUUID } from "node:crypto";
import { Pool, PoolClient } from "pg";
import { z } from "zod";
import { encryptToken, decryptToken } from "../auth/token-crypto";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import { offlinePaymentCsv } from "../integrations/metrika-offline";
import { customerLedgerTokenFingerprint } from "./customer-ledger-source";
import { requireJobLease, type Job } from "../jobs/store";
import { validateMetrikaToken } from "../integrations/metrika";

import { customerProjectionStatus, type CustomerProjectionStatus } from "../../lib/customer-projection-status";
const command = z.object({ personId: z.uuid(), testMode: z.boolean() }).strict();
type Reason = "source_changed" | "history_changed" | "payment_changed" | "unconfirmed" | "missing_payment" | "goal_not_ready" | "identifier_missing";
type ProjectionState = "prepared" | "canceled" | "sending" | "uploaded" | "unknown" | "rejected" | "stale" | "conflict";
type Row = { id: string; owner_id: string; business_id: string; person_id: string; counter_id: string; current_input_id: string; state: ProjectionState; authorized_once: boolean; latest_attempt_id: string | null; revision: number; generation: number; job_id: string; context_hash: string; reason: string };
type Eligible = { source: Record<string, string | null>; contextHash: string; first: { id: string; revision: number; paid_at: Date; payload_envelope: string }; historyRevision: number; counterId: string; goalOperationId: string; eventName: string; input: { target: string; occurredAt: string; identifier: { type: "ClientId" | "Yclid"; value: string } }; csv: string; unixSeconds: string };
type Eligibility = { eligible: true; value: Eligible } | { eligible: false; reason: Reason };
const view = (row: Row) => ({ id: row.id, state: row.state, revision: row.revision, inputId: row.current_input_id, generation: row.generation, jobId: row.job_id, reason: row.reason });

/** Persistent preparation, sending permission and provider observations. No HTTP requests here. */
export class CustomerProjections {
  constructor(private pool: Pool, private encryptionKey: string) {}
  private hash(value: unknown) { return createHmac("sha256", Buffer.from(this.encryptionKey, "base64")).update(JSON.stringify(["customer-projection:v1", value])).digest("hex"); }
  private async owned(db: PoolClient, owner: string, business: string, person?: string, testMode = false) {
    z.uuid().parse(business);
    if (!(await db.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2 FOR UPDATE", [business, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
    if (person && !(await db.query("SELECT id FROM customer_ledger_people WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND test_mode=$4", [person, owner, business, testMode])).rowCount) throw new DomainError("Клиент этого бизнеса и режима не найден.", 404);
  }
  private async row(db: PoolClient, owner: string, business: string, id: string) {
    const row = (await db.query<Row>(`SELECT p.*,i.generation,i.job_id,i.context_hash,c.reason FROM customer_projections p
      JOIN customer_projection_inputs i ON i.id=p.current_input_id JOIN customer_projection_changes c ON c.id=p.latest_change_id
      WHERE p.id=$1 AND p.owner_id=$2 AND p.business_id=$3 FOR UPDATE OF p`, [id, owner, business])).rows[0];
    if (!row) throw new DomainError("Передача оплаты не найдена.", 404); return row;
  }
  private async eligibility(db: PoolClient, owner: string, business: string, person: string): Promise<Eligibility> {
    const first = (await db.query<Eligible["first"]>("SELECT id,revision,paid_at,payload_envelope FROM customer_ledger_leads WHERE owner_id=$1 AND business_id=$2 AND customer_id=$3 AND NOT test_mode AND status='paid' ORDER BY paid_at,id LIMIT 1", [owner, business, person])).rows[0];
    if (!first) return { eligible: false, reason: "missing_payment" };
    const history = (await db.query<{ revision: number; classification: string; anchor_lead_id: string; anchor_paid_at: Date }>("SELECT revision,classification,anchor_lead_id,anchor_paid_at FROM customer_history_states WHERE person_id=$1 AND owner_id=$2 AND business_id=$3 AND NOT test_mode", [person, owner, business])).rows[0];
    if (!history || history.classification !== "new") return { eligible: false, reason: "unconfirmed" };
    if (history.anchor_lead_id !== first.id || history.anchor_paid_at.toISOString() !== first.paid_at.toISOString()) return { eligible: false, reason: "history_changed" };
    const current = (await db.query<{ website: string; site_version: string; connection_id: string; counter_id: string; tokens_envelope: string; time_zone_name: string; token_expires_at: Date | null; source: Record<string, string> }>(`SELECT b.website,b.analytics_site_version::text site_version,c.id connection_id,c.counter_id::text,c.tokens_envelope,c.time_zone_name,c.token_expires_at,l.source
      FROM businesses b JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id JOIN customer_ledger_leads l ON l.id=$3 AND l.owner_id=b.owner_id AND l.business_id=b.id
      WHERE b.id=$1 AND b.owner_id=$2 AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp()) FOR SHARE OF c`, [business, owner, first.id])).rows[0];
    if (!current) return { eligible: false, reason: "source_changed" };
    const tokenFingerprint = customerLedgerTokenFingerprint(owner, business, current.tokens_envelope, this.encryptionKey), leadSource = current.source;
    if (leadSource.website !== current.website || leadSource.siteVersion !== current.site_version || leadSource.connectionId !== current.connection_id || leadSource.counterId !== current.counter_id || leadSource.tokenFingerprint !== tokenFingerprint) return { eligible: false, reason: "source_changed" };
    const leadGoal = await db.query("SELECT id FROM analytics_operations WHERE id=$1 AND owner_id=$2 AND business_id=$3 AND source_id=$4 AND target_counter_id=$5 AND website=$6 AND kind='lead_goal' AND state='verified' AND provider_id::text=$7 AND request_input->>'eventName'=$8 FOR SHARE", [leadSource.goalOperationId, owner, business, current.connection_id, current.counter_id, current.website, leadSource.goalId, `shturman_lead_${business.replaceAll("-", "")}`]);
    if (!leadGoal.rowCount) return { eligible: false, reason: "source_changed" };
    const eventName = `shturman_first_paid_${business.replaceAll("-", "")}`;
    const goal = (await db.query<{ id: string; provider_id: string }>("SELECT id,provider_id::text FROM analytics_operations WHERE owner_id=$1 AND business_id=$2 AND source_id=$3 AND target_counter_id=$4 AND website=$5 AND kind='paid_goal' AND state='verified' AND request_input->>'eventName'=$6 FOR SHARE", [owner, business, current.connection_id, current.counter_id, current.website, eventName])).rows[0];
    if (!goal) return { eligible: false, reason: "goal_not_ready" };
    const payload = z.object({ clientId: z.string().nullable(), yclid: z.string().nullable() }).parse(JSON.parse(decryptToken(first.payload_envelope, `customer-ledger:lead:${owner}:${business}:${first.id}`, this.encryptionKey)));
    const valid = (value: string | null) => value !== null && /^[1-9][0-9]{0,31}$/.test(value);
    const identifier = valid(payload.clientId) ? { type: "ClientId" as const, value: payload.clientId! } : valid(payload.yclid) ? { type: "Yclid" as const, value: payload.yclid! } : null;
    if (!identifier) return { eligible: false, reason: "identifier_missing" };
    const input = { target: eventName, occurredAt: first.paid_at.toISOString(), identifier };
    const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
    const csv = offlinePaymentCsv(input, now);
    const source = { website: current.website, siteVersion: current.site_version, connectionId: current.connection_id, counterId: current.counter_id, timeZone: current.time_zone_name, tokenFingerprint, tokenEnvelopeHash: createHash("sha256").update(current.tokens_envelope, "utf8").digest("hex"), expiresAt: current.token_expires_at?.toISOString() ?? null, leadGoalOperationId: leadSource.goalOperationId!, leadGoalId: leadSource.goalId!, goalOperationId: goal.id, goalId: goal.provider_id, eventName };
    const contextHash = this.hash({ owner, business, person, leadId: first.id, leadRevision: first.revision, paidAt: input.occurredAt, historyRevision: history.revision, source });
    return { eligible: true, value: { source, contextHash, first, historyRevision: history.revision, counterId: current.counter_id, goalOperationId: goal.id, eventName, input, csv: csv.csv, unixSeconds: csv.unixSeconds } };
  }
  private async cancel(db: PoolClient, row: Row, reason: Reason) {
    if (row.state === "canceled") return view(row);
    const id = randomUUID(), revision = row.revision + 1;
    await db.query("INSERT INTO customer_projection_changes(id,projection_id,owner_id,business_id,revision,before_state,before_input_id,after_state,after_input_id,reason) VALUES($1,$2,$3,$4,$5,'prepared',$6,'canceled',$6,$7)", [id, row.id, row.owner_id, row.business_id, revision, row.current_input_id, reason]);
    await db.query("UPDATE customer_projections SET state='canceled',revision=$2,latest_change_id=$3 WHERE id=$1", [row.id, revision, id]);
    await db.query("UPDATE jobs SET state='succeeded',lease_token=NULL,lease_until=NULL,finished_at=clock_timestamp(),last_error=NULL WHERE id=$1 AND owner_id=$2 AND kind='customer_projection'", [row.job_id, row.owner_id]);
    await recordEvent(db, row.owner_id, row.business_id, `customer-projection:${row.id}:${revision}`, "customer_projection_canceled", "Оплата или разрешение изменились. Подготовленная передача отменена; событие не отправлялось.", { projectionId: row.id, reason });
    return view(await this.row(db, row.owner_id, row.business_id, row.id));
  }

  /** Internal read-only context for checking an already accepted upload. */
  async attributionSource(db: PoolClient, owner: string, business: string, projection: string) {
    await this.owned(db, owner, business);
    const row = await this.row(db, owner, business, projection);
    if (row.state !== "uploaded") return null;
    const valid = await this.eligibility(db, owner, business, row.person_id);
    if (!valid.eligible || valid.value.contextHash !== row.context_hash) return null;
    const accepted = (await db.query<{ upload_id: string; attempt_id: string; permitted_at: Date }>("SELECT DISTINCT o.upload_id,o.attempt_id,a.permitted_at FROM customer_projection_observations o JOIN customer_projection_attempts a ON a.id=o.attempt_id AND a.input_id=o.input_id AND a.owner_id=o.owner_id AND a.business_id=o.business_id WHERE o.projection_id=$1 AND o.input_id=$2 AND o.owner_id=$3 AND o.business_id=$4 AND o.kind='uploaded'", [row.id, row.current_input_id, owner, business])).rows;
    if (accepted.length !== 1) return null;
    const saved = (await db.query<{ input_hash: string; payload_envelope: string; comment: string }>("SELECT input_hash,payload_envelope,comment FROM customer_projection_inputs WHERE id=$1", [row.current_input_id])).rows[0]!;
    const sealed = z.object({ input: z.object({ target: z.string(), occurredAt: z.string(), identifier: z.object({ type: z.enum(["ClientId", "Yclid"]), value: z.string() }).strict() }).strict(), csv: z.string(), unixSeconds: z.string() }).strict()
      .parse(JSON.parse(decryptToken(saved.payload_envelope, `customer-projection:input:${owner}:${business}:${row.current_input_id}`, this.encryptionKey)));
    const canonical = offlinePaymentCsv(sealed.input, new Date());
    if (this.hash([owner, business, row.current_input_id, sealed]) !== saved.input_hash || canonical.csv !== sealed.csv || canonical.unixSeconds !== sealed.unixSeconds) throw new DomainError("Сохранённая оплата не прошла проверку.", 409);
    const source = valid.value.source;
    const connection = (await db.query<{ tokens_envelope: string }>("SELECT tokens_envelope FROM metrika_connections WHERE id=$1 AND owner_id=$2 AND business_id=$3 FOR SHARE", [source.connectionId, owner, business])).rows[0]!;
    const tokens = z.object({ accessToken: z.string() }).parse(JSON.parse(decryptToken(connection.tokens_envelope, `${owner}:metrika:${business}:tokens:${source.connectionId}`, this.encryptionKey)));
    validateMetrikaToken(tokens.accessToken);
    return { projectionId: row.id, inputId: row.current_input_id, personId: row.person_id, contextHash: row.context_hash, uploadId: accepted[0]!.upload_id, attemptId: accepted[0]!.attempt_id, permittedAt: accepted[0]!.permitted_at.toISOString(), paidAt: valid.value.first.paid_at.toISOString(),
      comment: saved.comment, identifierValue: sealed.input.identifier.value, identifierType: sealed.input.identifier.type === "ClientId" ? "CLIENT_ID" as const : "YCLID" as const,
      token: tokens.accessToken, counterId: Number(source.counterId), website: source.website!, timeZone: source.timeZone!, goalId: Number(source.goalId), eventName: valid.value.eventName };
  }

  /**
   * Internal input for a NEW native source check. This is not a certificate, a sending
   * permission, or a replacement for attributionSource. Call inside a transaction;
   * repeat under the business lock before publishing any source-check observation.
   */
  async historicalAttributionCandidate(db: PoolClient, owner: string, business: string, projection: string) {
    await this.owned(db, owner, business);
    const row = await this.row(db, owner, business, z.uuid().parse(projection));
    if (!row.authorized_once || !["uploaded", "stale"].includes(row.state)) return null;
    const saved = (await db.query<{
      input_hash: string; payload_envelope: string; comment: string; source_context: unknown;
      lead_id: string; lead_revision: number; history_revision: number; paid_at: Date;
      event_name: string; goal_operation_id: string;
    }>("SELECT * FROM customer_projection_inputs WHERE id=$1 AND projection_id=$2 AND owner_id=$3 AND business_id=$4",
      [row.current_input_id, row.id, owner, business])).rows[0]!;
    const original = z.object({
      website: z.string().url(), siteVersion: z.uuid(),
      connectionId: z.uuid(), counterId: z.string().regex(/^[1-9][0-9]*$/),
      timeZone: z.string().min(1), tokenFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
      tokenEnvelopeHash: z.string().regex(/^[0-9a-f]{64}$/), expiresAt: z.string().nullable(),
      leadGoalOperationId: z.uuid(), leadGoalId: z.string().regex(/^[1-9][0-9]*$/),
      goalOperationId: z.uuid(), goalId: z.string().regex(/^[1-9][0-9]*$/), eventName: z.string(),
    }).strict().parse(saved.source_context);
    const expectedEvent = `shturman_first_paid_${business.replaceAll("-", "")}`;
    const leadEvent = `shturman_lead_${business.replaceAll("-", "")}`;
    const originalContext = { owner, business, person: row.person_id, leadId: saved.lead_id,
      leadRevision: saved.lead_revision, paidAt: saved.paid_at.toISOString(),
      historyRevision: saved.history_revision, source: original };
    if (this.hash(originalContext) !== row.context_hash ||
      original.counterId !== row.counter_id || original.goalOperationId !== saved.goal_operation_id ||
      original.eventName !== expectedEvent || saved.event_name !== expectedEvent)
      throw new DomainError("Исходный источник оплаты не прошёл проверку.", 409);

    // Revisions deliberately remain strict. A changed payment/history needs a separate
    // decision; a new credential must not erase a change to the underlying facts.
    const semantic = (await db.query<{
      website: string; site_version: string; connection_id: string; counter_id: string;
      tokens_envelope: string; time_zone_name: string; token_expires_at: Date | null;
      source: Record<string, string>; payload_envelope: string;
    }>(`SELECT b.website,b.analytics_site_version::text site_version,c.id connection_id,
        c.counter_id::text,c.tokens_envelope,c.time_zone_name,c.token_expires_at,l.source,l.payload_envelope
      FROM customer_ledger_leads l
      JOIN customer_history_states h ON h.person_id=l.customer_id AND h.owner_id=l.owner_id AND h.business_id=l.business_id AND h.test_mode=l.test_mode
      JOIN businesses b ON b.id=l.business_id AND b.owner_id=l.owner_id
      JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id
      WHERE l.id=$1 AND l.owner_id=$2 AND l.business_id=$3 AND l.customer_id=$4 AND NOT l.test_mode
        AND l.status='paid' AND l.revision=$5 AND l.paid_at=$6
        AND h.classification='new' AND h.revision=$7 AND h.anchor_lead_id=l.id AND h.anchor_paid_at=l.paid_at
        AND NOT EXISTS(SELECT 1 FROM customer_ledger_leads prior WHERE prior.owner_id=l.owner_id AND prior.business_id=l.business_id
          AND prior.customer_id=l.customer_id AND prior.test_mode=l.test_mode AND prior.status='paid' AND (prior.paid_at,prior.id)<(l.paid_at,l.id))
        AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())
      FOR SHARE OF l,h,c`, [saved.lead_id, owner, business, row.person_id, saved.lead_revision,
        saved.paid_at, saved.history_revision])).rows[0];
    if (!semantic || semantic.website !== original.website || semantic.site_version !== original.siteVersion ||
      semantic.counter_id !== original.counterId || semantic.time_zone_name !== original.timeZone) return null;
    const leadSource = semantic.source;
    if (leadSource.website !== original.website || leadSource.siteVersion !== original.siteVersion ||
      leadSource.connectionId !== original.connectionId || leadSource.counterId !== original.counterId ||
      leadSource.tokenFingerprint !== original.tokenFingerprint ||
      leadSource.goalOperationId !== original.leadGoalOperationId || leadSource.goalId !== original.leadGoalId) return null;
    for (const [operation, goalId, kind, eventName] of [
      [original.leadGoalOperationId, original.leadGoalId, "lead_goal", leadEvent],
      [original.goalOperationId, original.goalId, "paid_goal", expectedEvent],
    ]) {
      if (!(await db.query(`SELECT id FROM analytics_operations WHERE id=$1 AND owner_id=$2 AND business_id=$3
        AND source_id=$4 AND target_counter_id::text=$5 AND website=$6 AND kind=$7 AND state='verified'
        AND provider_id::text=$8 AND request_input->>'eventName'=$9 FOR SHARE`,
      [operation, owner, business, original.connectionId, original.counterId, original.website, kind, goalId, eventName])).rowCount) return null;
    }
    const accepted = (await db.query<{ upload_id: string; attempt_id: string; permitted_at: Date; request_hash: string }>(
      `SELECT DISTINCT o.upload_id,o.attempt_id,a.permitted_at,a.request_hash FROM customer_projection_observations o
       JOIN customer_projection_attempts a ON a.id=o.attempt_id AND a.input_id=o.input_id AND a.projection_id=o.projection_id AND a.owner_id=o.owner_id AND a.business_id=o.business_id
       WHERE o.projection_id=$1 AND o.input_id=$2 AND o.owner_id=$3 AND o.business_id=$4 AND o.kind='uploaded'`,
      [row.id, row.current_input_id, owner, business])).rows;
    if (accepted.length !== 1 || accepted[0]!.request_hash !== saved.input_hash ||
      (await db.query("SELECT id FROM customer_projection_observations WHERE projection_id=$1 AND owner_id=$2 AND business_id=$3 AND kind='rejected' AND attempt_id=$4",
        [row.id, owner, business, accepted[0]!.attempt_id])).rowCount) return null;
    const sealed = z.object({ input: z.object({ target: z.string(), occurredAt: z.string(),
      identifier: z.object({ type: z.enum(["ClientId", "Yclid"]), value: z.string() }).strict() }).strict(),
      csv: z.string(), unixSeconds: z.string() }).strict().parse(JSON.parse(
      decryptToken(saved.payload_envelope, `customer-projection:input:${owner}:${business}:${row.current_input_id}`, this.encryptionKey)));
    const canonical = offlinePaymentCsv(sealed.input, new Date());
    const leadPayload = z.object({ clientId: z.string().nullable(), yclid: z.string().nullable() }).parse(JSON.parse(
      decryptToken(semantic.payload_envelope, `customer-ledger:lead:${owner}:${business}:${saved.lead_id}`, this.encryptionKey)));
    const validIdentifier = (value: string | null) => value !== null && /^[1-9][0-9]{0,31}$/.test(value);
    const identifier = validIdentifier(leadPayload.clientId) ? { type: "ClientId", value: leadPayload.clientId }
      : validIdentifier(leadPayload.yclid) ? { type: "Yclid", value: leadPayload.yclid } : null;
    if (this.hash([owner, business, row.current_input_id, sealed]) !== saved.input_hash ||
      canonical.csv !== sealed.csv || canonical.unixSeconds !== sealed.unixSeconds ||
      sealed.input.target !== expectedEvent || sealed.input.occurredAt !== saved.paid_at.toISOString() ||
      !identifier || identifier.type !== sealed.input.identifier.type || identifier.value !== sealed.input.identifier.value)
      throw new DomainError("Сохранённая оплата не прошла проверку.", 409);
    const tokens = z.object({ accessToken: z.string() }).parse(JSON.parse(decryptToken(
      semantic.tokens_envelope, `${owner}:metrika:${business}:tokens:${semantic.connection_id}`, this.encryptionKey)));
    validateMetrikaToken(tokens.accessToken);
    const credential = { connectionId: semantic.connection_id,
      tokenEnvelopeHash: createHash("sha256").update(semantic.tokens_envelope, "utf8").digest("hex"),
      expiresAt: semantic.token_expires_at?.toISOString() ?? null };
    // Opaque stamp also binds payment/history and the authenticated original context.
    const sourceHash = this.hash(["attribution-source-candidate:v1", owner, business, row.id, row.current_input_id,
      row.context_hash, saved.input_hash, accepted[0], credential]);
    return { projectionId: row.id, inputId: row.current_input_id, contextHash: row.context_hash,
      sourceHash, credential, token: tokens.accessToken, counterId: Number(original.counterId),
      website: original.website, siteVersion: original.siteVersion, timeZone: original.timeZone,
      leadGoalId: Number(original.leadGoalId), leadEventName: leadEvent,
      goalId: Number(original.goalId), eventName: expectedEvent, paidAt: saved.paid_at.toISOString(),
      uploadId: accepted[0]!.upload_id, attemptId: accepted[0]!.attempt_id,
      permittedAt: accepted[0]!.permitted_at.toISOString(), comment: saved.comment };
  }

async readStatus(owner: string, business: string, input: unknown): Promise<CustomerProjectionStatus> {
    const value = command.parse(input);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business, value.personId, value.testMode);
      const base = { businessId: business, personId: value.personId, testMode: value.testMode, state: "waiting" as CustomerProjectionStatus["state"], reason: null as CustomerProjectionStatus["reason"], uploadedBefore: false, updatedAt: null as string | null, needsAttention: false, attribution: "unknown" as const };
      if (value.testMode) return customerProjectionStatus.parse({ ...base, state: "inactive", reason: "test" });
      const accepted = (await db.query<{ uploaded: boolean; observed_at: Date | null }>(`SELECT count(*)>0 uploaded,max(o.created_at) observed_at FROM customer_projection_observations o JOIN customer_projections p ON p.id=o.projection_id AND p.owner_id=o.owner_id AND p.business_id=o.business_id
        WHERE p.owner_id=$1 AND p.business_id=$2 AND p.person_id=$3 AND o.kind='uploaded'`, [owner, business, value.personId])).rows[0]!;
      base.uploadedBefore = accepted.uploaded;
      base.updatedAt = accepted.observed_at?.toISOString() ?? null;
      const eligible = await this.eligibility(db, owner, business, value.personId);
      if (!eligible.eligible) {
        let reason: CustomerProjectionStatus["reason"] = eligible.reason;
        if (reason === "unconfirmed") {
          const history = (await db.query<{ classification: string }>("SELECT classification FROM customer_history_states WHERE owner_id=$1 AND business_id=$2 AND person_id=$3 AND NOT test_mode", [owner, business, value.personId])).rows[0];
          if (history?.classification === "existing") reason = "existing";
        }
        if (reason === "goal_not_ready") {
          const goal = (await db.query<{ state: string; updated_at: Date }>(`SELECT o.state,o.updated_at FROM analytics_operations o JOIN metrika_connections c ON c.id=o.source_id AND c.owner_id=o.owner_id AND c.business_id=o.business_id
            JOIN businesses b ON b.id=c.business_id AND b.owner_id=c.owner_id
            WHERE o.owner_id=$1 AND o.business_id=$2 AND o.kind='paid_goal' AND c.status='connected' AND o.target_counter_id=c.counter_id AND o.website=b.website ORDER BY o.updated_at DESC,o.id LIMIT 1`, [owner, business])).rows[0];
          const terminal = goal && ["rejected", "conflict", "stale"].includes(goal.state);
          if (terminal) reason = ("goal_" + goal.state) as CustomerProjectionStatus["reason"];
          return customerProjectionStatus.parse({ ...base, state: terminal ? "inactive" : "preparing", reason, updatedAt: goal?.updated_at.toISOString() ?? base.updatedAt, needsAttention: Boolean(terminal) });
        }
        return customerProjectionStatus.parse({ ...base, state: "inactive", reason, needsAttention: reason !== "existing" });
      }
      const saved = (await db.query<{ state: ProjectionState; context_hash: string; updated_at: Date }>(`SELECT p.state,i.context_hash,p.updated_at FROM customer_projections p JOIN customer_projection_inputs i ON i.id=p.current_input_id
        WHERE p.owner_id=$1 AND p.business_id=$2 AND p.person_id=$3 AND p.counter_id=$4 ORDER BY p.updated_at DESC,p.id LIMIT 1`, [owner, business, value.personId, eligible.value.counterId])).rows[0];
      if (!saved) return customerProjectionStatus.parse(base.uploadedBefore ? { ...base, state: "stale", reason: "source_changed", needsAttention: true } : base);
      if (saved.context_hash !== eligible.value.contextHash) return customerProjectionStatus.parse({ ...base, state: "stale", reason: "payment_changed", updatedAt: saved.updated_at.toISOString(), needsAttention: true });
      const state = saved.state === "prepared" ? "queued" : saved.state;
      return customerProjectionStatus.parse({ ...base, state, updatedAt: saved.updated_at.toISOString(), needsAttention: ["rejected", "canceled", "stale", "conflict"].includes(state) });
    });
  }

  async prepare(owner: string, business: string, input: unknown, guard?: (db: PoolClient) => Promise<void>) {
    const value = command.parse(input);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business, value.personId, value.testMode);
      await guard?.(db);
      const result = await this.prepareWithin(db, owner, business, value);
      await guard?.(db);
      return result;
    });
  }
  async prepareForJob(job: Job) {
    if (job.kind !== "customer_projection_setup") throw new DomainError("Неверная задача подготовки оплаты.", 400);
    const payload = z.object({ businessId: z.uuid(), personId: z.uuid() }).strict().parse(job.payload);
    return this.prepare(job.owner_id, payload.businessId, { personId: payload.personId, testMode: false }, async db => {
      await requireJobLease(db, job);
      const match = await db.query("SELECT id FROM jobs WHERE id=$1 AND owner_id=$2 AND payload=$3::jsonb", [job.id, job.owner_id, JSON.stringify(payload)]);
      if (!match.rowCount) throw new DomainError("Контекст задачи подготовки изменился.", 409);
    });
  }
  private async prepareWithin(db: PoolClient, owner: string, business: string, commandValue: z.infer<typeof command>) {
      if (commandValue.testMode) return { state: "not_eligible" as const, reason: "test" };
      const eligibility = await this.eligibility(db, owner, business, commandValue.personId);
      const existing = (await db.query<{ id: string }>("SELECT p.id FROM customer_projections p JOIN metrika_connections c ON c.owner_id=p.owner_id AND c.business_id=p.business_id AND c.counter_id=p.counter_id WHERE p.owner_id=$1 AND p.business_id=$2 AND p.person_id=$3 AND NOT p.test_mode", [owner, business, commandValue.personId])).rows[0];
      const previous = existing ? await this.row(db, owner, business, existing.id) : null;
      if (previous?.authorized_once) return view(previous);
      if (previous?.state === "prepared") {
        if (!eligibility.eligible || previous.context_hash !== eligibility.value.contextHash) return this.cancel(db, previous, eligibility.eligible ? "source_changed" : eligibility.reason);
        return view(previous);
      }
      if (!eligibility.eligible) return previous ? view(previous) : { state: "not_eligible" as const, reason: eligibility.reason };
      const value = eligibility.value, id = previous?.id ?? randomUUID(), inputId = randomUUID(), jobId = randomUUID(), changeId = randomUUID();
      const generation = (previous?.generation ?? 0) + 1, revision = (previous?.revision ?? 0) + 1;
      const sealed = { input: value.input, csv: value.csv, unixSeconds: value.unixSeconds };
      const envelope = encryptToken(JSON.stringify(sealed), `customer-projection:input:${owner}:${business}:${inputId}`, this.encryptionKey);
      if (!previous) await db.query("INSERT INTO customer_projections(id,owner_id,business_id,person_id,test_mode,counter_id,current_input_id,state,revision,latest_change_id) VALUES($1,$2,$3,$4,false,$5,$6,'prepared',1,$7)", [id, owner, business, commandValue.personId, value.counterId, inputId, changeId]);
      await db.query("INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_projection',$3,$4)", [jobId, owner, `customer-projection:${inputId}`, JSON.stringify({ projectionId: id, inputId })]);
      await db.query(`INSERT INTO customer_projection_inputs(id,projection_id,owner_id,business_id,person_id,test_mode,counter_id,generation,lead_id,lead_revision,history_revision,paid_at,goal_operation_id,event_name,source_context,context_hash,payload_envelope,input_hash,comment,job_id)
        VALUES($1,$2,$3,$4,$5,false,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)`, [inputId, id, owner, business, commandValue.personId, value.counterId, generation, value.first.id, value.first.revision, value.historyRevision, value.first.paid_at, value.goalOperationId, value.eventName, JSON.stringify(value.source), value.contextHash, envelope, this.hash([owner, business, inputId, sealed]), `Sp${inputId.replaceAll("-", "")}`, jobId]);
      await db.query("INSERT INTO customer_projection_changes(id,projection_id,owner_id,business_id,revision,before_state,before_input_id,after_state,after_input_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7,'prepared',$8,'eligible')", [changeId, id, owner, business, revision, previous?.state ?? null, previous?.current_input_id ?? null, inputId]);
      if (previous) await db.query("UPDATE customer_projections SET current_input_id=$2,state='prepared',revision=$3,latest_change_id=$4 WHERE id=$1", [id, inputId, revision, changeId]);
      await recordEvent(db, owner, business, `customer-projection:${id}:${revision}`, "customer_projection_prepared", "Подготовлена передача первой оплаты нового клиента. Событие ещё не отправлялось.", { projectionId: id, generation });
      return view(await this.row(db, owner, business, id));
  }
  private async transition(db: PoolClient, row: Row, state: ProjectionState, reason: string, attemptId = row.latest_attempt_id) {
    if (row.state === state) return view(row);
    const id = randomUUID(), revision = row.revision + 1;
    await db.query("INSERT INTO customer_projection_changes(id,projection_id,owner_id,business_id,revision,before_state,before_input_id,after_state,after_input_id,reason) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$7,$9)", [id, row.id, row.owner_id, row.business_id, revision, row.state, row.current_input_id, state, reason]);
    await db.query("UPDATE customer_projections SET state=$2,revision=$3,latest_change_id=$4,authorized_once=$5,latest_attempt_id=$6 WHERE id=$1", [row.id, state, revision, id, row.authorized_once || state === "sending", attemptId]);
    const explanations: Record<string, string> = { sending: "Перед отправкой сохранено разрешение. Повторять запрос без сверки нельзя.", uploaded: "Метрика приняла загрузку оплаты. Событие и связь с рекламой ещё проверяются.", unknown: "Результат передачи пока неизвестен. Сначала проверим журнал, повторная отправка запрещена.", rejected: "Метрика явно отклонила передачу. Нужно проверить причину перед новой попыткой.", stale: "Оплата или разрешение изменились после допуска передачи. Полученный результат сохранён отдельно.", conflict: "Получены противоречивые результаты передачи. Новая отправка запрещена." };
    await recordEvent(db, row.owner_id, row.business_id, `customer-projection:${row.id}:${revision}`, `customer_projection_${state}`, explanations[state] ?? "Состояние передачи изменилось.", { projectionId: row.id, state, reason });
    return view(await this.row(db, row.owner_id, row.business_id, row.id));
  }
  async authorize(job: Job) {
    if (job.kind !== "customer_projection") throw new DomainError("Неверная задача передачи оплаты.", 400);
    const payload = z.object({ projectionId: z.uuid(), inputId: z.uuid() }).strict().parse(job.payload);
    return transaction(this.pool, async db => {
      const identity = (await db.query<{ business_id: string }>("SELECT p.business_id FROM customer_projections p JOIN customer_projection_inputs i ON i.projection_id=p.id AND i.owner_id=p.owner_id AND i.business_id=p.business_id WHERE p.id=$1 AND p.owner_id=$2 AND i.id=$3 AND i.job_id=$4", [payload.projectionId, job.owner_id, payload.inputId, job.id])).rows[0];
      if (!identity) throw new DomainError("Задача относится к другому снимку оплаты.", 409);
      const owner = job.owner_id, business = identity.business_id;
      await this.owned(db, owner, business); await requireJobLease(db, job);
      const row = await this.row(db, owner, business, payload.projectionId);
      if (row.current_input_id !== payload.inputId || row.state === "canceled") return { kind: "canceled" as const };
      if (["uploaded", "stale", "conflict"].includes(row.state)) return { kind: "done" as const };
      const valid = await this.eligibility(db, owner, business, row.person_id);
      if (!valid.eligible || valid.value.contextHash !== row.context_hash) {
        await requireJobLease(db, job);
        if (row.authorized_once) await this.transition(db, row, "stale", "source_changed");
        else await this.cancel(db, row, valid.eligible ? "source_changed" : valid.reason);
        return { kind: "canceled" as const, jobFinished: !row.authorized_once };
      }
      const saved = (await db.query<{ input_hash: string; payload_envelope: string; comment: string }>("SELECT input_hash,payload_envelope,comment FROM customer_projection_inputs WHERE id=$1", [payload.inputId])).rows[0]!;
      const sealed = z.object({ input: z.object({ target: z.string(), occurredAt: z.string(), identifier: z.object({ type: z.enum(["ClientId", "Yclid"]), value: z.string() }).strict() }).strict(), csv: z.string(), unixSeconds: z.string() }).strict()
        .parse(JSON.parse(decryptToken(saved.payload_envelope, `customer-projection:input:${owner}:${business}:${payload.inputId}`, this.encryptionKey)));
      const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      const canonical = offlinePaymentCsv(sealed.input, now);
      if (this.hash([owner, business, payload.inputId, sealed]) !== saved.input_hash || canonical.csv !== sealed.csv || canonical.unixSeconds !== sealed.unixSeconds) throw new DomainError("Сохранённый запрос оплаты не совпадает.", 409);
      const connection = (await db.query<{ id: string; tokens_envelope: string }>("SELECT id,tokens_envelope FROM metrika_connections WHERE owner_id=$1 AND business_id=$2 AND status='connected' FOR SHARE", [owner, business])).rows[0]!;
      const tokens = z.object({ accessToken: z.string() }).parse(JSON.parse(decryptToken(connection.tokens_envelope, `${owner}:metrika:${business}:tokens:${connection.id}`, this.encryptionKey)));
      validateMetrikaToken(tokens.accessToken);
      const last = (await db.query<{ id: string; attempt_no: number; lease_token: string; permitted_at: Date }>("SELECT id,attempt_no,lease_token,permitted_at FROM customer_projection_attempts WHERE projection_id=$1 ORDER BY attempt_no DESC LIMIT 1", [row.id])).rows[0];
      const data = { owner, business, projectionId: row.id, inputId: payload.inputId, counterId: Number(row.counter_id), comment: saved.comment, token: tokens.accessToken, input: sealed.input, csv: sealed.csv };
      if (row.authorized_once && row.state !== "rejected") {
        if (!last) throw new DomainError("Не найдено сохранённое право передачи.", 409);
        await requireJobLease(db, job);
        return { kind: "reconcile" as const, attemptId: last.id, permittedAt: last.permitted_at.toISOString(), ...data };
      }
      if (last && (last.lease_token === job.lease_token || last.attempt_no >= 3)) return { kind: "done" as const };
      const attemptId = randomUUID();
      await db.query("INSERT INTO customer_projection_attempts(id,projection_id,input_id,owner_id,business_id,attempt_no,job_id,lease_token,request_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)", [attemptId, row.id, payload.inputId, owner, business, (last?.attempt_no ?? 0) + 1, job.id, job.lease_token, saved.input_hash]);
      await this.transition(db, row, "sending", "sending", attemptId);
      await requireJobLease(db, job);
      return { kind: "send" as const, attemptId, ...data };
    });
  }

  /** Read credentials and exact goal before HTTP preflight, without issuing sending permission. */
  async preflight(job: Job) {
    if (job.kind !== "customer_projection") throw new DomainError("Неверная задача передачи оплаты.", 400);
    const payload = z.object({ projectionId: z.uuid(), inputId: z.uuid() }).strict().parse(job.payload);
    return transaction(this.pool, async db => {
      const identity = (await db.query<{ business_id: string }>("SELECT business_id FROM customer_projection_inputs WHERE id=$1 AND projection_id=$2 AND owner_id=$3 AND job_id=$4", [payload.inputId, payload.projectionId, job.owner_id, job.id])).rows[0];
      if (!identity) throw new DomainError("Задача относится к другому снимку оплаты.", 409);
      const owner = job.owner_id, business = identity.business_id;
      await this.owned(db, owner, business); await requireJobLease(db, job);
      const row = await this.row(db, owner, business, payload.projectionId);
      if (row.current_input_id !== payload.inputId || ["canceled", "uploaded", "stale", "conflict"].includes(row.state)) return { kind: "done" as const, jobFinished: false };
      const valid = await this.eligibility(db, owner, business, row.person_id);
      if (!valid.eligible || valid.value.contextHash !== row.context_hash) {
        await requireJobLease(db, job);
        if (row.authorized_once) await this.transition(db, row, "stale", "source_changed");
        else await this.cancel(db, row, valid.eligible ? "source_changed" : valid.reason);
        return { kind: "done" as const, jobFinished: !row.authorized_once };
      }
      const source = valid.value.source;
      const connection = (await db.query<{ tokens_envelope: string }>("SELECT tokens_envelope FROM metrika_connections WHERE id=$1 AND owner_id=$2 AND business_id=$3 FOR SHARE", [source.connectionId, owner, business])).rows[0]!;
      const tokens = z.object({ accessToken: z.string() }).parse(JSON.parse(decryptToken(connection.tokens_envelope, `${owner}:metrika:${business}:tokens:${source.connectionId}`, this.encryptionKey)));
      validateMetrikaToken(tokens.accessToken); await requireJobLease(db, job);
      return { kind: "ready" as const, token: tokens.accessToken, counterId: Number(source.counterId), website: source.website!, timeZone: source.timeZone!, goalId: Number(source.goalId), eventName: valid.value.eventName };
    });
  }
  async observe(owner: string, business: string, attemptId: string, input: unknown) {
    z.uuid().parse(attemptId);
    const value = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("uploaded"), uploadId: z.string().regex(/^[1-9][0-9]{0,19}$/).refine(id => BigInt(id) <= 18446744073709551615n), source: z.enum(["post", "journal"]) }).strict(),
      z.object({ kind: z.literal("unknown"), source: z.enum(["post", "journal"]) }).strict(),
      z.object({ kind: z.literal("rejected"), source: z.literal("post") }).strict(),
    ]).parse(input);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      const attempt = (await db.query<{ projection_id: string; input_id: string }>("SELECT projection_id,input_id FROM customer_projection_attempts WHERE id=$1 AND owner_id=$2 AND business_id=$3", [attemptId, owner, business])).rows[0];
      if (!attempt) throw new DomainError("Результат передачи этого бизнеса не найден.", 404);
      const row = await this.row(db, owner, business, attempt.projection_id);
      await db.query("INSERT INTO customer_projection_observations(id,projection_id,input_id,attempt_id,owner_id,business_id,kind,source,upload_id,observation_hash) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT(attempt_id,observation_hash) DO NOTHING", [randomUUID(), row.id, attempt.input_id, attemptId, owner, business, value.kind, value.source, value.kind === "uploaded" ? value.uploadId : null, this.hash([owner, business, attemptId, value])]);
      const observations = (await db.query<{ attempt_id: string; kind: string; upload_id: string | null }>("SELECT attempt_id,kind,upload_id FROM customer_projection_observations WHERE projection_id=$1", [row.id])).rows;
      const ids = new Set(observations.filter(item => item.kind === "uploaded").map(item => item.upload_id));
      const contradiction = observations.some(item => item.kind === "rejected" && observations.some(other => other.attempt_id === item.attempt_id && other.kind === "uploaded"));
      let current: Eligibility; try { current = await this.eligibility(db, owner, business, row.person_id); } catch { current = { eligible: false, reason: "source_changed" }; }
      const next: ProjectionState = row.state === "conflict" || ids.size > 1 || contradiction ? "conflict"
        : row.state === "stale" || !current.eligible || current.value.contextHash !== row.context_hash ? "stale"
        : ids.size === 1 ? "uploaded" : observations.some(item => item.attempt_id === row.latest_attempt_id && item.kind === "rejected") ? "rejected" : "unknown";
      return this.transition(db, row, next, next === "stale" ? "source_changed" : next);
    });
  }
  async recheck(owner: string, business: string, id: string) {
    z.uuid().parse(id);
    return transaction(this.pool, async db => {
      await this.owned(db, owner, business);
      const row = await this.row(db, owner, business, id);
      if (row.state === "canceled") return view(row);
      if (row.authorized_once) {
        const valid = await this.eligibility(db, owner, business, row.person_id);
        if ((!valid.eligible || valid.value.contextHash !== row.context_hash) && !["stale", "conflict"].includes(row.state)) return this.transition(db, row, "stale", "source_changed");
        return view(row);
      }
      const eligibility = await this.eligibility(db, owner, business, row.person_id);
      if (!eligibility.eligible || eligibility.value.contextHash !== row.context_hash) return this.cancel(db, row, eligibility.eligible ? "source_changed" : eligibility.reason);
      return view(row);
    });
  }
}
