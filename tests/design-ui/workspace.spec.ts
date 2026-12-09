import { test as base, expect } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { createBusiness, createBudget } from "../../src/server/businesses/store";

const test = base.extend<{ owner: { id: string; pool: Pool } }>({ owner: async ({ context }, run) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  const pool = new Pool({ connectionString: url, max: 3 }), id = randomUUID(), token = randomUUID();
  try {
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Иван — тестовый профиль\',$2,false,now(),now())', [id, `${id}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, id]);
    const secret = "api-connection-ui-fixture-not-production-0000000";
    await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`), url: "http://127.0.0.1:3232", httpOnly: true, sameSite: "Lax" }]);
    await run({ id, pool });
  } finally { await pool.query('DELETE FROM "user" WHERE id=$1', [id]); await pool.end(); }
} });

test("новый владелец видит настоящие состояния, переходит по меню и сохраняет описание", async ({ page, owner }) => {
  void owner;
  await page.setViewportSize({ width: 1440, height: 1100 });
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.goto("/dashboard");
  await expect(page.getByRole("heading", { level: 1, name: "Реклама вашего бизнеса" })).toBeVisible();
  const facts = page.getByLabel("Сохранённые настройки");
  await expect(facts).toContainText("Не заполнено"); await expect(facts).toContainText("Не подключён"); await expect(facts).toContainText("Не задан");
  await expect(facts).not.toContainText("₽");
  await page.waitForLoadState("networkidle"); await mkdir("work/design-screenshots", { recursive: true });
  await page.screenshot({ path: "work/design-screenshots/new-owner-desktop.png", animations: "disabled" });
  const nav = page.getByRole("navigation", { name: "Разделы кабинета" });
  await nav.getByRole("link", { name: "Результаты", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/results$/); await expect(page.getByRole("heading", { name: "Результатов пока нет", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Результаты", exact: true })).toHaveAttribute("aria-current", "page");
  await nav.getByRole("link", { name: "Подготовка", exact: true }).click();
  const form = page.getByRole("form", { name: "Описание бизнеса", exact: true });
  await form.getByLabel("Название бизнеса", { exact: true }).fill("Тестовая студия йоги");
  await form.getByLabel("Какие услуги вы предлагаете").fill("Йога для начинающих");
  await form.getByLabel("Город и район обслуживания").fill("Екатеринбург");
  await form.getByLabel("Сайт для обращений").fill("https://example.test");
  await form.getByLabel("Что предложите новым клиентам").fill("Занятия по записи");
  await form.getByRole("button", { name: "Сохранить описание", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Тестовая студия йоги", exact: true })).toBeVisible();
  await nav.getByRole("link", { name: "Обзор", exact: true }).click();
  await expect(facts).toContainText("Описание сохранено"); expect(errors).toEqual([]);
});

test("на телефоне сохранённый бюджет не изображает расходы и меню доступно без переполнения", async ({ page, owner }) => {
  const business = randomUUID();
  await createBusiness(owner.pool, owner.id, { id: business, name: "Тестовая студия йоги", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
  await createBudget(owner.pool, owner.id, business, { id: randomUUID(), amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto("/dashboard");
  await expect(page.getByLabel("Сохранённые настройки")).toContainText("Период сохранён");
  await page.waitForLoadState("networkidle"); await mkdir("work/design-screenshots", { recursive: true });
  await page.screenshot({ path: "work/design-screenshots/business-mobile.png", animations: "disabled" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const nav = page.getByRole("navigation", { name: "Разделы кабинета" });
  await nav.getByRole("link", { name: "Подключения", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/connections$/); await expect(page.getByRole("region", { name: "Подключение Яндекс Директа", exact: true })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Подключения", exact: true })).toHaveAttribute("aria-current", "page");
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "work/design-screenshots/connections-mobile.png", animations: "disabled" });
});

test("разделы имеют отдельные адреса, прямой вход, обновление и историю переходов", async ({ page, owner }) => {
  void owner;
  const sections = [
    { label: "Обзор", href: "/dashboard", id: "workspace-overview" },
    { label: "Подготовка", href: "/dashboard/preparation", id: "business-setup" },
    { label: "Реклама", href: "/dashboard/advertising", id: "campaign-management" },
    { label: "Результаты", href: "/dashboard/results", id: "campaign-results" },
    { label: "Клиенты", href: "/dashboard/customers", id: "business-customers" },
    { label: "Подключения", href: "/dashboard/connections", id: "direct-connection" },
    { label: "История", href: "/dashboard/history", id: "activity-history" },
  ];
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1100 });
  page.on("response", response => { if (new URL(response.url()).pathname.startsWith("/_next/static/") && !response.ok()) errors.push(`Файл интерфейса: ${response.status()} ${new URL(response.url()).pathname}`); });
  await mkdir("work/dashboard-pages-screenshots", { recursive: true });
  for (const section of sections) {
    await page.goto(section.href);
    const nav = page.getByRole("navigation", { name: "Разделы кабинета" });
    await expect(nav.getByRole("link", { name: section.label, exact: true })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("main").locator("section.workspace-section, section.workspace-overview")).toHaveCount(1);
    await expect(page.locator(`#${section.id}`)).toBeVisible();
    await expect(page.getByRole("heading", { level: 1 })).toHaveCount(1);
    for (const other of sections.filter(item => item.id !== section.id)) await expect(page.locator(`#${other.id}`)).toHaveCount(0);
    await page.reload(); await expect(page.locator(`#${section.id}`)).toBeVisible();
    await page.screenshot({ path: `work/dashboard-pages-screenshots/${section.id}-desktop.png`, fullPage: true, animations: "disabled" });
    await page.setViewportSize({ width: 390, height: 844 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await expect(page.locator(`#${section.id}`)).toBeVisible();
    await page.screenshot({ path: `work/dashboard-pages-screenshots/${section.id}-mobile.png`, fullPage: true, animations: "disabled" });
    await page.setViewportSize({ width: 1440, height: 1100 });
  }
  await page.getByRole("navigation").getByRole("link", { name: "Результаты", exact: true }).click();
  await expect(page).toHaveURL(/\/dashboard\/results$/);
  await page.goBack(); await expect(page).toHaveURL(/\/dashboard\/history$/);
  await page.goForward(); await expect(page).toHaveURL(/\/dashboard\/results$/);
  const missing = await page.goto("/dashboard/unknown-section");
  expect(missing?.status()).toBe(404);
  expect(errors).toEqual([]);
});

test("каждый раздел защищён входом", async ({ page, context, owner }) => {
  void owner; await context.clearCookies();
  for (const section of ["", "/preparation", "/advertising", "/results", "/customers", "/connections", "/history"]) {
    await page.goto(`/dashboard${section}`);
    await expect(page).toHaveURL("http://127.0.0.1:3232/");
    await expect(page.getByRole("navigation", { name: "Разделы кабинета" })).toHaveCount(0);
  }
});

test("клавиатура переводит фокус к содержимому, главная страница сохраняет вход", async ({ page, owner }) => {
  void owner;
  await page.setViewportSize({ width: 1440, height: 1000 }); await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Вы занимаетесь");
  await mkdir("work/design-screenshots", { recursive: true });
  await page.screenshot({ path: "work/design-screenshots/landing-desktop.png", animations: "disabled" });
  await page.goto("/dashboard"); await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "К содержимому", exact: true })).toBeFocused();
  await page.keyboard.press("Enter"); await expect(page.getByRole("main")).toBeFocused();
});
