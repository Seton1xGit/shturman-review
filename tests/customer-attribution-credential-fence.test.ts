import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { migrate } from "../src/server/migrations";
import { encryptToken, decryptToken } from "../src/server/auth/token-crypto";
import { attributionEvidenceFixture } from "./helpers/attribution-evidence-fixture";

let pool: Pool; const owners: string[] = [], key = Buffer.alloc(32, 66).toString("base64");
beforeAll(async () => {
  const url = process.env.TEST_DATABASE_URL;
  if (!url || !new URL(url).pathname.endsWith("_test") || url === process.env.DATABASE_URL) throw Error("Separate database required");
  pool = new Pool({ connectionString: url, max: 6 }); await migrate(pool, process.env.AUTH_SECRET ?? "");
}, 120000);
afterEach(async () => { await pool.query('DELETE FROM "user" WHERE id=ANY($1::text[])', [owners.splice(0)]); });
afterAll(async () => { await pool?.end(); });

it("тот же ключ в новом шифротексте сохраняет оплату/историю, но требует отдельной перепроверки источника", async () => {
  const f = await attributionEvidenceFixture(pool, owners, key);
  for (let turn = 0; turn < 8 && (await f.evidence.read(f.owner, f.business, f.scan.id)).state === "checking"; turn++) await f.evidence.step(await f.claim());
  const before = await f.evidence.read(f.owner, f.business, f.scan.id);
  expect(before).toMatchObject({ state: "confirmed", current: true });
  const saved = (await pool.query<{ tokens_envelope: string }>("SELECT tokens_envelope FROM metrika_connections WHERE owner_id=$1 AND business_id=$2", [f.owner, f.business])).rows[0]!;
  const purpose = `${f.owner}:metrika:${f.business}:tokens:${f.connection}`;
  const plaintext = decryptToken(saved.tokens_envelope, purpose, key), repacked = encryptToken(plaintext, purpose, key);
  expect(repacked).not.toBe(saved.tokens_envelope);
  expect(decryptToken(repacked, purpose, key)).toBe(plaintext);
  await pool.query("UPDATE metrika_connections SET tokens_envelope=$3 WHERE owner_id=$1 AND business_id=$2", [f.owner, f.business, repacked]);
  const after = await f.evidence.read(f.owner, f.business, f.scan.id);
  expect(after).toMatchObject({ state: "stale", current: false, historicalResult: before.historicalResult });
  expect((await pool.query("SELECT status FROM customer_ledger_leads WHERE id=$1 AND owner_id=$2", [f.paid.id, f.owner])).rows[0].status).toBe("paid");
  expect((await pool.query("SELECT classification FROM customer_history_states WHERE person_id=$1 AND owner_id=$2", [f.personId, f.owner])).rows[0].classification).toBe("new");
  expect(await f.service.prepare(f.owner, f.business, { personId: f.personId, testMode: false })).toMatchObject({ id: f.prepared.id, inputId: f.prepared.inputId });
  expect((await pool.query("SELECT count(*) FROM customer_projection_attempts WHERE projection_id=$1", [f.prepared.id])).rows[0].count).toBe("1");
  expect((await pool.query("SELECT count(*) FROM customer_projection_observations WHERE projection_id=$1 AND kind='uploaded'", [f.prepared.id])).rows[0].count).toBe("1");
  expect((await pool.query("SELECT count(*) FROM customer_attribution_scans WHERE day_plan_id=$1", [f.evidencePlan.id])).rows[0].count).toBe("1");
}, 600000);
