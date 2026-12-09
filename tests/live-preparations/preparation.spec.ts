import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { test as base, expect } from "@playwright/test";
import { Pool } from "pg";
import { migrate } from "../../src/server/migrations";
import { createBusiness, createBudget } from "../../src/server/businesses/store";
import { saveDraft, approveDraft } from "../../src/server/campaigns/drafts";
import { encryptToken } from "../../src/server/auth/token-crypto";
import { CampaignPreparationWorker } from "../../src/server/campaigns/preparation-worker";
import { claimJob, finishBudgetReview } from "../../src/server/jobs/store";
import { preparationDirectProvider } from "../helpers/preparation-direct-provider";

const address = "http://127.0.0.1:3210", ownersSecret = "preparations-browser-fixture-no-production-0000000";
const test = base.extend<{ data: { pool: Pool; owner: string; businessId: string; planId: string } }>({ data: async ({ context }, runFixture) => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: database, max: 3 }), owner = `preparation-browser-${randomUUID()}`, token = randomUUID(), businessId = randomUUID(), planId = randomUUID();
  try {
    await migrate(pool, process.env.AUTH_SECRET ?? "");
    if ((await pool.query("SELECT 1 FROM jobs WHERE state IN ('pending','running') LIMIT 1")).rowCount) throw Error("Для проверки нужна новая отдельная тестовая база без прежней очереди.");
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Проверка экрана\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
    await createBusiness(pool, owner, { id: businessId, name: "Тестовые данные — студия йоги", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Занятия по записи" });
    const date = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
    await createBudget(pool, owner, businessId, { id: planId, amountRubles: "10000", startsOn: date(2), endsOn: date(8) });
    const draftId = randomUUID(), draft = await saveDraft(pool, owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Йога для начинающих"], texts: ["Занятия по записи на сайте."], href: "https://example.test" } });
    await approveDraft(pool, owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
    const connectionId = randomUUID(), envelope = encryptToken(JSON.stringify({ accessToken: "browser-fixture-no-real-provider" }), `${owner}:direct:tokens:${connectionId}`, Buffer.alloc(32, 7).toString("base64"));
    await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','financial-draft-fixture','RUB','CLIENT','connected',$3,now())", [owner, connectionId, envelope]);
    await pool.query("INSERT INTO business_direct_regions(business_id,owner_id,revision,connection_version,regions) SELECT $1,$2,1,publication_version,$3 FROM direct_connections WHERE owner_id=$2", [businessId, owner, JSON.stringify([{ id: 54, name: "Екатеринбург", parents: [] }])]);
    await pool.query("INSERT INTO metrika_connections(business_id,owner_id,id,counter_id,counter_name,site,time_zone_name,permission,status,tokens_envelope,verified_at) VALUES($1,$2,$3,123,'Тестовый счётчик','https://example.test','Europe/Moscow','own','connected','private-browser-fixture',now())", [businessId, owner, randomUUID()]);
    const signature = createHmac("sha256", ownersSecret).update(token).digest("base64");
    await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${signature}`), url: address, httpOnly: true, sameSite: "Lax" }]);
    await mkdir("work/preparation-ui", { recursive: true });
    await runFixture({ pool, owner, businessId, planId });
  } finally { await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); }
} });

test("Настоящая кнопка сохраняет задачу, повторное открытие её не дублирует", async ({ page, data }) => {
  await page.goto("/dashboard/preparation"); const panel = page.getByRole("region", { name: "Подготовка рекламы", exact: true });
  await expect(panel.getByRole("button", { name: "Проверить и подготовить" })).toBeEnabled();
  await panel.screenshot({ path: "work/preparation-ui/real-ready-to-prepare.png" });
  await panel.getByRole("button", { name: "Проверить и подготовить" }).click();
  await expect(panel.getByText("Задача принята", { exact: true })).toBeVisible();
  await panel.screenshot({ path: "work/preparation-ui/real-queued-desktop.png" });
  await page.reload(); await expect(panel.getByText("Задача принята", { exact: true })).toBeVisible();
  expect((await data.pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [data.owner])).rows[0].count).toBe(1);
  expect((await data.pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [data.planId])).rows[0].reserved_kopecks).toBe("0");
  await panel.getByRole("button", { name: "Отменить подготовку" }).click();
  await expect(panel.getByText("Подготовка отменена", { exact: true })).toBeVisible();
});

test("Полный путь: настоящая кнопка, очередь, расчёт, обработчик и готовность всех каналов", async ({ page, data }) => {
  // The runner reaches PostgreSQL through SSH; the production worker runs beside it.
  test.setTimeout(360000);
  await page.goto("/dashboard/preparation"); const panel = page.getByRole("region", { name: "Подготовка рекламы", exact: true });
  await panel.getByRole("button", { name: "Проверить и подготовить" }).click();
  await expect(panel.getByText("Задача принята", { exact: true })).toBeVisible();
  let job = await claimJob(data.pool);
  if (job?.kind === "budget_review") { await finishBudgetReview(data.pool, job); job = await claimJob(data.pool); }
  if (!job || job.kind !== "campaign_prepare" || job.owner_id !== data.owner) throw Error("Expected the real preparation job");
  const provider = preparationDirectProvider();
  const worker = new CampaignPreparationWorker(data.pool, { clientId: "preparation-browser-fixture", clientSecret: "fixture-no-real-provider", encryptionKey: Buffer.alloc(32, 7).toString("base64") }, provider.fetcher);
  expect(await worker.run(job)).toBe(true);
  await expect(panel.getByText("Черновики готовы", { exact: true })).toBeVisible();
  await expect(panel.getByText("8 из 8 шагов подтверждены", { exact: true })).toBeVisible();
  await expect(panel.getByText("Перед платными показами", { exact: true })).toBeVisible();
  expect(provider.ads).toHaveLength(2); expect(provider.campaigns).toHaveLength(2);
  expect((await data.pool.query("SELECT reserved_kopecks FROM budget_plans WHERE id=$1", [data.planId])).rows[0].reserved_kopecks).toBe("1000000");
  await panel.screenshot({ path: "work/preparation-ui/real-application-controlled-api-ready.png" });
});

test("Потерянный HTTP-ответ после записи повторяется с тем же ключом без второй задачи", async ({ page, data }) => {
  let first = true; const keys: string[] = [];
  await page.route("**/api/campaigns/preparation", async route => {
    if (route.request().method() !== "POST") return route.continue();
    keys.push(route.request().postDataJSON().operationId);
    if (first) { first = false; expect((await route.fetch()).status()).toBe(202); await route.abort("failed"); }
    else await route.continue();
  });
  await page.goto("/dashboard/preparation"); const panel = page.getByRole("region", { name: "Подготовка рекламы", exact: true });
  await panel.getByRole("button", { name: "Проверить и подготовить" }).click();
  await panel.getByRole("button", { name: "Повторить запрос" }).click();
  await expect(panel.getByText("Задача принята", { exact: true })).toBeVisible(); expect(keys).toHaveLength(2); expect(keys[0]).toBe(keys[1]);
  expect((await data.pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [data.owner])).rows[0].count).toBe(1);
});

test("Поздний повтор отмены не заменяет уже прочитанную новую подготовку", async ({ page, data }) => {
  await page.goto("/dashboard/preparation"); const panel = page.getByRole("region", { name: "Подготовка рекламы", exact: true });
  await panel.getByRole("button", { name: "Проверить и подготовить" }).click();
  await expect(panel.getByText("Задача принята", { exact: true })).toBeVisible();
  let first = true;
  await page.route("**/api/campaigns/preparation", async route => {
    if (route.request().method() !== "POST" || route.request().postDataJSON().action !== "cancel") return route.continue();
    if (first) { first = false; expect((await route.fetch()).status()).toBe(202); await route.abort("failed"); }
    else await route.continue();
  });
  await panel.getByRole("button", { name: "Отменить подготовку" }).click();
  await expect(panel.getByRole("button", { name: "Повторить запрос" })).toBeVisible();
  const revision = (await data.pool.query("SELECT revision FROM campaign_drafts WHERE plan_id=$1", [data.planId])).rows[0].revision;
  const created = await page.request.post("/api/campaigns/preparation", { headers: { Origin: address },
    data: { action: "prepare", planId: data.planId, expectedDraftRevision: revision, operationId: randomUUID() } });
  expect(created.status()).toBe(202); const next = (await created.json()).preparation.id;
  await page.waitForResponse(async response => response.request().method() === "GET" && response.url().includes("/api/campaigns/preparation?") && (await response.json()).preparation?.id === next);
  await panel.evaluate(element => {
    const target = window as typeof window & { sawOldCancellation?: boolean }; target.sawOldCancellation = false;
    new MutationObserver(() => { if (element.querySelector(".preparation-summary strong")?.textContent === "Подготовка отменена") target.sawOldCancellation = true; }).observe(element, { childList: true, subtree: true });
  });
  await panel.getByRole("button", { name: "Повторить запрос" }).click();
  await expect(panel.getByRole("button", { name: "Повторить запрос" })).toHaveCount(0);
  expect(await page.evaluate(() => (window as typeof window & { sawOldCancellation?: boolean }).sawOldCancellation)).toBe(false);
  await expect(panel.getByText("Задача принята", { exact: true })).toBeVisible();
});

test("Тестовые состояния готовности, внимания и отмены понятны на узком экране", async ({ page, data }) => {
  const value = { id: randomUUID(), planId: data.planId, state: "drafts_ready", reason: "Тестовые данные: все черновики проверены. Показы не запущены.", updatedAt: new Date().toISOString(), progress: { completed: 8, total: 8 }, reservedKopecks: "1000000", canRetry: true, canCancel: true, canSpend: false, blockers: [], paidRequirements: ["Проверить код сайта.", "Подтвердить данные рекламодателя.", "Подтвердить условия оплаты."] };
  await page.route("**/api/campaigns/preparation?*", route => route.fulfill({ json: { preparation: value } }));
  await page.goto("/dashboard/preparation"); const panel = page.getByRole("region", { name: "Подготовка рекламы", exact: true });
  await expect(panel.getByText("Черновики готовы", { exact: true })).toBeVisible();
  await expect(panel.getByText("Перед платными показами", { exact: true })).toBeVisible();
  await panel.screenshot({ path: "work/preparation-ui/synthetic-drafts-ready-desktop.png" });
  await page.setViewportSize({ width: 390, height: 844 });
  await panel.screenshot({ path: "work/preparation-ui/synthetic-drafts-ready-mobile.png" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  value.state = "attention"; value.reason = "Тестовые данные: результат нужно проверить повторно."; value.progress.completed = 3;
  await page.reload(); await expect(panel.getByText("Нужна проверка", { exact: true })).toBeVisible();
  await panel.screenshot({ path: "work/preparation-ui/synthetic-attention-mobile.png" });
  value.state = "cancelled"; value.canCancel = false; value.canRetry = false;
  await page.reload(); await expect(panel.getByText("Подготовка отменена", { exact: true })).toBeVisible();
  await panel.screenshot({ path: "work/preparation-ui/synthetic-cancelled-mobile.png" });
});

test("Явный отказ оставляет обычные действия, а ошибочный ответ не показывает внутренние поля", async ({ page, data }) => {
  await page.route("**/api/campaigns/preparation", route => route.fulfill({ status: 409, json: { message: "Период не подходит. Сохраните новый бюджет." } }));
  await page.goto("/dashboard/preparation"); const panel = page.getByRole("region", { name: "Подготовка рекламы", exact: true });
  await panel.getByRole("button", { name: "Проверить и подготовить" }).click();
  await expect(panel.getByRole("alert")).toContainText("Период не подходит");
  await expect(panel.getByRole("button", { name: "Проверить и подготовить" })).toBeVisible();
  await page.unroute("**/api/campaigns/preparation");
  await page.route("**/api/campaigns/preparation", route => route.fulfill({ json: { preparation: { planId: data.planId, snapshot: "internal-private-data" } } }));
  await panel.getByRole("button", { name: "Проверить и подготовить" }).click();
  await expect(panel.getByRole("alert")).toContainText("Получен неполный ответ");
  await expect(panel).not.toContainText("internal-private-data"); await expect(panel).not.toContainText("Zod");
});

test("После сохранённого бюджета доступно создание следующего периода", async ({ page, data }) => {
  await page.goto("/dashboard/preparation"); await page.getByText("Добавить рекламный период", { exact: true }).click();
  const form = page.getByRole("form", { name: "Бюджет на период" }), date = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  await form.getByLabel("Общий предел на период, ₽").fill("7000");
  await form.getByLabel("Начало", { exact: true }).fill(date(10)); await form.getByLabel("Окончание", { exact: true }).fill(date(16));
  await form.getByRole("button", { name: "Сохранить бюджет", exact: true }).click();
  await expect(page.getByRole("region", { name: "Подготовка рекламы", exact: true })).toHaveCount(2);
  expect((await data.pool.query("SELECT count(*)::int count FROM budget_plans WHERE owner_id=$1", [data.owner])).rows[0].count).toBe(2);
});
