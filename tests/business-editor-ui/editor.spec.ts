import { test as base, expect } from "@playwright/test";
import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { createBusiness } from "../../src/server/businesses/store";

const test = base.extend<{ owner: { id: string; business: string; pool: Pool } }>({ owner: async ({ context }, run) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  const pool = new Pool({ connectionString: url, max: 3 }), id = randomUUID(), business = randomUUID(), token = randomUUID();
  try {
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Тест редактора\',$2,false,now(),now())', [id, `${id}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, id]);
    await createBusiness(pool, id, { id: business, name: "Студия йоги", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
    const secret = "api-connection-ui-fixture-not-production-0000000";
    await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`), url: "http://127.0.0.1:3232", httpOnly: true, sameSite: "Lax" }]);
    await run({ id, business, pool });
  } finally { await pool.query('DELETE FROM "user" WHERE id=$1', [id]); await pool.end(); }
} });

test("владелец меняет пять полей; описание и история остаются после обновления", async ({ page, owner }) => {
  const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
  await page.setViewportSize({ width: 1440, height: 1100 }); await page.goto("/dashboard/preparation");
  await page.getByRole("button", { name: "Изменить описание", exact: true }).click();
  const form = page.getByRole("form", { name: "Изменение описания бизнеса", exact: true });
  await expect(form.getByLabel("Название бизнеса", { exact: true })).toHaveValue("Студия йоги");
  await form.getByLabel("Название бизнеса", { exact: true }).fill("Новая студия йоги");
  await form.getByLabel("Какие услуги вы предлагаете").fill("Йога и мягкая растяжка");
  await form.getByLabel("Город и район обслуживания").fill("Казань, центр");
  await form.getByLabel("Сайт для обращений").fill("https://new.example.test");
  await form.getByLabel("Что предложите новым клиентам").fill("Первое занятие по записи");
  await mkdir("work/editor-screenshots", { recursive: true });
  await page.screenshot({ path: "work/editor-screenshots/editor-desktop.png", animations: "disabled" });
  await form.getByRole("button", { name: "Сохранить изменения", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Новая студия йоги", exact: true })).toBeVisible();
  await expect(page.getByText("Описание сохранено. Объявления не переписаны. Показы не запускались.", { exact: true })).toBeVisible();
  await page.reload(); await expect(page.getByRole("heading", { name: "Новая студия йоги", exact: true })).toBeVisible();
  await page.getByRole("navigation", { name: "Разделы кабинета" }).getByRole("link", { name: "История", exact: true }).click();
  await expect(page.locator("#activity-history")).toContainText("Изменено описание бизнеса: название, услуги, город и район, сайт, предложение клиентам.");
  expect((await owner.pool.query("SELECT name,city,website FROM businesses WHERE id=$1", [owner.business])).rows[0]).toEqual({ name: "Новая студия йоги", city: "Казань, центр", website: "https://new.example.test" });
  expect(errors).toEqual([]);
});

test("старое окно показывает конфликт и загружает изменения другого окна", async ({ page, context, owner }) => {
  void owner; const second = await context.newPage();
  try {
    for (const window of [page, second]) { await window.goto("/dashboard/preparation"); await window.getByRole("button", { name: "Изменить описание", exact: true }).click(); await expect(window.getByLabel("Название бизнеса", { exact: true })).toHaveValue("Студия йоги"); }
    await page.getByLabel("Название бизнеса", { exact: true }).fill("Первое окно"); await page.getByRole("button", { name: "Сохранить изменения", exact: true }).click();
    await expect(page.getByRole("heading", { name: "Первое окно", exact: true })).toBeVisible();
    await second.getByLabel("Название бизнеса", { exact: true }).fill("Устаревшее окно"); await second.getByRole("button", { name: "Сохранить изменения", exact: true }).click();
    await expect(second.getByRole("status").filter({ hasText: "Описание изменилось в другой вкладке" })).toBeVisible();
    await expect(second.getByRole("button", { name: "Сохранить изменения", exact: true })).toBeDisabled();
    await second.getByRole("button", { name: "Обновить данные", exact: true }).click();
    await expect(second.getByLabel("Название бизнеса", { exact: true })).toHaveValue("Первое окно");
  } finally { await second.close(); }
});

test("на телефоне поля помещаются; отмена не меняет бизнес", async ({ page, owner }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto("/dashboard/preparation");
  await page.getByRole("button", { name: "Изменить описание", exact: true }).click();
  const form = page.getByRole("form", { name: "Изменение описания бизнеса", exact: true });
  await form.getByLabel("Название бизнеса", { exact: true }).fill("Не сохранять");
  await form.scrollIntoViewIfNeeded();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await mkdir("work/editor-screenshots", { recursive: true });
  await page.screenshot({ path: "work/editor-screenshots/editor-mobile.png", animations: "disabled" });
  await form.getByRole("button", { name: "Отмена", exact: true }).click(); await expect(form).toHaveCount(0);
  expect((await owner.pool.query("SELECT name FROM businesses WHERE id=$1", [owner.business])).rows[0].name).toBe("Студия йоги");
});
