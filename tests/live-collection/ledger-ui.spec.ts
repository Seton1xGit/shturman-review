import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base, expect, type Page, type Locator } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { CustomerLedger } from "../../src/server/analytics/customer-ledger";
import { leadCollectionFixture } from "../helpers/lead-collection-fixture";
import { customerPaginationFixture } from "../helpers/customer-pagination-fixture";

const app = "http://127.0.0.1:3216", key = Buffer.alloc(32, 21).toString("base64");
type Fixture = { pool: Pool; owner: string; business: string; cookie: string; leads: string[]; ledger: CustomerLedger; paidAt: string; other: { owner: string; business: string; lead: string } };
const test = base.extend<{ ledger: Fixture }>({ ledger: async ({ context }, runFixture) => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: url, max: 4 }), owners: string[] = [];
  try {
    await migrate(pool, process.env.AUTH_SECRET ?? ""); const f = await leadCollectionFixture(pool, owners, "http://127.0.0.1:3215"), other = await leadCollectionFixture(pool, owners), token = randomUUID(), ledger = new CustomerLedger(pool, key);
    await pool.query('UPDATE "user" SET name=\'Тестовый владелец\' WHERE id=$1', [f.owner]); await pool.query("UPDATE businesses SET name='Тестовый салон' WHERE id=$1", [f.business]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
    const signature = createHmac("sha256", "collection-browser-fixture-not-production-0000000").update(token).digest("base64"), value = encodeURIComponent(`${token}.${signature}`), cookie = `better-auth.session_token=${value}`;
    await context.addCookies([{ name: "better-auth.session_token", value, url: app, httpOnly: true, sameSite: "Lax" }]);
    const occurredAt = new Date(Date.now() - 120000).toISOString(), paidAt = new Date(Date.now() - 30000).toISOString(), leads: string[] = [];
    for (let i = 0; i < 2; i++) leads.push((await ledger.receive(f.owner, f.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt, testMode: true })).id);
    const foreign = await ledger.receive(other.owner, other.business, { operationId: randomUUID(), externalId: randomUUID(), occurredAt, testMode: true });
    await runFixture({ pool, owner: f.owner, business: f.business, cookie, leads, ledger, paidAt, other: { owner: other.owner, business: other.business, lead: foreign.id } });
  } finally { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); }
} });
async function open(page: Page) {
  await page.goto(`${app}/dashboard/customers`); const panel = page.getByRole("region", { name: "Заявки и клиенты", exact: true });
  await panel.getByLabel("Какие заявки показать").selectOption("true"); await expect(panel.locator(".ledger-row")).toHaveCount(2); return panel;
}
async function pay(detail: Locator, f: Fixture, existing = false) {
  await detail.getByRole("button", { name: "Подтвердить оплату", exact: true }).click();
  if (existing) await detail.getByLabel("Кто оплатил").selectOption({ label: "клиент-17" }); else await detail.getByLabel("Номер клиента из вашей записи").fill("клиент-17");
  await detail.getByLabel("Время оплаты (Москва)").fill(new Date(Date.parse(f.paidAt) + 10800000).toISOString().slice(0, 19));
  await detail.getByLabel("Я проверил оплату в тестовом примере").check(); await detail.getByRole("button", { name: "Сохранить оплату", exact: true }).click();
  await expect(detail.getByText(/^Результат:/)).toContainText("Оплатил");
}
test("Владелец подтверждает двух оплативших одного человека и возвращает последнее изменение", async ({ page, ledger: f }) => {
  const panel = await open(page); await panel.locator(".ledger-row").first().getByRole("button").click(); const detail = panel.getByRole("region", { name: "Выбранная заявка" });
  await expect(detail.getByText(/^Результат:/)).toContainText("Новая"); await detail.getByRole("button", { name: "Отметить запись", exact: true }).click(); await expect(detail.getByText(/^Результат:/)).toContainText("Записался");
  await pay(detail, f); await panel.locator(".ledger-row").nth(1).getByRole("button").click(); await expect(detail.getByText(/^Результат:/)).toContainText("Новая"); await pay(detail, f, true);
  await expect.poll(async () => (await f.pool.query("SELECT count(DISTINCT customer_id) people,count(*) paid FROM customer_ledger_leads WHERE owner_id=$1 AND status='paid'", [f.owner])).rows[0]).toEqual({ people: "1", paid: "2" });
  await expect(panel.locator(".statistics-totals")).toContainText("Оплатившие люди1");
  await page.reload(); await panel.getByLabel("Какие заявки показать").selectOption("true"); await expect(panel.locator(".ledger-row")).toHaveCount(2); await panel.locator(".ledger-row").nth(1).getByRole("button").click();
  await expect(detail.getByText(/^Результат:/)).toContainText("Оплатил"); await detail.getByRole("button", { name: "Отменить последнее изменение", exact: true }).click(); await expect(detail.getByText(/^Результат:/)).toContainText("Новая");
  await expect(detail.locator(".ledger-history")).toContainText("Возврат изменения"); await expect(detail.getByText("Событие Метрики не удаляется.", { exact: false })).toBeVisible();
  await expect(panel.getByText("Цена привлечения пока неизвестна", { exact: false })).toBeVisible();
  await expect(panel.locator(".statistics-totals").locator("div").nth(1).locator("dd")).toHaveText("1");
  await expect(detail.getByRole("button", { name: "Подтвердить оплату", exact: true })).toBeEnabled();
  await expect(panel.locator(".ledger-row").filter({ hasText: "Новая" })).toHaveCount(1);
  await mkdir("docs/screenshots", { recursive: true }); await panel.screenshot({ path: "docs/screenshots/customer-ledger-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 }); await panel.screenshot({ path: "docs/screenshots/customer-ledger-mobile.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});
test("Карточка и история объясняют смену номера и времени, неизменённое время не округляется", async ({ page, ledger: f }) => {
  const paidAt = new Date(Math.floor(Date.parse(f.paidAt) / 1000) * 1000 + 123).toISOString();
  await f.ledger.change(f.owner, f.business, { action: "confirm_paid", operationId: randomUUID(), leadId: f.leads[1]!, expectedRevision: 1, paidAt, customer: { reference: "клиент-17" } });
  const panel = await open(page); await panel.locator(".ledger-row").first().getByRole("button").click(); const detail = panel.getByRole("region", { name: "Выбранная заявка" });
  await expect(detail.locator(".ledger-current-person")).toHaveText("Номер клиента: клиент-17");
  async function correct(changeTime: boolean) {
    await detail.getByRole("button", { name: "Уточнить оплату", exact: true }).click();
    expect(await detail.getByLabel("Кто оплатил").inputValue()).not.toBe("reference"); await detail.getByLabel("Кто оплатил").selectOption("reference"); await detail.getByLabel("Номер клиента из вашей записи").fill("клиент-23");
    if (changeTime) await detail.getByLabel("Время оплаты (Москва)").fill(new Date(Date.parse(paidAt) + 10800000 + 2000).toISOString().slice(0, 19));
    await detail.getByLabel("Я проверил оплату в тестовом примере").check(); await detail.getByRole("button", { name: "Сохранить оплату", exact: true }).click(); await expect(detail.locator(".ledger-current-person")).toContainText("клиент-23");
    await expect(detail.getByRole("button", { name: "Отменить последнее изменение", exact: true })).toBeEnabled();
  }
  await correct(false); expect((await f.ledger.get(f.owner, f.business, f.leads[1]!)).paidAt).toBe(paidAt);
  await detail.getByRole("button", { name: "Отменить последнее изменение", exact: true }).click(); await expect(detail.locator(".ledger-current-person")).toContainText("клиент-17");
  await correct(true); await expect(detail.locator(".ledger-history li").first()).toContainText("Владелец уточнил оплату"); await expect(detail.locator(".ledger-history li").first()).toContainText("клиент-17"); await expect(detail.locator(".ledger-history li").first()).toContainText("клиент-23"); await expect(detail.locator(".ledger-history li").first()).toContainText("Время оплаты");
  await mkdir("docs/screenshots", { recursive: true }); await panel.screenshot({ path: "docs/screenshots/customer-payment-details.png" }); await page.setViewportSize({ width: 390, height: 844 }); await panel.screenshot({ path: "docs/screenshots/customer-payment-details-mobile.png" }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await detail.getByRole("button", { name: "Отменить последнее изменение", exact: true }).click(); await expect(detail.locator(".ledger-current-person")).toContainText("клиент-17"); expect((await f.ledger.get(f.owner, f.business, f.leads[1]!)).paidAt).toBe(paidAt);
});
test("Настоящие маршруты проверяют вход, режим, чужие данные и повтор команды", async ({ request, ledger: f }) => {
  const dates = { startsOn: new Date(Date.now() - 86400000).toISOString().slice(0, 10), endsOn: new Date().toISOString().slice(0, 10) }, params = new URLSearchParams({ businessId: f.business, testMode: "true", ...dates }), headers = { cookie: f.cookie, origin: app };
  for (const path of ["leads", "customers", "lead-history"]) expect((await request.get(`${app}/api/analytics/${path}?${params}`)).status()).toBe(401);
  expect((await request.get(`${app}/api/analytics/leads?${params}&businessId=${f.business}`, { headers })).status()).toBe(400);
  expect((await request.get(`${app}/api/analytics/customers?businessId=${f.other.business}&testMode=true`, { headers })).status()).toBe(404);
  expect((await request.get(`${app}/api/analytics/lead-history?businessId=${f.business}&testMode=true&leadId=${f.other.lead}`, { headers })).status()).toBe(404);
  expect((await request.get(`${app}/api/analytics/lead-history?businessId=${f.business}&testMode=false&leadId=${f.leads[0]}`, { headers })).status()).toBe(409);
  const body = { businessId: f.business, testMode: true, command: { action: "set_status", operationId: randomUUID(), leadId: f.leads[0], expectedRevision: 1, status: "booked" } };
  expect((await request.post(`${app}/api/analytics/leads`, { headers: { ...headers, origin: "https://other.example.test" }, data: body })).status()).toBe(403);
  const first = await request.post(`${app}/api/analytics/leads`, { headers, data: body }), repeat = await request.post(`${app}/api/analytics/leads`, { headers, data: body }); expect(first.status()).toBe(200); expect(await repeat.json()).toEqual(await first.json());
  expect((await request.post(`${app}/api/analytics/leads`, { headers, data: { ...body, command: { ...body.command, operationId: randomUUID(), status: "lost" } } })).status()).toBe(409);
  expect((await f.pool.query("SELECT count(*) FROM customer_ledger_changes WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
});
test("Потерянный ответ сохранения результата повторяет ту же команду без второй истории", async ({ page, ledger: f }) => {
  let lost = false; const commands: string[] = [];
  await page.route(`${app}/api/analytics/leads`, async route => { if (route.request().method() !== "POST") return route.continue(); commands.push(route.request().postData()!); if (!lost) { lost = true; const response = await route.fetch(); expect(response.status()).toBe(200); await route.abort(); } else await route.continue(); });
  const panel = await open(page); await panel.locator(".ledger-row").first().getByRole("button").click(); const detail = panel.getByRole("region", { name: "Выбранная заявка" });
  await detail.getByRole("button", { name: "Отметить запись", exact: true }).click(); await expect(detail.getByRole("button", { name: "Повторить сохранение результата" })).toBeVisible();
  await detail.getByRole("button", { name: "Повторить сохранение результата" }).click(); await expect(detail.getByText(/^Результат:/)).toContainText("Записался"); expect(commands).toHaveLength(2); expect(commands[0]).toBe(commands[1]);
  expect((await f.pool.query("SELECT count(*) FROM customer_ledger_changes WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
});
test("Код не исполняется в кабинете; потеря ответа, отключение и устаревание видны", async ({ page, context, ledger: f }) => {
  let lost = false; const commands: string[] = [];
  await page.route(`${app}/api/analytics/lead-collection`, async route => { if (route.request().method() !== "POST") return route.continue(); commands.push(route.request().postData()!); if (!lost) { lost = true; const response = await route.fetch(); expect(response.status()).toBe(200); await route.abort(); } else await route.continue(); });
  const panel = await open(page), installation = panel.getByLabel("Код для сайта", { exact: true }); await installation.locator("summary").first().click(); await installation.getByRole("button", { name: "Подготовить код", exact: true }).click();
  await installation.getByRole("button", { name: "Повторить сохранение кода" }).click(); const field = installation.getByLabel("Код для разработчика вашего сайта"); await expect(field).toBeVisible(); expect(commands[0]).toBe(commands[1]);
  expect((await f.pool.query("SELECT count(*) FROM lead_collection_sources WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1"); expect(await page.evaluate(() => typeof (window as unknown as { shturmanLead?: unknown }).shturmanLead)).toBe("undefined");
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: app }); await installation.getByRole("button", { name: "Скопировать код заявок" }).click();
  const copied = await page.evaluate(() => navigator.clipboard.readText()); expect(copied.replaceAll("\r\n", "\n")).toBe((await field.inputValue()).replaceAll("\r\n", "\n"));
  await installation.getByRole("button", { name: "Отключить этот код" }).click(); await expect(installation.getByText("Этот код отключён.", { exact: false })).toBeVisible(); await expect(field).toHaveCount(0);
  await installation.getByRole("button", { name: "Подготовить код", exact: true }).click(); await expect(field).toBeVisible();
  await f.pool.query("UPDATE businesses SET website='http://127.0.0.1:3215/changed' WHERE id=$1", [f.business]); await installation.getByRole("button", { name: "Обновить состояние кода" }).click(); await expect(installation.getByText("Сайт или подключение аналитики изменились.", { exact: false })).toBeVisible(); await expect(field).toHaveCount(0);
});
test("Ошибка чтения после замены скрывает старый код до подтверждения актуального состояния", async ({ page, ledger: f }) => {
  let posts = 0, failRead = true;
  await page.route(`${app}/api/analytics/lead-collection`, async route => { const response = await route.fetch(); expect(response.status()).toBe(200); posts++; await route.fulfill({ response }); });
  await page.route(`${app}/api/analytics/lead-collection?*`, async route => { if (posts === 2 && failRead) await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ message: "Временная ошибка чтения" }) }); else await route.continue(); });
  const panel = await open(page), installation = panel.getByLabel("Код для сайта", { exact: true }); await installation.locator("summary").first().click(); await installation.getByRole("button", { name: "Подготовить код", exact: true }).click();
  const field = installation.getByLabel("Код для разработчика вашего сайта"); await expect(field).toBeVisible(); const before = await field.inputValue();
  await installation.getByRole("button", { name: "Заменить код — прежний отключится", exact: true }).click(); await expect(installation.getByRole("alert")).toContainText("Временная ошибка чтения"); await expect(field).toHaveCount(0); await expect(installation.getByRole("button", { name: "Подготовить код", exact: true })).toBeDisabled();
  failRead = false; await installation.getByRole("button", { name: "Обновить состояние кода" }).click(); await expect(field).toBeVisible(); expect(await field.inputValue()).not.toBe(before); expect(posts).toBe(2);
  expect((await f.pool.query("SELECT count(*) FROM lead_collection_sources WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("2");
});
test("Поздний ответ настоящего режима не подменяет тестовую ленту", async ({ page, ledger: f }) => {
  let captured = false, release!: () => void; const held = new Promise<void>(resolve => { release = resolve; });
  await page.route(`${app}/api/analytics/leads?*`, async route => { expect(new URL(route.request().url()).searchParams.get("businessId")).toBe(f.business); if (new URL(route.request().url()).searchParams.get("testMode") === "false" && !captured) { captured = true; const response = await route.fetch(); await held; await route.fulfill({ response }).catch(() => {}); } else await route.continue(); });
  try {
    await page.goto(`${app}/dashboard/customers`); await expect.poll(() => captured).toBe(true); const panel = page.getByRole("region", { name: "Заявки и клиенты", exact: true }); await panel.getByLabel("Какие заявки показать").selectOption("true"); await expect(panel.locator(".ledger-row")).toHaveCount(2); release(); await expect(panel.locator(".ledger-row")).toHaveCount(2); await expect(panel.getByText("Тестовые данные.", { exact: false })).toBeVisible();
  } finally { release(); }
});
test("Все страницы заявок, людей и истории доступны владельцу", async ({ page, ledger: f }) => {
  test.setTimeout(240000);
  const occurredAt = new Date(Date.parse(f.paidAt) - 90000).toISOString();
  await customerPaginationFixture(f.pool, f.owner, f.business, f.leads[0]!, occurredAt, key);
  await page.goto(`${app}/dashboard/customers`); const panel = page.getByRole("region", { name: "Заявки и клиенты", exact: true }); await panel.getByLabel("Какие заявки показать").selectOption("true"); await expect(panel.locator(".ledger-row")).toHaveCount(50);
  await panel.getByRole("button", { name: "Ещё заявки", exact: true }).click(); await expect(panel.locator(".ledger-row")).toHaveCount(53); await panel.locator(".ledger-row").last().getByRole("button").click();
  const detail = panel.getByRole("region", { name: "Выбранная заявка" }); await expect(detail.locator(".ledger-history li")).toHaveCount(50);
  await detail.getByRole("button", { name: "Ещё изменения", exact: true }).click(); await expect(detail.locator(".ledger-history li")).toHaveCount(52);
  await detail.getByRole("button", { name: "Подтвердить оплату", exact: true }).click();
  await expect(detail.getByLabel("Кто оплатил").locator("option")).toHaveCount(51); await detail.getByRole("button", { name: "Ещё сохранённые номера", exact: true }).click(); await expect(detail.getByLabel("Кто оплатил").locator("option")).toHaveCount(52);
  await detail.getByLabel("Кто оплатил").selectOption({ label: "номер-страницы-0" });
  await detail.getByLabel("Время оплаты (Москва)").fill(new Date(Date.parse(f.paidAt) + 10800000).toISOString().slice(0, 19)); await detail.getByLabel("Я проверил оплату в тестовом примере").check(); await detail.getByRole("button", { name: "Сохранить оплату", exact: true }).click(); await expect(detail.getByText(/^Результат:/)).toContainText("Оплатил");
  expect((await f.pool.query("SELECT count(*) FROM customer_ledger_people WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("51");
});
test("Смена версии при продолжении истории возвращает владельца к последнему изменению", async ({ page, ledger: f }) => {
  await customerPaginationFixture(f.pool, f.owner, f.business, f.leads[0]!, new Date(Date.parse(f.paidAt) - 90000).toISOString(), key);
  await page.goto(`${app}/dashboard/customers`); const panel = page.getByRole("region", { name: "Заявки и клиенты", exact: true }); await panel.getByLabel("Какие заявки показать").selectOption("true"); await panel.getByRole("button", { name: "Ещё заявки", exact: true }).click(); await expect(panel.locator(".ledger-row")).toHaveCount(53); await panel.locator(".ledger-row").last().getByRole("button").click();
  const detail = panel.getByRole("region", { name: "Выбранная заявка" }); await expect(detail.locator(".ledger-history li")).toHaveCount(50);
  const current = await f.ledger.get(f.owner, f.business, f.leads[0]!); await f.ledger.change(f.owner, f.business, { action: "set_status", operationId: randomUUID(), leadId: current.id, expectedRevision: current.revision, status: "booked" });
  await detail.getByRole("button", { name: "Ещё изменения", exact: true }).click(); await expect(detail.locator(".ledger-history li")).toHaveCount(50); await expect(detail.locator(".ledger-history li").first()).toContainText("«Новая» → «Записался»");
  await detail.getByRole("button", { name: "Ещё изменения", exact: true }).click(); await expect(detail.locator(".ledger-history li")).toHaveCount(53);
});
test("Список и оплата доступны после отключения Метрики, старое изменение отвергается", async ({ page, ledger: f }) => {
  const panel = await open(page); await panel.locator(".ledger-row").first().getByRole("button").click(); const detail = panel.getByRole("region", { name: "Выбранная заявка" }); await expect(detail.getByText(/^Результат:/)).toContainText("Новая");
  const current = await f.ledger.get(f.owner, f.business, f.leads[1]!); await f.ledger.change(f.owner, f.business, { action: "set_status", operationId: randomUUID(), leadId: current.id, expectedRevision: current.revision, status: "lost" });
  await detail.getByRole("button", { name: "Отметить запись", exact: true }).click(); await expect(detail.getByRole("alert")).toContainText("Обращение уже изменилось"); await detail.getByRole("button", { name: "Обновить историю заявки" }).click(); await expect(detail.getByText(/^Результат:/)).toContainText("Не стал клиентом");
  await f.pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]); await pay(detail, f); expect((await f.ledger.get(f.owner, f.business, current.id)).status).toBe("paid");
});
