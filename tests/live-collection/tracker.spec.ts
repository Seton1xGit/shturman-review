import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Pool } from "pg";
import { test as base, expect } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { leadCollectionFixture } from "../helpers/lead-collection-fixture";

const website = "http://127.0.0.1:3215", app = "http://127.0.0.1:3216";
type Fixture = { pool: Pool; owner: string; business: string; ids: string[]; installation: { endpoint: string; publicKey: string } };
const test = base.extend<{ tracker: Fixture }>({ tracker: async ({ request }, runFixture) => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: url, max: 3 }), owners: string[] = [], servers: Server[] = [];
  try {
    await migrate(pool, process.env.AUTH_SECRET ?? ""); const f = await leadCollectionFixture(pool, owners, website), token = randomUUID();
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
    const signature = createHmac("sha256", "collection-browser-fixture-not-production-0000000").update(token).digest("base64");
    const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${signature}`)}`;
    const created = await request.post(`${app}/api/analytics/lead-collection`, { headers: { origin: app, cookie }, data: { action: "enable", businessId: f.business, operationId: randomUUID(), testMode: true } }); expect(created.status()).toBe(200);
    const configured = await request.get(`${app}/api/analytics/lead-collection?businessId=${f.business}&testMode=true`, { headers: { cookie } }); expect(configured.status()).toBe(200);
    const installation = (await configured.json()).installation;
    expect(installation.businessId).toBe(f.business); expect(installation.code).toMatch(/^<script>/);
    const ids = [randomUUID(), randomUUID()], occurredAt = new Date(Date.now() - 5000).toISOString();
    for (const port of [3215, 3217]) {
      const server = createServer((incoming, outgoing) => {
        outgoing.setHeader("Content-Type", "text/html; charset=utf-8");
        if (incoming.method === "POST") { outgoing.statusCode = incoming.url === "/failed" ? 422 : 200; outgoing.end("ok"); return; }
        const index = incoming.url === "/second" ? 1 : 0;
        outgoing.end(`<!doctype html><meta charset="utf-8"><title>Проверка кода заявок</title><p>Техническая форма, не бизнес</p>${installation.code}
          <button id="failed">Ошибка формы</button><button id="success">Принять форму</button><output></output>
          <script>const receipt=${JSON.stringify({ externalId: ids[index], occurredAt })};
          async function form(path){const result=await fetch(path,{method:'POST'});document.querySelector('output').textContent=result.ok?JSON.stringify(window.shturmanLead.accepted(receipt)):'Форма не принята';}
          document.querySelector('#failed').onclick=()=>form('/failed');document.querySelector('#success').onclick=()=>form('/success');</script>`);
      });
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); }); servers.push(server);
    }
    await runFixture({ pool, owner: f.owner, business: f.business, ids, installation });
  } finally {
    for (const server of servers) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
    await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end();
  }
} });
test("Браузер читает признак первого приёма через настоящий CORS: один, затем ноль", async ({ page, tracker: f }) => {
  await page.goto(website);
  const flags = await page.evaluate(async ({ installation, id }) => {
    const data = { externalId: id, occurredAt: new Date(Date.now() - 5000).toISOString() }, flags = [];
    for (let i = 0; i < 2; i++) {
      const response = await fetch(installation.endpoint, { method: "POST", credentials: "omit", headers: { "Content-Type": "application/json", "X-Shturman-Key": installation.publicKey }, body: JSON.stringify(data) });
      flags.push({ status: response.status, first: response.headers.get("X-Shturman-First-Receipt"), answer: await response.json() });
    }
    return flags;
  }, { installation: f.installation, id: f.ids[0]! });
  expect(flags.map(value => [value.status, value.first])).toEqual([[202, "1"], [202, "0"]]); expect(flags[0]?.answer).toEqual(flags[1]?.answer);
  expect(await count(f)).toBe("1");
});
const count = async (f: Fixture) => (await f.pool.query("SELECT count(*) FROM customer_ledger_leads WHERE owner_id=$1", [f.owner])).rows[0].count;
test("Установленный код не считает ошибку формы заявкой; потеря ответа и перезагрузка дают одну запись", async ({ page, tracker: f }) => {
  let committed = false, release = false; const bodies: string[] = [];
  await page.route(`${app}/api/collect/leads?*`, async route => {
    if (route.request().method() !== "POST") { await route.continue(); return; }
    bodies.push(route.request().postData()!);
    if (!committed) { const result = await route.fetch(); expect(result.status()).toBe(202); committed = true; await route.abort(); }
    else if (!release) await route.abort(); else await route.continue();
  });
  await page.goto(website); await page.locator("#failed").click(); await expect(page.locator("output")).toHaveText("Форма не принята"); expect(await count(f)).toBe("0");
  await page.locator("#success").click(); await expect(page.locator("output")).toHaveText('{"queued":true}');
  await expect.poll(() => count(f)).toBe("1");
  release = true; await page.reload();
  await expect.poll(() => page.evaluate(() => (window as unknown as { shturmanLead: { status(): { service: string; metrikaDelivery: string }[] } }).shturmanLead.status()[0])).toMatchObject({ service: "accepted", metrikaDelivery: "test_disabled" });
  expect(bodies.length).toBeGreaterThanOrEqual(2); expect(new Set(bodies).size).toBe(1); expect(await count(f)).toBe("1");
});
test("Две вкладки с настоящей общей очередью сохраняют обе заявки", async ({ page, context, tracker: f }) => {
  const second = await context.newPage(); await page.goto(website); await second.goto(`${website}/second`);
  await Promise.all([page.locator("#success").click(), second.locator("#success").click()]);
  await expect.poll(() => count(f)).toBe("2");
  const rows = (await f.pool.query("SELECT external_id::text,status,test_mode FROM customer_ledger_leads WHERE owner_id=$1 ORDER BY external_id", [f.owner])).rows;
  expect(rows.map(row => row.external_id)).toEqual([...f.ids].sort()); expect(rows.every(row => row.status === "new" && row.test_mode)).toBe(true);
  await second.close();
});
test("Код на другом сайте отказывает до сети и не пишет заявку", async ({ page, tracker: f }) => {
  let sent = 0; page.on("request", request => { if (request.url().includes("/api/collect/leads")) sent++; });
  await page.goto("http://127.0.0.1:3217"); await page.locator("#success").click(); await expect(page.locator("output")).toHaveText('{"queued":false,"reason":"wrong_origin"}');
  expect(sent).toBe(0); expect(await count(f)).toBe("0");
});
