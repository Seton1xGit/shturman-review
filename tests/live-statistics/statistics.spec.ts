import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { test as base, expect } from "@playwright/test";
import { Pool } from "pg";
import { createBusiness } from "../../src/server/businesses/store";

// A signed real session in a separate DB. The display cases below use explicitly synthetic report responses.
const test = base.extend<{ owner: string }>({ owner: async ({ context }, runFixture) => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: database, max: 2 });
  const owner = `statistics-browser-${randomUUID()}`, token = randomUUID();
  try {
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Проверка экрана\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
    await createBusiness(pool, owner, { id: randomUUID(), name: "Тестовые данные — студия йоги", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
    const signature = createHmac("sha256", "statistics-browser-fixture-no-production-0000000").update(token).digest("base64");
    await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${signature}`), url: "http://127.0.0.1:3200", httpOnly: true, sameSite: "Lax" }]);
    await runFixture(owner);
  } finally { await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); }
} });

test("Настоящий маршрут показывает отсутствие подключения без нулевых расходов", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); await page.goto("/dashboard/results");
  const panel = page.getByRole("region", { name: "Расходы на рекламу" });
  await expect(panel.getByText("Подключите рекламный кабинет ниже.", { exact: true })).toBeVisible();
  await expect(panel.locator("dl")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Обновить расходы" })).toBeDisabled();
  await mkdir("work/statistics-ui", { recursive: true });
  await panel.screenshot({ path: "work/statistics-ui/blocked.png" });
});

test("Тестовые ответы: ожидание, точные суммы, предыдущий итог и настоящий ноль", async ({ page, owner }) => {
  expect(owner).toBeTruthy();
  let phase: "pending" | "ready" | "failed" = "pending", amount = "9007199254740993", previous = false;
  let postCalls = 0;
  await page.route("**/api/statistics/direct?*", async route => {
    const query = new URL(route.request().url()).searchParams;
    await route.fulfill({ json: { statistics: { version: 1, businessId: query.get("businessId"), period: { startsOn: query.get("startsOn"), endsOn: query.get("endsOn"), timeZone: "Europe/Moscow" }, currency: "RUB", state: phase, cycleId: "11111111-1111-4111-8111-111111111111", nextCheckAt: phase === "pending" ? new Date(Date.now() + 10000).toISOString() : null, reasons: phase === "failed" ? ["provider_error"] : [], canReleaseBudget: false,
      snapshot: phase === "ready" || previous ? { fetchedAt: "2026-11-30T10:00:00.000Z", includesVAT: true, includesSubscriptionDiscount: true, preliminary: true, totals: { impressions: "9007199254740993", clicks: "42", costKopecks: amount } } : null } } });
  });
  page.on("request", request => { if (request.url().includes("/api/statistics/direct") && request.method() === "POST") postCalls++; });
  await page.goto("/dashboard/results"); const panel = page.getByRole("region", { name: "Расходы на рекламу" });
  await expect(panel.getByText("Директ готовит отчёт", { exact: true })).toBeVisible();
  await expect(panel.locator("dl")).toHaveCount(0);
  await mkdir("work/statistics-ui", { recursive: true });
  await panel.screenshot({ path: "work/statistics-ui/synthetic-pending.png" });
  phase = "ready";
  await expect(panel.getByText("Расходы получены", { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(panel.locator("dd").first()).toHaveText("90 071 992 547 409,93 ₽");
  await panel.screenshot({ path: "work/statistics-ui/synthetic-exact.png" });
  phase = "failed"; previous = true;
  await expect(panel.getByText("Показан предыдущий результат. Новый отчёт пока не получен.", { exact: true })).toBeVisible({ timeout: 15000 });
  await expect(panel.locator("dd").first()).toHaveText("90 071 992 547 409,93 ₽");
  await panel.screenshot({ path: "work/statistics-ui/synthetic-previous.png" });
  phase = "ready"; amount = "0";
  await expect(panel.locator("dd").first()).toHaveText("0 ₽", { timeout: 15000 });
  await expect(panel.getByText("Показан предыдущий результат. Новый отчёт пока не получен.", { exact: true })).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.screenshot({ path: "work/statistics-ui/synthetic-zero-mobile.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(postCalls).toBe(0);
});

test("Неправильный период не отправляется, смена периода скрывает старый результат", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); await page.goto("/dashboard/results");
  const panel = page.getByRole("region", { name: "Расходы на рекламу" });
  await expect(panel.getByText("Подключите рекламный кабинет ниже.", { exact: true })).toBeVisible();
  await panel.getByLabel("Начало периода").fill("2020-01-01");
  await expect(panel.getByRole("alert")).toHaveText("Выберите период до 90 дней, без будущих дат.");
  await expect(panel.getByText("Подключите рекламный кабинет ниже.", { exact: true })).toHaveCount(0);
});
