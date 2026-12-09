import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { createBusiness, createBudget, reserveBudget } from "../src/server/businesses/store";
import { saveDraft, approveDraft } from "../src/server/campaigns/drafts";
import { preparePublication, readPublication } from "../src/server/campaigns/publications";
import { ExperimentPlans } from "../src/server/experiments/plans";

let pool: Pool;
const owners: string[] = [];
const copy = { titles: ["Маникюр и уход за руками", "Запись на удобное время"], texts: ["Условия и запись на сайте.", "Уход за руками по записи."], href: "https://example.test/booking" };
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: url, max: 8 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => {
  vi.restoreAllMocks();
  if (pool) await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]);
});
afterAll(async () => { await pool?.end(); });

async function fixture() {
  const owner = randomUUID(), business = randomUUID(), budget = randomUUID(), draftId = randomUUID(), connection = randomUUID();
  owners.push(owner);
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,\'Experiment fixture\',$2,false,now(),now())', [owner, `${owner}@example.test`]);
  await createBusiness(pool, owner, { id: business, name: "Тестовый салон", services: "Маникюр и уход", city: "Екатеринбург", website: copy.href, offer: "Уход за руками по записи" });
  await createBudget(pool, owner, business, { id: budget, amountRubles: "5000", startsOn: "2030-01-01", endsOn: "2030-01-07" });
  const draft = await saveDraft(pool, owner, { id: draftId, planId: budget, operationId: randomUUID(), expectedRevision: 0, copy });
  const approved = await approveDraft(pool, owner, { id: draftId, expectedRevision: draft.revision, operationId: randomUUID() });
  await pool.query("INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,verified_at) VALUES($1,$2,'123','experiment-fixture','RUB','CLIENT','connected','experiment-fixture-envelope',now())", [owner, connection]);
  const publication = await preparePublication(pool, owner, { draftId, expectedRevision: approved.revision, connectionId: connection, operationId: randomUUID() });
  const service = new ExperimentPlans(pool);
  const command = { operationId: randomUUID(), publicationId: publication.id, changedField: "title" as const, replacement: "Маникюр по предварительной записи", hypothesis: "Понятное условие записи увеличит число новых клиентов", minimumImprovementBasisPoints: 1000, analysisOn: "2030-01-21" };
  return { owner, business, budget, publication, service, command, draftId, approved };
}

it("сохраняет два варианта с одним изменением и без внешнего запуска", async () => {
  const f = await fixture(), network = vi.spyOn(globalThis, "fetch");
  const saved = await f.service.register(f.owner, f.business, f.command);
  expect(saved).toMatchObject({ businessId: f.business, planId: f.budget, publicationId: f.publication.id, state: "planned", sourceCurrent: true, canSpend: false, dispatchAllowed: false, providerStarted: false, conclusion: null, sampleBasisPoints: [5000, 5000], primaryMetric: "confirmed_first_paid_customers", analysisOn: "2030-01-21" });
  expect(saved.baseline).toEqual(copy);
  expect(saved.candidate).toEqual({ ...copy, titles: [f.command.replacement, copy.titles[1]] });
  expect(await f.service.read(f.owner, f.business, saved.id)).toEqual(saved);
  expect(network).not.toHaveBeenCalled();
});
it("проверяет основной текст тем же отправителем и не меняет другие элементы", async () => {
  const f = await fixture(), replacement = "Запишитесь на удобное время на сайте.";
  const saved = await f.service.register(f.owner, f.business, { ...f.command, changedField: "text", replacement });
  expect(saved.candidate).toEqual({ ...copy, texts: [replacement, copy.texts[1]] });
});
it("повтор команды и параллельный повтор создают одну запись и одно событие", async () => {
  const f = await fixture();
  const [a, b] = await Promise.all([f.service.register(f.owner, f.business, f.command), f.service.register(f.owner, f.business, f.command)]);
  expect(a).toEqual(b);
  expect(await f.service.register(f.owner, f.business, { ...f.command, replacement: ` ${f.command.replacement} ` })).toEqual(a);
  expect((await pool.query("SELECT count(*) FROM advertising_experiment_plans WHERE business_id=$1", [f.business])).rows[0].count).toBe("1");
  expect((await pool.query("SELECT count(*) FROM audit_events WHERE business_id=$1 AND kind='advertising_experiment_planned'", [f.business])).rows[0].count).toBe("1");
});
it("изменённое содержание прежней команды конфликтует", async () => {
  const f = await fixture(); await f.service.register(f.owner, f.business, f.command);
  await expect(f.service.register(f.owner, f.business, { ...f.command, hypothesis: "Другая проверяемая гипотеза" })).rejects.toMatchObject({ status: 409 });
});
it("повтор после изменения источника возвращает историю, не оживляя её", async () => {
  const f = await fixture(), saved = await f.service.register(f.owner, f.business, f.command);
  await pool.query("UPDATE businesses SET offer='Новое условие записи' WHERE id=$1", [f.business]);
  const replay = await f.service.register(f.owner, f.business, f.command);
  expect(replay).toMatchObject({ id: saved.id, sourceCurrent: false, providerStarted: false });
  expect(replay.baseline).toEqual(saved.baseline);
  await expect(f.service.register(f.owner, f.business, { ...f.command, operationId: randomUUID() })).rejects.toMatchObject({ status: 409 });
});
it("отзыв подключения делает сохранённый план неприменимым", async () => {
  const f = await fixture(), saved = await f.service.register(f.owner, f.business, f.command);
  await pool.query("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL WHERE owner_id=$1", [f.owner]);
  expect(await f.service.read(f.owner, f.business, saved.id)).toMatchObject({ sourceCurrent: false, dispatchAllowed: false });
});
it("чужой владелец, бизнес и публикация не раскрывают данные", async () => {
  const a = await fixture(), b = await fixture(), saved = await a.service.register(a.owner, a.business, a.command);
  await expect(a.service.read(b.owner, a.business, saved.id)).rejects.toMatchObject({ status: 404 });
  await expect(a.service.register(b.owner, a.business, a.command)).rejects.toMatchObject({ status: 404 });
  await expect(a.service.register(b.owner, b.business, a.command)).rejects.toMatchObject({ status: 404 });
  await expect(a.service.read(a.owner, randomUUID(), saved.id)).rejects.toMatchObject({ status: 404 });
});
it("неизменённое объявление не регистрируется как эксперимент", async () => {
  const f = await fixture();
  await expect(f.service.register(f.owner, f.business, { ...f.command, replacement: copy.titles[0] })).rejects.toMatchObject({ status: 400 });
});
it.each([
  { patch: { replacement: "" } }, { patch: { replacement: "я".repeat(57) } },
  { patch: { changedField: "audience" } }, { patch: { canSpend: true } },
  { patch: { ownerId: "forged" } }, { patch: { sampleBasisPoints: [4000, 6000] } },
  { patch: { minimumImprovementBasisPoints: 0 } }, { patch: { minimumImprovementBasisPoints: 1.5 } },
  { patch: { analysisOn: "2030-02-31" } }, { patch: { analysisOn: "2029-12-31" } },
])("отвергает недопустимый план $patch", async ({ patch }) => {
  const f = await fixture(); await expect(f.service.register(f.owner, f.business, { ...f.command, ...patch })).rejects.toThrow();
  expect((await pool.query("SELECT count(*) FROM advertising_experiment_plans WHERE business_id=$1", [f.business])).rows[0].count).toBe("0");
});
it("план не меняет денежные обязательства или очередь", async () => {
  const f = await fixture();
  const snapshot = async () => ({ budget: (await pool.query("SELECT row_to_json(b) AS value FROM budget_plans b WHERE id=$1", [f.budget])).rows, jobs: (await pool.query("SELECT row_to_json(j) AS value FROM jobs j WHERE owner_id=$1 ORDER BY id", [f.owner])).rows, reservations: (await pool.query("SELECT row_to_json(r) AS value FROM budget_reservations r WHERE plan_id=$1 ORDER BY id", [f.budget])).rows });
  const before = await snapshot(); await f.service.register(f.owner, f.business, f.command); expect(await snapshot()).toEqual(before);
});
it("SQL не позволяет переписывать и удалять историю при существующем бизнесе", async () => {
  const f = await fixture(), saved = await f.service.register(f.owner, f.business, f.command);
  await expect(pool.query("UPDATE advertising_experiment_plans SET hypothesis='Подмена гипотезы' WHERE id=$1", [saved.id])).rejects.toMatchObject({ code: "23514" });
  await expect(pool.query("DELETE FROM advertising_experiment_plans WHERE id=$1", [saved.id])).rejects.toMatchObject({ code: "23514" });
});
it("SQL отвергает подмену владельца и несколько изменений варианта", async () => {
  const a = await fixture(), b = await fixture(), saved = await a.service.register(a.owner, a.business, a.command);
  const clone = `INSERT INTO advertising_experiment_plans(id,owner_id,business_id,plan_id,publication_id,publication_source_hash,operation_id,request_hash,hypothesis,changed_field,replacement,baseline_copy,candidate_copy,minimum_improvement_basis_points,analysis_on)
    SELECT $1,$2,business_id,plan_id,publication_id,publication_source_hash,$3,request_hash,hypothesis,changed_field,replacement,baseline_copy,jsonb_set(candidate_copy,'{href}','"https://other.example.test"'),minimum_improvement_basis_points,analysis_on FROM advertising_experiment_plans WHERE id=$4`;
  await expect(pool.query(clone, [randomUUID(), b.owner, randomUUID(), saved.id])).rejects.toThrow();
  await expect(pool.query(clone, [randomUUID(), a.owner, randomUUID(), saved.id])).rejects.toThrow();
});
it("реальный сбой записи аудита отменяет план, повтор после исправления успешен", async () => {
  const f = await fixture(), trigger = `experiment_fail_${randomUUID().replaceAll("-", "")}`;
  await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' AND NEW.kind='advertising_experiment_planned' THEN RAISE EXCEPTION 'fixture audit failure'; END IF; RETURN NEW; END $$`);
  await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_events FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
  try {
    await expect(f.service.register(f.owner, f.business, f.command)).rejects.toThrow("fixture audit failure");
    expect((await pool.query("SELECT count(*) FROM advertising_experiment_plans WHERE business_id=$1", [f.business])).rows[0].count).toBe("0");
    expect((await pool.query("SELECT count(*) FROM audit_events WHERE business_id=$1 AND kind='advertising_experiment_planned'", [f.business])).rows[0].count).toBe("0");
  } finally { await pool.query(`DROP TRIGGER ${trigger} ON audit_events`); await pool.query(`DROP FUNCTION ${trigger}()`); }
  expect(await f.service.register(f.owner, f.business, f.command)).toMatchObject({ sourceCurrent: true });
});
it("каскад удаления собственного бизнеса убирает его план", async () => {
  const f = await fixture(), saved = await f.service.register(f.owner, f.business, f.command);
  await pool.query("DELETE FROM businesses WHERE id=$1 AND owner_id=$2", [f.business, f.owner]);
  expect((await pool.query("SELECT count(*) FROM advertising_experiment_plans WHERE id=$1", [saved.id])).rows[0].count).toBe("0");
});

it.each([{ state: "active" }, { state: "paused" }])("планирует проверку бюджета $state без ослабления обычной подготовки", async ({ state }) => {
  const f = await fixture();
  await pool.query("UPDATE budget_plans SET status=$1 WHERE id=$2", [state, f.budget]);
  expect((await readPublication(pool, f.owner, f.publication.id)).state).toBe("stale");
  const saved = await f.service.register(f.owner, f.business, f.command);
  expect(saved).toMatchObject({ sourceCurrent: true, dispatchAllowed: false, providerStarted: false });
  await pool.query("UPDATE budget_plans SET status='closed' WHERE id=$1", [f.budget]);
  expect(await f.service.read(f.owner, f.business, saved.id)).toMatchObject({ sourceCurrent: false });
});

it("изменение суммы бюджета не делает старый план текущим", async () => {
  const f = await fixture(), saved = await f.service.register(f.owner, f.business, f.command);
  await pool.query("UPDATE budget_plans SET limit_kopecks=limit_kopecks+1 WHERE id=$1", [f.budget]);
  expect(await f.service.read(f.owner, f.business, saved.id)).toMatchObject({ sourceCurrent: false });
});

it("планирование совместимо с настоящим одновременным резервированием", async () => {
  const f = await fixture();
  const [saved] = await Promise.all([f.service.register(f.owner, f.business, f.command), reserveBudget(pool, f.owner, f.budget, randomUUID(), 100n)]);
  expect(saved.dispatchAllowed).toBe(false);
  expect((await pool.query("SELECT reserved_kopecks::text AS amount FROM budget_plans WHERE id=$1", [f.budget])).rows[0].amount).toBe("100");
});

it("прямая SQL-запись без собственного события аудита не сохраняется", async () => {
  const f = await fixture(), saved = await f.service.register(f.owner, f.business, f.command), id = randomUUID();
  const query = `INSERT INTO advertising_experiment_plans(id,owner_id,business_id,plan_id,publication_id,publication_source_hash,operation_id,request_hash,hypothesis,changed_field,replacement,baseline_copy,candidate_copy,minimum_improvement_basis_points,analysis_on)
    SELECT $1,owner_id,business_id,plan_id,publication_id,publication_source_hash,$2,request_hash,hypothesis,changed_field,replacement,baseline_copy,candidate_copy,minimum_improvement_basis_points,analysis_on FROM advertising_experiment_plans WHERE id=$3`;
  await expect(pool.query(query, [id, randomUUID(), saved.id])).rejects.toMatchObject({ code: "23514", message: "Experiment plan needs its own audit record" });
  expect((await pool.query("SELECT count(*) FROM advertising_experiment_plans WHERE id=$1", [id])).rows[0].count).toBe("0");
});

it("одинаковые UUID с другим регистром букв не становятся другой командой", async () => {
  const f = await fixture(), saved = await f.service.register(f.owner, f.business, f.command);
  const [normal, uppercase] = await Promise.all([
    f.service.register(f.owner, f.business, f.command),
    f.service.register(f.owner, f.business.toUpperCase(), { ...f.command, publicationId: f.command.publicationId.toUpperCase(), operationId: f.command.operationId.toUpperCase() }),
  ]);
  expect(normal).toEqual(saved); expect(uppercase).toEqual(saved);
  expect((await pool.query("SELECT count(*) FROM advertising_experiment_plans WHERE business_id=$1", [f.business])).rows[0].count).toBe("1");
});
