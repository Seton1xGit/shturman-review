import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { test as base, expect } from "@playwright/test";
import { Pool } from "pg";
import { encryptToken } from "../../src/server/auth/token-crypto";
import { createBusiness } from "../../src/server/businesses/store";
import { CampaignRegions } from "../../src/server/campaigns/regions";

// Real signed test session + PostgreSQL. Direct responses are fixture data, not a live ad account.
const test = base.extend<{ regions: { owner: string; businessId: string; calls: { action: string; operationId?: string }[] } }>({
  regions: async ({ page, context }, runFixture) => {
    const url = process.env.TEST_DATABASE_URL;
    if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Только отдельная тестовая база");
    const pool = new Pool({ connectionString: url, max: 3 });
    const owner = randomUUID(), businessId = randomUUID(), connectionId = randomUUID(), token = randomUUID();
    const config = { clientId: "regions-browser-fixture", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
    const calls: { action: string; operationId?: string }[] = [];
    try {
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Проверка регионов\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
      await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
      await createBusiness(pool, owner, { id: businessId, name: "Салон у дома", city: "Екатеринбург", services: "Маникюр и уход", website: "https://example.test", offer: "Уход за руками по записи" });
      const sealed = encryptToken(JSON.stringify({ accessToken: "browser-test-token" }), `${owner}:direct:tokens:${connectionId}`, config.encryptionKey);
      await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','browser-regions','RUB','CLIENT','connected',$3,now())", [owner, connectionId, sealed]);
      const signature = createHmac("sha256", "browser-fixture-secret-not-production-0000000").update(token).digest("base64");
      await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${signature}`), url: "http://127.0.0.1:3100", httpOnly: true, sameSite: "Lax" }]);
      const city = { GeoRegionId: 54, GeoRegionName: "Екатеринбург", ParentGeoRegionNames: { Items: ["Свердловская область", "Урал"] } };
      const other = { GeoRegionId: 123456, GeoRegionName: "Екатеринбург", ParentGeoRegionNames: { Items: ["Другая область из тестового ответа"] } };
      const service = new CampaignRegions(pool, config, async (_input, init) => {
        const selection = JSON.parse(String(init?.body)).params.SelectionCriteria;
        const regions = selection.RegionIds ? [city, other].filter(region => selection.RegionIds.includes(region.GeoRegionId)) : selection.Name === "НетТакогоГорода" ? [] : [city, other];
        return Response.json({ result: { GeoRegions: regions } });
      });
      await page.route("**/api/campaign-regions", async route => {
        if (route.request().method() !== "POST") return route.continue();
        const { action, ...input } = route.request().postDataJSON(); calls.push({ action, operationId: input.operationId });
        try {
          const result = action === "search" ? await service.search(owner, input.businessId, input.name) : await service.save(owner, input);
          await route.fulfill({ json: result });
        } catch (error) { await route.fulfill({ status: 409, json: { message: error instanceof Error ? error.message : "Ошибка проверки" } }); }
      });
      await runFixture({ owner, businessId, calls });
    } finally { await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); }
  },
});

test("Выбор различает одноимённые города и сохраняется после перезагрузки", async ({ page, regions }) => {
  await page.goto("/dashboard/preparation");
  const section = page.getByRole("region", { name: "Места показа для Салон у дома" });
  await expect(section.getByRole("button", { name: "Сохранить места показа" })).toBeDisabled();
  await section.getByLabel("Город или область").fill("Екатеринбург");
  expect(regions.calls).toHaveLength(0);
  await section.getByRole("button", { name: "Найти", exact: true }).click();
  await expect(section.getByRole("checkbox")).toHaveCount(2);
  await section.getByRole("checkbox", { name: "Екатеринбург Свердловская область · Урал" }).check();
  await section.getByRole("button", { name: "Сохранить места показа" }).click();
  await expect(section.getByText("Места показа сохранены. Реклама ещё не запущена.", { exact: true })).toBeVisible();
  await page.reload();
  await expect(section.getByRole("button", { name: "Убрать Екатеринбург" })).toBeVisible();
  const state = await page.request.get(`/api/campaign-regions?businessId=${regions.businessId}`);
  expect(state.ok()).toBe(true); expect((await state.json()).regions.map((region: { id: number }) => region.id)).toEqual([54]);
  const output = "work/screenshots";
  await mkdir(output, { recursive: true });
  await section.screenshot({ path: `${output}/shturman-regions-desktop.png` });
  await page.setViewportSize({ width: 390, height: 844 });
  await section.screenshot({ path: `${output}/shturman-regions-mobile.png` });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("Пустой поиск не подменяется страной и сохранение без выбора недоступно", async ({ page, regions }) => {
  await page.goto("/dashboard/preparation"); const section = page.getByRole("region", { name: "Места показа для Салон у дома" });
  await section.getByLabel("Город или область").fill("НетТакогоГорода");
  await section.getByRole("button", { name: "Найти", exact: true }).click();
  await expect(section.getByText("Ничего не нашли. Проверьте название города или области.")).toBeVisible();
  await expect(section.getByRole("checkbox")).toHaveCount(0);
  await expect(section.getByRole("button", { name: "Сохранить места показа" })).toBeDisabled(); expect(regions.calls.map(call => call.action)).toEqual(["search"]);
});

test("Чтение без входа и запись с другого сайта закрыты настоящим обработчиком", async ({ page, request, regions }) => {
  expect((await request.get(`/api/campaign-regions?businessId=${regions.businessId}`)).status()).toBe(401);
  expect((await page.request.post("/api/campaign-regions", { headers: { origin: "https://foreign.example.test" }, data: { action: "search", businessId: regions.businessId, name: "Москва" } })).status()).toBe(403);
  expect((await page.request.get(`/api/campaign-regions?businessId=${randomUUID()}`)).status()).toBe(404);
});
