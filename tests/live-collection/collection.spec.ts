import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { Pool } from "pg";
import { test as base, expect } from "@playwright/test";
import { migrate } from "../../src/server/migrations";
import { leadCollectionFixture } from "../helpers/lead-collection-fixture";

const secret = "collection-browser-fixture-not-production-0000000", website = "http://127.0.0.1:3215", app = "http://127.0.0.1:3216";
type Fixture = { pool: Pool; owner: string; business: string; installation: { endpoint: string; publicKey: string; sourceId: string }; externalId: string };
const test = base.extend<{ collection: Fixture }>({ collection: async ({ request }, runFixture) => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  const pool = new Pool({ connectionString: url, max: 3 }), owners: string[] = [], servers: Server[] = [];
  try {
    await migrate(pool, process.env.AUTH_SECRET ?? ""); const f = await leadCollectionFixture(pool, owners, website), token = randomUUID();
    await pool.query('INSERT INTO "session"(id,token,"userId","expiresAt","createdAt","updatedAt") VALUES($1,$2,$3,now()+interval \'1 hour\',now(),now())', [randomUUID(), token, f.owner]);
    const cookie = `better-auth.session_token=${encodeURIComponent(`${token}.${createHmac("sha256", secret).update(token).digest("base64")}`)}`;
    const headers = { origin: app, cookie };
    const body = { action: "enable", businessId: f.business, operationId: randomUUID(), testMode: true };
    const created = await request.post(`${app}/api/analytics/lead-collection`, { headers, data: body }); expect(created.status()).toBe(200);
    const repeated = await request.post(`${app}/api/analytics/lead-collection`, { headers, data: body }); expect((await repeated.json()).source.id).toBe((await created.json()).source.id);
    const configured = await request.get(`${app}/api/analytics/lead-collection?businessId=${f.business}&testMode=true`, { headers: { cookie } }); expect(configured.status()).toBe(200);
    const fixture = { pool, owner: f.owner, business: f.business, installation: (await configured.json()).installation, externalId: randomUUID() };
    for (const port of [3215, 3217]) {
      const server = createServer((incoming, outgoing) => {
        outgoing.setHeader("Content-Type", "text/html; charset=utf-8");
        if (incoming.method === "POST") { outgoing.statusCode = incoming.url === "/failed-form" ? 422 : 200; outgoing.end("ok"); }
        else outgoing.end(html(fixture));
      });
      await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); }); servers.push(server);
    }
    await runFixture(fixture);
  } finally { for (const server of servers) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); }
} });
function html(f: Fixture) {
  const configuration = JSON.stringify({ endpoint: f.installation.endpoint, key: f.installation.publicKey, payload: { externalId: f.externalId, occurredAt: "2026-11-29T10:00:00.000Z" } });
  return `<!doctype html><meta charset="utf-8"><title>Технический пример формы</title><p>Тестовая страница, не настоящий бизнес</p>
  <button id="fail">Неуспешная форма</button><button id="success">Успешная форма</button><button id="retry">Повторить доставку</button><p id="result">Ожидание</p>
  <script>const config=${configuration};let accepted=false;const result=document.querySelector('#result');
  async function deliver(){try{const response=await fetch(config.endpoint,{method:'POST',credentials:'omit',headers:{'Content-Type':'application/json','X-Shturman-Key':config.key},body:JSON.stringify(config.payload)});if(!response.ok)throw Error();const answer=await response.json();if(answer.externalId!==config.payload.externalId)throw Error();result.textContent='Заявка передана';}catch{result.textContent='Доставка не подтверждена';}}
  async function form(path){const response=await fetch(path,{method:'POST'});if(!response.ok){result.textContent='Форма не принята';return;}accepted=true;await deliver();}
  document.querySelector('#fail').onclick=()=>form('/failed-form');document.querySelector('#success').onclick=()=>form('/accepted-form');document.querySelector('#retry').onclick=()=>{if(accepted)deliver();};</script>`;
}
async function count(f: Fixture) { return (await f.pool.query("SELECT count(*) FROM customer_ledger_leads WHERE owner_id=$1 AND external_id=$2", [f.owner, f.externalId])).rows[0].count; }
test("Реальный браузер: заявка отправляется только после принятой формы и проходит CORS", async ({ page, request, collection: f }) => {
  const preflight = await request.fetch(f.installation.endpoint, { method: "OPTIONS", headers: { origin: website, "access-control-request-method": "POST", "access-control-request-headers": "content-type,x-shturman-key" } });
  expect(preflight.status()).toBe(204); expect(preflight.headers()["access-control-allow-origin"]).toBe(website);
  await page.goto(website); await page.getByRole("button", { name: "Неуспешная форма", exact: true }).click(); await expect(page.locator("#result")).toHaveText("Форма не принята"); expect(await count(f)).toBe("0");
  await page.getByRole("button", { name: "Успешная форма", exact: true }).click(); await expect(page.locator("#result")).toHaveText("Заявка передана"); expect(await count(f)).toBe("1");
  const row = (await f.pool.query("SELECT status,test_mode FROM customer_ledger_leads WHERE owner_id=$1 AND external_id=$2", [f.owner, f.externalId])).rows[0]; expect(row).toEqual({ status: "new", test_mode: true });
});
test("Потерянный ответ после настоящей записи повторяется с прежним UUID", async ({ page, collection: f }) => {
  let lost = false;
  await page.route(`${app}/api/collect/leads?*`, async route => {
    if (route.request().method() === "POST" && !lost) { lost = true; const response = await route.fetch(); expect(response.status()).toBe(202); await route.abort(); }
    else await route.continue();
  });
  await page.goto(website); await page.getByRole("button", { name: "Успешная форма", exact: true }).click(); await expect(page.locator("#result")).toHaveText("Доставка не подтверждена"); expect(await count(f)).toBe("1");
  await page.getByRole("button", { name: "Повторить доставку" }).click(); await expect(page.locator("#result")).toHaveText("Заявка передана"); expect(await count(f)).toBe("1");
});
test("Другой сайт не проходит настоящий браузерный CORS и не создаёт заявку", async ({ page, collection: f }) => {
  await page.goto("http://127.0.0.1:3217"); await page.getByRole("button", { name: "Успешная форма", exact: true }).click();
  await expect(page.locator("#result")).toHaveText("Доставка не подтверждена"); expect(await count(f)).toBe("0");
});
