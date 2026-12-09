import { createHash, randomUUID } from "node:crypto";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken } from "../src/server/auth/token-crypto";
import { MetrikaLogSnapshots } from "../src/server/analytics/metrika-log-snapshots";
import { metrikaLogPlan } from "../src/server/integrations/metrika-logs";
import { claimJob, failJob, type Job } from "../src/server/jobs/store";
import { leadCollectionFixture } from "./helpers/lead-collection-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 43).toString("base64"), day = "2026-11-29";
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL; if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 5 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });
async function fixture(source: "hits" | "visits" = "hits") {
  const f = await leadCollectionFixture(pool, owners), service = new MetrikaLogSnapshots(pool, key), id = randomUUID();
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-log-snapshot-token" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  const prepared = await service.prepare(f.owner, f.business, { id, day, source });
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [prepared.jobId, randomUUID()])).rows[0]!;
  const record = (parts: Array<{ partNumber: number; bytes: number }> = [], requestId = "9007199254740993") => ({ counterId: 81, requestId, day, timeZone: "Europe/Moscow", source, status: "processed" as const, size: parts.reduce((sum, p) => sum + p.bytes, 0), parts });
  const created = async (parts: Array<{ partNumber: number; bytes: number }> = []) => {
    const attempt = await service.allowCreate(job); await service.observeCreate(f.owner, f.business, attempt.id, record(parts)); await service.acceptManifest(job, record(parts)); return attempt;
  };
  const header = metrikaLogPlan({ day, source, timeZone: "Europe/Moscow" }, new Date()).fields.join("\t");
  const part = (partNumber: number, number = "9007199254740993") => {
    const row = source === "hits" ? ["81", number, "9007199254740995", "9007199254740997", day + " 10:00:00", "0", "[103]"] : ["81", number, "9007199254740997", day + " 10:00:00", "716398442", "12345", "67890", "[103]"];
    const text = header + "\n" + row.join("\t") + "\n", bytes = Buffer.byteLength(text);
    return { partNumber, text, bytes, providerBytes: bytes, sha256: createHash("sha256").update(text).digest("hex") };
  };
  return { ...f, id, service, prepared, job, record, created, part, source };
}

it("истёкшее при блокировке подключения право не сохраняет часть", async () => {
  const f = await fixture(), part = f.part(0); await f.created([{ partNumber: 0, bytes: part.bytes }]);
  const blocker = await pool.connect(); let outcome: Promise<unknown> | undefined;
  try {
    await blocker.query("BEGIN"); const pid = (await blocker.query<{ pid: number }>("SELECT pg_backend_pid() pid")).rows[0]!.pid;
    await blocker.query("SELECT id FROM metrika_connections WHERE business_id=$1 FOR UPDATE", [f.business]);
    await pool.query("UPDATE jobs SET lease_until=clock_timestamp()+interval '2 seconds' WHERE id=$1", [f.job.id]);
    outcome = f.service.savePart(f.job, part).then(() => null, error => error);
    let blocked = false; const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      blocked = (await pool.query<{ blocked: boolean }>("SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))) blocked", [pid])).rows[0]!.blocked;
      if (blocked) break; await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(blocked).toBe(true);
    while (!(await pool.query<{ expired: boolean }>("SELECT lease_until<=clock_timestamp() expired FROM jobs WHERE id=$1", [f.job.id])).rows[0]!.expired) await new Promise(resolve => setTimeout(resolve, 20));
  } finally { await blocker.query("ROLLBACK"); blocker.release(); }
  expect(await outcome).toMatchObject({ status: 409 });
  expect((await pool.query("SELECT count(*) FROM metrika_log_parts WHERE export_id=$1", [f.id])).rows[0].count).toBe("0");
  expect((await pool.query("SELECT count(*) FROM metrika_log_row_keys WHERE export_id=$1", [f.id])).rows[0].count).toBe("0");
});
it("удалённый бизнес не блокирует отказ и восстановление общей очереди", async () => {
  const f = await fixture(); await pool.query("DELETE FROM businesses WHERE id=$1 AND owner_id=$2", [f.business, f.owner]);
  expect(await failJob(pool, f.job)).toBe(true);
  await pool.query("UPDATE jobs SET run_after=clock_timestamp() WHERE id=$1", [f.job.id]);
  const reclaimed = await claimJob(pool); expect(reclaimed?.id).toBe(f.job.id); expect(reclaimed?.lease_token).not.toBe(f.job.lease_token);
  await pool.query("UPDATE jobs SET attempts=max_attempts,lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
  expect(await claimJob(pool)).toBeNull();
  expect((await pool.query("SELECT state FROM jobs WHERE id=$1", [f.job.id])).rows[0].state).toBe("failed");
});

it("новая неполная попытка не заменяет прежнюю полную публикацию", async () => {
  const f = await fixture(), part = f.part(0), parts = [{ partNumber: 0, bytes: part.bytes }];
  await f.created(parts); await f.service.savePart(f.job, part); await f.service.publish(f.job);
  const next = await f.service.prepare(f.owner, f.business, { id: randomUUID(), day, source: "hits", refresh: true });
  const job = (await pool.query<Job>("UPDATE jobs SET state='running',attempts=attempts+1,lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1 RETURNING id,owner_id,kind,payload,lease_token,attempts", [next.jobId, randomUUID()])).rows[0]!;
  const attempt = await f.service.allowCreate(job), record = f.record(parts, "9007199254740999");
  await f.service.observeCreate(f.owner, f.business, attempt.id, record); await f.service.acceptManifest(job, record);
  await expect(f.service.publish(job)).rejects.toThrow();
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toMatchObject({ id: f.id, rowCount: 1 });
});
it("настоящая ошибка записи части откатывает и часть, и ключи, после устранения повтор работает", async () => {
  const f = await fixture(), part = f.part(0), name = "snapshot_fail_" + randomUUID().replaceAll("-", "");
  await f.created([{ partNumber: 0, bytes: part.bytes }]);
  const before = (await pool.query("SELECT count(*) FROM audit_events WHERE owner_id=$1", [f.owner])).rows[0].count;
  await pool.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.owner_id='${f.owner}' THEN RAISE EXCEPTION 'fixture write failure' USING ERRCODE='23514'; END IF; RETURN NEW; END; $$; CREATE TRIGGER ${name} AFTER INSERT ON metrika_log_parts FOR EACH ROW EXECUTE FUNCTION ${name}()`);
  try {
    await expect(f.service.savePart(f.job, part)).rejects.toThrow();
    expect((await pool.query("SELECT count(*) FROM metrika_log_parts WHERE export_id=$1", [f.id])).rows[0].count).toBe("0");
    expect((await pool.query("SELECT count(*) FROM metrika_log_row_keys WHERE export_id=$1", [f.id])).rows[0].count).toBe("0");
    expect((await pool.query("SELECT count(*) FROM audit_events WHERE owner_id=$1", [f.owner])).rows[0].count).toBe(before);
  } finally { await pool.query(`DROP TRIGGER IF EXISTS ${name} ON metrika_log_parts; DROP FUNCTION IF EXISTS ${name}()`); }
  await f.service.savePart(f.job, part); await f.service.publish(f.job);
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toMatchObject({ state: "complete", rowCount: 1 });
});
it("база не позволяет подменить задачу или объявить неполный снимок полным", async () => {
  const f = await fixture(), part = f.part(0);
  await expect(pool.query("UPDATE jobs SET payload=$2 WHERE id=$1", [f.job.id, JSON.stringify({ businessId: f.business, exportId: randomUUID() })])).rejects.toMatchObject({ code: "23514" });
  await f.created([{ partNumber: 0, bytes: part.bytes }]);
  await expect(pool.query("UPDATE metrika_log_exports SET state='complete',completed_at=clock_timestamp(),row_count=1 WHERE id=$1", [f.id])).rejects.toMatchObject({ code: "23514" });
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toBeNull();
  await f.service.savePart(f.job, part);
  await expect(pool.query("UPDATE metrika_log_parts SET payload_envelope='changed' WHERE export_id=$1", [f.id])).rejects.toMatchObject({ code: "23514" });
});
it("изменение разрешения перед публикацией не делает сохранённые части актуальным снимком", async () => {
  const f = await fixture(), part = f.part(0); await f.created([{ partNumber: 0, bytes: part.bytes }]); await f.service.savePart(f.job, part);
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$2 WHERE business_id=$1", [f.business, encryptToken(JSON.stringify({ accessToken: "fixture-new-token" }), `${f.owner}:metrika:${f.business}:tokens:${f.connection}`, key)]);
  await expect(f.service.publish(f.job)).rejects.toMatchObject({ status: 409 });
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toBeNull();
  expect((await pool.query("SELECT count(*) FROM metrika_log_current WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("0");
});
it("общий предел 100000 строк проверяется без усечения последней части", async () => {
  const f = await fixture(), header = metrikaLogPlan({ day, source: "hits", timeZone: "Europe/Moscow" }, new Date()).fields.join("\t");
  const parts = Array.from({ length: 11 }, (_, i) => {
    const rows = Array.from({ length: i < 10 ? 10000 : 1 }, (_, n) => ["81", String(i * 10000 + n + 1), "2", "9007199254740997", day + " 10:00:00", "0", "[103]"].join("\t"));
    const text = header + "\n" + rows.join("\n") + "\n", bytes = Buffer.byteLength(text);
    return { partNumber: i, text, bytes, providerBytes: bytes, sha256: createHash("sha256").update(text).digest("hex") };
  });
  await f.created(parts.map(p => ({ partNumber: p.partNumber, bytes: p.bytes })));
  for (const part of parts.slice(0, 10)) await f.service.savePart(f.job, part);
  await expect(f.service.savePart(f.job, parts[10])).rejects.toMatchObject({ status: 409 });
  expect((await pool.query("SELECT count(*) FROM metrika_log_row_keys WHERE export_id=$1", [f.id])).rows[0].count).toBe("100000");
  expect((await pool.query("SELECT count(*) FROM metrika_log_parts WHERE export_id=$1", [f.id])).rows[0].count).toBe("10");
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toBeNull();
}, 120000);

it("повтор того же полного manifest не зависит от порядка ключей JSON PostgreSQL", async () => {
  const f = await fixture(), part = f.part(0), parts = [{ partNumber: part.partNumber, bytes: part.bytes }];
  await f.created(parts); await f.service.acceptManifest(f.job, f.record(parts));
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "reading" });
});

it("поздняя неизвестная запись не забывает уже доказанный номер собственного запроса", async () => {
  const f = await fixture(), attempt = await f.service.allowCreate(f.job);
  await f.service.observeCreate(f.owner, f.business, attempt.id, f.record());
  await f.service.observeCreate(f.owner, f.business, attempt.id, null);
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "processing", requestId: "9007199254740993" });
});
it("два разных результата одного создания сохраняют расхождение без замены номера", async () => {
  const f = await fixture(), attempt = await f.service.allowCreate(f.job);
  await f.service.observeCreate(f.owner, f.business, attempt.id, f.record());
  await f.service.observeCreate(f.owner, f.business, attempt.id, f.record([], "9007199254740999"));
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "conflict", requestId: "9007199254740993" });
  expect((await pool.query("SELECT count(*) FROM metrika_log_export_observations WHERE export_id=$1 AND response IS NOT NULL", [f.id])).rows[0].count).toBe("2");
});
it("план постоянный, два конкурентных prepare не создают новую выгрузку", async () => {
  const f = await fixture(), input = { id: randomUUID(), day, source: f.source };
  const results = await Promise.all([f.service.prepare(f.owner, f.business, input), f.service.prepare(f.owner, f.business, { ...input, id: randomUUID() })]);
  expect(results.map(x => x.id)).toEqual([f.id, f.id]); expect((await pool.query("SELECT count(*) FROM metrika_log_exports WHERE owner_id=$1", [f.owner])).rows[0].count).toBe("1");
});
it("только одно право создания сохраняется до сети, неизвестный исход не разрешает второе", async () => {
  const f = await fixture(), first = await f.service.allowCreate(f.job); await f.service.observeCreate(f.owner, f.business, first.id, null);
  await expect(f.service.allowCreate(f.job)).rejects.toThrow();
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "unknown", requestId: null });
  expect((await pool.query("SELECT count(*) FROM metrika_log_export_attempts WHERE export_id=$1 AND kind='create'", [f.id])).rows[0].count).toBe("1");
});
it("поздний собственный ответ сохраняет номер, но не публикует и не принимает чужой счётчик", async () => {
  const f = await fixture(), attempt = await f.service.allowCreate(f.job);
  await pool.query("UPDATE jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1", [f.job.id]);
  await expect(f.service.observeCreate(f.owner, f.business, attempt.id, { ...f.record(), counterId: 82 })).rejects.toThrow();
  await f.service.observeCreate(f.owner, f.business, attempt.id, f.record());
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ requestId: "9007199254740993", state: "processing" });
  expect(await f.service.current(f.owner, f.business, { day, source: f.source })).toBeNull();
  await expect(f.service.acceptManifest(f.job, f.record())).rejects.toThrow();
});
it.each(["hits", "visits"] as const)("публикует только все части %s и сохраняет длинные номера без округления", async source => {
  const f = await fixture(source), first = f.part(2), second = f.part(0, "9007199254740999");
  await f.created([first, second].map(p => ({ partNumber: p.partNumber, bytes: p.bytes })));
  await f.service.savePart(f.job, first); await expect(f.service.publish(f.job)).rejects.toThrow();
  expect(await f.service.current(f.owner, f.business, { day, source })).toBeNull();
  await f.service.savePart(f.job, second); await f.service.savePart(f.job, second); await f.service.publish(f.job);
  const current = await f.service.current(f.owner, f.business, { day, source }); expect(current).toMatchObject({ id: f.id, rowCount: 2, state: "complete" });
  const rows = await f.service.readPart(f.owner, f.business, f.id, 2);
  expect(rows.rows).toHaveLength(1); expect(rows.rows[0]).toMatchObject(source === "hits" ? { watchId: "9007199254740993" } : { visitId: "9007199254740993" });
  const saved = (await pool.query("SELECT payload_envelope FROM metrika_log_parts WHERE export_id=$1", [f.id])).rows;
  expect(JSON.stringify(saved)).not.toContain("9007199254740997");
});
it("дубли между частями не дают полного снимка и не оставляют половину второй части", async () => {
  const f = await fixture(), a = f.part(0), b = f.part(1); await f.created([a,b].map(p => ({ partNumber: p.partNumber, bytes: p.bytes })));
  await f.service.savePart(f.job, a); await expect(f.service.savePart(f.job, b)).rejects.toThrow();
  expect((await pool.query("SELECT count(*) FROM metrika_log_parts WHERE export_id=$1", [f.id])).rows[0].count).toBe("1");
  expect(await f.service.current(f.owner, f.business, { day, source: f.source })).toBeNull();
});
it("полный пустой manifest отличается от повреждённой пустой части", async () => {
  const f = await fixture(); await f.created(); await f.service.publish(f.job);
  expect(await f.service.current(f.owner, f.business, { day, source: f.source })).toMatchObject({ rowCount: 0 });
  await expect(f.service.savePart(f.job, { partNumber: 0, text: "", bytes: 0, providerBytes: 0, sha256: createHash("sha256").update("").digest("hex") })).rejects.toThrow();
});
it("не даёт очистить неполный, чужой или устаревший снимок", async () => {
  const f = await fixture(), other = await fixture(); await expect(f.service.allowClean(f.job)).rejects.toThrow();
  await expect(f.service.read(other.owner, f.business, f.id)).rejects.toMatchObject({ status: 404 });
  await expect(f.service.preflight({ ...f.job, owner_id: other.owner })).rejects.toThrow();
  await f.created(); await f.service.publish(f.job);
  await pool.query("UPDATE metrika_connections SET status='disconnected',tokens_envelope=NULL WHERE business_id=$1", [f.business]);
  expect(await f.service.current(f.owner, f.business, { day, source: f.source })).toBeNull(); await expect(f.service.allowClean(f.job)).rejects.toThrow();
});
it("новое право не повторяет неизвестную очистку до подтверждённого чтения", async () => {
  const f = await fixture(); await f.created(); await f.service.publish(f.job);
  const first = await f.service.allowClean(f.job);
  await f.service.observeClean(f.owner, f.business, first.id, null);
  const next = { ...f.job, lease_token: randomUUID() };
  await pool.query("UPDATE jobs SET lease_token=$2,lease_until=clock_timestamp()+interval '60 seconds' WHERE id=$1", [next.id, next.lease_token]);
  await expect(pool.query("INSERT INTO metrika_log_export_attempts(id,export_id,owner_id,business_id,kind,job_id,lease_token) VALUES($1,$2,$3,$4,'clean',$5,$6)", [randomUUID(), f.id, f.owner, f.business, next.id, next.lease_token])).rejects.toMatchObject({ code: "23514" });
  await expect(f.service.allowClean(next)).rejects.toThrow();
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "complete", cleanupState: "unknown" });
  await f.service.acceptManifest(next, f.record());
  expect(await f.service.allowClean(next)).toHaveProperty("id");
});

it("сохраняет исходный нулевой итог отдельно от проверенной суммы непустых частей", async () => {
  const f = await fixture(), part = f.part(0), record = { ...f.record([{ partNumber: 0, bytes: part.bytes }]), reportedSize: 0 };
  const creation = await f.service.allowCreate(f.job);
  await f.service.observeCreate(f.owner, f.business, creation.id, record);
  await f.service.acceptManifest(f.job, record); await f.service.savePart(f.job, part); await f.service.publish(f.job);
  expect(await f.service.current(f.owner, f.business, { day, source: "hits" })).toMatchObject({ state: "complete", rowCount: 1 });
  const observations = (await pool.query("SELECT kind,response->>'reportedSize' AS reported,response->>'size' AS size FROM metrika_log_export_observations WHERE export_id=$1 AND kind IN ('create','read') ORDER BY kind", [f.id])).rows;
  expect(observations).toEqual([{ kind: "create", reported: "0", size: String(part.bytes) }, { kind: "read", reported: "0", size: String(part.bytes) }]);
  expect((await f.service.readPart(f.owner, f.business, f.id, 0)).rowCount).toBe(1);
});

it("неизвестная очистка сначала сверяется, сохранённый снимок остаётся полным", async () => {
  const f = await fixture(); await f.created(); await f.service.publish(f.job); const clean = await f.service.allowClean(f.job);
  await f.service.observeClean(f.owner, f.business, clean.id, null);
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "complete", cleanupState: "unknown" });
  await f.service.observeClean(f.owner, f.business, clean.id, { ...f.record(), status: "cleaned_by_user" });
  expect(await f.service.read(f.owner, f.business, f.id)).toMatchObject({ state: "complete", cleanupState: "cleaned" });
});
