import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CampaignPreparationCommands } from "../src/server/campaigns/preparation-commands";
import { financialDraftFixture } from "./helpers/financial-draft-fixture";

let pool: Pool, commands: CampaignPreparationCommands;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
  commands = new CampaignPreparationCommands(pool);
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

async function fixture() {
  const f = await financialDraftFixture(pool, owners);
  const revision = (await pool.query("SELECT revision FROM campaign_drafts WHERE id=$1", [f.draftId])).rows[0].revision;
  const input = { action: "prepare", planId: f.planId, expectedDraftRevision: revision, operationId: randomUUID() };
  return { ...f, input };
}

describe("Пользовательские команды подготовки", () => {
  it("конкурирующий повтор исходной команды даёт одну задачу и одну запись команды", async () => {
    const f = await fixture(), [a, b] = await Promise.all([commands.execute(f.owner, f.input), commands.execute(f.owner, f.input)]);
    expect(a.id).toBe(b.id);
    expect((await pool.query("SELECT count(*)::int count FROM campaign_preparation_commands WHERE owner_id=$1", [f.owner])).rows[0].count).toBe(1);
    expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [f.owner])).rows[0].count).toBe(1);
    expect((await pool.query("SELECT count(*)::int count FROM budget_reservations WHERE plan_id=$1 AND released_at IS NULL", [f.planId])).rows[0].count).toBe(1);
  });

  it("потерянный ответ повтора после завершения новой задачи не создаёт ещё одну", async () => {
    const f = await fixture(), first = await commands.execute(f.owner, f.input);
    await pool.query("UPDATE jobs SET state='failed',finished_at=now() WHERE id=(SELECT job_id FROM campaign_preparations WHERE id=$1)", [first.id]);
    const retry = { action: "retry", planId: f.planId, preparationId: first.id, operationId: randomUUID() };
    await commands.execute(f.owner, retry);
    await pool.query("UPDATE jobs SET state='failed',finished_at=now() WHERE id=(SELECT job_id FROM campaign_preparations WHERE id=$1)", [first.id]);
    await commands.execute(f.owner, retry);
    expect((await pool.query("SELECT generation FROM campaign_preparations WHERE id=$1", [first.id])).rows[0].generation).toBe(2);
    expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [f.owner])).rows[0].count).toBe(2);
  });

  it("повтор отмены относится к прежнему намерению, а не к новому на том же бюджете", async () => {
    const f = await fixture(), first = await commands.execute(f.owner, f.input);
    const cancel = { action: "cancel", planId: f.planId, preparationId: first.id, operationId: randomUUID() };
    expect((await commands.execute(f.owner, cancel)).state).toBe("cancelled");
    const second = await commands.execute(f.owner, { ...f.input, operationId: randomUUID() });
    expect(second.id).not.toBe(first.id);
    expect((await commands.execute(f.owner, cancel)).id).toBe(first.id);
    expect((await pool.query("SELECT cancel_requested FROM campaign_preparations WHERE id=$1", [second.id])).rows[0].cancel_requested).toBe(false);
  });

  it("тот же ключ не меняет смысл и цель команды", async () => {
    const f = await fixture(), first = await commands.execute(f.owner, f.input);
    await expect(commands.execute(f.owner, { action: "cancel", planId: f.planId, preparationId: first.id, operationId: f.input.operationId })).rejects.toMatchObject({ status: 409 });
    await expect(commands.execute(f.owner, { ...f.input, expectedDraftRevision: f.input.expectedDraftRevision + 1 })).rejects.toMatchObject({ status: 409 });
  });

  it("чужой владелец не получает доступ через номер намерения или команды", async () => {
    const a = await fixture(), b = await fixture(), first = await commands.execute(a.owner, a.input);
    await expect(commands.execute(b.owner, a.input)).rejects.toMatchObject({ status: 404 });
    await expect(commands.execute(b.owner, { action: "cancel", planId: b.planId, preparationId: first.id, operationId: randomUUID() })).rejects.toMatchObject({ status: 404 });
  });

  it.each([{ financialPlanId: randomUUID() }, { executionId: randomUUID() }, { campaigns: [] }, { owner: "other" }])("отвергает готовые параметры и чужие поля %#", async extra => {
    const f = await fixture(); await expect(commands.execute(f.owner, { ...f.input, ...extra })).rejects.toBeDefined();
  });

  it("ошибка записи команды откатывает намерение, задачу и историю", async () => {
    const f = await fixture(), suffix = randomUUID().replaceAll("-", ""), fn = `test_command_failure_${suffix}`, trigger = `command_failure_${suffix}`;
    await pool.query(`CREATE FUNCTION ${fn}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
      IF NEW.owner_id='${f.owner}' THEN RAISE EXCEPTION 'Injected command write failure'; END IF; RETURN NEW; END $$`);
    try {
      await pool.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON campaign_preparation_commands FOR EACH ROW EXECUTE FUNCTION ${fn}()`);
      await expect(commands.execute(f.owner, f.input)).rejects.toThrow("Injected command write failure");
      for (const table of ["campaign_preparation_commands", "campaign_preparations"])
        expect((await pool.query(`SELECT count(*)::int count FROM ${table} WHERE owner_id=$1`, [f.owner])).rows[0].count).toBe(0);
      expect((await pool.query("SELECT count(*)::int count FROM jobs WHERE owner_id=$1 AND kind='campaign_prepare'", [f.owner])).rows[0].count).toBe(0);
      expect((await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND kind='campaign_preparation_queued'", [f.owner])).rows[0].count).toBe(0);
    } finally {
      await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON campaign_preparation_commands`); await pool.query(`DROP FUNCTION ${fn}()`);
    }
    expect((await commands.execute(f.owner, f.input)).state).toBe("queued");
  });

  it("команду нельзя переписать после сохранения", async () => {
    const f = await fixture(); await commands.execute(f.owner, f.input);
    await expect(pool.query("UPDATE campaign_preparation_commands SET action='cancel' WHERE owner_id=$1", [f.owner])).rejects.toMatchObject({ code: "23514" });
  });
});
