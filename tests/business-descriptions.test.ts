import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { beforeAll, afterAll, afterEach, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget, reserveBudget } from "../src/server/businesses/store";
import { BusinessDescriptions } from "../src/server/businesses/descriptions";

let pool: Pool; const owners: string[] = [];
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });
async function fixture() {
  const owner = randomUUID(), business = randomUUID(); owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Editor fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: business, name: "Студия", services: "Йога для начинающих", city: "Екатеринбург", website: "https://example.test", offer: "Запись на удобное время" });
  const service = new BusinessDescriptions(pool), current = await service.read(owner, business);
  const command = (name = "Новая студия") => ({ operationId: randomUUID(), expectedHash: current.contentHash, values: { ...current.values, name } });
  return { owner, business, service, current, command };
}
it("читает собственные сведения без создания команды", async () => {
  const f = await fixture(); expect(f.current.values.name).toBe("Студия"); expect(f.current.contentHash).toMatch(/^[a-f0-9]{64}$/);
  expect((await pool.query("SELECT count(*) FROM business_description_commands WHERE business_id=$1", [f.business])).rows[0].count).toBe("0");
});
it("два одновременных изменения не затирают друг друга", async () => {
  const f = await fixture();
  const results = await Promise.allSettled([f.service.save(f.owner, f.business, f.command("Первое окно")), f.service.save(f.owner, f.business, f.command("Второе окно"))]);
  expect(results.filter(x => x.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find(x => x.status === "rejected"); expect(rejected?.status === "rejected" && rejected.reason.status).toBe(409);
  expect((await pool.query("SELECT count(*) FROM business_description_commands WHERE business_id=$1", [f.business])).rows[0].count).toBe("1");
});
it("возврат прежнего сайта не восстанавливает прежнее подтверждение аналитики", async () => {
  const f = await fixture();
  const siteVersion = async () => (await pool.query("SELECT analytics_site_version FROM businesses WHERE id=$1", [f.business])).rows[0].analytics_site_version;
  const initial = await siteVersion();
  const one = await f.service.save(f.owner, f.business, { ...f.command(), values: { ...f.current.values, website: "https://new.example.test" } });
  const intermediate = await siteVersion(); expect(intermediate).not.toBe(initial);
  await f.service.save(f.owner, f.business, { operationId: randomUUID(), expectedHash: one.current.contentHash, values: f.current.values });
  expect(await siteVersion()).not.toBe(initial); expect(await siteVersion()).not.toBe(intermediate);
  expect((await f.service.read(f.owner, f.business)).contentHash).toBe(f.current.contentHash);
});
it("пустое изменение и его повтор сохраняются один раз без смены сайта", async () => {
  const f = await fixture(), command = { ...f.command(), values: f.current.values };
  const before = (await pool.query("SELECT analytics_site_version FROM businesses WHERE id=$1", [f.business])).rows;
  expect((await f.service.save(f.owner, f.business, command)).changedFields).toEqual([]);
  expect((await f.service.save(f.owner, f.business, command)).replayed).toBe(true);
  expect((await pool.query("SELECT analytics_site_version FROM businesses WHERE id=$1", [f.business])).rows).toEqual(before);
  expect((await pool.query("SELECT count(*) FROM business_description_commands WHERE business_id=$1", [f.business])).rows[0].count).toBe("1");
});
it("ошибка записи истории откатывает описание, команду и версию сайта", async () => {
  const f = await fixture(), command = { ...f.command(), values: { ...f.current.values, website: "https://rollback.example.test" } };
  const version = (await pool.query("SELECT analytics_site_version FROM businesses WHERE id=$1", [f.business])).rows;
  const name = `editor_failure_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='business_description_saved' THEN RAISE EXCEPTION 'intentional editor audit failure'; END IF; RETURN NEW; END $$; CREATE TRIGGER ${name} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    await expect(f.service.save(f.owner, f.business, command)).rejects.toThrow("intentional editor audit failure");
    expect(await f.service.read(f.owner, f.business)).toEqual(f.current);
    expect((await pool.query("SELECT analytics_site_version FROM businesses WHERE id=$1", [f.business])).rows).toEqual(version);
    expect((await pool.query("SELECT count(*) FROM business_description_commands WHERE business_id=$1", [f.business])).rows[0].count).toBe("0");
  } finally { await pool.query(`DROP TRIGGER ${name} ON audit_events; DROP FUNCTION ${name}()`); }
  expect((await f.service.save(f.owner, f.business, command)).current.values.website).toBe(command.values.website);
});
it("историю команды нельзя переписать или удалить отдельно", async () => {
  const f = await fixture(); await f.service.save(f.owner, f.business, f.command());
  await expect(pool.query("UPDATE business_description_commands SET changed_fields='{}' WHERE business_id=$1", [f.business])).rejects.toThrow("immutable");
  await expect(pool.query("DELETE FROM business_description_commands WHERE business_id=$1", [f.business])).rejects.toThrow("immutable");
});
it("изменение не освобождает уже зарезервированные деньги", async () => {
  const f = await fixture(), plan = randomUUID();
  await createBudget(pool, f.owner, f.business, { id: plan, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  await reserveBudget(pool, f.owner, plan, randomUUID(), 120000n);
  const plans = (await pool.query("SELECT * FROM budget_plans WHERE id=$1", [plan])).rows;
  const reservations = (await pool.query("SELECT * FROM budget_reservations WHERE plan_id=$1", [plan])).rows;
  expect(reservations).toHaveLength(1);
  await f.service.save(f.owner, f.business, f.command());
  expect((await pool.query("SELECT * FROM budget_plans WHERE id=$1", [plan])).rows).toEqual(plans);
  expect((await pool.query("SELECT * FROM budget_reservations WHERE plan_id=$1", [plan])).rows).toEqual(reservations);
});
it("сохраняет изменение, историю и повторяет тот же запрос без второй записи", async () => {
  const f = await fixture(), command = f.command(), saved = await f.service.save(f.owner, f.business, command);
  expect(saved.current.values.name).toBe("Новая студия"); expect(saved.current.contentHash).not.toBe(f.current.contentHash);
  expect(saved.changedFields).toEqual(["name"]); expect((await f.service.save(f.owner, f.business, command)).current).toEqual(saved.current);
  expect((await pool.query("SELECT count(*) FROM business_description_commands WHERE business_id=$1", [f.business])).rows[0].count).toBe("1");
  expect((await pool.query("SELECT count(*) FROM audit_events WHERE business_id=$1 AND kind='business_description_saved'", [f.business])).rows[0].count).toBe("1");
});
it("не перезаписывает новую версию из старого окна и возвращает текущее при старом повторе", async () => {
  const f = await fixture(), first = f.command(), one = await f.service.save(f.owner, f.business, first);
  const two = await f.service.save(f.owner, f.business, { operationId: randomUUID(), expectedHash: one.current.contentHash, values: { ...one.current.values, city: "Казань" } });
  await expect(f.service.save(f.owner, f.business, f.command("Прежнее окно"))).rejects.toMatchObject({ status: 409 });
  expect((await f.service.save(f.owner, f.business, first)).current).toEqual(two.current);
  await expect(f.service.save(f.owner, f.business, { ...first, values: { ...first.values, name: "Другое" } })).rejects.toMatchObject({ status: 409 });
});
it("не открывает и не меняет чужой бизнес", async () => {
  const f = await fixture(), other = await fixture();
  await expect(f.service.read(other.owner, f.business)).rejects.toMatchObject({ status: 404 });
  await expect(f.service.save(other.owner, f.business, f.command())).rejects.toMatchObject({ status: 404 });
  expect(await f.service.read(f.owner, f.business)).toEqual(f.current);
});
it("не меняет денежные планы при изменении описания", async () => {
  const f = await fixture(); await createBudget(pool, f.owner, f.business, { id: randomUUID(), amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  const before = (await pool.query("SELECT * FROM budget_plans WHERE business_id=$1", [f.business])).rows;
  await f.service.save(f.owner, f.business, f.command());
  expect((await pool.query("SELECT * FROM budget_plans WHERE business_id=$1", [f.business])).rows).toEqual(before);
  expect((await pool.query("SELECT count(*) FROM budget_reservations r JOIN budget_plans p ON p.id=r.plan_id WHERE p.owner_id=$1", [f.owner])).rows[0].count).toBe("0");
});
