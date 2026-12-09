import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { CustomerAttributionEvidence } from "../analytics/customer-attribution-evidence";
import { DirectStatisticsScope } from "../statistics/direct-scope";
import { todayInTimeZone } from "../campaigns/budget-plan";
import { economicCohortPolicy, shiftCalendarDay } from "./cohort-policy";

const request = z.object({ businessId: z.uuid(), campaignId: z.string().regex(/^[1-9]\d{0,18}$/),
  startsOn: z.iso.date(), endsOn: z.iso.date(), timeZone: z.literal("Europe/Moscow"), scopeHash: z.string().regex(/^[a-f0-9]{64}$/) }).strict()
  .refine(v => v.startsOn <= v.endsOn && Date.parse(v.endsOn) - Date.parse(v.startsOn) < 90 * 86400000);
type Person = { person_id: string; lead_id: string; revision: number; paid_at: Date;
  history_revision: number | null; classification: string | null; anchor_lead_id: string | null; anchor_paid_at: Date | null };
/** Counts first payments only after current ownership, source and attribution checks. No network or advertising effects. */
export class CohortCustomers {
  private readonly attribution: CustomerAttributionEvidence;
  private readonly scope: DirectStatisticsScope;
  constructor(pool: Pool, key: string) { this.attribution = new CustomerAttributionEvidence(pool, key); this.scope = new DirectStatisticsScope(pool); }
  async readWithin(db: PoolClient, owner: string, input: unknown, now: Date) {
    const value = request.parse(input), source = await this.scope.readInTransaction(db, owner, value.businessId);
    const closed = shiftCalendarDay(value.endsOn, economicCohortPolicy.paymentWindowDays);
    const records: unknown[] = [];
    const references: { personId: string; leadId: string; leadRevision: number; historyRevision: number | null; scanId: string | null }[] = [];
    const finish = (state: "ready" | "waiting" | "stale", reason: string | null, count: number | null) => ({
      state, reason, newPaid: count, policy: economicCohortPolicy.id,
      sourceHash: createHash("sha256").update(JSON.stringify([owner, value, state, reason, records])).digest("hex"),
      evidenceCount: records.length, references,
    });
    if (source.state !== "ready" || source.sourceHash !== value.scopeHash || !source.campaignIds.some(id => String(id) === value.campaignId)) return finish("stale", "campaign_source_changed", null);
    if (closed >= todayInTimeZone(value.timeZone, now)) return finish("waiting", "payment_window_open", null);
    // Select the real first payment before filtering its date. A later repeat payment cannot become a new client.
    const people = (await db.query<Person>(`WITH first_paid AS (
      SELECT DISTINCT ON (l.customer_id) l.customer_id person_id,l.id lead_id,l.revision,l.paid_at
      FROM customer_ledger_leads l WHERE l.owner_id=$1 AND l.business_id=$2 AND NOT l.test_mode AND l.status='paid'
      ORDER BY l.customer_id,l.paid_at,l.id
    ) SELECT f.*,h.revision history_revision,h.classification,h.anchor_lead_id,h.anchor_paid_at
      FROM first_paid f LEFT JOIN customer_history_states h ON h.person_id=f.person_id AND h.owner_id=$1 AND h.business_id=$2 AND NOT h.test_mode
      WHERE (f.paid_at AT TIME ZONE $3)::date BETWEEN $4::date AND $5::date ORDER BY f.person_id LIMIT $6`,
      [owner, value.businessId, value.timeZone, value.startsOn, closed, economicCohortPolicy.maximumPeople + 1])).rows;
    if (people.length > economicCohortPolicy.maximumPeople) return finish("waiting", "customer_limit", null);
    let count = 0, missing = false;
    for (const person of people) {
      const currentHistory = person.anchor_lead_id === person.lead_id && person.anchor_paid_at?.toISOString() === person.paid_at.toISOString();
      records.push(person);
      const reference = { personId: person.person_id, leadId: person.lead_id, leadRevision: person.revision, historyRevision: person.history_revision, scanId: null as string | null };
      references.push(reference);
      if (currentHistory && person.classification === "existing") continue;
      if (!currentHistory || person.classification !== "new") { missing = true; continue; }
      const result = await this.attribution.readForAnalysisWithin(db, owner, value.businessId, person.person_id);
      records.push(result); reference.scanId = result.id;
      if (!result.current || result.state !== "confirmed" || result.historicalResult?.kind !== "candidate") { missing = true; continue; }
      const candidate = result.historicalResult;
      const visitDay = todayInTimeZone(value.timeZone, new Date(candidate.visitedAt));
      const paidDay = todayInTimeZone(value.timeZone, person.paid_at);
      if (candidate.campaignId === value.campaignId && visitDay >= value.startsOn && visitDay <= value.endsOn
        && paidDay >= visitDay && paidDay <= shiftCalendarDay(visitDay, economicCohortPolicy.paymentWindowDays)) count++;
    }
    return missing ? finish("waiting", "customer_evidence_incomplete", null) : finish("ready", null, count);
  }
}
