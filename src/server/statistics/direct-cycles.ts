import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { parseCampaignStatistics, type CampaignStatistics } from "../../lib/campaign-statistics";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { DirectStatisticsScope } from "./direct-scope";
import { prepareDirectCostReportRequest, type SavedDirectCostReportRequest } from "../integrations/direct-cost-report";

const periodSchema = z.object({ businessId: z.uuid(), startsOn: z.iso.date(), endsOn: z.iso.date() }).strict()
  .refine(value => {
    const days = (Date.parse(value.endsOn) - Date.parse(value.startsOn)) / 86400000;
    return days >= 0 && days < 90;
  });
type Period = z.infer<typeof periodSchema>;
type Snapshot = NonNullable<CampaignStatistics["snapshot"]>;
type Scope = Awaited<ReturnType<DirectStatisticsScope["read"]>>;
type Specification = { startsOn: string; endsOn: string; currency: "RUB"; campaignIds: number[]; connection: NonNullable<Scope["connection"]>; report?: SavedDirectCostReportRequest };
type Cycle = {
  id: string; owner_id: string; business_id: string; starts_on: string; ends_on: string;
  source_hash: string; specification: Specification; state: "pending" | "ready" | "failed";
  created_at: Date; deadline_at: Date; next_check_at: Date | null;
  lease_id: string | null; lease_until: Date | null; snapshot: Snapshot | null;
  reason: "provider_error" | "report_expired" | null;
};
const columns = "*,to_char(starts_on,'YYYY-MM-DD') AS starts_on,to_char(ends_on,'YYYY-MM-DD') AS ends_on";
const changed = () => new DomainError("Кабинет или список кампаний изменился. Обновите статистику заново.", 409);

/** Persists read-only report work. It never authorizes spending or releases a reservation. */
export class DirectStatisticsCycles {
  private readonly scope: DirectStatisticsScope;
  constructor(private readonly pool: Pool, private readonly now: () => Date = () => new Date()) {
    this.scope = new DirectStatisticsScope(pool);
  }

  private async run<T>(owner: string, work: (client: PoolClient) => Promise<T>) {
    return transaction(this.pool, async client => {
      if (!(await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) {
        throw new DomainError("Владелец не найден.", 404);
      }
      return work(client);
    });
  }

  private async current(client: PoolClient, owner: string, id: unknown) {
    if (!z.uuid().safeParse(id).success) throw new DomainError("Нужен номер обновления.");
    const row = (await client.query<Cycle>(`SELECT ${columns} FROM direct_statistics_cycles WHERE id=$1 AND owner_id=$2 FOR UPDATE`, [id, owner])).rows[0];
    if (!row) throw new DomainError("Обновление не найдено.", 404);
    return row;
  }

  private async checkSource(client: PoolClient, row: Cycle) {
    const scope = await this.scope.readInTransaction(client, row.owner_id, row.business_id);
    if (scope.state !== "ready" || scope.sourceHash !== row.source_hash) throw changed();
  }

  async prepare(owner: string, input: unknown) {
    const parsed = periodSchema.safeParse(input);
    if (!parsed.success) throw new DomainError("Выберите бизнес и период до 90 дней.");
    const period = parsed.data;
    const now = this.now();
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Moscow", year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
    if (period.endsOn > today) throw new DomainError("Будущие расходы ещё неизвестны.");
    return this.run(owner, async client => {
      const scope = await this.scope.readInTransaction(client, owner, period.businessId);
      if (scope.state !== "ready" || !scope.connection) throw new DomainError("Пока нельзя получить полный отчёт по кампаниям этого бизнеса.", 409);
      const pending = (await client.query<Cycle>(`SELECT ${columns} FROM direct_statistics_cycles WHERE owner_id=$1 AND business_id=$2 AND starts_on=$3 AND ends_on=$4 AND state='pending' FOR UPDATE`, [owner, period.businessId, period.startsOn, period.endsOn])).rows[0];
      if (pending && pending.source_hash === scope.sourceHash && pending.deadline_at > now) return pending.id;
      if (pending) await client.query("UPDATE direct_statistics_cycles SET state='failed',reason='report_expired',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [pending.id]);
      const id = randomUUID();
      const specification: Specification = {
        startsOn: period.startsOn, endsOn: period.endsOn, currency: "RUB", campaignIds: scope.campaignIds, connection: scope.connection,
        report: prepareDirectCostReportRequest({ startsOn: period.startsOn, endsOn: period.endsOn, currency: "RUB", campaignIds: scope.campaignIds }, id, now),
      };
      await client.query("INSERT INTO direct_statistics_cycles(id,owner_id,business_id,starts_on,ends_on,source_hash,specification,state,created_at,deadline_at,next_check_at) SELECT $1,$2,$3,$4,$5,$6,$7,'pending',GREATEST($8::timestamptz,COALESCE((SELECT max(created_at)+interval '1 microsecond' FROM direct_statistics_cycles WHERE owner_id=$2 AND business_id=$3 AND starts_on=$4 AND ends_on=$5),$8::timestamptz)),$9,$8",
        [id, owner, period.businessId, period.startsOn, period.endsOn, scope.sourceHash, JSON.stringify(specification), now, new Date(now.getTime() + 900000)]);
      return id;
    });
  }

  async claim(owner: string, id: unknown) {
    return this.run(owner, async client => {
      const row = await this.current(client, owner, id);
      const now = this.now();
      if (row.state !== "pending") return null;
      if (row.deadline_at <= now) {
        await client.query("UPDATE direct_statistics_cycles SET state='failed',reason='report_expired',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [row.id]);
        return null;
      }
      if (row.next_check_at! > now || (row.lease_until && row.lease_until > now)) return null;
      try { await this.checkSource(client, row); }
      catch (error) {
        if (!(error instanceof DomainError && [404, 409].includes(error.status))) throw error;
        await client.query("UPDATE direct_statistics_cycles SET state='failed',reason='report_expired',next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [row.id]);
        return null;
      }
      const leaseId = randomUUID();
      const leaseUntil = new Date(Math.min(now.getTime() + 60000, row.deadline_at.getTime()));
      await client.query("UPDATE direct_statistics_cycles SET lease_id=$2,lease_until=$3 WHERE id=$1", [row.id, leaseId, leaseUntil]);
      return { cycleId: row.id, leaseId, leaseUntil: leaseUntil.toISOString(), specification: row.specification };
    });
  }

  async settle(owner: string, id: unknown, leaseId: unknown, result: { state: "pending"; retryAfterSeconds: number; providerError?: boolean } | { state: "ready"; snapshot: Snapshot } | { state: "failed"; reason: "provider_error" | "report_expired" }) {
    return this.run(owner, async client => {
      const row = await this.current(client, owner, id);
      const now = this.now();
      if (row.state !== "pending" || row.lease_id !== leaseId || !row.lease_until || row.lease_until <= now || row.deadline_at <= now) {
        throw new DomainError("Срок обработки отчёта истёк. Повторите обновление.", 409);
      }
      await this.checkSource(client, row);
      if (result.state === "pending") {
        if (!Number.isInteger(result.retryAfterSeconds) || result.retryAfterSeconds < 1 || result.retryAfterSeconds > 3600) throw new DomainError("Некорректная задержка отчёта.");
        await client.query("UPDATE direct_statistics_cycles SET next_check_at=$2,lease_id=NULL,lease_until=NULL,reason=$3 WHERE id=$1", [row.id, new Date(now.getTime() + result.retryAfterSeconds * 1000), result.providerError ? "provider_error" : null]);
      } else if (result.state === "failed") {
        if (!["provider_error", "report_expired"].includes(result.reason)) throw new DomainError("Некорректная причина отказа отчёта.");
        await client.query("UPDATE direct_statistics_cycles SET state='failed',reason=$2,next_check_at=NULL,lease_id=NULL,lease_until=NULL WHERE id=$1", [row.id, result.reason]);
      } else {
        const snapshot = parseCampaignStatistics({ statistics: {
          version: 1, businessId: row.business_id, period: { startsOn: row.starts_on, endsOn: row.ends_on, timeZone: "Europe/Moscow" }, currency: "RUB",
          state: "ready", cycleId: row.id, nextCheckAt: null, reasons: [], snapshot: result.snapshot, canReleaseBudget: false,
        } }, { businessId: row.business_id, startsOn: row.starts_on, endsOn: row.ends_on }).snapshot;
        await client.query("UPDATE direct_statistics_cycles SET state='ready',snapshot=$2,next_check_at=NULL,lease_id=NULL,lease_until=NULL,reason=NULL WHERE id=$1", [row.id, JSON.stringify(snapshot)]);
      }
    });
  }

  async read(owner: string, input: unknown) {
    const parsed = periodSchema.safeParse(input);
    if (!parsed.success) throw new DomainError("Выберите бизнес и период до 90 дней.");
    return this.run(owner, client => this.readInTransaction(client, owner, parsed.data));
  }

  /** Internal composition: caller holds the owner's lock and uses this same transaction. */
  async readInTransaction(client: PoolClient, owner: string, input: unknown) {
    const parsed = periodSchema.safeParse(input);
    if (!parsed.success) throw new DomainError("Выберите бизнес и период до 90 дней.");
    const period: Period = parsed.data;
    const scope = await this.scope.readInTransaction(client, owner, period.businessId);
    if (scope.state !== "ready") return { scope, latest: null, previousSnapshot: null };
    const parameters = [owner, period.businessId, period.startsOn, period.endsOn, scope.sourceHash];
    const latest = (await client.query<Cycle>(`SELECT ${columns} FROM direct_statistics_cycles WHERE owner_id=$1 AND business_id=$2 AND starts_on=$3 AND ends_on=$4 AND source_hash=$5 ORDER BY created_at DESC,id DESC LIMIT 1`, parameters)).rows[0] ?? null;
    const previous = (await client.query<Cycle>(`SELECT ${columns} FROM direct_statistics_cycles WHERE owner_id=$1 AND business_id=$2 AND starts_on=$3 AND ends_on=$4 AND source_hash=$5 AND state='ready' ORDER BY created_at DESC,id DESC LIMIT 1`, parameters)).rows[0];
    return { scope, latest, previousSnapshot: previous?.snapshot ?? null };
  }
}

export { periodSchema as directStatisticsPeriodSchema };
