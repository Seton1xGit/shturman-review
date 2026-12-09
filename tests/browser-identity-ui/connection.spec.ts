import { createHmac, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { Pool } from "pg";
import { test as base, expect, type Page, type Locator } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { encryptToken } from "../../src/server/auth/token-crypto";

const app = "http://127.0.0.1:3225", secret = "browser-identity-ui-fixture-not-production-0000000", key = Buffer.alloc(32, 104).toString("base64");
const test = base.extend<{ owner: string }>({ owner: async ({ context }, run) => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: url, max: 3 }), owner = randomUUID(), connection = randomUUID(), token = randomUUID();
  try {
    await migrate(pool, process.env.AUTH_SECRET ?? "");
    await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Тестовый владелец\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, owner]);
    const sealed = encryptToken(JSON.stringify({ accessToken: "fixture-not-real", expiresIn: 0 }), `${owner}:direct:tokens:${connection}`, key);
    await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'12345','fixture-owner','RUB','CLIENT','connected',$3,now())", [owner, connection, sealed]);
    await context.addCookies([{ name: "better-auth.session_token", value: encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`), url: app, httpOnly: true, sameSite: "Lax" }]);
    await run(owner);
  } finally { await pool.query('DELETE FROM "user" WHERE id=$1', [owner]); await pool.end(); }
} });
async function clickPhone(page: Page, image: Locator) {
  await image.scrollIntoViewIfNeeded(); const rect = await image.boundingBox(); expect(rect).not.toBeNull();
  await page.mouse.click(rect!.x + rect!.width * 555 / 1100, rect!.y + rect!.height * 383 / 800);
}
type Mode = "normal" | "unknown-input" | "foreign-frame" | "saved" | "slow-input" | "clock-skew" | "slow-refresh";
async function setup(page: Page, mode: Mode = "normal") {
  const preview = await page.context().newPage(); await preview.setViewportSize({ width: 1100, height: 800 });
  await preview.setContent('<!doctype html><meta charset="utf-8"><style>body{font:20px Arial;padding:48px}input{display:block;width:360px;padding:12px;margin:20px 0}button{padding:14px}</style><h1>Синтетическая страница входа</h1><label>Логин<input></label><button>Продолжить</button>');
  const login = (await preview.screenshot()).toString("base64");
  await preview.setContent('<!doctype html><meta charset="utf-8"><style>body{font:20px Arial;padding:48px}</style><nav><strong>fixture-owner</strong></nav><h1>Синтетический рекламный кабинет</h1>');
  const cabinet = (await preview.screenshot()).toString("base64"); await preview.close();
  let attempt: string = randomUUID(), ready = false, connected = mode === "saved", focused = false; const inputs: unknown[] = [], posted: Record<string, unknown>[] = [];
  const end = () => new Date(Date.now() + 3600000).toISOString();
  let releaseInput: () => void = () => {};
  const inputGate = new Promise<void>(resolve => { releaseInput = resolve; });
  await page.context().route("**/api/connections/direct/browser", async route => {
    if (route.request().method() === "GET") { await route.fulfill({ json: { configured: true, verificationAvailable: true, current: mode === "saved" ? { id: attempt, status: "connected", expiresAt: end() } : null, history: [] } }); return; }
    const body = route.request().postDataJSON() as Record<string, unknown>; posted.push(body);
    if (body.action === "start") attempt = String(body.attemptId);
    if (mode === "slow-refresh" && body.action === "status") await inputGate;
    if (body.action === "input") {
      inputs.push(body.input);
      if ((body.input as { kind: string }).kind === "click") focused = true;
      if (mode === "slow-input") await inputGate;
      if (mode === "unknown-input") { await route.fulfill({ status: 502, json: { message: "Результат действия неизвестен. Сначала проверьте состояние." } }); return; }
      if ((body.input as { kind: string; key?: string }).key === "Enter") ready = true;
    }
    if (body.action === "frame") { await route.fulfill({ json: { attemptId: mode === "foreign-frame" ? randomUUID() : attempt, frameId: randomUUID(), mimeType: "image/png", data: ready ? cabinet : login,
      width: 1100, height: 800, expiresAt: Date.now() + (mode === "clock-skew" ? -3600000 : 10000), manualInputAvailable: !ready, verificationAvailable: true, interaction: { pageId: "fixture-page", inputTarget: focused ? "fixture-phone" : null, fields: [{ target: "fixture-phone", x: 459, y: 370, width: 195, height: 26 }] } } }); return; }
    if (body.action === "disconnect") { connected = false; await route.fulfill({ json: { attemptId: attempt, localRevoked: true, browserClosed: true, verificationAvailable: true } }); return; }
    if (body.action === "finish" || body.action === "resume") connected = true;
    await route.fulfill({ json: connected ? { attemptId: attempt, state: "connected", verified: true, manualInputAvailable: false, verificationAvailable: true, expiresAt: end() }
      : { attemptId: attempt, state: "pending", manualInputAvailable: !ready, verificationAvailable: true, identityVerificationAvailable: ready } });
  });
  await page.goto("/dashboard/direct-browser");
  const panel = page.getByRole("region", { name: "Браузер для проверки вариантов рекламы", exact: true }); await expect(panel).toBeVisible();
  return { panel, inputs, posted, releaseInput };
}
test("вход, масштабирование координат, ввод, подтверждение и отмена", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page);
  const start = f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }); await expect(start).toBeDisabled();
  await f.panel.getByRole("checkbox").check(); await start.click(); const image = f.panel.getByRole("img", { name: "Экран отдельного браузера Яндекса" }); await expect(image).toBeVisible();
  await mkdir("work/browser-identity-ui-screenshots", { recursive: true }); await f.panel.screenshot({ path: "work/browser-identity-ui-screenshots/desktop.png" });
  const box = await image.boundingBox(); expect(box).not.toBeNull();
  await clickPhone(page, image);
  await expect.poll(() => f.inputs.length).toBe(1); expect(f.inputs[0]).toMatchObject({ kind: "click" });
  const point = f.inputs[0] as { x: number; y: number }; expect(Math.abs(point.x - 555)).toBeLessThanOrEqual(1); expect(Math.abs(point.y - 383)).toBeLessThanOrEqual(1);
  const field = f.panel.getByLabel("Клавиатура выбранного поля Яндекса", { exact: true }); await expect(field).toBeFocused();
  await page.keyboard.insertText("fixture-only-secret");
  await expect.poll(() => f.inputs.filter(v => (v as { kind: string }).kind === "insert").length).toBe(1); await expect(field).toHaveValue("");
  expect(f.inputs.find(v => (v as { kind: string }).kind === "insert")).toMatchObject({ text: "fixture-only-secret", target: "fixture-phone" });
  expect(await page.evaluate(() => JSON.stringify(localStorage))).not.toContain("fixture-only-secret"); expect(page.url()).not.toContain("fixture-only-secret");
  await expect.poll(() => f.panel.getAttribute("aria-busy")).toBe("false"); await field.press("Enter"); await f.panel.getByRole("button", { name: "Подтвердить этот кабинет", exact: true }).click();
  await expect(f.panel).toContainText("Выбранный кабинет подтверждён."); await expect(image).toHaveCount(0);
  await f.panel.getByRole("button", { name: "Отключить отдельный браузер", exact: true }).click(); await expect(f.panel).toContainText("Браузер закрыт, его разрешение отозвано.");
});
test("неизвестный ввод не повторяется сам", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page, "unknown-input"); await f.panel.getByRole("checkbox").check(); await f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }).click();
  const image = f.panel.getByRole("img", { name: "Экран отдельного браузера Яндекса" }); await expect(image).toBeVisible(); await clickPhone(page, image);
  await expect(f.panel).toContainText("Результат действия неизвестен."); await page.waitForTimeout(6500); expect(f.inputs).toHaveLength(1); await expect(image).toHaveCount(0);
  await f.panel.getByRole("button", { name: "Обновить экран", exact: true }).click(); await expect(image).toBeVisible(); expect(f.inputs).toHaveLength(1);
});
test("чужой ответ со снимком не показывается", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page, "foreign-frame"); await f.panel.getByRole("checkbox").check(); await f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }).click();
  await expect(f.panel).toContainText("Получен экран другой попытки."); await expect(f.panel.getByRole("img")).toHaveCount(0);
});
test("сохранённый сеанс восстанавливается без профиля в форме", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page, "saved"); await expect(f.panel).toContainText("Защищённый сеанс сохранён.");
  await f.panel.getByRole("button", { name: "Проверить и восстановить сеанс", exact: true }).click(); await expect(f.panel).toContainText("Выбранный кабинет подтверждён.");
  expect(f.posted).toHaveLength(1); expect(Object.keys(f.posted[0]!).sort()).toEqual(["action", "attemptId"]);
});
test("узкий экран остаётся в пределах страницы и увеличивается внутри панели", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); await page.setViewportSize({ width: 390, height: 844 }); const f = await setup(page);
  await f.panel.getByRole("checkbox").check(); await f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }).click(); await expect(f.panel.getByRole("img")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await mkdir("work/browser-identity-ui-screenshots", { recursive: true }); await f.panel.screenshot({ path: "work/browser-identity-ui-screenshots/mobile.png" });
  await expect(f.panel.getByRole("button", { name: "Управлять браузером Яндекса мышью и клавиатурой" })).toBeVisible();
  await f.panel.getByRole("button", { name: "Увеличить экран", exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(f.panel.getByRole("button", { name: "Уменьшить экран", exact: true })).toBeVisible();
  await expect(f.panel.getByLabel("Ввод в выбранное поле", { exact: true })).toHaveCount(0);
});

test("экран и введённый текст сохраняются во время нажатия; курсор возвращается в поле", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page, "slow-input");
  await f.panel.getByRole("checkbox").check(); await f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }).click();
  const image = f.panel.getByRole("img", { name: "Экран отдельного браузера Яндекса" });
  await expect(image).toBeVisible(); const originalImage = await image.elementHandle();
  const field = f.panel.getByLabel("Клавиатура выбранного поля Яндекса", { exact: true }); const originalField = await field.elementHandle();
  await clickPhone(page, image); await page.keyboard.insertText("fixture-draft-only");
  try {
    await expect.poll(() => f.inputs.length).toBe(1);
    expect(await originalImage!.evaluate(node => node.isConnected)).toBe(true);
    expect(await originalField!.evaluate(node => node.isConnected)).toBe(true);
    await expect(field).toHaveValue("");
  } finally { f.releaseInput(); }
  await expect(field).toBeFocused(); await expect(field).toHaveValue("");
  await expect.poll(() => f.inputs.filter(v => (v as { kind: string }).kind === "insert").length).toBe(1);
  expect(f.inputs.find(v => (v as { kind: string }).kind === "insert")).toMatchObject({ text: "fixture-draft-only" });
});
test("часы компьютера не блокируют запрос: срок снимка проверяет сервер", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page, "clock-skew");
  await f.panel.getByRole("checkbox").check(); await f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }).click();
  const image = f.panel.getByRole("img", { name: "Экран отдельного браузера Яндекса" }); await expect(image).toBeVisible();
  await clickPhone(page, image); await expect.poll(() => f.inputs.length).toBe(1);
  await expect(f.panel.getByLabel("Клавиатура выбранного поля Яндекса", { exact: true })).toBeFocused();
});

test("основной кабинет открывает отдельное окно без секретов в адресе", async ({ page, owner, context }) => {
  expect(owner).toBeTruthy(); await setup(page); await page.goto("/dashboard/connections");
  const popupPromise = context.waitForEvent("page");
  await page.getByRole("button", { name: "Открыть окно Яндекса", exact: true }).click();
  const popup = await popupPromise; await expect(popup).toHaveURL(`${app}/dashboard/direct-browser`);
  await expect(popup.getByRole("heading", { name: "Вход в Яндекс", exact: true })).toBeVisible();
  expect(await popup.evaluate(() => window.opener)).toBeNull();
  await expect(page.getByRole("img", { name: "Экран отдельного браузера Яндекса" })).toHaveCount(0);
  await popup.close();
});

test("окно входа требует действующую сессию владельца", async ({ page, owner, context }) => {
  expect(owner).toBeTruthy(); await context.clearCookies(); await page.goto("/dashboard/direct-browser");
  await expect(page).toHaveURL(`${app}/`);
});

test("ввод во время фонового обновления дожидается свежего снимка и не теряется", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page, "slow-refresh");
  await f.panel.getByRole("checkbox").check(); await f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }).click();
  await clickPhone(page, f.panel.getByRole("img", { name: "Экран отдельного браузера Яндекса" }));
  const field = f.panel.getByLabel("Клавиатура выбранного поля Яндекса", { exact: true }); await expect(field).toBeFocused();
  await expect.poll(() => f.posted.some(body => body.action === "status"), { timeout: 15000 }).toBe(true);
  await page.keyboard.insertText("fixture-during-refresh"); f.releaseInput();
  await expect.poll(() => f.inputs.filter(value => (value as { kind: string }).kind === "insert").length).toBe(1);
  expect(f.inputs.find(value => (value as { kind: string }).kind === "insert")).toMatchObject({ text: "fixture-during-refresh" });
});

test("нажатие поля во время обновления сохраняется вместе с последующим набором", async ({ page, owner }) => {
  expect(owner).toBeTruthy(); const f = await setup(page, "slow-refresh");
  await f.panel.getByRole("checkbox").check(); await f.panel.getByRole("button", { name: "Подключить отдельный браузер", exact: true }).click();
  const image = f.panel.getByRole("img", { name: "Экран отдельного браузера Яндекса" }); await expect(image).toBeVisible();
  await expect.poll(() => f.posted.some(body => body.action === "status"), { timeout: 15000 }).toBe(true);
  await image.scrollIntoViewIfNeeded(); const rect = await image.boundingBox(); expect(rect).not.toBeNull();
  await page.mouse.click(rect!.x + rect!.width * 555 / 1100, rect!.y + rect!.height * 383 / 800);
  await page.keyboard.type("7000111"); f.releaseInput();
  await expect.poll(() => f.inputs.filter(value => (value as { kind: string }).kind === "insert").length).toBeGreaterThan(0);
  expect(f.inputs.filter(value => (value as { kind: string }).kind === "insert").map(value => (value as { text: string }).text).join("")).toBe("7000111");
});
