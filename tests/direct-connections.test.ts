import { randomBytes, randomUUID } from "node:crypto";
import { beforeAll, afterAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { migrate } from "../src/server/migrations";
import { DirectConnections, directConfiguration } from "../src/server/connections/direct";

const ownerA = randomUUID(); const ownerB = randomUUID();
const config = { clientId: "fixture-app", clientSecret: "fixture-secret", encryptionKey: randomBytes(32).toString("base64") };
const accessToken = "fixture-access-only-for-unit-tests";
const account = { ClientId: 321, Login: "fixture-salon", Currency: "RUB", Type: "CLIENT", Archived: "NO" };
let pool: Pool;
const goodFetch = () => vi.fn<typeof fetch>(async url => String(url) === "https://oauth.yandex.ru/token"
  ? Response.json({ token_type: "bearer", access_token: accessToken, refresh_token: "fixture-refresh", expires_in: 3600, scope: "direct:api" })
  : Response.json({ result: { Clients: [account] } }));

beforeAll(async () => {
  const connectionString = process.env.TEST_DATABASE_URL;
  if (!connectionString || !new URL(connectionString).pathname.endsWith("_test") || connectionString === process.env.DATABASE_URL) throw new Error("Нужна отдельная тестовая база");
  pool = new Pool({ connectionString, max: 5 });
  await migrate(pool, process.env.AUTH_SECRET ?? "");
  await pool.query('INSERT INTO "user"(id,name,email,"emailVerified","createdAt","updatedAt") VALUES($1,$2,$3,false,now(),now()),($4,$5,$6,false,now(),now())', [ownerA, "Connection A", `${ownerA}@example.test`, ownerB, "Connection B", `${ownerB}@example.test`]);
}, 60000);
afterAll(async () => {
  if (pool) { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [[ownerA, ownerB]]); await pool.end(); }
});

describe("Подключения на настоящей PostgreSQL", () => {
  it("не считает неполные настройки готовыми", () => {
    expect(directConfiguration({})).toBeNull();
    expect(directConfiguration({ YANDEX_DIRECT_CLIENT_ID: config.clientId, YANDEX_DIRECT_CLIENT_SECRET: config.clientSecret, TOKEN_ENCRYPTION_KEY: config.encryptionKey })).toEqual(config);
    expect(directConfiguration({ YANDEX_DIRECT_CLIENT_ID: config.clientId, YANDEX_DIRECT_CLIENT_SECRET: config.clientSecret, TOKEN_ENCRYPTION_KEY: "0".repeat(64) })).toBeNull();
  });
  it("шифрует секрет попытки и выдаёт только безопасную ссылку", async () => {
    const service = new DirectConnections(pool, config, goodFetch());
    const started = await service.begin(ownerA);
    const row = await pool.query("SELECT verifier_envelope,state FROM direct_connection_attempts WHERE owner_id=$1", [ownerA]);
    expect(row.rows[0].verifier_envelope).toMatch(/^v1\./);
    expect(row.rows[0].state).toBe("pending");
    expect(JSON.stringify(await service.state(ownerA))).not.toContain(row.rows[0].verifier_envelope);
    expect(new URL(started.authorizationUrl).searchParams.get("code_challenge")).toHaveLength(43);
  });
  it("не принимает попытку другого владельца и не вызывает Яндекс", async () => {
    const fetcher = goodFetch(); const service = new DirectConnections(pool, config, fetcher);
    const attempt = await service.begin(ownerA);
    await expect(service.redeem(ownerB, attempt.attemptId, "1234567")).rejects.toMatchObject({ status: 409 });
    expect(fetcher).not.toHaveBeenCalled();
    expect((await service.state(ownerB)).connection).toBeNull();
  });
  it("истёкшая попытка и прежняя попытка после нового начала не используются", async () => {
    const fetcher = goodFetch(); const service = new DirectConnections(pool, config, fetcher);
    const old = await service.begin(ownerA);
    const current = await service.begin(ownerA);
    await expect(service.redeem(ownerA, old.attemptId, "1234567")).rejects.toMatchObject({ status: 409 });
    await pool.query("UPDATE direct_connection_attempts SET expires_at=now()-interval '1 second' WHERE owner_id=$1", [ownerA]);
    await expect(service.redeem(ownerA, current.attemptId, "1234567")).rejects.toMatchObject({ status: 409 });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it("параллельный обмен происходит один раз; подтверждение не дублирует историю", async () => {
    const fetcher = goodFetch(); const service = new DirectConnections(pool, config, fetcher);
    const attempt = await service.begin(ownerA);
    const results = await Promise.allSettled([service.redeem(ownerA, attempt.attemptId, "1234567"), service.redeem(ownerA, attempt.attemptId, "1234567")]);
    expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
    expect(results.filter(r => r.status === "rejected")).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(2); // One token exchange and one read of the account.
    const reviewing = await service.state(ownerA);
    expect(reviewing.connection).toBeNull();
    expect(reviewing.attempt?.state).toBe("review");
    expect(JSON.stringify(reviewing)).not.toContain(accessToken);
    await expect(service.confirm(ownerB, attempt.attemptId)).rejects.toMatchObject({ status: 409 });
    const confirmed = await service.confirm(ownerA, attempt.attemptId);
    expect(confirmed.connection?.login).toBe("fixture-salon");
    await service.confirm(ownerA, attempt.attemptId);
    const events = await pool.query("SELECT count(*)::int count FROM audit_events WHERE owner_id=$1 AND event_key=$2", [ownerA, `direct:connected:${attempt.attemptId}`]);
    expect(events.rows[0].count).toBe(1);
    const secret = await pool.query("SELECT tokens_envelope FROM direct_connections WHERE owner_id=$1", [ownerA]);
    expect(secret.rows[0].tokens_envelope).toMatch(/^v1\./);
    expect(secret.rows[0].tokens_envelope).not.toContain(accessToken);
  });
  it("ошибка повторного подключения сохраняет прежнее действующее подключение", async () => {
    const service = new DirectConnections(pool, config, async () => { throw new Error("fixture-private-error"); });
    const previous = (await service.state(ownerA)).connection;
    expect(previous?.status).toBe("connected");
    const attempt = await service.begin(ownerA);
    await expect(service.redeem(ownerA, attempt.attemptId, "1234567")).rejects.toMatchObject({ status: 502 });
    expect((await service.state(ownerA)).connection?.id).toBe(previous?.id);
    const failed = await pool.query("SELECT state,verifier_envelope,tokens_envelope FROM direct_connection_attempts WHERE owner_id=$1", [ownerA]);
    expect(failed.rows[0]).toEqual({ state: "failed", verifier_envelope: null, tokens_envelope: null });
  });
  it("запоздалый ответ не восстанавливает доступ после отключения", async () => {
    let release!: () => void; let entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { entered = resolve; });
    const originalFetch = goodFetch();
    const service = new DirectConnections(pool, config, async (url, options) => { if (String(url).endsWith("/token")) { entered(); await gate; } return originalFetch(url, options); });
    const attempt = await service.begin(ownerA);
    const completion = service.redeem(ownerA, attempt.attemptId, "1234567");
    await started;
    await service.disconnect(ownerA);
    release();
    await expect(completion).rejects.toMatchObject({ status: 409 });
    expect((await service.state(ownerA)).connection?.status).toBe("disconnected");
  });
  it("отключение удаляет разрешение и не вызывает изменение рекламы", async () => {
    const fetcher = goodFetch(); const service = new DirectConnections(pool, config, fetcher);
    const attempt = await service.begin(ownerA);
    await service.redeem(ownerA, attempt.attemptId, "1234567");
    await service.confirm(ownerA, attempt.attemptId);
    fetcher.mockClear();
    await service.disconnect(ownerA);
    await service.disconnect(ownerA);
    const result = await pool.query("SELECT status,tokens_envelope,token_expires_at FROM direct_connections WHERE owner_id=$1", [ownerA]);
    expect(result.rows[0]).toEqual({ status: "disconnected", tokens_envelope: null, token_expires_at: null });
    expect(fetcher).not.toHaveBeenCalled();
  });
});
