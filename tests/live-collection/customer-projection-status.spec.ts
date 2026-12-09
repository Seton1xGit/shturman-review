import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base, expect, type Page } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { projectionStatusFixture } from "../helpers/projection-status-fixture";

const app = "http://127.0.0.1:3216", key = Buffer.alloc(32, 21).toString("base64");
type Fixture = Awaited<ReturnType<typeof projectionStatusFixture>> & { pool: Pool };
const test = base.extend<{ customer: Fixture }>({ customer: async ({ context }, run) => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: url, max: 4 }), owners: string[] = [];
  try {
    await migrate(pool, process.env.AUTH_SECRET ?? ""); const f = await projectionStatusFixture(pool, owners, key, { website: "http://127.0.0.1:3215", classification: "unknown" }), token = randomUUID();
    await pool.query('UPDATE "user" SET name=\'Тестовый владелец\' WHERE id=$1', [f.owner]); await pool.query("UPDATE businesses SET name='Тестовый салон' WHERE id=$1", [f.business]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
    const value = encodeURIComponent(`${token}.${createHmac("sha256", "collection-browser-fixture-not-production-0000000").update(token).digest("base64")}`);
    await context.addCookies([{ name: "better-auth.session_token", value, url: app, httpOnly: true, sameSite: "Lax" }]);
    await run({ ...f, pool });
  } finally { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); }
} });
async function open(page: Page) {
  await page.goto(app + "/dashboard/customers"); const panel = page.getByRole("region", { name: "Заявки и клиенты", exact: true });
  await expect(panel.locator(".ledger-row")).toHaveCount(1); await panel.locator(".ledger-row").getByRole("button").click();
  const status = panel.getByRole("region", { name: "Передача оплаты в Метрику", exact: true });
  await expect(status.getByRole("button", { name: "Обновить состояние передачи" })).toBeEnabled(); return { panel, status };
}
async function confirm(f: Fixture) {
  await f.history.change(f.owner, f.business, { action: "set_history", operationId: randomUUID(), personId: f.personId, testMode: false, classification: "new", expectedRevision: 1, expectedFirstPayment: { leadId: f.paid.id, paidAt: f.paidAt } });
}

test("поздний ответ настоящей оплаты не попадает в тестовый режим", async ({ page, customer: f }) => {
  await confirm(f); await f.uploaded(); const { panel, status } = await open(page);
  const lead = await f.ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt: new Date(Date.now() - 180000).toISOString(), testMode: true });
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt: new Date(Date.now() - 90000).toISOString(), customer: { reference: "тест-клиент" } });
  let release!: () => void, entered!: () => void; const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; });
  await page.route("**/api/analytics/customer-projection-status?**", async route => {
    if (new URL(route.request().url()).searchParams.get("testMode") !== "false") return route.continue();
    const response = await route.fetch(); entered(); await held; await route.fulfill({ response });
  });
  await status.getByRole("button", { name: "Обновить состояние передачи" }).click(); await requested;
  await panel.getByLabel("Какие заявки показать").selectOption("true"); await expect(panel.locator(".ledger-row")).toHaveCount(1); await panel.locator(".ledger-row").getByRole("button").click();
  await expect(status).toContainText("Тестовая оплата не передаётся"); release();
  await expect(status).toContainText("Клиент: тест-клиент"); await expect(status.getByText(/^Метрика приняла загрузку/)).toHaveCount(0);
});
test("после уточнения истории обновляет состояние без перезагрузки и без отправки", async ({ page, customer: f }) => {
  const { panel, status } = await open(page); await expect(status).toContainText("Укажите, приходил ли клиент раньше");
  const history = panel.getByRole("region", { name: "История клиента", exact: true });
  await history.getByLabel("Что известно о клиенте").selectOption("existing"); await history.getByRole("button", { name: "Сохранить историю клиента", exact: true }).click();
  await expect(status).toContainText("Вы указали, что клиент приходил раньше");
  await history.getByRole("button", { name: "Отменить последнее уточнение клиента", exact: true }).click(); await expect(status).toContainText("Укажите, приходил ли клиент раньше");
  expect((await f.pool.query("SELECT count(*) FROM customer_projection_attempts WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("0");
});
test("показывает принятую загрузку отдельно от рекламы и сохраняет её после снятия оплаты", async ({ page, customer: f }) => {
  await confirm(f); await f.uploaded(); const { panel, status } = await open(page);
  await expect(status).toContainText("Метрика приняла загрузку оплаты"); await expect(status).toContainText("Связь с рекламой ещё не подтверждена");
  await mkdir("work/projection-status-screenshots", { recursive: true }); await page.screenshot({ path: "work/projection-status-screenshots/desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 }); await status.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await status.screenshot({ path: "work/projection-status-screenshots/mobile.png" });
  await panel.getByRole("button", { name: "Снять оплату: Отметить отказ", exact: true }).click();
  await expect(status).toContainText("Сначала подтвердите оплату"); await expect(status).toContainText("Ранее Метрика уже приняла загрузку");
  expect((await f.pool.query("SELECT count(*) FROM customer_projection_attempts WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
});
test("во время повторного чтения скрывает прежний успех, ошибка допускает повтор чтения", async ({ page, customer: f }) => {
  await confirm(f); await f.uploaded(); const { status } = await open(page); await expect(status).toContainText("Метрика приняла загрузку оплаты");
  let release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/analytics/customer-projection-status?**", async route => { await held; await route.abort("failed"); });
  await status.getByRole("button", { name: "Обновить состояние передачи" }).click();
  await expect(status.getByRole("status")).toBeVisible(); await expect(status.getByText(/^Метрика приняла загрузку/)).toHaveCount(0);
  release(); await expect(status.getByRole("alert")).toContainText("Это не означает, что Метрика отклонила оплату");
  await page.unroute("**/api/analytics/customer-projection-status?**"); await status.getByRole("button", { name: "Обновить состояние передачи" }).click();
  await expect(status).toContainText("Метрика приняла загрузку оплаты");
});
test("поздний успех другого человека не попадает в выбранную карточку", async ({ page, customer: f }) => {
  await confirm(f); await f.uploaded(); const { panel, status } = await open(page);
  const lead = await f.ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt: new Date(Date.now() - 180000).toISOString(), testMode: false });
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: lead.id, expectedRevision: lead.revision, paidAt: new Date(Date.now() - 90000).toISOString(), customer: { reference: "другой-клиент" } });
  let release!: () => void, entered!: () => void; const held = new Promise<void>(resolve => { release = resolve; }), requested = new Promise<void>(resolve => { entered = resolve; });
  await page.route("**/api/analytics/customer-projection-status?**", async route => {
    if (new URL(route.request().url()).searchParams.get("personId") !== f.personId) return route.continue();
    const response = await route.fetch(); entered(); await held; await route.fulfill({ response });
  });
  await status.getByRole("button", { name: "Обновить состояние передачи" }).click(); await requested;
  await panel.getByRole("button", { name: "Обновить заявки", exact: true }).click(); await expect(panel.locator(".ledger-row")).toHaveCount(2);
  await panel.locator(".ledger-row").filter({ hasText: lead.externalId.slice(-8).toUpperCase() }).getByRole("button").click();
  await expect(status).toContainText("Укажите, приходил ли клиент раньше"); release();
  await expect(status).toContainText("Клиент: другой-клиент"); await expect(status.getByText(/^Метрика приняла загрузку/)).toHaveCount(0);
});
