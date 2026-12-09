import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base, expect, type Page } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { CustomerLedger } from "../../src/server/analytics/customer-ledger";
import { leadCollectionFixture } from "../helpers/lead-collection-fixture";

const app = "http://127.0.0.1:3216", key = Buffer.alloc(32, 21).toString("base64");
type Fixture = { pool: Pool; owner: string; business: string; ledger: CustomerLedger; first: Awaited<ReturnType<CustomerLedger["change"]>>; personId: string; paidAt: string };
const test = base.extend<{ customer: Fixture }>({ customer: async ({ context }, run) => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: url, max: 4 }), owners: string[] = [];
  try {
    await migrate(pool, process.env.AUTH_SECRET ?? ""); const f = await leadCollectionFixture(pool, owners, "http://127.0.0.1:3215"), ledger = new CustomerLedger(pool, key), token = randomUUID();
    await pool.query('UPDATE "user" SET name=\'Тестовый владелец\' WHERE id=$1', [f.owner]); await pool.query("UPDATE businesses SET name='Тестовый салон' WHERE id=$1", [f.business]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
    const value = encodeURIComponent(`${token}.${createHmac("sha256", "collection-browser-fixture-not-production-0000000").update(token).digest("base64")}`);
    await context.addCookies([{ name: "better-auth.session_token", value, url: app, httpOnly: true, sameSite: "Lax" }]);
    const occurredAt = new Date(Date.now() - 180000).toISOString(), paidAt = new Date(Math.floor((Date.now() - 90000) / 1000) * 1000 + 123).toISOString();
    const firstLead = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt, testMode: true });
    const first = await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: firstLead.id, expectedRevision: firstLead.revision, paidAt, customer: { reference: "клиент-17" } });
    const second = await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt, testMode: true });
    await ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: second.id, expectedRevision: second.revision, paidAt: new Date(Date.parse(paidAt) + 30000).toISOString(), customer: { id: first.customerId! } });
    await run({ pool, owner: f.owner, business: f.business, ledger, first, personId: first.customerId!, paidAt });
  } finally { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); }
} });
async function open(page: Page) {
  await page.goto(app + "/dashboard/customers"); const panel = page.getByRole("region", { name: "Заявки и клиенты", exact: true });
  await panel.getByLabel("Какие заявки показать").selectOption("true"); await expect(panel.locator(".ledger-row")).toHaveCount(2);
  await panel.locator(".ledger-row").first().getByRole("button").click();
  const history = panel.getByRole("region", { name: "История клиента", exact: true });
  await expect(history.getByText(/^История клиента:/)).toBeVisible(); return { panel, history };
}
test("История общая для человека: явный выбор, перезагрузка, отмена и неизвестное состояние", async ({ page, customer: f }) => {
  let { panel, history } = await open(page);
  await expect(history.getByLabel("Что известно о клиенте")).toHaveValue("");
  await expect(history.getByRole("button", { name: "Сохранить историю клиента", exact: true })).toBeDisabled();
  await expect(history.getByText(/^Первая учтённая оплата:/)).toContainText(f.first.externalId.slice(-8).toUpperCase());
  await history.getByLabel("Что известно о клиенте").selectOption("new"); await history.getByRole("button", { name: "Сохранить историю клиента", exact: true }).click();
  await expect(history.getByText(/^История клиента:/)).toContainText("Впервые пришёл");
  ({ panel, history } = await open(page)); await expect(history.getByText(/^История клиента:/)).toContainText("Впервые пришёл");
  await panel.locator(".ledger-row").last().getByRole("button").click(); history = panel.getByRole("region", { name: "История клиента", exact: true });
  await expect(history.getByText(/^История клиента:/)).toContainText("Впервые пришёл");
  await history.getByLabel("Что известно о клиенте").selectOption("existing"); await history.getByRole("button", { name: "Сохранить историю клиента", exact: true }).click();
  await expect(history.getByText(/^История клиента:/)).toContainText("Был клиентом раньше");
  await history.getByRole("button", { name: "Отменить последнее уточнение клиента", exact: true }).click(); await expect(history.getByText(/^История клиента:/)).toContainText("Впервые пришёл");
  await history.getByLabel("Что известно о клиенте").selectOption("unknown"); await history.getByRole("button", { name: "Сохранить историю клиента", exact: true }).click();
  await expect(history.getByText(/^История клиента:/)).toContainText("Неизвестна");
  expect((await f.pool.query("SELECT revision FROM customer_history_states WHERE person_id=$1", [f.personId])).rows[0].revision).toBe(4);
});
test("Потерянный ответ повторяет одну настоящую команду и удерживает выбор режима", async ({ page, customer: f }) => {
  const bodies: string[] = []; let lose = true;
  await page.route("**/api/analytics/customer-history", async route => {
    if (route.request().method() !== "POST") return route.continue();
    bodies.push(route.request().postData()!);
    if (lose) { lose = false; await route.fetch(); await route.abort("failed"); } else await route.continue();
  });
  const { panel, history } = await open(page);
  await history.getByLabel("Что известно о клиенте").selectOption("new"); await history.getByRole("button", { name: "Сохранить историю клиента", exact: true }).click();
  const retry = history.getByRole("button", { name: "Повторить сохранение истории клиента", exact: true }); await expect(retry).toBeVisible();
  await expect(panel.getByLabel("Какие заявки показать")).toBeDisabled(); await expect(panel.getByRole("button", { name: "Уточнить оплату", exact: true })).toBeDisabled();
  await retry.click(); await expect(history.getByText(/^История клиента:/)).toContainText("Впервые пришёл"); await expect(panel.getByLabel("Какие заявки показать")).toBeEnabled();
  expect(bodies).toHaveLength(2); expect(bodies[0]).toBe(bodies[1]);
  expect((await f.pool.query("SELECT count(*) FROM customer_history_commands WHERE person_id=$1", [f.personId])).rows[0].count).toBe("1");
});
test("Изменившаяся первая оплата требует уточнения; экран помещается на телефоне", async ({ page, customer: f }) => {
  const { history } = await open(page);
  await history.getByLabel("Что известно о клиенте").selectOption("new"); await history.getByRole("button", { name: "Сохранить историю клиента", exact: true }).click(); await expect(history.getByText(/^История клиента:/)).toContainText("Впервые пришёл");
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: f.first.id, expectedRevision: f.first.revision, paidAt: new Date(Date.parse(f.paidAt) + 1).toISOString(), customer: { id: f.personId } });
  await history.getByRole("button", { name: "Обновить историю клиента", exact: true }).click(); await expect(history.getByText(/^История клиента:/)).toContainText("Нужно уточнить");
  await expect(history.getByRole("button", { name: "Сохранить историю клиента", exact: true })).toBeDisabled();
  await mkdir("docs/screenshots", { recursive: true }); await history.screenshot({ path: "docs/screenshots/customer-history-desktop.png" });
  await page.setViewportSize({ width: 390, height: 900 }); await history.screenshot({ path: "docs/screenshots/customer-history-mobile.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await history.getByLabel("Что известно о клиенте").selectOption("existing"); await history.getByRole("button", { name: "Сохранить историю клиента", exact: true }).click(); await expect(history.getByText(/^История клиента:/)).toContainText("Был клиентом раньше");
});
test("Поздний ответ выбранного человека не попадает в другой режим", async ({ page, customer: f }) => {
  let release!: () => void, seen!: () => void; const ready = new Promise<void>(resolve => { seen = resolve; }), gate = new Promise<void>(resolve => { release = resolve; }); let hold = true;
  await page.route("**/api/analytics/customer-history?**", async route => {
    if (!hold) return route.continue(); hold = false; const response = await route.fetch(); expect((await response.json()).person.personId).toBe(f.personId); seen(); await gate; await route.fulfill({ response });
  });
  await page.goto(app + "/dashboard/customers"); const panel = page.getByRole("region", { name: "Заявки и клиенты", exact: true });
  await panel.getByLabel("Какие заявки показать").selectOption("true"); await expect(panel.locator(".ledger-row")).toHaveCount(2); await panel.locator(".ledger-row").first().getByRole("button").click(); await ready;
  await panel.getByLabel("Какие заявки показать").selectOption("false"); release(); await expect(panel.locator(".ledger-row")).toHaveCount(0); await expect(panel.getByRole("region", { name: "История клиента", exact: true })).toHaveCount(0);
});
