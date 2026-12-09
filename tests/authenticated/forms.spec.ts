import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { test as base, expect } from "@playwright/test";
import { Pool } from "pg";
import { createBusiness } from "../../src/server/businesses/store";

// A real signed session in a separate test database. OAuth itself is NOT exercised.
const test = base.extend<{ owner: string }>({
  owner: async ({ context }, runFixture) => {
    const connectionString = process.env.TEST_DATABASE_URL;
    if (!connectionString || !new URL(connectionString).pathname.endsWith("_test")) throw new Error("Только отдельная тестовая база");
    const pool = new Pool({ connectionString, max: 2 });
    const owner = randomUUID(); const token = randomUUID();
    try {
      await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now())', [owner, "Проверка интерфейса", `${owner}@example.test`]);
      await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
      const signature = createHmac("sha256", "browser-fixture-secret-not-production-0000000").update(token).digest("base64");
      await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${signature}`), url: "http://127.0.0.1:3100", httpOnly: true, sameSite: "Lax" }]);
      await runFixture(owner);
    } finally {
      await pool.query('DELETE FROM "user" WHERE id=$1', [owner]);
      await pool.end();
    }
  },
});

test("Правила оценки рекламы понятны и не объявляют ещё не выполненное изменение", async ({ page, owner }) => {
  const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL, max: 2 });
  try { await createBusiness(pool, owner, { id: randomUUID(), name: "Проверочная студия", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" }); }
  finally { await pool.end(); }
  await page.goto("/dashboard/advertising");
  const panel = page.getByRole("region", { name: "Автоматическое управление рекламой" });
  await expect(panel.getByRole("heading", { name: "Как Штурман оценивает рекламу" })).toBeVisible();
  await expect(panel).toContainText("семи календарных дней");
  await expect(panel).toContainText("не меньше десяти новых клиентов");
  await expect(panel).toContainText("Сохранённых решений пока нет");
  await expect(panel).toContainText("Общий бюджет остаётся прежним");
  await mkdir("work/screenshots", { recursive: true });
  await panel.screenshot({ path: "work/screenshots/optimization-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(panel).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await panel.screenshot({ path: "work/screenshots/optimization-mobile.png" });
});

test("Описание и бюджет сохраняются через настоящий интерфейс", async ({ page, owner }) => {
  expect(owner).toBeTruthy();
  await page.goto("/dashboard/preparation");
  await page.getByLabel("Название бизнеса").fill("Проверочный салон");
  await page.getByLabel("Какие услуги вы предлагаете").fill("Маникюр и уход за руками");
  await page.getByLabel("Город и район обслуживания").fill("Екатеринбург, центр");
  await page.getByLabel("Сайт для обращений").fill("https://example.test");
  await page.getByLabel("Что предложите новым клиентам").fill("Маникюр с консультацией по уходу");
  await page.getByRole("button", { name: "Сохранить описание" }).click();
  await expect(page.getByRole("heading", { name: "Проверочный салон" })).toBeVisible();
  await page.getByLabel("Общий предел на период, ₽").fill("5000,50");
  await page.getByLabel("Начало", { exact: true }).fill("2030-01-01");
  await page.getByLabel("Окончание", { exact: true }).fill("2030-01-07");
  await page.getByRole("button", { name: "Сохранить бюджет" }).click();
  await expect(page.getByRole("heading", { name: "5 000,50 ₽" })).toBeVisible();
  await page.getByRole("navigation", { name: "Разделы кабинета" }).getByRole("link", { name: "История", exact: true }).click();
  await expect(page.getByRole("heading", { name: "История действий" })).toBeVisible();
  await page.getByRole("navigation", { name: "Разделы кабинета" }).getByRole("link", { name: "Подготовка", exact: true }).click();
  await expect(page.getByText("План периода сохранён. Расходы и изменения доступны в разделах «Результаты» и «История» после обновления данных.", { exact: true })).toBeVisible();
  const overview = await page.request.get("/api/businesses");
  expect(overview.ok()).toBe(true);
  const data = await overview.json();
  expect(data.budgets[0].limit_kopecks).toBe("500050");
  expect(data.budgets[0].status).toBe("draft");
  const controls = await page.request.get(`/api/campaigns/control?businessId=${data.businesses[0].id}`);
  expect(controls.ok()).toBe(true);
  expect(await controls.json()).toMatchObject({ operations: [], targets: [] });
  const forbiddenOverlap = await page.request.post(`/api/businesses/${data.businesses[0].id}/budgets`, {
    headers: { origin: "http://127.0.0.1:3100" },
    data: { id: randomUUID(), amountRubles: "1000", startsOn: "2030-01-02", endsOn: "2030-01-04" },
  });
  expect(forbiddenOverlap.status()).toBe(409);
  const foreignOrigin = await page.request.post("/api/businesses", {
    headers: { origin: "https://another-site.example.test" }, data: {},
  });
  expect(foreignOrigin.status()).toBe(403);
  const output = "work/screenshots";
  await mkdir(output, { recursive: true });
  await page.screenshot({ path: `${output}/shturman-budget-desktop.png`, fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.screenshot({ path: `${output}/shturman-budget-mobile.png`, fullPage: true });
  const dimensions = await page.evaluate(() => ({ content: document.documentElement.scrollWidth, viewport: window.innerWidth }));
  expect(dimensions.content).toBeLessThanOrEqual(dimensions.viewport);
  await page.getByRole("button", { name: "Выйти", exact: true }).click();
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
});

test("Ненастроенное подключение Директа понятно показано и защищено", async ({ page, owner }) => {
  expect(owner).toBeTruthy();
  await page.goto("/dashboard/connections");
  const section = page.getByRole("region", { name: "Подключение Яндекс Директа" });
  await expect(section.getByRole("heading", { name: "Яндекс Директ", exact: true })).toBeVisible();
  await expect(section.getByRole("button", { name: "Подключить Яндекс Директ", exact: true })).toBeDisabled();
  await expect(section.getByText("Подключение Директа ещё не настроено.", { exact: false })).toBeVisible();
  const state = await page.request.get("/api/connections/direct");
  expect(state.status()).toBe(200);
  expect(await state.json()).toEqual({ configured: false, connection: null, attempt: null });
  const unavailable = await page.request.post("/api/connections/direct", { headers: { Origin: "http://127.0.0.1:3100" }, data: { action: "begin" } });
  expect(unavailable.status()).toBe(503);
  const foreign = await page.request.post("/api/connections/direct", { headers: { Origin: "https://foreign.example.test" }, data: { action: "begin" } });
  expect(foreign.status()).toBe(403);
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.screenshot({ path: "work/screenshots/shturman-direct-desktop.png", fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(section.getByRole("button", { name: "Подключить Яндекс Директ", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await page.screenshot({ path: "work/screenshots/shturman-direct-mobile.png", fullPage: true });
});

test("Подделанная сессия не открывает личный кабинет", async ({ page, context, owner }) => {
  expect(owner).toBeTruthy();
  await context.addCookies([{ name: "better-auth.session_token", value: "forged.invalid", url: "http://127.0.0.1:3100", httpOnly: true }]);
  await page.goto("/dashboard/preparation");
  await expect(page).toHaveURL("http://127.0.0.1:3100/");
});


test("Черновик сохраняется, подтверждается и требует проверки после правки", async ({ page, owner }) => {
  expect(owner).toBeTruthy();
  const businessId=randomUUID(); const planId=randomUUID();
  const origin={origin:"http://127.0.0.1:3100"};
  const business=await page.request.post("/api/businesses",{headers:origin,data:{id:businessId,name:"Салон Уход",services:"Маникюр и уход за руками",city:"Екатеринбург",website:"https://example.org/booking",offer:"Условия и запись на сайте."}});
  expect(business.status()).toBe(201);
  expect((await page.request.post(`/api/businesses/${businessId}/budgets`,{headers:origin,data:{id:planId,amountRubles:"5000",startsOn:"2030-01-01",endsOn:"2030-01-07"}})).status()).toBe(201);
  await page.goto("/dashboard/preparation");
  const form=page.getByRole("form",{name:"Черновик для Салон Уход"});
  await form.getByLabel("Заголовки — по одному на строку").fill("Маникюр и уход\nЗапись в салон");
  await form.getByLabel("Тексты — по одному на строку").fill("Уход за руками. Условия на сайте.");
  await expect(page.getByRole("complementary",{name:"Пример объявления"})).toContainText("Маникюр и уход — Запись в салон");
  await form.getByRole("button",{name:"Сохранить черновик",exact:true}).click();
  await expect(form.getByRole("button",{name:"Подтвердить тексты",exact:true})).toBeEnabled();
  await page.reload();
  await expect(form.getByLabel("Тексты — по одному на строку")).toHaveValue("Уход за руками. Условия на сайте.");
  const saved=await (await page.request.get("/api/campaign-drafts")).json();
  expect(saved).toHaveLength(1);
  expect(saved[0].status).toBe("draft");
  expect((await page.request.post("/api/campaign-drafts",{headers:{origin:"https://foreign.example.org"},data:{action:"approve",id:saved[0].id,operationId:randomUUID(),expectedRevision:saved[0].revision}})).status()).toBe(403);
  await form.getByRole("button",{name:"Подтвердить тексты",exact:true}).click();
  await expect(page.getByText("Тексты подтверждены",{exact:true})).toBeVisible();
  await expect(page.getByRole("button",{name:"Запуск пока недоступен"})).toBeDisabled();
  await form.getByLabel("Тексты — по одному на строку").fill("Маникюр по записи. Подробности на сайте.");
  await expect(form.getByRole("button",{name:"Подтвердить тексты",exact:true})).toBeDisabled();
  await form.getByRole("button",{name:"Сохранить черновик",exact:true}).click();
  await expect(form.getByRole("button",{name:"Подтвердить тексты",exact:true})).toBeEnabled();
  const updated=await (await page.request.get("/api/campaign-drafts")).json();
  expect(updated[0]).toMatchObject({status:"draft",revision:3});
  const output="work/screenshots";
  await mkdir(output,{recursive:true});
  await page.screenshot({path:`${output}/shturman-draft-desktop.png`,fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await page.screenshot({path:`${output}/shturman-draft-mobile.png`,fullPage:true});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});


test("Аналитика показывает подключение без ключей и удаляет только свой доступ", async ({ page, owner }) => {
  const businessId=randomUUID(); const connectionId=randomUUID();
  const origin={origin:"http://127.0.0.1:3100"};
  expect((await page.request.post("/api/businesses",{headers:origin,data:{id:businessId,name:"Салон аналитики",services:"Маникюр и уход",city:"Екатеринбург",website:"https://analytics.example.test",offer:"Запись на сайте"}})).status()).toBe(201);
  // Seed a test connection, never a real provider token. Removal exercises the real service and database.
  const pool=new Pool({connectionString:process.env.TEST_DATABASE_URL});
  try {
    await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,verified_at) VALUES($1,$2,$3,12345,'Счётчик салона','analytics.example.test','Europe/Moscow','own','connected','fixture-encrypted-test-only',now())",[businessId,owner,connectionId]);
  } finally { await pool.end(); }
  await page.goto("/dashboard/connections");
  const section=page.getByRole("region",{name:"Подключение аналитики",exact:true});
  await expect(section).toContainText("Счётчик салона");
  await expect(section).toContainText("Приём обращений пока не проверен.");
  await expect(section.getByRole("button",{name:"Обновить подключение аналитики",exact:true})).toBeDisabled();
  const response=await page.request.get(`/api/connections/metrika?businessId=${businessId}`);
  expect(response.status()).toBe(200);
  expect(JSON.stringify(await response.json())).not.toContain("fixture-encrypted-test-only");
  expect((await page.request.post("/api/connections/metrika",{headers:{origin:"https://foreign.example.test"},data:{action:"disconnect",businessId}})).status()).toBe(403);
  await page.setViewportSize({width:1280,height:1000});
  await page.screenshot({path:"work/screenshots/shturman-metrika-desktop.png",fullPage:true});
  await page.setViewportSize({width:390,height:844});
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:"work/screenshots/shturman-metrika-mobile.png",fullPage:true});
  await section.getByRole("button",{name:"Удалить доступ к аналитике",exact:true}).click();
  await expect(section).toContainText("Доступ удалён из сервиса.");
  const removed=await page.request.get(`/api/connections/metrika?businessId=${businessId}`);
  expect((await removed.json()).connection.status).toBe("disconnected");
});


test("Код аналитики защищён входом и не выдаётся при незавершённой настройке",async({page,context,owner})=>{
  expect(owner).toBeTruthy();
  const invalid=await page.request.get("/api/analytics/installation?businessId=invalid");
  expect(invalid.status()).toBe(400);
  const unavailable=await page.request.get(`/api/analytics/installation?businessId=${randomUUID()}`);
  expect(unavailable.status()).toBe(503);
  expect(unavailable.headers()["cache-control"]).toBe("no-store");
  expect(await unavailable.json()).toEqual({message:"Подключение Метрики ещё не настроено"});
  await context.clearCookies();
  const guest=await page.request.get(`/api/analytics/installation?businessId=${randomUUID()}`);
  expect(guest.status()).toBe(401);
  expect(await guest.json()).toEqual({message:"Войдите через Яндекс"});
});
