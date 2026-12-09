import { expect, test } from "@playwright/test";

test("Первый экран объясняет запуск и честно показывает незавершённое подключение", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("Вы занимаетесь");
  await expect(page.getByRole("button", { name: "Войти через Яндекс" })).toBeDisabled();
  await expect(page.getByText("Вход пока недоступен.", { exact: false })).toBeVisible();
  await page.getByRole("link", { name: "Как это работает" }).click();
  await expect(page).toHaveURL(/#how-it-works$/);
});

test("Личный кабинет без входа недоступен", async ({ page }) => {
  await page.goto("/dashboard");
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
});

test("Первый экран помещается на мобильном устройстве", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const dimensions = await page.evaluate(() => ({ width: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(dimensions.width).toBeLessThanOrEqual(dimensions.viewport);
});
