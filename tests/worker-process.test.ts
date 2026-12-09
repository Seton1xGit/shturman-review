import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { migrate } from "../src/server/migrations";
import { CampaignPreparations } from "../src/server/campaigns/preparations";
import { CampaignFinancialPlans } from "../src/server/campaigns/financial-plans";
import { financialDraftFixture, draftConfig } from "./helpers/financial-draft-fixture";

let pool: Pool;
const owners: string[] = [];
beforeAll(async () => {
  const database = process.env.TEST_DATABASE_URL;
  if (!database || !new URL(database).pathname.endsWith("_test") || database === process.env.DATABASE_URL) throw Error("Separate test database required");
  pool = new Pool({ connectionString: database, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-18T10:00:00Z")); });
afterEach(async () => { vi.useRealTimers(); await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it("отдельный процесс настоящего worker.ts забирает очередь и завершает два канала без реального API", async () => {
  const f = await financialDraftFixture(pool, owners), preparations = new CampaignPreparations(pool);
  await new CampaignFinancialPlans(pool).cancel(f.owner, f.financial.id);
  await pool.query("DELETE FROM campaign_publications WHERE id=$1", [f.publication.id]);
  const revision = (await pool.query("SELECT revision FROM campaign_drafts WHERE id=$1", [f.draftId])).rows[0].revision;
  const preparation = await preparations.start(f.owner, { planId: f.planId, expectedDraftRevision: revision, operationId: randomUUID() });
  const directory = await mkdtemp(join(tmpdir(), "shturman-worker-process-")), preload = join(directory, "preload.mjs"), receipt = join(directory, "provider.json");
  const providerModule = pathToFileURL(resolve("tests/helpers/preparation-direct-provider.ts")).href;
  await writeFile(preload, `import { writeFileSync } from 'node:fs';
import { preparationDirectProvider } from ${JSON.stringify(providerModule)};
const nativeDate=Date,fixed=Date.parse('2026-11-18T10:00:00Z');
globalThis.Date=new Proxy(nativeDate,{construct(target,args,newTarget){return Reflect.construct(target,args.length?args:[fixed],newTarget)},get(target,key,receiver){return key==='now'?()=>fixed:Reflect.get(target,key,receiver)}});
const provider=preparationDirectProvider();globalThis.fetch=provider.fetcher;
process.on('message',message=>{if(message?.stop){process.emit('SIGTERM');process.disconnect();}});
process.once('exit',()=>writeFileSync(${JSON.stringify(receipt)},JSON.stringify({campaigns:provider.campaigns.length,ads:provider.ads.length,mutations:provider.calls.filter(c=>['add','update'].includes(c.method)).length,forbidden:provider.calls.some(c=>['resume','moderate','suspend'].includes(c.method))})));
`);
  const child = spawn(process.execPath, ["--import", "tsx", "--import", pathToFileURL(preload).href, "src/worker.ts"], {
    cwd: process.cwd(), env: { ...process.env, DATABASE_URL: process.env.TEST_DATABASE_URL,
      YANDEX_DIRECT_CLIENT_ID: draftConfig.clientId, YANDEX_DIRECT_CLIENT_SECRET: draftConfig.clientSecret,
      TOKEN_ENCRYPTION_KEY: draftConfig.encryptionKey, AD_SPENDING_ENABLED: "false", TMPDIR: directory, TMP: directory, TEMP: directory },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let output = ""; child.stdout?.on("data", data => { output += String(data); }); child.stderr?.on("data", data => { output += String(data); });
  const exited = new Promise<number | null>((resolveExit, reject) => { child.once("error", reject); child.once("exit", code => resolveExit(code)); });
  try {
    const until = performance.now() + 30000; let ready = false;
    while (performance.now() < until && child.exitCode === null && child.signalCode === null) {
      ready = (await pool.query("SELECT state FROM campaign_preparations WHERE id=$1", [preparation.id])).rows[0].state === "drafts_ready";
      if (ready) break;
      await new Promise(resolveWait => setTimeout(resolveWait, 25));
    }
    expect(ready, "Child worker must complete the saved preparation").toBe(true);
    expect((await stat(join(directory, "shturman-worker-heartbeat"))).isFile()).toBe(true);
  } finally {
    if (child.connected) child.send({ stop: true });
    const force = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }, 5000);
    try {
      expect(await exited).toBe(0);
      expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual({ campaigns: 2, ads: 2, mutations: 8, forbidden: false });
      expect(output).toContain("Подготовка объявлений завершена");
    } finally {
      clearTimeout(force);
      if (dirname(resolve(directory)) !== resolve(tmpdir()) || !basename(directory).startsWith("shturman-worker-process-")) throw Error("Unexpected test directory");
      await rm(directory, { recursive: true });
    }
  }
});
