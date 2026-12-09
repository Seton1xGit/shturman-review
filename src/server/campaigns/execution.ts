import type { Pool, PoolClient } from "pg";
import { verifiedDirectClient } from "../connections/direct-client";
import type { DirectConfiguration } from "../connections/direct";
import { DomainError } from "../errors";
import { DirectCampaignInventory } from "../integrations/direct-campaign-inventory";
import { DirectGroupInventory } from "../integrations/direct-group-inventory";
import { DirectAdInventory } from "../integrations/direct-ad-inventory";
import { DirectTargeting } from "../integrations/direct-targeting";
import { mutateDirect } from "../integrations/direct-mutation";
import { DirectClient } from "../integrations/yandex-direct";
import { DirectFinancials } from "../integrations/direct-financials";
import { CampaignFinancialPlans } from "./financial-plans";
import { todayInTimeZone } from "./budget-plan";
import { CampaignExecutionStore } from "./execution-store";

/** Prepares new drafts and requests campaign stops. Never moderates or resumes. */
export class CampaignExecutor {
  private readonly journal: CampaignExecutionStore;
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch,
    private readonly guard?: (client: PoolClient) => Promise<void>, private readonly budgetOptions: { growthReserveBasisPoints?: number } = {}) { this.journal = new CampaignExecutionStore(pool, guard); }

  private async clientFor(owner: string, work: Pick<Awaited<ReturnType<CampaignExecutionStore["work"]>>, "connectionId" | "connectionVersion" | "clientId" | "currency">) {
    return verifiedDirectClient(this.pool, owner, work, this.config, this.fetcher);
  }

  async prepareFinancialPlan(owner: string, input: unknown) {
    const plans = new CampaignFinancialPlans(this.pool, async (accountOwner, source) => {
      const client = await this.clientFor(accountOwner, source);
      return new DirectFinancials(client).read(source.clientId);
    }, this.budgetOptions);
    return plans.prepare(owner, input, this.guard);
  }

  private async draftParents(work: Awaited<ReturnType<CampaignExecutionStore["work"]>>, client: DirectClient, requireNoAds: boolean) {
    if (!work.group || work.groupId === null || work.campaignId === null || work.group.CampaignId !== work.campaignId) throw new DomainError("Родители объявления не подтверждены.", 409);
    const inventory = new DirectCampaignInventory(client), parent = await inventory.find(work.expected, work.currency, work.campaignId);
    if (!parent || !inventory.unservedDraft(parent) || !(await new DirectGroupInventory(client).find(work.group, work.groupId))) throw new DomainError("Кампания или группа больше не является проверенным черновиком.", 409);
    if (requireNoAds && (await new DirectAdInventory(client).all(work.campaignId)).length) throw new DomainError("В кампании уже есть объявление. Новое создание остановлено.", 409);
  }

  async prepareDraftContent(owner: string, executionId: string, channel: "search" | "network", leaseToken: string) {
    const current = await this.journal.read(owner, executionId), group = current.steps.find(step => step.channel === channel && step.kind === "create_draft_group");
    const content = current.steps.filter(step => step.channel === channel && ["configure_autotargeting", "create_draft_ad"].includes(step.kind));
    if (content.length === 2) return current;
    if (content.length || !group || group.state !== "verified" || group.needsReconciliation || current.cancelRequested) throw new DomainError("Сначала нужна подтверждённая пустая группа.", 409);
    const work = await this.journal.work(owner, executionId, group.id, leaseToken), client = await this.clientFor(owner, work);
    await this.draftParents(work, client, true);
    const targeting = await new DirectTargeting(client).prepareAutotargeting({ campaignId: work.campaignId!, groupId: work.groupId! });
    return this.journal.prepareDraftContent(owner, executionId, channel, leaseToken, targeting.update);
  }

  /** A point-in-time check of every channel, not an admission to paid delivery. */
  async verifyFinancialDrafts(owner: string, executionId: string, leaseToken: string) {
    const before = await this.journal.financialDraftManifest(owner, executionId, leaseToken);
    for (const stepId of before.adStepIds) {
      const work = await this.journal.work(owner, executionId, stepId, leaseToken);
      if (work.mode !== "financial_drafts" || work.financialPlanId !== before.financialPlanId ||
          !work.ad || !work.targeting || work.campaignId === null || work.groupId === null || work.adId === null) throw new DomainError("Подготовка черновиков неполная.", 409);
      const client = await this.clientFor(owner, work);
      await this.draftParents(work, client, false);
      const groups = await new DirectGroupInventory(client).all(work.campaignId);
      if (groups.length !== 1 || groups[0]!.Id !== work.groupId) throw new DomainError("В кампании изменился состав групп. Нужна проверка.", 409);
      await new DirectTargeting(client).verifyAutotargeting({ campaignId: work.campaignId, groupId: work.groupId, update: work.targeting });
      if (!await new DirectAdInventory(client).find(work.campaignId, work.ad, work.adId)) throw new DomainError("Объявление не подтверждено.", 409);
    }
    const after = await this.journal.financialDraftManifest(owner, executionId, leaseToken);
    if (before.signature !== after.signature) throw new DomainError("Результат подготовки изменился во время проверки.", 409);
    return { ...await this.journal.read(owner, executionId), financialPlanId: after.financialPlanId, signature: after.signature, draftsReady: true as const, verifiedAt: new Date().toISOString() };
  }

  async step(owner: string, executionId: string, stepId: string, leaseToken: string) {
    let work = await this.journal.work(owner, executionId, stepId, leaseToken);
    if (["cancelled", "rejected"].includes(work.state) || (work.state === "verified" && !work.needsReconciliation)) return this.journal.read(owner, executionId);
    const client = await this.clientFor(owner, work);
    const inventory = new DirectCampaignInventory(client), groups = new DirectGroupInventory(client);

    if (work.state === "prepared") {
      if (work.kind === "create_campaign") {
        if (work.expected.StartDate < todayInTimeZone("Europe/Moscow")) throw new DomainError("Дата начала уже прошла. Подготовьте новый период; дата автоматически не переносится.", 409);
      } else if (work.kind === "create_draft_group") {
        if (!work.group || work.campaignId === null || work.group.CampaignId !== work.campaignId) throw new DomainError("Родитель группы не подтверждён.", 409);
        const parent = await inventory.find(work.expected, work.currency, work.campaignId);
        if (!parent || parent.State !== "OFF" || parent.Status !== "DRAFT" || !(await inventory.emptyAndUnserved(parent))) throw new DomainError("Кампания больше не является пустым черновиком. Нужна проверка.", 409);
        if ((await groups.all(work.campaignId)).length) throw new DomainError("В кампании уже есть группы. Автоматическое добавление остановлено.", 409);
        const prepared = await new DirectTargeting(client).prepareGroup({ campaignId: work.campaignId, name: work.group.Name, regionIds: work.group.RegionIds });
        if (JSON.stringify(prepared.AdGroups[0]) !== JSON.stringify(work.group)) throw new DomainError("Подготовка группы изменилась. Нужна проверка.", 409);
      } else if (work.kind === "configure_autotargeting" || work.kind === "create_draft_ad") {
        await this.draftParents(work, client, true);
        if (!work.targeting || work.groupId === null || work.campaignId === null) throw new DomainError("Не сохранена настройка аудитории.", 409);
        const targeting = new DirectTargeting(client);
        if (work.kind === "configure_autotargeting") {
          const current = await targeting.prepareAutotargeting({ campaignId: work.campaignId, groupId: work.groupId });
          if (JSON.stringify(current.update) !== JSON.stringify(work.targeting)) throw new DomainError("Условие автоматического подбора изменилось. Нужна проверка.", 409);
        } else await targeting.verifyAutotargeting({ campaignId: work.campaignId, groupId: work.groupId, update: work.targeting });
      } else {
        if (work.targetId === null) throw new DomainError("Номер созданной кампании ещё не подтверждён.", 409);
        const existing = await inventory.find(work.expected, work.currency, work.targetId);
        if (!existing || !(await inventory.emptyAndUnserved(existing))) throw new DomainError("Пустая кампания не подтверждена. Нужна проверка.", 409);
      }
      // Only the winner of the committed transition may send this mutation.
      const permit = await this.journal.dispatch(owner, executionId, stepId, leaseToken);
      let observation: { status: "applied"; id: number | string } | { status: "rejected"; codes: number[] } | { status: "unknown" };
      try {
        const result = (await mutateDirect(client, permit.service, permit.method, permit.params, permit.expectedCount))[0];
        observation = result?.status === "applied" ? { status: "applied", id: result.id } : result?.status === "rejected" ? { status: "rejected", codes: result.errors.map(error => error.code) } : { status: "unknown" };
      } catch { observation = { status: "unknown" }; }
      // Keep storage failures outside the transport catch. A lost acknowledgement must not erase an applied fact.
      await this.journal.observe(owner, executionId, stepId, permit.dispatchId, observation);
    }
    await this.journal.settle(owner, executionId, stepId, leaseToken);
    work = await this.journal.work(owner, executionId, stepId, leaseToken);
    if (work.state === "rejected" || work.state === "verified") return this.journal.read(owner, executionId);
    if (work.kind === "configure_autotargeting" || work.kind === "create_draft_ad") {
      await this.draftParents(work, client, work.kind === "configure_autotargeting");
      if (work.campaignId === null || work.groupId === null || !work.targeting) throw new DomainError("Подготовка объявления повреждена.", 409);
      if (work.kind === "configure_autotargeting") {
        const found = await new DirectTargeting(client).verifyAutotargeting({ campaignId: work.campaignId, groupId: work.groupId, update: work.targeting });
        return this.journal.verify(owner, executionId, stepId, leaseToken, { id: found.Id, matchesRequest: true, kind: "autotargeting", campaignId: work.campaignId, groupId: work.groupId });
      }
      if (!work.ad) throw new DomainError("Не сохранён текст объявления.", 409);
      await new DirectTargeting(client).verifyAutotargeting({ campaignId: work.campaignId, groupId: work.groupId, update: work.targeting });
      const found = await new DirectAdInventory(client).find(work.campaignId, work.ad, work.adId ?? undefined);
      if (!found) return this.journal.read(owner, executionId);
      return this.journal.verify(owner, executionId, stepId, leaseToken, { id: found.Id, matchesRequest: true, status: "DRAFT", campaignId: work.campaignId, groupId: work.groupId });
    }
    if (work.kind === "create_draft_group") {
      if (!work.group || work.campaignId === null) throw new DomainError("Подготовка группы повреждена.", 409);
      const parent = await inventory.find(work.expected, work.currency, work.campaignId);
      if (!parent || parent.State !== "OFF" || parent.Status !== "DRAFT" || !(await inventory.emptyAndUnserved(parent))) return this.journal.read(owner, executionId);
      const found = await groups.find(work.group, work.targetId ?? undefined);
      if (!found) return this.journal.read(owner, executionId);
      return this.journal.verify(owner, executionId, stepId, leaseToken, { id: found.Id, matchesRequest: true, status: "DRAFT", campaignId: work.campaignId });
    }
    const found = await inventory.find(work.expected, work.currency, work.targetId ?? undefined);
    if (!found || !(await inventory.emptyAndUnserved(found))) return this.journal.read(owner, executionId);
    if (work.kind === "suspend_campaign" && found.State !== "SUSPENDED") return this.journal.read(owner, executionId);
    if (found.State === "UNKNOWN" || found.State === "CONVERTED") throw new DomainError("Директ не подтвердил состояние кампании.", 502);
    if (work.mode === "financial_drafts") {
      if (work.kind !== "create_campaign" || !inventory.unservedDraft(found)) throw new DomainError("Директ не подтвердил немодерированный черновик без показов.", 409);
      return this.journal.verify(owner, executionId, stepId, leaseToken, { id: found.Id, matchesRequest: true, state: "OFF", status: "DRAFT" });
    }
    return this.journal.verify(owner, executionId, stepId, leaseToken, { id: found.Id, matchesRequest: true, state: found.State });
  }
}
