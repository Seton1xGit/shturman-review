import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base, expect, type Page, type Locator } from "@playwright/test";
import { financialDraftFixture, draftConfig } from "../helpers/financial-draft-fixture";
import { CampaignExecutionStore } from "../../src/server/campaigns/execution-store";
import { CampaignExecutor } from "../../src/server/campaigns/execution";
import { CampaignSafetyStops } from "../../src/server/campaigns/safety-stops";
import { CampaignSafetyWorker } from "../../src/server/campaigns/safety-stop-worker";
import type { Job } from "../../src/server/jobs/store";
import { parseDirectJson } from "../../src/server/integrations/direct-identifiers";
import { todayInTimeZone } from "../../src/server/campaigns/budget-plan";
import { preparationDirectProvider } from "../helpers/preparation-direct-provider";

const app = "http://127.0.0.1:3232", secret = "api-connection-ui-fixture-not-production-0000000";
const test = base.extend<{ safety: { disconnect(): Promise<void>; confirm(): Promise<void> } }>({ safety: async ({ context }, run) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Own UI database required");
  const pool = new Pool({ connectionString: url, max: 4 }), owners: string[] = [];
  try {
    const f = await financialDraftFixture(pool, owners, ["search"], {
      startsOn: todayInTimeZone("Europe/Moscow", new Date(Date.now() + 86400000)), endsOn: todayInTimeZone("Europe/Moscow", new Date(Date.now() + 7 * 86400000)),
    });
    const provider = preparationDirectProvider(), journal = new CampaignExecutionStore(pool), prepared = await journal.prepareFinancialDrafts(f.owner, f.input);
    const lease = await journal.claim(f.owner, prepared.id), step = prepared.steps.find(s => s.kind === "create_campaign")!;
    await new CampaignExecutor(pool, draftConfig, provider.fetcher).step(f.owner, prepared.id, step.id, lease.leaseToken);
    await pool.query("UPDATE campaign_executions SET cancel_requested=true WHERE id=$1", [prepared.id]);
    await new CampaignSafetyStops(pool).scheduleOwner(f.owner);
    const token = randomUUID();
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
    await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`), url: app, httpOnly: true, sameSite: "Lax" }]);
    await run({
      disconnect: async () => { await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]); },
      confirm: async () => {
        provider.campaigns[0]!.State = "ON";
        const fetcher: typeof fetch = async (target, init) => {
          const body = parseDirectJson(String(init?.body)) as { method: string };
          if (new URL(String(target)).pathname.endsWith("/campaigns") && body.method === "suspend") {
            provider.campaigns[0]!.State = "SUSPENDED";
            return Response.json({ result: { SuspendResults: [{ Id: provider.campaigns[0]!.Id }] } });
          }
          return provider.fetcher(target, init);
        };
        const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE owner_id=$1 AND payload->>'action'='safety_stop' RETURNING id,owner_id,kind,payload,lease_token,attempts", [f.owner, randomUUID()])).rows[0]!;
        expect(await new CampaignSafetyWorker(pool, draftConfig, fetcher).run(job)).toBe(true);
      },
    });
  } finally { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); }
} });

async function snapshot(page: Page, panel: Locator, path: string) {
  await page.waitForLoadState("networkidle"); await panel.scrollIntoViewIfNeeded();
  await mkdir("work/safety-screenshots", { recursive: true }); await panel.screenshot({ path, animations: "disabled" });
}

test("ожидание остановки на компьютере не выдаётся за успех", async ({ page, safety }) => {
  expect(safety).toBeDefined(); await page.goto("/dashboard/advertising");
  const panel = page.getByRole("region", { name: "Защита рекламы", exact: true });
  await expect(panel.getByText("Проверяем состояние кампании. Остановка пока не подтверждена.", { exact: true })).toBeVisible();
  await snapshot(page, panel, "work/safety-screenshots/pending-desktop.png");
});
test("потеря доступа на телефоне объясняет действие без ложного подтверждения", async ({ page, safety }) => {
  await safety.disconnect(); await page.setViewportSize({ width: 390, height: 844 }); await page.goto("/dashboard/advertising");
  const panel = page.getByRole("region", { name: "Защита рекламы", exact: true });
  await expect(panel.getByRole("alert")).toContainText("Подключите Директ заново");
  await expect(panel.getByRole("link", { name: "Перейти к подключению" })).toHaveAttribute("href", "/dashboard/connections");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await snapshot(page, panel, "work/safety-screenshots/disconnected-mobile.png");
});
test("подтверждение появляется только после выполненного серверного обработчика", async ({ page, safety }) => {
  await safety.confirm(); await page.goto("/dashboard/advertising");
  const panel = page.getByRole("region", { name: "Защита рекламы", exact: true });
  await expect(panel).toContainText("Последняя проверка Директа подтвердила отсутствие показов");
  await expect(panel).toContainText("Денежный резерв сохранён");
  await snapshot(page, panel, "work/safety-screenshots/confirmed-desktop.png");
});
