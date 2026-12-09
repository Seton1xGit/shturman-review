import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CampaignPreparations } from "../src/server/campaigns/preparations";
import { CampaignFinancialPlans } from "../src/server/campaigns/financial-plans";
import { runWorker } from "../src/server/jobs/worker-loop";
import { financialDraftFixture, draftConfig } from "./helpers/financial-draft-fixture";
import { preparationDirectProvider } from "./helpers/preparation-direct-provider";

let pool: Pool;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 8 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it("настоящая очередь обрабатывает оба вида задач и обновляет отметку процесса во время сети", async () => {
  const f = await financialDraftFixture(pool, owners), preparations = new CampaignPreparations(pool);
  await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
  await pool.query("DELETE FROM campaign_publications WHERE id=$1", [f.publication.id]);
  const revision = (await pool.query("SELECT revision FROM campaign_drafts WHERE id=$1", [f.draftId])).rows[0].revision;
  const preparation = await preparations.start(f.owner, { planId: f.planId, expectedDraftRevision: revision, operationId: randomUUID() });
  const provider = preparationDirectProvider(), controller = new AbortController(), messages: string[] = [];
  let inNetwork = false, heartbeatsDuringNetwork = 0, polling = false;
  provider.control.before = async (service, method) => {
    if (service !== "dictionaries" || method !== "get") return;
    inNetwork = true; try { await new Promise(resolve => setTimeout(resolve, 150)); } finally { inNetwork = false; }
  };
  const deadline = setTimeout(() => controller.abort(new Error("Fixture worker deadline")), 15000);
  const poll = setInterval(() => {
    if (polling) return; polling = true;
    void pool.query("SELECT state FROM campaign_preparations WHERE id=$1", [preparation.id])
      .then(result => { if (result.rows[0]?.state === "drafts_ready") controller.abort(); })
      .finally(() => { polling = false; });
  }, 25);
  try {
    await runWorker(pool, draftConfig, provider.fetcher, { signal: controller.signal, heartbeatEveryMs: 20,
      heartbeat: async () => { if (inNetwork) heartbeatsDuringNetwork++; }, log: message => messages.push(message) });
  } finally { clearTimeout(deadline); clearInterval(poll); }
  expect(heartbeatsDuringNetwork).toBeGreaterThanOrEqual(2);
  expect((await preparations.read(f.owner, f.planId)).state).toBe("drafts_ready");
  expect((await pool.query("SELECT kind,state FROM jobs WHERE owner_id=$1 ORDER BY kind", [f.owner])).rows)
    .toEqual([{ kind: "budget_review", state: "succeeded" }, { kind: "campaign_prepare", state: "succeeded" }]);
  expect(messages.some(message => message.includes("Подготовка объявлений завершена"))).toBe(true);
  expect(provider.ads).toHaveLength(2);
});

it("ошибка отметки работоспособности останавливает цикл, а не имитирует здоровый процесс", async () => {
  const controller = new AbortController(); let writes = 0;
  await expect(runWorker(pool, null, preparationDirectProvider().fetcher, { signal: controller.signal, heartbeatEveryMs: 10,
    heartbeat: async () => { if (++writes > 1) throw Error("Fixture heartbeat write failure"); }, log: () => undefined })).rejects.toThrow("Fixture heartbeat write failure");
  expect(writes).toBe(2);
});
