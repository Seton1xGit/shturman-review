import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base, expect } from "@playwright/test";
import { createBusiness } from "../../src/server/businesses/store";
import type { CampaignControlData, CampaignControlView } from "../../src/lib/campaign-control";

const app = "http://127.0.0.1:3232", secret = "api-connection-ui-fixture-not-production-0000000";
const test = base.extend<{ businessId: string }>({ businessId: async ({ context }, run) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: url, max: 3 }), owner = randomUUID(), token = randomUUID(), businessId = randomUUID();
  try {
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Проверка экрана\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
    await createBusiness(pool, owner, { id: businessId, name: "Тестовые данные — студия йоги", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
    await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`), url: app, httpOnly: true, sameSite: "Lax" }]);
    await run(businessId);
  } finally { await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); }
} });
function fixture(businessId: string): CampaignControlData {
  return { businessId, operations: [], targets: [{ businessId, executionId: randomUUID(), campaignId: 101, planId: randomUUID(), channel: "search",
    startsOn: "2026-12-04", endsOn: "2026-12-10", waiting: false, launchConfirmed: true, canRequestLaunch: false, canRequestStop: true }] };
}
function operation(businessId: string, kind: CampaignControlView["kind"], state: CampaignControlView["state"]): CampaignControlView {
  return { id: randomUUID(), businessId, campaignId: "101", kind, state, explanation: "Тестовый ответ: владелец остановил рекламу.", message: null,
    restoreOf: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), canCancel: state === "prepared", canRestore: state === "verified" };
}
// These tests isolate the browser's command/retry behavior. Server ownership, dispatch and provider verification are tested against PostgreSQL separately.
test("остановка сохраняет точную команду и показывает ожидание вместо успеха", async ({ page, businessId }) => {
  const data = fixture(businessId), commands: Record<string, unknown>[] = [];
  await page.route("**/api/campaigns/control**", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: data });
    commands.push(route.request().postDataJSON()); const pending = operation(businessId, "stop", "prepared"); data.operations = [pending]; data.targets[0]!.waiting = true; data.targets[0]!.canRequestStop = false;
    await route.fulfill({ status: 202, json: { operation: pending } });
  });
  await page.goto("/dashboard/advertising"); const panel = page.getByRole("region", { name: "Запуск рекламы и изменения", exact: true });
  await panel.getByRole("button", { name: "Остановить рекламу", exact: true }).click();
  await expect(panel.getByText("Запрос сохранён. Проверяем объявления и результат в Яндексе.", { exact: true })).toBeVisible();
  expect(commands).toHaveLength(1); expect(commands[0]).toEqual({ action: "stop", executionId: data.targets[0]!.executionId, campaignId: 101, operationId: expect.any(String) });
  await expect(panel.getByRole("button", { name: "Остановить рекламу", exact: true })).toHaveCount(0);
  await mkdir("work/control-screenshots", { recursive: true }); await panel.screenshot({ path: "work/control-screenshots/stop-pending.png" });
});
test("потерянный ответ повторяет тот же номер команды", async ({ page, businessId }) => {
  const data = fixture(businessId), commands: Record<string, unknown>[] = [];
  await page.route("**/api/campaigns/control**", async route => {
    if (route.request().method() === "GET") return route.fulfill({ json: data });
    commands.push(route.request().postDataJSON()); if (commands.length === 1) return route.abort("failed");
    await route.fulfill({ status: 202, json: { operation: operation(businessId, "stop", "prepared") } });
  });
  await page.goto("/dashboard/advertising"); const panel = page.getByRole("region", { name: "Запуск рекламы и изменения", exact: true });
  await panel.getByRole("button", { name: "Остановить рекламу", exact: true }).click();
  await expect(panel.getByRole("alert")).toBeVisible();
  await panel.getByRole("button", { name: "Остановить рекламу", exact: true }).click();
  await expect.poll(() => commands.length).toBe(2); expect(commands[1]).toEqual(commands[0]);
});
test("возврат после остановки описан как запуск, а не изменение суммы", async ({ page, businessId }) => {
  const data = fixture(businessId); data.targets[0]!.launchConfirmed = false; data.targets[0]!.canRequestStop = false;
  const stopped = operation(businessId, "stop", "verified"); data.operations = [stopped];
  await page.route("**/api/campaigns/control**", route => route.fulfill({ json: data }));
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto("/dashboard/advertising");
  const panel = page.getByRole("region", { name: "Запуск рекламы и изменения", exact: true });
  await expect(panel.getByRole("button", { name: "Вернуть рекламу в работу", exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Вернуть прежний лимит", exact: true })).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await mkdir("work/control-screenshots", { recursive: true }); await panel.screenshot({ path: "work/control-screenshots/stop-mobile.png" });
});
