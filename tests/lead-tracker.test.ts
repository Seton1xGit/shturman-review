import { randomUUID } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { leadTrackerCode } from "../src/server/analytics/lead-tracker-code";

const businessId = randomUUID(), sourceId = randomUUID();
const settings = { businessId, sourceId, origin: "https://website.example.test", endpoint: `https://app.example.test/api/collect/leads?source=${sourceId}`, publicKey: "a".repeat(43), testMode: true, counterId: "81", eventName: `shturman_lead_${businessId.replaceAll("-", "")}` };
type Receipt = { externalId: string; occurredAt: string; clientId?: string; yclid?: string };
type View = { externalId: string; service: string; metrikaDelivery: string; reason?: string };
type Tracker = { accepted(data: unknown): { queued: boolean; reason?: string }; flush(): Promise<void>; status(): View[]; stop(): void };
const receipt = (): Receipt => ({ externalId: randomUUID(), occurredAt: new Date(Date.now() - 1000).toISOString() });
function harness(options: { store?: Map<string, string>; fetch?: typeof fetch; denied?: boolean; origin?: string; configuration?: typeof settings } = {}) {
  const store = options.store ?? new Map<string, string>(), calls: string[] = [], events = new Map<string, Set<() => void>>();
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let timer = 0, clock = Date.now();
  class Clock extends Date { static now() { return clock; } }
  const window = {
    location: { origin: options.origin ?? settings.origin }, crypto: { randomUUID },
    localStorage: {
      get length() { return store.size; }, key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (key: string) => { if (options.denied) throw Error("Denied"); return store.get(key) ?? null; },
      setItem: (key: string, value: string) => { if (options.denied) throw Error("Denied"); store.set(key, value); }, removeItem: (key: string) => { store.delete(key); },
    },
    navigator: {},
    addEventListener: (name: string, fn: () => void) => { const set = events.get(name) ?? new Set(); set.add(fn); events.set(name, set); },
    removeEventListener: (name: string, fn: () => void) => { events.get(name)?.delete(fn); },
    setTimeout: (fn: () => void, delay: number) => { timers.set(++timer, { fn, delay }); return timer; }, clearTimeout: (id: number) => { timers.delete(id); },
    fetch: options.fetch ?? (async (_input, init) => { const body = String(init?.body); calls.push(body); const data = JSON.parse(body); return Response.json({ accepted: true, externalId: data.externalId, testMode: true, provenance: "website_reported" }, { status: 202 }); }),
  };
  const context = createContext({ window, AbortController, URL, Date: Clock, JSON, Object, Number, Math, Error, Promise });
  const code = leadTrackerCode(options.configuration ?? settings); const script = code.slice("<script>".length, -"</script>".length);
  runInContext(script, context);
  return { tracker: (window as typeof window & { shturmanLead: Tracker }).shturmanLead, calls, store, window, events, timers, advance: (ms: number) => { clock += ms; }, install: (configuration: typeof settings) => { const code = leadTrackerCode(configuration); runInContext(code.slice(8, -9), context); return (window as typeof window & { shturmanLead: Tracker }).shturmanLead; }, reinstall: () => runInContext(script, context) };
}
describe("Код устойчивой доставки сайта", () => {
  it("генерирует исполняемый script без секретов и без вызова цели Метрики", async () => {
    const h = harness(), data = receipt(); expect(h.calls).toHaveLength(0);
    expect(h.tracker.accepted(data)).toEqual({ queued: true }); await h.tracker.flush();
    expect(h.calls.map(body => JSON.parse(body))).toEqual([data]); expect(h.tracker.status()).toMatchObject([{ service: "accepted", metrikaDelivery: "test_disabled" }]);
  });
  it("после потери ответа и перезапуска отправляет то же тело", async () => {
    const store = new Map<string, string>(), bodies: string[] = [];
    const h = harness({ store, fetch: async (_url, init) => { bodies.push(String(init?.body)); throw Error("Lost response"); } });
    h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.tracker.status()[0]?.service).toBe("pending"); h.tracker.stop();
    const second = harness({ store }); second.advance(2000); await second.tracker.flush();
    expect(second.calls).toEqual(bodies); expect(second.tracker.status()[0]?.service).toBe("accepted");
  });
  it("успешная запись переживает перезагрузку без повторной передачи", async () => {
    const h = harness(), data = receipt(); h.tracker.accepted(data); await h.tracker.flush(); h.tracker.stop();
    const second = harness({ store: h.store }); second.tracker.accepted(data); await second.tracker.flush(); expect(second.calls).toHaveLength(0);
  });
  it("два окна сохраняют разные заявки без потери общего массива", async () => {
    const store = new Map<string, string>(), a = harness({ store }), b = harness({ store }), first = receipt(), second = receipt();
    a.tracker.accepted(first); b.tracker.accepted(second); await Promise.all([a.tracker.flush(), b.tracker.flush()]);
    expect(a.tracker.status().map(row => row.externalId).sort()).toEqual([first.externalId, second.externalId].sort());
    b.advance(2000); await b.tracker.flush();
    expect(a.tracker.status().every(row => row.service === "accepted")).toBe(true);
  });
  it("отвергает изменение содержания UUID и дополнительные поля оплаты", () => {
    const h = harness(), data = receipt(); h.tracker.accepted(data);
    expect(h.tracker.accepted({ ...data, clientId: "123" })).toMatchObject({ queued: false, reason: "conflict" });
    expect(h.tracker.accepted({ ...receipt(), status: "paid" })).toMatchObject({ queued: false, reason: "invalid_receipt" });
    expect(h.tracker.accepted({ ...receipt(), yclid: 123 })).toMatchObject({ queued: false });
  });
  it("запрет хранения и неверный сайт не выдают успех и не ломают форму", async () => {
    const denied = harness({ denied: true }); expect(denied.tracker.accepted(receipt())).toMatchObject({ queued: false, reason: "storage_unavailable" });
    const other = harness({ origin: "https://other.example.test" }); expect(other.tracker.accepted(receipt())).toMatchObject({ queued: false, reason: "wrong_origin" }); await other.tracker.flush(); expect(other.calls).toHaveLength(0);
  });
  it.each([400, 403, 404, 409])("ошибка %s приостанавливает запись вместо бесконечного повтора", async status => {
    let calls = 0; const h = harness({ fetch: async () => { calls++; return Response.json({}, { status }); } }); h.tracker.accepted(receipt()); await h.tracker.flush(); await h.tracker.flush();
    expect(calls).toBe(1); expect(h.tracker.status()[0]?.service).toBe("paused");
  });
  it("чужой UUID в ответе не подтверждает доставку", async () => {
    const h = harness({ fetch: async () => Response.json({ accepted: true, externalId: randomUUID(), testMode: true, provenance: "website_reported" }) });
    h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.tracker.status()[0]?.service).toBe("pending");
  });
  it("повтор установки не добавляет слушателей, stop снимает собственные", () => {
    const h = harness(); h.reinstall(); expect(h.events.get("online")?.size).toBe(1); expect(h.events.get("storage")?.size).toBe(1);
    h.tracker.stop(); expect(h.events.get("online")?.size).toBe(0); expect(h.tracker.accepted(receipt())).toMatchObject({ queued: false, reason: "stopped" });
  });
  it("старое событие, будущее время и неверная дата отвергаются", () => {
    const h = harness();
    for (const occurredAt of ["2020-01-01T00:00:00.000Z", new Date(Date.now() + 60000).toISOString(), "2026-02-31T01:00:00.000Z"]) expect(h.tracker.accepted({ ...receipt(), occurredAt })).toMatchObject({ queued: false });
  });
  it.each([408, 429, 500, 503])("ошибка %s повторяется только после задержки", async status => {
    let calls = 0; const h = harness({ fetch: async (_url, init) => { calls++; const data = JSON.parse(String(init?.body)); return calls === 1 ? Response.json({}, { status, headers: { "Retry-After": "30" } }) : Response.json({ accepted: true, externalId: data.externalId, testMode: true, provenance: "website_reported" }, { status: 202 }); } });
    h.tracker.accepted(receipt()); await h.tracker.flush(); await h.tracker.flush(); expect(calls).toBe(1);
    h.advance(31000); await h.tracker.flush(); expect(calls).toBe(2); expect(h.tracker.status()[0]?.service).toBe("accepted");
  });
  it("повреждённая запись видна, не отправляется и не блокирует другую", async () => {
    const h = harness(), data = receipt(); h.tracker.accepted(data);
    const key = [...h.store.keys()][0]!; h.store.set(key, "{bad-json"); h.tracker.accepted(receipt()); await h.tracker.flush();
    expect(h.calls).toHaveLength(1); expect(h.tracker.status().some(row => row.reason === "storage_corrupted")).toBe(true);
  });
  it("семь суток без доставки дают expired, не accepted", async () => {
    const h = harness(); h.tracker.accepted(receipt()); h.advance(8 * 86400000); await h.tracker.flush();
    expect(h.calls).toHaveLength(0); expect(h.tracker.status()[0]?.service).toBe("expired");
  });
  it("заполненная очередь не удаляет непереданные заявки ради новой", () => {
    const h = harness(), occurredAt = receipt().occurredAt;
    for (let i = 0; i < 500; i++) expect(h.tracker.accepted({ externalId: randomUUID(), occurredAt })).toEqual({ queued: true });
    expect(h.tracker.accepted({ externalId: randomUUID(), occurredAt })).toMatchObject({ queued: false, reason: "queue_full" }); expect(h.tracker.status()).toHaveLength(500);
  });
  it("таймаут прерывает зависший запрос и сохраняет прежнюю заявку", async () => {
    const h = harness({ fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => { init?.signal?.addEventListener("abort", () => reject(Error("Aborted"))); }) });
    h.tracker.accepted(receipt()); const pending = h.tracker.flush();
    for (let i = 0; i < 80 && ![...h.timers.values()].some(value => value.delay === 8000); i++) await Promise.resolve();
    const timeout = [...h.timers.values()].find(value => value.delay === 8000); expect(timeout).toBeDefined(); timeout!.fn(); await pending;
    expect(h.tracker.status()[0]?.service).toBe("pending"); expect([...h.timers.values()].filter(value => value.delay === 8000)).toHaveLength(0);
  });
  it("новая установка того же бизнеса подбирает очередь со старым неизменным телом", async () => {
    const first = harness(), data = receipt(); first.tracker.accepted(data); first.tracker.stop();
    const nextSource = randomUUID(), second = harness({ store: first.store, configuration: { ...settings, sourceId: nextSource, endpoint: `https://app.example.test/api/collect/leads?source=${nextSource}` } });
    await second.tracker.flush(); expect(second.calls.map(body => JSON.parse(body))).toEqual([data]);
  });
  it("другой бизнес и настоящий режим не подбирают тестовую очередь", async () => {
    const first = harness(); first.tracker.accepted(receipt());
    const live = harness({ store: first.store, configuration: { ...settings, testMode: false } }); await live.tracker.flush(); expect(live.tracker.status()).toHaveLength(0);
    const business = randomUUID(), other = harness({ store: first.store, configuration: { ...settings, businessId: business, eventName: `shturman_lead_${business.replaceAll("-", "")}` } });
    await other.tracker.flush(); expect(other.calls).toHaveLength(0); expect(other.tracker.status()).toHaveLength(0);
  });
  it("второй бизнес в одном окне останавливает доставку и явно сообщает конфликт установки", async () => {
    const h = harness(), business = randomUUID(); h.tracker.accepted(receipt());
    const other = h.install({ ...settings, businessId: business, eventName: `shturman_lead_${business.replaceAll("-", "")}` });
    expect(other.accepted(receipt())).toMatchObject({ queued: false, reason: "installation_conflict" });
    await h.tracker.flush(); await other.flush(); expect(h.calls).toHaveLength(0);
  });
  it("при нескольких flush одновременно выполняется один запрос", async () => {
    const h = harness(); h.tracker.accepted(receipt()); await Promise.all([h.tracker.flush(), h.tracker.flush(), h.tracker.flush()]); expect(h.calls).toHaveLength(1);
  });
  it("отсутствие серверного подтверждения в теле не превращается в успех", async () => {
    const h = harness({ fetch: async () => new Response("<html>login</html>", { status: 200 }) }); h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.tracker.status()[0]?.service).toBe("pending");
  });
  it("занятая общая блокировка не отправляет запрос, освобождённая позволяет доставку", async () => {
    const h = harness(); let available = false;
    Object.assign(h.window.navigator, { locks: { request: async (_name: string, _options: object, callback: (lock: object | null) => unknown) => callback(available ? {} : null) } });
    h.tracker.accepted(receipt()); await h.tracker.flush(); expect(h.calls).toHaveLength(0);
    available = true; await h.tracker.flush(); expect(h.calls).toHaveLength(1);
  });
  it("рабочий режим не объявляет неподключённую Метрику отправленной", () => {
    const h = harness({ configuration: { ...settings, testMode: false } }); h.tracker.accepted(receipt());
    expect(h.tracker.status()[0]?.metrikaDelivery).toBe("pending_service");
  });
  it.each(["publicKey", "origin", "endpoint", "eventName"])("генератор проверяет %s", key => {
    expect(() => leadTrackerCode({ ...settings, [key]: "</script><script>alert(1)</script>" })).toThrow();
  });
});
