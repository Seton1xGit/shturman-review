import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { DomainError } from "../errors";
import type { DirectConfiguration } from "../connections/direct";
import { OptimizationEvidenceBuilder } from "./evidence";
import { proposeOptimization } from "./decisions";
import { resolveDirectProposal } from "./store";

/** Called under the same owner lock immediately before permission and actual transmission. */
export function optimizationControlGuard(pool: Pool, config: DirectConfiguration | null, fetcher: typeof fetch = fetch) {
  const builder = new OptimizationEvidenceBuilder(pool, config, fetcher);
  return async (db: PoolClient, owner: string, controlId: string, phase: "dispatch" | "transmit"): Promise<void> => {
    const row = (await db.query<{ id: string; execution_id: string; campaign_id: string; snapshot_id: string; state: string;
      kind: string; business_id: string; request_hash: string; proposed_net_limit_micros: string | null; source_hash: string; total_report_id: string; cohort_report_id: string }>(`SELECT d.id,d.execution_id,d.campaign_id,d.snapshot_id,d.state,d.kind,d.proposed_net_limit_micros,c.business_id,c.request_hash,
        s.source_hash,s.total_report_id,s.cohort_report_id FROM campaign_control_operations c
        JOIN optimization_decisions d ON d.id=c.optimization_decision_id AND d.owner_id=c.owner_id
        JOIN optimization_snapshots s ON s.id=d.snapshot_id AND s.owner_id=d.owner_id
        WHERE c.id=$1 AND c.owner_id=$2`, [controlId, owner])).rows[0];
    const changed = () => new DomainError("Данные автоматического решения изменились. Старое действие не отправлено.", 409);
    if (!row || row.state !== "pending" || !row.total_report_id || !row.cohort_report_id) throw changed();
    const frame = await builder.buildWithin(db, owner, { executionId: row.execution_id, campaignId: Number(row.campaign_id), snapshotId: row.snapshot_id,
      ignoreDecisionId: row.id, ignoreControlId: controlId }, { totalId: row.total_report_id, cohortId: row.cohort_report_id });
    if (frame.state !== "ready" || frame.sourceHash !== row.source_hash) throw changed();
    const current = resolveDirectProposal(proposeOptimization(frame.body.identity, frame.body, new Date(frame.at)), frame);
    if (current.proposal.kind !== row.kind || current.netLimitMicros !== row.proposed_net_limit_micros) throw changed();
    await db.query(`WITH stamp AS (SELECT clock_timestamp() AS checked_at)
      INSERT INTO optimization_control_checks(id,owner_id,business_id,control_id,decision_id,phase,source_hash,request_hash,created_at,expires_at)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,checked_at,checked_at+interval '20 seconds' FROM stamp`,
      [randomUUID(), owner, row.business_id, controlId, row.id, phase, row.source_hash, row.request_hash]);
  };
}
