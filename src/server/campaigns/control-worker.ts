import { optimizationControlGuard } from "../optimization/control-guard";
import { todayInTimeZone } from "./budget-plan";
import { controlFinancialGate } from "./control-financial-admission";
import { isDeepStrictEqual } from "node:util";
import type { Pool } from "pg";
import { z } from "zod";
import { verifiedDirectClient } from "../connections/direct-client";
import type { DirectConfiguration } from "../connections/direct";
import { DomainError } from "../errors";
import { parseDirectJson, stringifyDirectJson } from "../integrations/direct-identifiers";
import { DirectPeriodControl, type PeriodControlPermit } from "../integrations/direct-period-control";
import { CampaignControlOperations, type ControlFinancialGate, type ControlSource } from "./control-operations";

/** A restart reconciles a committed dispatch by reading; it never resends it. */
export class CampaignControlWorker {
  private readonly store: CampaignControlOperations;
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null,
    gate?: ControlFinancialGate, private readonly fetcher: typeof fetch = fetch,
    private readonly options: { signal?: AbortSignal } = {}) { this.store = new CampaignControlOperations(pool, gate ?? controlFinancialGate(config, fetcher), optimizationControlGuard(pool, config, fetcher)); }

  private checkRead(url: URL, body: { method?: unknown; params?: unknown }, campaignId: number) {
    if (url.origin !== "https://api.direct.yandex.com" || url.search || url.hash || body.method !== "get"
      || !["/json/v501/clients", "/json/v501/campaigns", "/json/v501/ads"].includes(url.pathname)) throw new DomainError("Запрос не относится к проверке своей кампании.", 409);
    if (url.pathname.endsWith("/ads")) {
      const parsed = z.object({ SelectionCriteria: z.object({ CampaignIds: z.tuple([z.literal(campaignId)]) }) }).safeParse(body.params);
      if (!parsed.success) throw new DomainError("Запрошены объявления другой кампании.", 409);
    }
    if (url.pathname.endsWith("/campaigns")) {
      const parsed = z.object({ SelectionCriteria: z.object({ Ids: z.tuple([z.literal(campaignId)]) }) }).safeParse(body.params);
      if (!parsed.success) throw new DomainError("Запрошена другая кампания.", 409);
    }
  }

  private async client(owner: string, source: ControlSource, fetcher: typeof fetch) {
    if (!this.config) throw new DomainError("Подключение Яндекс Директа не настроено.", 503);
    return verifiedDirectClient(this.pool, owner, source, this.config, fetcher);
  }

  private readOnly(campaignId: number): typeof fetch {
    return async (target, init) => {
      this.options.signal?.throwIfAborted();
      if (init?.method !== "POST") throw new DomainError("Неверный способ проверки кампании.", 409);
      this.checkRead(new URL(String(target)), parseDirectJson(String(init.body)) as { method?: unknown; params?: unknown }, campaignId);
      const signal = this.options.signal ? AbortSignal.any([this.options.signal, ...(init.signal ? [init.signal] : [])]) : init.signal;
      return this.fetcher(target, { ...init, signal });
    };
  }

  async prepare(owner: string, input: unknown) {
    const campaignId = z.object({ campaignId: z.number().int().positive().safe() }).parse(input).campaignId;
    return this.store.prepare(owner, input, async source => new DirectPeriodControl(await this.client(owner, source, this.readOnly(campaignId))));
  }

  async restore(owner: string, id: string, operationId: string) {
    const row = await this.store.read(owner, id);
    return this.store.restore(owner, id, operationId, async source => new DirectPeriodControl(await this.client(owner, source, this.readOnly(Number(row.campaignId)))));
  }

  private async continueLaunch(owner: string, row: Awaited<ReturnType<CampaignControlOperations["work"]>>["record"]) {
    if (todayInTimeZone(row.specification.before.TimeZone) < row.specification.before.StartDate) return this.store.defer(owner, row.id, "period_not_started", 3600);
    return this.store.followUp(owner, row.id, async source => new DirectPeriodControl(await this.client(owner, source, this.readOnly(Number(row.campaign_id)))));
  }

  private async settle(owner: string, row: Awaited<ReturnType<CampaignControlOperations["work"]>>["record"], outcome: Parameters<CampaignControlOperations["receipt"]>[2]) {
    const result = await this.store.receipt(owner, row.id, outcome);
    return result.state === "verified" && row.kind === "moderate" ? this.continueLaunch(owner, row) : result;
  }

  async run(owner: string, id: string) {
    let active: { dispatchId: string; request: Parameters<PeriodControlPermit>[0]; consumed: boolean } | null = null;
    const saved = await this.store.read(owner, id);
    if (saved.state === "verified" && saved.kind === "moderate") {
      const existing = await this.store.followUpId(owner, id);
      if (existing) return this.store.read(owner, existing);
    }
    if (["verified", "rejected", "cancelled", "stale"].includes(saved.state) && !(saved.kind === "moderate" && saved.state === "verified")) return saved;
    if (await this.store.expireUnsent(owner, id)) return this.store.read(owner, id);
    const initial = await this.store.work(owner, id), row = initial.record;
    if (row.state === "verified" && row.kind === "moderate") return this.continueLaunch(owner, row);
    if (["verified", "rejected", "cancelled", "stale"].includes(row.state)) return this.store.read(owner, id);
    const guarded: typeof fetch = async (target, init) => {
      this.options.signal?.throwIfAborted();
      if (init?.method !== "POST") throw new DomainError("Неверный способ управления кампанией.", 409);
      const url = new URL(String(target)), body = parseDirectJson(String(init.body)) as { method?: unknown; params?: unknown };
      if (body.method === "get") {
        this.checkRead(url, body, Number(row.campaign_id));
        await this.store.work(owner, id);
      } else {
        const permit = active;
        if (!permit || permit.consumed || url.origin !== "https://api.direct.yandex.com" || url.pathname !== `/json/v501/${permit.request.service}`
          || url.search || url.hash || body.method !== permit.request.method || !isDeepStrictEqual(body.params, parseDirectJson(stringifyDirectJson(permit.request.params)))) {
          throw new DomainError("Отправка не совпадает с текущим разрешённым изменением.", 409);
        }
        await this.store.transmit(owner, id, permit.dispatchId);
        permit.consumed = true;
      }
      this.options.signal?.throwIfAborted();
      const signal = this.options.signal ? AbortSignal.any([this.options.signal, ...(init.signal ? [init.signal] : [])]) : init.signal;
      return this.fetcher(target, { ...init, signal });
    };
    try {
      const adapter = new DirectPeriodControl(await this.client(owner, initial.source, guarded), async request => {
        const dispatch = await this.store.dispatch(owner, id, request);
        active = { dispatchId: dispatch.dispatchId, request: structuredClone(request), consumed: false };
      });
      if (row.state !== "prepared") {
        const observed = await adapter.observe(row.specification);
        if (observed === "target") return this.settle(owner, row, { state: "verified", requestHash: row.request_hash });
        if (observed === "rejected") return this.store.receipt(owner, id, { state: "rejected", requestHash: row.request_hash });
        if (observed === "changed") return this.store.receipt(owner, id, { state: "changed", requestHash: row.request_hash });
        // A committed permission that expired without crossing the transport gate cannot be sent later.
        if (!row.transmitted_at && row.dispatch_until && row.dispatch_until.getTime() <= Date.now()) {
          return this.store.receipt(owner, id, { state: "rejected", requestHash: row.request_hash });
        }
        return this.store.defer(owner, id, null);
      }
      if (Date.parse(row.specification.expiresAt) <= Date.now()) {
        await this.store.cancel(owner, id);
        return this.store.read(owner, id);
      }
      return this.settle(owner, row, await adapter.send(row.specification));
    } catch (error) {
      if (active) await this.store.receipt(owner, id, { state: "unknown", requestHash: row.request_hash });
      if (this.options.signal?.aborted) return this.store.read(owner, id);
      return this.store.defer(owner, id,
        error instanceof DomainError && !active ? "awaiting_financial_admission" : "provider_unavailable");
    }
  }

  async tick(): Promise<boolean> {
    const next = await this.store.next();
    if (!next) return false;
    try { await this.run(next.owner, next.id); }
    catch { await this.store.defer(next.owner, next.id, "source_changed"); }
    return true;
  }
}
