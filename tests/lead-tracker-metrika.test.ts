import { randomUUID } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import { expect, it } from "vitest";
import { leadTrackerCode } from "../src/server/analytics/lead-tracker-code";

const businessId = randomUUID(), sourceId = randomUUID(), origin = "https://website.example.test";
const settings = { businessId, sourceId, origin, endpoint: `https://app.example.test/api/collect/leads?source=${sourceId}`, publicKey: "a".repeat(43), testMode: false, counterId: "81", eventName: `shturman_lead_${businessId.replaceAll("-", "")}` };
type Receipt = { externalId: string; occurredAt: string; clientId?: string };
type Tracker = { accepted(data: Receipt): { queued: boolean }; flush(): Promise<void>; status(): { service: string; metrikaDelivery: string }[]; stop(): void; retry(id: string): { queued: boolean } };
type YM = (id: number, method: string, ...args: unknown[]) => void;
function sharedLocks() {
  let busy = false;
  return { request: async (_name: string, _options: object, callback: (lock: object | null) => Promise<unknown>) => { if (busy) return callback(null); busy = true; try { return await callback({}); } finally { busy = false; } } };
}
function harness(options: { store?: Map<string, string>; first?: string | null; seen?: Set<string>; ym?: YM | null; dropCallback?: boolean; locks?: ReturnType<typeof sharedLocks> | null; testMode?: boolean; sourceId?: string; rejectAttemptWrite?: boolean; previous?: object; fetch?: typeof fetch } = {}) {
  const store = options.store ?? new Map<string, string>(), seen = options.seen ?? new Set<string>(), calls: string[] = [], goals: unknown[][] = [], timers = new Map<number, { fn: () => void; delay: number }>();
  let timer = 0, clock = Date.now(); class Clock extends Date { static now() { return clock; } }
  const w = {
    location: { origin, href: origin + "/?yclid=18446744073709551615" }, crypto: { randomUUID },
    navigator: options.locks === null ? {} : { locks: options.locks ?? sharedLocks() },
    localStorage: {
      get length() { return store.size; }, key: (i: number) => [...store.keys()][i] ?? null, getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { if (options.rejectAttemptWrite && value.includes('"state":"attempted"')) throw Error("No storage"); store.set(key, value); }, removeItem: (key: string) => { store.delete(key); },
    },
    addEventListener: () => {}, removeEventListener: () => {}, setTimeout: (fn: () => void, delay: number) => { timers.set(++timer, { fn, delay }); return timer; }, clearTimeout: (id: number) => { timers.delete(id); },
    fetch: options.fetch ?? (async (_url, init) => { const body = String(init?.body); calls.push(body); const data = JSON.parse(body), first = !seen.has(data.externalId); seen.add(data.externalId); const headers = new Headers(); const flag = options.first === undefined ? (first ? "1" : "0") : options.first; if (flag !== null) headers.set("X-Shturman-First-Receipt", flag); return Response.json({ accepted: true, externalId: data.externalId, testMode: options.testMode ?? false, provenance: "website_reported" }, { status: 202, headers }); }),
    ym: options.ym === null ? undefined : options.ym ?? ((id, method, ...args) => { if (method === "getClientID") (args[0] as (value: string) => void)("18446744073709551615"); else if (method === "reachGoal") { goals.push([id, method, ...args.slice(0, 2)]); if (!options.dropCallback) (args[2] as () => void)(); } }) as YM,
  };
  if (options.previous) Object.assign(w, { shturmanLead: options.previous });
  const config = { ...settings, testMode: options.testMode ?? false, sourceId: options.sourceId ?? sourceId, endpoint: `https://app.example.test/api/collect/leads?source=${options.sourceId ?? sourceId}` };
  const code = leadTrackerCode(config); runInContext(code.slice(8, -9), createContext({ window: w, AbortController, URL, Date: Clock, JSON, Object, Number, Math, Error, Promise, Boolean }));
  return { tracker: (w as typeof w & { shturmanLead: Tracker }).shturmanLead, calls, goals, store, seen, w, timers, advance: (ms: number) => { clock += ms; } };
}
const receipt = (): Receipt => ({ externalId: randomUUID(), occurredAt: new Date(Date.now() - 1000).toISOString() });
async function microtasksUntil(check: () => boolean) { for (let i = 0; i < 80 && !check(); i++) await Promise.resolve(); expect(check()).toBe(true); }

it("настоящее тело заявки и нативная цель имеют раздельное подтверждение", async () => {
  const h = harness(), data = receipt(); expect(h.tracker.accepted(data)).toEqual({ queued: true }); await h.tracker.flush();
  expect(h.calls.map(body => JSON.parse(body))).toEqual([{ ...data, clientId: "18446744073709551615", yclid: "18446744073709551615" }]);
  expect(h.goals).toEqual([[81, "reachGoal", settings.eventName, { shturman_lead_uuid: data.externalId }]]);
  expect(h.tracker.status()[0]).toMatchObject({ service: "accepted", metrikaDelivery: "sent_from_browser" });
});
it.each(["0", null, "invalid"])("заголовок %s не разрешает нативную цель", async first => {
  const h = harness({ first }); h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.goals).toHaveLength(0); expect(h.tracker.status()[0]).toMatchObject({ service: "accepted", metrikaDelivery: "unknown" });
});
it("тестовый режим не вызывает настоящую цель даже при первом приёме", async () => {
  const h = harness({ testMode: true }); h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.goals).toHaveLength(0); expect(h.tracker.status()[0]?.metrikaDelivery).toBe("test_disabled");
});
it("повтор и перезагрузка не отправляют нативную цель второй раз", async () => {
  const h = harness(), data = receipt(); h.tracker.accepted(data); await h.tracker.flush(); h.tracker.accepted(data); await h.tracker.flush(); h.tracker.stop();
  const second = harness({ store: h.store, seen: h.seen }); second.tracker.accepted(data); await second.tracker.flush(); expect(h.goals).toHaveLength(1); expect(second.goals).toHaveLength(0);
});
it("очистка хранилища не разрешает повторную цель по прежнему UUID", async () => {
  const h = harness(), data = receipt(); h.tracker.accepted(data); await h.tracker.flush(); h.tracker.stop(); h.store.clear();
  const second = harness({ store: h.store, seen: h.seen }); second.tracker.accepted(data); await second.tracker.flush(); expect(second.goals).toHaveLength(0); expect(second.tracker.status()[0]?.metrikaDelivery).toBe("unknown");
});
it("таймаут callback даёт unknown; поздний callback и повтор не дают вторую цель", async () => {
  let late: (() => void) | undefined, goals = 0;
  const ym: YM = (_id, method, ...args) => { if (method === "getClientID") (args[0] as (id: string) => void)("123"); else { goals++; late = args[2] as () => void; } };
  const h = harness({ ym }); h.tracker.accepted(receipt()); const flush = h.tracker.flush(); await microtasksUntil(() => goals === 1);
  const timeout = [...h.timers.values()].find(value => value.delay === 2000); expect(timeout).toBeDefined(); timeout!.fn(); await flush;
  expect(h.tracker.status()[0]?.metrikaDelivery).toBe("unknown"); late!(); await h.tracker.flush(); expect(goals).toBe(1); expect(h.tracker.status()[0]?.metrikaDelivery).toBe("unknown");
});
it("без общей блокировки нативная отправка запрещена, собственная заявка принимается", async () => {
  const h = harness({ locks: null }); h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.goals).toHaveLength(0); expect(h.tracker.status()[0]).toMatchObject({ service: "accepted", metrikaDelivery: "unsupported" });
});
it("заявка старше пяти минут не отправляется как событие нового визита", async () => {
  const h = harness(); h.tracker.accepted({ ...receipt(), occurredAt: new Date(Date.now() - 6 * 60000).toISOString() }); await h.tracker.flush(); expect(h.goals).toHaveLength(0); expect(h.tracker.status()[0]).toMatchObject({ service: "accepted", metrikaDelivery: "expired" });
});
it("сменившийся ClientID запрещает нативную цель", async () => {
  let captures = 0, goals = 0; const ym: YM = (_id, method, ...args) => { if (method === "getClientID") (args[0] as (id: string) => void)(++captures === 1 ? "123" : "456"); else goals++; };
  const h = harness({ ym }); h.tracker.accepted(receipt()); await h.tracker.flush(); expect(goals).toBe(0); expect(h.tracker.status()[0]?.metrikaDelivery).toBe("unknown");
});
it("нет записи attempted — нет вызова reachGoal", async () => {
  const h = harness({ rejectAttemptWrite: true }); h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.goals).toHaveLength(0); expect(h.tracker.status()[0]?.metrikaDelivery).toBe("storage_unavailable");
});
it("другое окно может доставить сервису, но не присвоить нативное событие исходного окна", async () => {
  const store = new Map<string, string>(), seen = new Set<string>(), locks = sharedLocks(), a = harness({ store, seen, locks }), b = harness({ store, seen, locks });
  const data = receipt(); a.tracker.accepted(data); await b.tracker.flush(); expect(b.goals).toHaveLength(0); expect(b.calls).toHaveLength(1);
  await a.tracker.flush(); expect(a.goals).toHaveLength(1); await b.tracker.flush(); expect(b.goals).toHaveLength(0);
});
it("перезагрузка до доставки не присваивает отложенную цель новой странице", async () => {
  const h = harness(); h.tracker.accepted(receipt()); h.tracker.stop(); const second = harness({ store: h.store, seen: h.seen }); await second.tracker.flush(); expect(second.goals).toHaveLength(0);
});
it("новый источник не вызывает нативную цель старого источника", async () => {
  const h = harness(); h.tracker.accepted(receipt()); h.tracker.stop(); const second = harness({ store: h.store, seen: h.seen, sourceId: randomUUID() }); await second.tracker.flush(); expect(second.goals).toHaveLength(0);
});
it("повреждённое сохранённое тело не отправляет другую заявку и видно как ошибка", async () => {
  const bodies: string[] = [];
  const h = harness({ fetch: async (_url, init) => { bodies.push(String(init?.body)); throw Error("offline"); } }), data = receipt();
  h.tracker.accepted(data); await h.tracker.flush();
  const key = [...h.store.keys()].find(value => value.endsWith("sealed:" + data.externalId))!;
  const record = JSON.parse(h.store.get(key)!); record.data.externalId = randomUUID(); h.store.set(key, JSON.stringify(record)); h.advance(2000); await h.tracker.flush();
  expect(bodies).toHaveLength(1); expect(h.tracker.status()[0]?.service).toBe("paused"); expect(h.goals).toHaveLength(0);
});
it("повреждённая заявка не блокирует следующую исправную", async () => {
  const bodies: string[] = [];
  const h = harness({ fetch: async (_url, init) => { const body = String(init?.body); bodies.push(body); if (bodies.length === 1) throw Error("offline"); const data = JSON.parse(body); return Response.json({ accepted: true, externalId: data.externalId, testMode: false, provenance: "website_reported" }, { headers: { "X-Shturman-First-Receipt": "1" } }); } });
  const first = { ...receipt(), externalId: "00000000-0000-4000-8000-000000000001" }, second = { ...receipt(), externalId: "00000000-0000-4000-8000-000000000002" };
  h.tracker.accepted(first); await h.tracker.flush(); const key = [...h.store.keys()].find(value => value.endsWith("sealed:" + first.externalId))!;
  const record = JSON.parse(h.store.get(key)!); record.data.occurredAt = new Date(Date.now() - 60000).toISOString(); h.store.set(key, JSON.stringify(record)); h.tracker.accepted(second); h.advance(2000); await h.tracker.flush();
  expect(bodies.map(body => JSON.parse(body).externalId)).toEqual([first.externalId, second.externalId]);
  expect(h.tracker.status().map(value => value.service)).toEqual(["paused", "accepted"]);
});
it("поздний ClientID после первого запроса не меняет повторяемое тело", async () => {
  let late: ((id: string) => void) | undefined; const bodies: string[] = [];
  const h = harness({ ym: (_id, method, ...args) => { if (method === "getClientID") late = args[0] as (id: string) => void; },
    fetch: async (_url, init) => { const body = String(init?.body); bodies.push(body); if (bodies.length === 1) throw Error("lost after commit"); const data = JSON.parse(body); return Response.json({ accepted: true, externalId: data.externalId, testMode: false, provenance: "website_reported" }, { headers: { "X-Shturman-First-Receipt": "0" } }); } });
  h.tracker.accepted(receipt()); const pending = h.tracker.flush(); await microtasksUntil(() => Boolean(late));
  [...h.timers.values()].filter(value => value.delay === 1000).at(-1)!.fn(); await pending; late!("123"); h.advance(2000); await h.tracker.flush();
  expect(bodies).toHaveLength(2); expect(bodies[0]).toBe(bodies[1]); expect(JSON.parse(bodies[1]!)).not.toHaveProperty("clientId"); expect(h.tracker.status()[0]?.metrikaDelivery).toBe("unknown");
});
it("исключение reachGoal остаётся неизвестным и не повторяется", async () => {
  let goals = 0; const h = harness({ ym: (_id, method, ...args) => { if (method === "getClientID") (args[0] as (id: string) => void)("123"); else { goals++; throw Error("native failed"); } } });
  h.tracker.accepted(receipt()); await h.tracker.flush(); await h.tracker.flush(); expect(goals).toBe(1); expect(h.tracker.status()[0]?.metrikaDelivery).toBe("unknown");
});
it("модуль прежней версии останавливается и заменяется новой доставкой", async () => {
  let stopped = false; const previous = { protocolVersion: 1, sourceId, businessId, testMode: false, stopped: false, stop: () => { stopped = true; } };
  const h = harness({ previous }); expect(stopped).toBe(true); h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.goals).toHaveLength(1);
});
it("после явного повтора приостановленной доставки UUID и тело сохраняются", async () => {
  let attempts = 0; const bodies: string[] = [];
  const h = harness({ fetch: async (_url, init) => { const body = String(init?.body); bodies.push(body); if (++attempts === 1) return Response.json({}, { status: 403 }); const data = JSON.parse(body); return Response.json({ accepted: true, externalId: data.externalId, testMode: false, provenance: "website_reported" }, { status: 202, headers: { "X-Shturman-First-Receipt": "1" } }); } });
  const data = receipt(); h.tracker.accepted(data); await h.tracker.flush(); expect(h.tracker.status()[0]?.service).toBe("paused");
  expect(h.tracker.retry(data.externalId)).toEqual({ queued: true }); h.advance(2000); await h.tracker.flush(); expect(bodies[0]).toBe(bodies[1]); expect(h.tracker.status()[0]?.service).toBe("accepted");
});
