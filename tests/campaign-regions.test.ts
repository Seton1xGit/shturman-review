import { randomBytes, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, describe, it, expect, vi } from "vitest";
import { encryptToken } from "../src/server/auth/token-crypto";
import { createBusiness, createBudget } from "../src/server/businesses/store";
import { CampaignRegions, readRegions } from "../src/server/campaigns/regions";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication, readPublication } from "../src/server/campaigns/publications";
import { migrate } from "../src/server/migrations";

let pool: Pool;
const owners: string[] = [];
const config = { clientId: "regions-fixture", clientSecret: "regions-fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
const city = { GeoRegionId: 54, GeoRegionName: "Екатеринбург", ParentGeoRegionNames: { Items: ["Свердловская область"] } };
const country = { GeoRegionId: 225, GeoRegionName: "Россия", ParentGeoRegionNames: { Items: [""] } };
beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 60000);
afterAll(async () => { if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners]); await pool.end(); } });

const goodFetch = () => vi.fn<typeof fetch>(async (_url, options) => {
  const body = JSON.parse(String(options?.body));
  expect(body.method).toBe("getGeoRegions");
  const ids: number[] | undefined = body.params.SelectionCriteria.RegionIds;
  return Response.json({ result: { GeoRegions: ids ? [city, country].filter(region => ids.includes(region.GeoRegionId)) : [city] } });
});
async function fixture() {
  const owner = randomUUID(), businessId = randomUUID(), connectionId = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Regions fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: businessId, name: "Тестовый салон", city: "Екатеринбург", services: "Маникюр и уход", website: "https://example.test", offer: "Уход по записи" });
  const sealed = encryptToken(JSON.stringify({ accessToken: "fixture-region-token" }), `${owner}:direct:tokens:${connectionId}`, config.encryptionKey);
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','region-fixture','RUB','CLIENT','connected',$3,now())", [owner, connectionId, sealed]);
  const state = await readRegions(pool, owner, businessId);
  const fetcher = goodFetch(), service = new CampaignRegions(pool, config, fetcher);
  return { owner, businessId, fetcher, service, input: { businessId, operationId: randomUUID(), expectedRevision: 0, connectionVersion: state.connectionVersion!, regionIds: [54] } };
}

describe("Выбор регионов владельцем бизнеса", () => {
  it("пустая настройка не считается проверенной и не раскрывает разрешение", async () => {
    const f = await fixture(); expect(await readRegions(pool, f.owner, f.businessId)).toMatchObject({ revision: 0, regions: [], verified: false, connected: true });
    expect(JSON.stringify(await readRegions(pool, f.owner, f.businessId))).not.toMatch(/tokens|fixture-region-token|envelope/);
  });
  it("ищет через прямой клиент только после проверки владельца", async () => {
    const f = await fixture(); expect(await f.service.search(f.owner, f.businessId, "Екатеринбург")).toMatchObject({ regions: [{ id: 54, name: "Екатеринбург" }], connectionVersion: f.input.connectionVersion });
    expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect(String(f.fetcher.mock.calls[0]?.[0])).toBe("https://api.direct.yandex.com/json/v501/dictionaries");
  });
  it("чужой владелец не читает, не ищет и не сохраняет", async () => {
    const f = await fixture(), stranger = randomUUID();
    await expect(readRegions(pool, stranger, f.businessId)).rejects.toMatchObject({ status: 404 });
    await expect(f.service.search(stranger, f.businessId, "Москва")).rejects.toMatchObject({ status: 404 });
    await expect(f.service.save(stranger, f.input)).rejects.toMatchObject({ status: 404 }); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it.each(["", "я", "я".repeat(129)])("отвергает неверную строку поиска до сети: %s", async name => {
    const f = await fixture(); await expect(f.service.search(f.owner, f.businessId, name)).rejects.toThrow(); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("сохраняет проверенные подписи и одну понятную историю", async () => {
    const f = await fixture(); const result = await f.service.save(f.owner, f.input);
    expect(result.current).toMatchObject({ revision: 1, verified: true, regions: [{ id: 54, name: "Екатеринбург", parents: ["Свердловская область"] }] });
    expect(result.applied.revision).toBe(1);
    const events = await pool.query("SELECT explanation,details FROM audit_events WHERE business_id=$1 AND kind='business_regions_saved'", [f.businessId]);
    expect(events.rows).toHaveLength(1); expect(events.rows[0].explanation).toContain("Екатеринбург"); expect(JSON.stringify(events.rows)).not.toMatch(/tokens|fixture-region-token|envelope/);
  });
  it.each([[], [0], [-54], [54, 54], [1.5], [Number.MAX_SAFE_INTEGER + 1], Array(51).fill(54), [undefined]].map(values => ({ values })))("не принимает неверный список номеров: $values", async ({ values }) => {
    const f = await fixture(); await expect(f.service.save(f.owner, { ...f.input, regionIds: values })).rejects.toThrow(); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("не принимает название, подставленное браузером", async () => {
    const f = await fixture(); await expect(f.service.save(f.owner, { ...f.input, regions: [{ id: 54, name: "Подмена" }] })).rejects.toThrow(); expect(f.fetcher).not.toHaveBeenCalled();
  });
  it("не сохраняет неизвестный номер", async () => {
    const f = await fixture(); await expect(f.service.save(f.owner, { ...f.input, regionIds: [999999999] })).rejects.toThrow(); expect((await readRegions(pool, f.owner, f.businessId)).revision).toBe(0);
  });
  it("повтор после потери ответа не обращается в Яндекс и не дублирует историю", async () => {
    const f = await fixture(); const first = await f.service.save(f.owner, f.input);
    expect(await f.service.save(f.owner, f.input)).toEqual(first); expect(f.fetcher).toHaveBeenCalledTimes(1);
    expect((await pool.query("SELECT count(*)::int n FROM audit_events WHERE business_id=$1 AND kind='business_regions_saved'", [f.businessId])).rows[0].n).toBe(1);
  });
  it("повтор сохраняет также порядок полей ответа после чтения JSON из базы", async () => {
    const f = await fixture(); const first = await f.service.save(f.owner, f.input);
    expect(JSON.stringify(await f.service.save(f.owner, f.input))).toBe(JSON.stringify(first));
  });
  it("перестановка выбранного не меняет смысл повторной операции", async () => {
    const f = await fixture(), input = { ...f.input, regionIds: [225, 54] };
    const first = await f.service.save(f.owner, input); expect(await f.service.save(f.owner, { ...input, regionIds: [54, 225] })).toEqual(first);
    expect(first.current.regions.map(region => region.id)).toEqual([54, 225]);
  });
  it("отвергает другой набор с прежним номером операции", async () => {
    const f = await fixture(); await f.service.save(f.owner, f.input);
    await expect(f.service.save(f.owner, { ...f.input, regionIds: [225] })).rejects.toMatchObject({ status: 409 }); expect(f.fetcher).toHaveBeenCalledTimes(1);
  });
  it("два одинаковых одновременных сохранения имеют один результат", async () => {
    const f = await fixture(); const results = await Promise.all([f.service.save(f.owner, f.input), f.service.save(f.owner, f.input)]); expect(results[0]).toEqual(results[1]);
    expect((await pool.query("SELECT count(*)::int n FROM business_direct_region_operations WHERE business_id=$1", [f.businessId])).rows[0].n).toBe(1);
  });
  it("два разных первых сохранения не перезаписывают друг друга", async () => {
    const f = await fixture(); const results = await Promise.allSettled([f.service.save(f.owner, f.input), f.service.save(f.owner, { ...f.input, operationId: randomUUID(), regionIds: [225] })]);
    expect(results.filter(result => result.status === "fulfilled")).toHaveLength(1); expect(results.find(result => result.status === "rejected")).toMatchObject({ reason: { status: 409 } });
  });
  it("повтор старой операции отдельно возвращает актуальный последующий выбор", async () => {
    const f = await fixture(); await f.service.save(f.owner, f.input);
    await f.service.save(f.owner, { ...f.input, operationId: randomUUID(), expectedRevision: 1, regionIds: [225] });
    const result = await f.service.save(f.owner, f.input); expect(result.applied.revision).toBe(1); expect(result.current).toMatchObject({ revision: 2, regions: [{ id: 225, name: "Россия", parents: [] }] });
  });
  it("отключённый кабинет сохраняет подписи, но снимает подтверждение", async () => {
    const f = await fixture(); await f.service.save(f.owner, f.input);
    await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
    expect(await readRegions(pool, f.owner, f.businessId)).toMatchObject({ revision: 1, connected: false, verified: false, regions: [{ id: 54 }] });
    expect((await f.service.save(f.owner, f.input)).current.verified).toBe(false);
    await expect(f.service.search(f.owner, f.businessId, "Москва")).rejects.toMatchObject({ status: 409 });
  });
  it("замена разрешения во время ответа не сохраняет географию", async () => {
    const f = await fixture(); const fetcher = vi.fn<typeof fetch>(async () => {
      await pool.query("UPDATE direct_connections SET tokens_envelope=tokens_envelope||'changed' WHERE owner_id=$1", [f.owner]);
      return Response.json({ result: { GeoRegions: [city] } });
    });
    await expect(new CampaignRegions(pool, config, fetcher).save(f.owner, f.input)).rejects.toMatchObject({ status: 409 }); expect((await readRegions(pool, f.owner, f.businessId)).revision).toBe(0);
  });
  it("ошибка площадки оставляет сохранённые данные", async () => {
    const f = await fixture(); const first = await f.service.save(f.owner, f.input);
    const broken = new CampaignRegions(pool, config, vi.fn<typeof fetch>(async () => Response.json({ error: { error_code: 53, error_string: "fixture" } })));
    await expect(broken.save(f.owner, { ...f.input, expectedRevision: 1, operationId: randomUUID() })).rejects.toMatchObject({ status: 502 });
    expect(await readRegions(pool, f.owner, f.businessId)).toEqual(first.current);
  });
  it("изменение подключения во время поиска отвергает устаревшие варианты", async () => {
    const f = await fixture(); const fetcher = vi.fn<typeof fetch>(async () => {
      await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
      return Response.json({ result: { GeoRegions: [city] } });
    });
    await expect(new CampaignRegions(pool, config, fetcher).search(f.owner, f.businessId, "Екатеринбург")).rejects.toMatchObject({ status: 409 });
  });
  it("ошибка истории отменяет выбор и запись операции вместе", async () => {
    const f = await fixture(), trigger = `region_audit_${f.owner.replaceAll("-", "")}`;
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='business_regions_saved' THEN RAISE EXCEPTION 'Fixture audit unavailable'; END IF; RETURN NEW; END $$; CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      await expect(f.service.save(f.owner, f.input)).rejects.toThrow("Fixture audit unavailable");
      expect((await readRegions(pool, f.owner, f.businessId)).revision).toBe(0);
      expect((await pool.query("SELECT count(*)::int n FROM business_direct_region_operations WHERE business_id=$1", [f.businessId])).rows[0].n).toBe(0);
    } finally { await pool.query(`DROP TRIGGER ${trigger} ON audit_events; DROP FUNCTION ${trigger}()`); }
  });
  it("новый снимок содержит регионы, а смена выбора делает его устаревшим", async () => {
    const f = await fixture(); await f.service.save(f.owner, f.input);
    const planId = randomUUID(), draftId = randomUUID();
    await createBudget(pool, f.owner, f.businessId, { id: planId, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
    await saveDraft(pool, f.owner, { id: draftId, planId, expectedRevision: 0, operationId: randomUUID(), copy: { titles: ["Маникюр и уход"], texts: ["Уход за руками по записи."], href: "https://example.test" } });
    await approveDraft(pool, f.owner, { id: draftId, expectedRevision: 1, operationId: randomUUID() });
    const connectionId = (await pool.query("SELECT id FROM direct_connections WHERE owner_id=$1", [f.owner])).rows[0].id;
    const publication = await preparePublication(pool, f.owner, { draftId, expectedRevision: 2, connectionId, operationId: randomUUID() });
    expect(publication.snapshot).toMatchObject({ version: 2, geography: { revision: 1, regions: [{ id: 54, name: "Екатеринбург" }] } });
    expect(publication.blockers).not.toContain("geography"); expect(publication.canSpend).toBe(false);
    await f.service.save(f.owner, { ...f.input, expectedRevision: 1, operationId: randomUUID(), regionIds: [225] });
    expect((await readPublication(pool, f.owner, publication.id)).state).toBe("stale");
    expect((await readPublication(pool, f.owner, publication.id)).snapshot).toEqual(publication.snapshot);
  });
});
