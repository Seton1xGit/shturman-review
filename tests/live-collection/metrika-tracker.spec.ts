import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { test as base, expect } from "@playwright/test";
import { leadTrackerCode } from "../../src/server/analytics/lead-tracker-code";

const origin = "http://127.0.0.1:3221", receiver = "http://127.0.0.1:3222";
type Fixture = { goals: { counter: number; event: string; id: string }[]; bodies: string[]; received: Set<string>; id: string; eventName: string };
const test = base.extend<{ nativeTracker: Fixture }>({ nativeTracker: async ({ context }, runFixture) => {
  const business = randomUUID(), source = randomUUID(), id = randomUUID(), eventName = `shturman_lead_${business.replaceAll("-", "")}`, publicKey = "a".repeat(43);
  const goals: Fixture["goals"] = [], bodies: string[] = [], received = new Set<string>(), servers: Server[] = [];
  await context.exposeBinding("recordNativeGoal", (_source, goal: Fixture["goals"][number]) => { goals.push(goal); });
  const code = leadTrackerCode({ businessId: business, sourceId: source, origin, endpoint: `${receiver}/api/collect/leads?source=${source}`, publicKey, testMode: false, counterId: "81", eventName });
  const occurredAt = new Date(Date.now() - 5000).toISOString(), oldTime = new Date(Date.now() - 6 * 60000).toISOString();
  try {
    const website = createServer((request, response) => {
      response.setHeader("Content-Type", "text/html; charset=utf-8");
      if (request.method === "POST") { response.end("accepted by technical form"); return; }
      const callbackLost = request.url === "/callback-lost", stale = request.url === "/old", queued = request.url === "/counter-late";
      response.end(`<!doctype html><meta charset="utf-8"><title>Проверка внешней границы Метрики</title><p>Технический сайт. Настоящая Метрика не вызывается.</p>
      <script>window.counterReady=${!queued};window.ym=function(counter,method,...args){if(method==='getClientID'){if(window.counterReady)args[0]('18446744073709551615');}else if(method==='reachGoal'){window.recordNativeGoal({counter,event:args[0],id:args[1].shturman_lead_uuid});if(!${callbackLost})args[2]();}};</script>${code}
      <button id="accepted">Принять форму</button><output></output><script>const receipt=${JSON.stringify({ externalId: id, occurredAt })};${stale ? `receipt.occurredAt=${JSON.stringify(oldTime)};` : ""}
      document.querySelector('#accepted').onclick=async()=>{const result=await fetch('/form',{method:'POST'});if(result.ok)document.querySelector('output').textContent=JSON.stringify(window.shturmanLead.accepted(receipt));};</script>`);
    });
    const collector = createServer((request, response) => {
      if (request.headers.origin !== origin) { response.writeHead(403); response.end(); return; }
      response.setHeader("Access-Control-Allow-Origin", origin); response.setHeader("Vary", "Origin"); response.setHeader("Access-Control-Expose-Headers", "X-Shturman-First-Receipt"); response.setHeader("Cache-Control", "no-store");
      if (request.method === "OPTIONS") { response.setHeader("Access-Control-Allow-Methods", "POST"); response.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Shturman-Key"); response.writeHead(204); response.end(); return; }
      if (request.method !== "POST" || request.headers["x-shturman-key"] !== publicKey || request.url !== `/api/collect/leads?source=${source}`) { response.writeHead(403); response.end(); return; }
      let body = ""; request.setEncoding("utf8"); request.on("data", part => { body += part; }); request.on("end", () => {
        bodies.push(body); const data = JSON.parse(body); response.setHeader("Content-Type", "application/json"); response.setHeader("X-Shturman-First-Receipt", received.has(data.externalId) ? "0" : "1"); received.add(data.externalId);
        response.writeHead(202); response.end(JSON.stringify({ accepted: true, externalId: data.externalId, testMode: false, provenance: "website_reported" }));
      });
    });
    for (const [server, port] of [[website, 3221], [collector, 3222]] as const) { await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(port, "127.0.0.1", resolve); }); servers.push(server); }
    await runFixture({ goals, bodies, received, id, eventName });
  } finally { for (const server of servers) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); } }
} });
const state = (page: import("@playwright/test").Page) => page.evaluate(() => (window as unknown as { shturmanLead: { status(): { service: string; metrikaDelivery: string }[] } }).shturmanLead.status()[0]);
test("Контролируемая Метрика: две вкладки дают одну цель; очищенное хранилище не повторяет её", async ({ page, context, nativeTracker: f }) => {
  const second = await context.newPage(); await page.goto(origin); await second.goto(origin);
  await Promise.all([page.locator("#accepted").click(), second.locator("#accepted").click()]);
  await expect.poll(() => f.goals.length).toBe(1); expect(f.goals[0]).toEqual({ counter: 81, event: f.eventName, id: f.id }); expect(f.received.size).toBe(1);
  await page.evaluate(() => localStorage.clear()); await second.close(); await page.reload(); await page.locator("#accepted").click();
  await expect.poll(() => state(page)).toMatchObject({ service: "accepted", metrikaDelivery: "unknown" }); expect(f.goals).toHaveLength(1);
});
test("Контролируемая Метрика: потерянный callback остаётся неизвестным после перезагрузки", async ({ page, nativeTracker: f }) => {
  await page.goto(`${origin}/callback-lost`); await page.locator("#accepted").click(); await expect.poll(() => state(page)).toMatchObject({ service: "accepted", metrikaDelivery: "unknown" });
  expect(f.goals).toHaveLength(1); await page.reload(); await page.locator("#accepted").click(); await expect.poll(() => state(page)).toMatchObject({ metrikaDelivery: "unknown" }); expect(f.goals).toHaveLength(1);
});
test("Контролируемая Метрика: старая заявка сохраняется, но не становится текущим событием", async ({ page, nativeTracker: f }) => {
  await page.goto(`${origin}/old`); await page.locator("#accepted").click(); await expect.poll(() => state(page)).toMatchObject({ service: "accepted", metrikaDelivery: "expired" }); expect(f.goals).toHaveLength(0);
});
test("Контролируемая Метрика: очередь ym не считается готовым счётчиком", async ({ page, nativeTracker: f }) => {
  await page.goto(`${origin}/counter-late`); await page.locator("#accepted").click(); await expect.poll(() => state(page)).toMatchObject({ service: "accepted", metrikaDelivery: "pending_counter" }); expect(f.goals).toHaveLength(0);
  await page.evaluate(() => { (window as unknown as { counterReady: boolean }).counterReady = true; });
  await expect.poll(() => state(page)).toMatchObject({ metrikaDelivery: "sent_from_browser" }); expect(f.goals).toHaveLength(1); expect(f.bodies).toHaveLength(1);
});
