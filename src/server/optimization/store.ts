import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { recordEvent } from "../businesses/store";
import type { DirectConfiguration } from "../connections/direct";
import { CampaignControlOperations } from "../campaigns/control-operations";
import { grossLiabilityKopecks } from "../campaigns/control-financial-admission";
import { formatRubles } from "../../lib/format-money";
import { OptimizationReports } from "./reports";
import { OptimizationEvidenceBuilder } from "./evidence";
import { proposeOptimization, type OptimizationProposal, type OptimizationEvidence } from "./decisions";

const target = z.object({ executionId: z.uuid(), campaignId: z.number().int().positive().safe() }).strict();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value, (_key, v: unknown) => typeof v === "bigint" ? v.toString() : v)).digest("hex");
const json = (value: unknown) => JSON.stringify(value, (_key, v: unknown) => typeof v === "bigint" ? v.toString() : v);
type Frame = Awaited<ReturnType<OptimizationEvidenceBuilder["buildWithin"]>>;
type Ready = Extract<Frame, { state: "ready" }>;
export type OptimizationDecisionRow = { id: string; owner_id: string; business_id: string; plan_id: string; execution_id: string; campaign_id: string;
  snapshot_id: string; decision_key: string; kind: OptimizationProposal["kind"]; reason: string; explanation: string; proposal: Record<string, unknown>;
  proposed_net_limit_micros: string | null; command_operation_id: string; state: "observed" | "pending" | "applied" | "failed" | "stale" | "attention";
  created_at: Date; checked_at: Date; updated_at: Date; message: string | null };
const view = (row: OptimizationDecisionRow) => ({ id: row.id, businessId: row.business_id, campaignId: row.campaign_id,
  kind: row.kind, state: row.state, reason: row.reason, explanation: row.explanation, message: row.message,
  checkedAt: row.checked_at.toISOString(), updatedAt: row.updated_at.toISOString() });

export function resolveDirectProposal(proposal: OptimizationProposal, frame: Ready) {
  if (proposal.kind !== "increase") return { proposal, netLimitMicros: null };
  const net = proposal.proposedGrossLimitKopecks! * 10000n / BigInt(frame.multiplierBasisPoints) * 10000n;
  const gross = grossLiabilityKopecks(net, frame.multiplierBasisPoints), extra = gross - frame.body.campaign.grossLimitKopecks;
  const representable = net > BigInt(frame.position.netLimitMicros) && net <= BigInt(Number.MAX_SAFE_INTEGER) && extra > 0n;
  const adjusted: OptimizationProposal = representable ? { ...proposal, key: hash([proposal.key, "direct-net-v1", net]),
    extraGrossKopecks: extra, proposedGrossLimitKopecks: gross } : { ...proposal, key: hash([proposal.key, "direct-net-v1", "too-small"]),
    kind: "wait", reason: "below_minimum_step", extraGrossKopecks: 0n, proposedGrossLimitKopecks: null };
  return { proposal: adjusted, netLimitMicros: representable ? net.toString() : null };
}
function explanation(proposal: OptimizationProposal, body: OptimizationEvidence) {
  const count = body.customers.newPaid ?? 0, cost = body.money.cohortGrossSpend;
  const paidCost = cost !== null && count > 0 ? formatRubles(((cost + BigInt(Math.floor(count / 2))) / BigInt(count)).toString()) : null;
  const targetCost = body.settings.maximumAcquisitionKopecks === null ? null : formatRubles(body.settings.maximumAcquisitionKopecks.toString());
  if (proposal.kind === "increase") return `Новый клиент по подтверждённым первым оплатам за семь дней стоил около ${paidCost}, ориентир — ${targetCost}. Выбрано увеличение лимита на ${formatRubles(proposal.extraGrossKopecks.toString())} из прежнего общего бюджета.`;
  if (proposal.kind === "pause_inefficient") return `Новый клиент по подтверждённым первым оплатам за семь дней стоил около ${paidCost}, ориентир — ${targetCost}. Цена выше выбранного предела более чем на 20%; выбрана остановка.`;
  if (proposal.kind === "pause_budget") return "Достигнут общий предел расходов или закончился согласованный период. Выбрана защитная остановка.";
  if (proposal.kind === "pause_trial") return "Согласованный пробный предел исчерпан. Данных для вывода об эффективности пока недостаточно.";
  const messages: Partial<Record<OptimizationProposal["reason"], string>> = {
    borderline: "Результат близок к вашему ориентиру. Нужна проверка одной новой идеи; победитель ещё не выбран.",
    acquisition_target_missing: "Укажите желаемую стоимость нового клиента. Без неё не объявляем цену выгодной или неэффективной.",
    too_few_customers: "Пока меньше десяти подтверждённых новых клиентов. По этому правилу экономический вывод ещё не делаем.",
    period_cooldown: "В этом рекламном периоде уже подготовлено или выполнено автоматическое экономическое изменение. Второе не отправляем.",
    operation_pending: "Результат прежнего изменения ещё проверяется. Новое не отправляем.",
    experiment_running: "Для этого бюджета уже запланировано сравнение вариантов. Противоречащие изменения не отправляем.",
    campaign_not_running: "Кампания сейчас не работает. Автоматически возвращать её в работу по этому решению не будем.",
    no_free_budget: "Весь общий бюджет уже покрывает возможные расходы кампаний. Свободной части для увеличения нет.",
    below_minimum_step: "Свободная сумма меньше допустимого шага увеличения. Общий бюджет не повышаем.",
    ledger_inconsistent: "Денежные записи требуют сверки. Увеличение бюджета запрещено.",
  };
  return messages[proposal.reason] ?? "Для нового изменения пока недостаточно проверенных данных. Продолжаем наблюдение.";
}

/** Durable causes and stable command identifiers. This store itself never sends a provider mutation. */
export class OptimizationDecisions {
  private readonly controls: CampaignControlOperations;
  private readonly reports: OptimizationReports;
  private readonly builder: OptimizationEvidenceBuilder;
  constructor(private readonly pool: Pool, config: DirectConfiguration | null, fetcher: typeof fetch = fetch) {
    this.controls = new CampaignControlOperations(pool); this.reports = new OptimizationReports(pool, config, fetcher);
    this.builder = new OptimizationEvidenceBuilder(pool, config, fetcher);
  }
  private async persist(db: PoolClient, owner: string, value: z.infer<typeof target>, frame: Frame,
    reportIds?: { totalId: string; cohortId: string }) {
    const snapshotId = frame.state === "ready" ? frame.body.snapshot.id : randomUUID();
    const resolved = frame.state === "ready" ? resolveDirectProposal(proposeOptimization(frame.body.identity, frame.body, new Date(frame.at)), frame) : null;
    const proposal = resolved?.proposal, kind = proposal?.kind ?? (frame.state === "attention" ? "attention" : "wait");
    const reason = proposal?.reason ?? (frame.state === "ready" ? "unavailable" : frame.reason);
    const message = proposal && frame.state === "ready" ? explanation(proposal, frame.body) : frame.state !== "ready" ? frame.message : "Недостаточно данных.";
    const key = hash([frame.sourceHash, kind, reason, resolved?.netLimitMicros ?? null]);
    const previous = (await db.query<OptimizationDecisionRow>("SELECT * FROM optimization_decisions WHERE owner_id=$1 AND execution_id=$2 AND campaign_id=$3 AND decision_key=$4 FOR UPDATE",
      [owner, value.executionId, value.campaignId, key])).rows[0];
    if (previous) return (await db.query<OptimizationDecisionRow>("UPDATE optimization_decisions SET checked_at=clock_timestamp() WHERE id=$1 RETURNING *", [previous.id])).rows[0]!;
    const last = (await db.query<OptimizationDecisionRow>("SELECT * FROM optimization_decisions WHERE owner_id=$1 AND execution_id=$2 AND campaign_id=$3 ORDER BY created_at DESC,id DESC LIMIT 1", [owner, value.executionId, value.campaignId])).rows[0];
    await db.query(`INSERT INTO optimization_snapshots(id,owner_id,business_id,plan_id,execution_id,campaign_id,source_hash,state,body,provenance,total_report_id,cohort_report_id)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`, [snapshotId, owner, frame.businessId, frame.planId, value.executionId, value.campaignId,
      frame.sourceHash, frame.state, json(frame.state === "ready" ? frame.body : frame), json(frame.state === "ready" ? frame.provenance : {}), reportIds?.totalId ?? null, reportIds?.cohortId ?? null]);
    const pending = ["increase", "pause_budget", "pause_trial", "pause_inefficient"].includes(kind), id = randomUUID();
    const record = (await db.query<OptimizationDecisionRow>(`INSERT INTO optimization_decisions(id,owner_id,business_id,plan_id,execution_id,campaign_id,snapshot_id,decision_key,kind,reason,explanation,proposal,proposed_net_limit_micros,state)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14) RETURNING *`, [id, owner, frame.businessId, frame.planId, value.executionId, value.campaignId, snapshotId,
      key, kind, reason, message, json(proposal ?? { kind, reason, canSpend: false, dispatchAllowed: false }), resolved?.netLimitMicros ?? null, pending ? "pending" : "observed"])).rows[0]!;
    if (pending || last?.kind !== kind || last?.reason !== reason) await recordEvent(db, owner, frame.businessId, `optimization:decision:${id}`, "optimization_decision",
      message, { decisionId: id, snapshotId, campaignId: String(value.campaignId), kind, reason });
    return record;
  }
  async review(owner: string, value: unknown) {
    const selection = target.parse(value), total = await this.reports.prepare(owner, { ...selection, purpose: "total" });
    const cohort = await this.reports.prepare(owner, { ...selection, purpose: "cohort" });
    return transaction(this.pool, async db => {
      const current = await this.controls.inspectWithin(db, owner, selection);
      if (!("id" in total) || !("id" in cohort)) {
        const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
        return this.persist(db, owner, selection, { state: "waiting", reason: "cohort_window_not_ready",
          message: "Ждём завершения окна первых оплат. Короткого периода может не хватить для оценки эффективности.",
          sourceHash: hash([current.hash, "cohort_window_not_ready"]), businessId: current.source.current.businessId, planId: current.source.current.planId, at: now.toISOString() });
      }
      const reportIds = { totalId: total.id, cohortId: cohort.id };
      const frame = await this.builder.buildWithin(db, owner, { ...selection, snapshotId: randomUUID() }, reportIds);
      return this.persist(db, owner, selection, frame, reportIds);
    });
  }
  async recordBlocked(owner: string, value: unknown, reason: "source_changed" | "provider_unavailable") {
    const selection = target.parse(value);
    return transaction(this.pool, async db => {
      if (!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
      const own = (await db.query<{ business_id: string; plan_id: string; source_hash: string }>(`SELECT f.business_id,f.plan_id,e.source_hash FROM campaign_executions e
        JOIN campaign_financial_plans f ON f.id=e.financial_plan_id JOIN campaign_execution_steps s ON s.execution_id=e.id AND s.kind='create_campaign'
        WHERE e.id=$1 AND e.owner_id=$2 AND s.provider_id=$3 AND s.state='verified' AND NOT s.observations_pending`, [selection.executionId, owner, selection.campaignId])).rows[0];
      if (!own) throw new DomainError("Собственная кампания не найдена.", 404);
      const now = (await db.query<{ now: Date }>("SELECT clock_timestamp() now")).rows[0]!.now;
      return this.persist(db, owner, selection, { state: "waiting", reason,
        message: reason === "source_changed" ? "Доступ или настройки изменились. Нужна новая проверка; увеличение не отправлено."
          : "Не удалось прочитать данные площадки. Повторим чтение; увеличение не отправлено.",
        sourceHash: hash([owner, selection, own.source_hash, reason]), businessId: own.business_id, planId: own.plan_id, at: now.toISOString() });
    });
  }
  async work(owner: string, id: string) {
    z.uuid().parse(id);
    const row = (await this.pool.query<OptimizationDecisionRow>("SELECT * FROM optimization_decisions WHERE id=$1 AND owner_id=$2", [id, owner])).rows[0];
    if (!row) throw new DomainError("Решение не найдено.", 404);
    return row;
  }
  async failUnbound(owner: string, id: string) {
    return transaction(this.pool, async db => {
      if (!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
      const row = (await db.query<OptimizationDecisionRow>("SELECT * FROM optimization_decisions WHERE id=$1 AND owner_id=$2 FOR UPDATE", [id, owner])).rows[0];
      if (!row) throw new DomainError("Решение не найдено.", 404);
      if (row.state !== "pending" || (await db.query("SELECT id FROM campaign_control_operations WHERE optimization_decision_id=$1", [id])).rowCount) return view(row);
      const saved = (await db.query<OptimizationDecisionRow>("UPDATE optimization_decisions SET state='failed',message='Подготовка изменилась или недоступна. Команда не создана и не отправлена.',updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [id])).rows[0]!;
      await recordEvent(db, owner, row.business_id, `optimization:unbound:${id}`, "optimization_result", saved.message!, { decisionId: id, campaignId: row.campaign_id, state: "failed" });
      return view(saved);
    });
  }

  async synchronize(owner: string, id: string) {
    return transaction(this.pool, async db => {
      if (!(await db.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
      const row = (await db.query<OptimizationDecisionRow>("SELECT * FROM optimization_decisions WHERE id=$1 AND owner_id=$2 FOR UPDATE", [id, owner])).rows[0];
      if (!row) throw new DomainError("Решение не найдено.", 404);
      if (!["pending", "attention"].includes(row.state)) return view(row);
      const effect = (await db.query<{ state: string; transmitted_at: Date | null }>("SELECT state,transmitted_at FROM campaign_control_operations WHERE optimization_decision_id=$1 AND owner_id=$2", [id, owner])).rows[0];
      if (!effect) return view(row);
      const next = effect.state === "verified" ? "applied" : ["rejected", "cancelled", "stale"].includes(effect.state)
        ? effect.transmitted_at ? "attention" : "failed" : effect.state === "unknown" ? "attention" : row.state;
      if (next === row.state) return view(row);
      const message = next === "applied" ? "Изменение подтверждено Яндексом." : next === "failed" ? "Изменение не отправлено. Следующее решение потребует новой проверки."
        : "Результат отправки ещё не подтверждён. Повторная команда запрещена; продолжаем чтение состояния.";
      const saved = (await db.query<OptimizationDecisionRow>("UPDATE optimization_decisions SET state=$2,message=$3,updated_at=clock_timestamp() WHERE id=$1 RETURNING *", [id, next, message])).rows[0]!;
      await recordEvent(db, owner, row.business_id, `optimization:result:${id}:${next}`, "optimization_result", message, { decisionId: id, campaignId: row.campaign_id, state: next });
      return view(saved);
    });
  }
  async latest(owner: string, businessId: string) {
    z.uuid().parse(businessId);
    if (!(await this.pool.query("SELECT id FROM businesses WHERE id=$1 AND owner_id=$2", [businessId, owner])).rowCount) throw new DomainError("Бизнес не найден.", 404);
    return (await this.pool.query<OptimizationDecisionRow>(`SELECT * FROM (SELECT DISTINCT ON (execution_id,campaign_id) * FROM optimization_decisions
      WHERE owner_id=$1 AND business_id=$2 ORDER BY execution_id,campaign_id,checked_at DESC,id DESC) d ORDER BY checked_at DESC,id LIMIT 20`, [owner, businessId])).rows.map(view);
  }
}
