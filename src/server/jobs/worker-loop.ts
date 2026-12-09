import { CampaignSafetyStops } from "../campaigns/safety-stops";
import { CampaignSafetyWorker } from "../campaigns/safety-stop-worker";
import { safetyStopPayload } from "../campaigns/safety-stop-execution";
import { CampaignControlWorker } from "../campaigns/control-worker";
import { OptimizationWorker } from "../optimization/worker";
import type { ControlFinancialGate } from "../campaigns/control-operations";
import { CustomerAttributionEvidenceWorker } from "../analytics/customer-attribution-evidence-worker";
import { CustomerAttributionWorker } from "../analytics/customer-attribution-worker";
import { setTimeout as sleep } from "node:timers/promises";
import type { Pool } from "pg";
import type { DirectConfiguration } from "../connections/direct";
import type { MetrikaConfiguration } from "../connections/metrika";
import { CustomerProjectionSchedule } from "../analytics/customer-projection-schedule";
import { CustomerProjectionWorker } from "../analytics/customer-projection-worker";
import { MetrikaLogSnapshotWorker } from "../analytics/metrika-log-snapshot-worker";
import { BudgetHaltSchedule } from "../campaigns/budget-halt-schedule";
import { BudgetHaltWorker } from "../campaigns/budget-halt-worker";
import { protectiveStopPayload } from "../campaigns/budget-halt-execution";
import { CampaignPreparationWorker } from "../campaigns/preparation-worker";
import { DirectStatisticsService } from "../statistics/direct";
import { claimJob, failJob, finishBudgetReview } from "./store";

import { CustomerAttributionSourceWorker } from "../analytics/customer-attribution-source-worker";
type Options = { controlFinancialGate?: ControlFinancialGate; metrikaConfig?: MetrikaConfiguration | null; signal: AbortSignal; heartbeat: () => Promise<void>; heartbeatEveryMs?: number; log?: (message: string) => void };

/** The same loop is used by the process entry point and integration tests. */



export async function runWorker(pool: Pool, config: DirectConfiguration | null, fetcher: typeof fetch, options: Options) {
  const heartbeatEveryMs = options.heartbeatEveryMs ?? 10000;
  if (!Number.isSafeInteger(heartbeatEveryMs) || heartbeatEveryMs < 1 || heartbeatEveryMs > 10000) throw new RangeError("Неверный срок отметки процесса");
  const failure = new AbortController(), signal = AbortSignal.any([options.signal, failure.signal]), log = options.log ?? console.log;
  let heartbeatPending: Promise<void> | undefined, heartbeatError: unknown;
  const heartbeat = () => {
    if (heartbeatPending) return heartbeatPending;
    heartbeatPending = Promise.resolve().then(options.heartbeat).catch(error => { heartbeatError = error; failure.abort(error); })
      .finally(() => { heartbeatPending = undefined; });
    return heartbeatPending;
  };
  const boundedFetch: typeof fetch = async (url, init) => {
    signal.throwIfAborted();
    return fetcher(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
  };
  const preparation = new CampaignPreparationWorker(pool, config, boundedFetch, { signal });
  const statistics = new DirectStatisticsService(pool, config, boundedFetch);
  const payments = new CustomerProjectionWorker(pool, options.metrikaConfig ?? null, boundedFetch, { signal });
  const paymentSchedule = new CustomerProjectionSchedule(pool, options.metrikaConfig ?? null);
  const evidence = new CustomerAttributionEvidenceWorker(pool, options.metrikaConfig?.encryptionKey ?? null, signal);
  const sourceChecks = new CustomerAttributionSourceWorker(pool, options.metrikaConfig ?? null, boundedFetch, { signal });
  const attribution = new CustomerAttributionWorker(pool, options.metrikaConfig ?? null, boundedFetch, { signal });
  const logSnapshots = new MetrikaLogSnapshotWorker(pool, options.metrikaConfig ?? null, boundedFetch, { signal });
  const controls = config ? new CampaignControlWorker(pool, config, options.controlFinancialGate, boundedFetch, { signal }) : null;
  const optimization = config ? new OptimizationWorker(pool, config, boundedFetch, { signal }) : null;
  const budgetStops = new BudgetHaltWorker(pool, config, boundedFetch, { signal });
  const budgetStopSchedule = new BudgetHaltSchedule(pool, config !== null);
  const safetyStops = new CampaignSafetyWorker(pool, config, boundedFetch, { signal });
  const safetySchedule = new CampaignSafetyStops(pool, undefined, { metrika: options.metrikaConfig ?? null, fetcher: boundedFetch, signal });
  let nextStatisticsSchedule = 0, nextPaymentSchedule = 0, nextBudgetStopSchedule = 0, nextSafetySchedule = 0;
  await heartbeat();
  const timer = setInterval(() => { void heartbeat(); }, heartbeatEveryMs);
  try {
    log("Фоновый процесс запущен");
    while (!signal.aborted) {
      if (Date.now() >= nextSafetySchedule) {
        nextSafetySchedule = Date.now() + 30000;
        try { await safetySchedule.schedule(); } catch { if (!signal.aborted) log("Не удалось назначить защитную проверку кампаний; повторим автоматически."); }
      }
      if (Date.now() >= nextPaymentSchedule) {
        nextPaymentSchedule = Date.now() + 30000;
        try { await paymentSchedule.schedule(); } catch { if (!signal.aborted) log("Не удалось подготовить проверку оплат; повторим автоматически."); }
      }
      if (Date.now() >= nextBudgetStopSchedule) {
        nextBudgetStopSchedule = Date.now() + 30000;
        try { await budgetStopSchedule.schedule(); } catch { if (!signal.aborted) log("Не удалось подготовить защитную проверку бюджета; повторим автоматически."); }
      }
      const job = await claimJob(pool);
      if (signal.aborted) { if (job) await failJob(pool, job); break; }
      if (job) {
        try {
          const finished = job.kind === "campaign_prepare" ? await preparation.run(job)
            : job.kind === "customer_projection" || job.kind === "customer_projection_setup" ? await payments.run(job)
            : job.kind === "metrika_log_snapshot" ? await logSnapshots.run(job)
            : job.kind === "customer_attribution" ? await attribution.run(job)
            : job.kind === "customer_attribution_source" ? await sourceChecks.run(job)
            : job.kind === "customer_attribution_evidence" ? await evidence.run(job)
            : job.kind === "budget_review" && safetyStopPayload.safeParse(job.payload).success ? await safetyStops.run(job)
            : job.kind === "budget_review" && protectiveStopPayload.safeParse(job.payload).success ? await budgetStops.run(job) : await finishBudgetReview(pool, job);
          log(finished ? job.kind === "campaign_prepare" ? "Подготовка объявлений завершена; показы не запущены." : job.kind === "customer_projection_setup" ? "Подготовка передачи оплаты завершена."
              : job.kind === "customer_projection" ? "Проверка передачи оплаты завершена; связь с рекламой ещё не подтверждена."
              : job.kind === "metrika_log_snapshot" ? "Проверка выгрузки Метрики завершена; связь оплат с рекламой ещё не подтверждена."
              : job.kind === "customer_attribution" ? "Проверка обработки оплаты завершена; связь с рекламой ещё не подтверждена."
              : job.kind === "customer_attribution_source" ? "Проверка доступа к прежней аналитике завершена; результат сохранён."
              : job.kind === "customer_attribution_evidence" ? "Проверка рекламной связи завершена; результат сохранён." : job.kind === "budget_review" && safetyStopPayload.safeParse(job.payload).success ? "Защитная проверка показов завершена." : "Проверка бюджета завершена."
            : "Задача не завершена: проверьте её состояние и сохранённый результат.");
        } catch {
          const retried = await failJob(pool, job);
          log(retried ? "Не удалось выполнить задачу; сохранена повторная проверка." : "Право задачи потеряно; прежний обработчик её не менял.");
        }
      }
      let reportWorked = false;
      if (!signal.aborted) {
        try {
          if (Date.now() >= nextStatisticsSchedule) {
            nextStatisticsSchedule = Date.now() + 30000;
            await statistics.scheduleActiveBudgets();
          }
          reportWorked = await statistics.workNext();
        } catch { if (!signal.aborted) log("Не удалось обновить расходы; повторим проверку."); }
      }
      let controlWorked = false;
      if (controls && !signal.aborted) {
        try { controlWorked = await controls.tick(); }
        catch { if (!signal.aborted) log("Не удалось проверить изменение кампании; повторим чтение позже."); }
      }
      let optimizationWorked = false;
      if (optimization && !signal.aborted) {
        try { optimizationWorked = await optimization.tick(); }
        catch { if (!signal.aborted) log("Не удалось оценить рекламу; новые расходы по этому решению не разрешены."); }
      }
      if (!job && !reportWorked && !controlWorked && !optimizationWorked && !signal.aborted) {
        await sleep(2000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error; });
      }
    }
  } finally { clearInterval(timer); await heartbeatPending; }
  if (heartbeatError) throw heartbeatError;
}
