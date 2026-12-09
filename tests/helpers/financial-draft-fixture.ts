import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { createBusiness, createBudget } from "../../src/server/businesses/store";
import { saveDraft, approveDraft } from "../../src/server/campaigns/drafts";
import { preparePublication } from "../../src/server/campaigns/publications";
import { CampaignFinancialPlans } from "../../src/server/campaigns/financial-plans";
import { encryptToken } from "../../src/server/auth/token-crypto";
import type { DirectFinancialSnapshot } from "../../src/server/integrations/direct-financials";

export const draftConfig = { clientId: "financial-draft-fixture", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
export const draftCopy = { titles: ["Йога для начинающих"], texts: ["Занятия по записи на сайте."], href: "https://example.test" };

export async function financialDraftFixture(pool: Pool, owners: string[], channels: ("search" | "network")[] = ["search", "network"], options: { startsOn?: string; endsOn?: string; growthReserveBasisPoints?: number;
  configureAnalytics?: (context: { owner: string; businessId: string; metrikaConnectionId: string }) => Promise<void> } = {}) {
  const owner = `financial-draft-${randomUUID()}`, businessId = randomUUID(), planId = randomUUID(), draftId = randomUUID(), connectionId = randomUUID();
  owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Financial draft fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовая студия", services: "Йога для начинающих", city: "Екатеринбург", website: draftCopy.href, offer: "Занятия по записи" });
  await createBudget(pool, owner, businessId, { id: planId, amountRubles: "10000", startsOn: options.startsOn ?? "2026-11-19", endsOn: options.endsOn ?? "2026-11-25" });
  const draft = await saveDraft(pool, owner, { id: draftId, planId, operationId: randomUUID(), expectedRevision: 0, copy: draftCopy });
  const approved = await approveDraft(pool, owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
  const envelope = encryptToken(JSON.stringify({ accessToken: "financial-draft-fixture-token" }), `${owner}:direct:tokens:${connectionId}`, draftConfig.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','financial-draft-fixture','RUB','CLIENT','connected',$3,now())", [owner, connectionId, envelope]);
  await pool.query("INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) SELECT $1,$2,1,publication_version,$3 FROM direct_connections WHERE owner_id=$2", [businessId, owner, JSON.stringify([{ id: 54, name: "Екатеринбург", parents: [] }])]);
  await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,verified_at) VALUES($1,$2,$3,123,'Тестовый счётчик','https://example.test','Europe/Moscow','own','connected','private-metrika-fixture',now())", [businessId, owner, randomUUID()]);
  const metrikaConnection = (await pool.query<{ id: string }>("SELECT id FROM metrika_connections WHERE owner_id=$1 AND business_id=$2", [owner, businessId])).rows[0]!;
  await options.configureAnalytics?.({ owner, businessId, metrikaConnectionId: metrikaConnection.id });
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: approved.revision, connectionId, operationId: randomUUID() });
  const raw: DirectFinancialSnapshot = { clientId: "123", countryId: 225, currency: "RUB", type: "CLIENT", vat: { raw: 22, unit: "unverified" }, channels, limits: { minDailyBudgetForPeriodMicros: 300000000n, maxDailyBudgetForPeriodMicros: 10000000000000n, minimumWeeklySpendLimitMicros: 300000000n } };
  const financial = await new CampaignFinancialPlans(pool, async () => raw, { growthReserveBasisPoints: options.growthReserveBasisPoints }).prepare(owner, { publicationId: publication.id, operationId: randomUUID() });
  return { owner, businessId, planId, draftId, connectionId, publication, financial, input: { financialPlanId: financial.id, operationId: randomUUID() } };
}
