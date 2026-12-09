import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { MetrikaConfiguration } from "../connections/metrika";
import { transaction } from "../db";

const people = `FROM customer_ledger_people p
  JOIN businesses b ON b.id=p.business_id AND b.owner_id=p.owner_id
  JOIN metrika_connections c ON c.business_id=b.id AND c.owner_id=b.owner_id
  JOIN LATERAL(SELECT l.id,l.paid_at,l.source FROM customer_ledger_leads l
    WHERE l.customer_id=p.id AND l.owner_id=p.owner_id AND l.business_id=p.business_id AND NOT l.test_mode AND l.status='paid'
    ORDER BY l.paid_at,l.id LIMIT 1) fp ON true
  JOIN customer_history_states h ON h.person_id=p.id AND h.owner_id=p.owner_id AND h.business_id=p.business_id AND NOT h.test_mode`;
const qualified = `NOT p.test_mode AND h.classification='new' AND h.anchor_lead_id=fp.id AND h.anchor_paid_at=fp.paid_at
  AND c.status='connected' AND (c.token_expires_at IS NULL OR c.token_expires_at>clock_timestamp())
  AND fp.source->>'website'=b.website AND fp.source->>'siteVersion'=b.analytics_site_version::text
  AND fp.source->>'connectionId'=c.id::text AND fp.source->>'counterId'=c.counter_id::text`;
const needsPreparation = `NOT EXISTS(SELECT 1 FROM customer_projections cp WHERE cp.owner_id=p.owner_id AND cp.business_id=p.business_id
    AND cp.person_id=p.id AND cp.counter_id=c.counter_id AND (cp.authorized_once OR cp.state='prepared'))
  AND NOT EXISTS(SELECT 1 FROM analytics_operations a WHERE a.owner_id=p.owner_id AND a.business_id=p.business_id AND a.source_id=c.id
    AND a.kind='paid_goal' AND a.state IN ('rejected','conflict','stale'))`;

/** Bounded persistent discovery; HTTP and sending permission belong to the workers. */
export class CustomerProjectionSchedule {
  constructor(private pool: Pool, private config: MetrikaConfiguration | null) {}
  async schedule() {
    if (!this.config) return { created: 0, recoveredPreparations: 0, recoveredTransfers: 0 };
    return transaction(this.pool, async db => {
      const candidates = (await db.query<{ id: string; owner_id: string; business_id: string }>(`SELECT p.id,p.owner_id,p.business_id ${people}
        WHERE ${qualified} AND ${needsPreparation} AND NOT EXISTS(SELECT 1 FROM jobs j WHERE j.owner_id=p.owner_id AND j.dedupe_key='customer-projection-setup:'||p.id::text)
        ORDER BY p.id LIMIT 100`)).rows;
      let created = 0;
      for (const person of candidates) {
        const row = await db.query(`INSERT INTO jobs(id,owner_id,kind,dedupe_key,payload) VALUES($1,$2,'customer_projection_setup',$3,$4)
          ON CONFLICT(owner_id,dedupe_key) DO NOTHING RETURNING id`, [randomUUID(), person.owner_id, `customer-projection-setup:${person.id}`, JSON.stringify({ businessId: person.business_id, personId: person.id })]);
        created += row.rowCount ?? 0;
      }
      const preparations = await db.query(`WITH ready AS(SELECT j.id ${people}
        JOIN jobs j ON j.owner_id=p.owner_id AND j.kind='customer_projection_setup'
          AND j.payload->>'personId'=p.id::text AND j.payload->>'businessId'=p.business_id::text
        WHERE ${qualified} AND ${needsPreparation} AND j.state IN ('failed','succeeded')
          AND j.finished_at<=clock_timestamp()-interval '15 minutes' AND j.run_after<=clock_timestamp()
        ORDER BY j.finished_at,j.id LIMIT 100 FOR UPDATE OF j SKIP LOCKED)
        UPDATE jobs j SET state='pending',attempts=0,run_after=GREATEST(j.run_after,clock_timestamp()),finished_at=NULL,last_error=NULL,lease_token=NULL,lease_until=NULL
        FROM ready WHERE j.id=ready.id RETURNING j.id`);
      const transfers = await db.query(`WITH ready AS(SELECT j.id FROM customer_projections p
        JOIN customer_projection_inputs i ON i.id=p.current_input_id AND i.projection_id=p.id AND i.owner_id=p.owner_id AND i.business_id=p.business_id
        JOIN jobs j ON j.id=i.job_id AND j.owner_id=i.owner_id AND j.kind='customer_projection'
        WHERE p.state IN ('prepared','sending','unknown') AND j.state='failed'
          AND j.finished_at<=clock_timestamp()-interval '15 minutes' AND j.run_after<=clock_timestamp()
        ORDER BY j.finished_at,j.id LIMIT 100 FOR UPDATE OF j SKIP LOCKED)
        UPDATE jobs j SET state='pending',attempts=0,run_after=GREATEST(j.run_after,clock_timestamp()),finished_at=NULL,last_error=NULL,lease_token=NULL,lease_until=NULL
        FROM ready WHERE j.id=ready.id RETURNING j.id`);
      return { created, recoveredPreparations: preparations.rowCount ?? 0, recoveredTransfers: transfers.rowCount ?? 0 };
    });
  }
}
