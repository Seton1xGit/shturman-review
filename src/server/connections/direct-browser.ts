import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { DomainError } from "../errors";
import { openBrowserState, sealBrowserState } from "./browser-state-crypto";
import type { BrowserRpcBinding } from "../integrations/browser-rpc-protocol";
import { UnknownBrowserRpcOutcome } from "../integrations/direct-browser-rpc";

type Source = { id: string; publication_version: string; client_id: string; login: string; token_expires_at: Date | null; clock: Date };
type Row = { id: string; owner_id: string; connection_id: string; connection_version: string; client_id: string; login: string; status: string; expires_at: Date; expired: boolean; state_envelope: string | null; completion_hash: string | null };
const id = (value: string) => z.uuid().parse(value).toLowerCase();
const proofSchema = z.object({ connectionId: z.uuid(), connectionVersion: z.uuid(), clientId: z.string().min(1), login: z.string().min(1), state: z.unknown(), expiresAt: z.date() }).strict();

async function lockOwner(client: PoolClient, owner: string) {
  // Compatible with foreign-key checks in revocation/audit triggers, while
  // serializing application operations with the existing Direct owner lock.
  if (!(await client.query('SELECT id FROM "user" WHERE id=$1 FOR NO KEY UPDATE', [owner])).rowCount) throw new DomainError("Владелец не найден.", 404);
}
async function source(client: PoolClient, owner: string) {
  const row = (await client.query<Source>(`SELECT id,publication_version,client_id,login,token_expires_at,clock_timestamp() AS clock FROM direct_connections
    WHERE owner_id=$1 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR SHARE`, [owner])).rows[0];
  if (!row) throw new DomainError("Сначала подключите действующий кабинет Директа.", 409);
  return row;
}

export class DirectBrowserConnections {
  constructor(private readonly pool: Pool, private readonly key: string) {}
  async begin(owner: string, attemptId: string, consentVersion: string) {
    const attempt = id(attemptId);
    if (consentVersion !== "direct-browser-v1") throw new DomainError("Для подключения нужно согласие владельца на сохранение браузерного входа.", 409);
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const direct = await source(client, owner);
      const previous = (await client.query<Row>("SELECT id,status,expires_at,expires_at<=clock_timestamp() AS expired FROM direct_browser_connections WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner, attempt])).rows[0];
      if (previous) {
        if (previous.expired && ["pending", "connected"].includes(previous.status)) {
          await client.query("UPDATE direct_browser_connections SET status=\'expired\',state_envelope=NULL,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2", [owner, attempt]);
          previous.status = "expired";
        }
        return { id: previous.id, status: previous.status, expiresAt: previous.expires_at };
      }
      await client.query(`UPDATE direct_browser_connections SET status=CASE WHEN expires_at<=clock_timestamp() THEN 'expired' ELSE 'revoked' END,
        state_envelope=NULL,updated_at=clock_timestamp() WHERE owner_id=$1 AND status IN ('pending','connected')`, [owner]);
      const saved = (await client.query<Row>(`WITH stamp AS (SELECT clock_timestamp() AS at)
        INSERT INTO direct_browser_connections(id,owner_id,connection_id,connection_version,client_id,login,consent_version,consented_at,status,expires_at,created_at,updated_at)
        SELECT $1,$2,$3,$4,$5,$6,'direct-browser-v1',at,'pending',at+interval '10 minutes',at,at FROM stamp RETURNING id,status,expires_at`,
        [attempt, owner, direct.id, direct.publication_version, direct.client_id, direct.login])).rows[0]!;
      return { id: saved.id, status: saved.status, expiresAt: saved.expires_at };
    });
  }
  // Internal only. The caller must authenticate the browser service response
  // and verify the actual provider identity. Never accept this proof from a form.
  async completeFromVerifiedBrowser(owner: string, attemptId: string, input: z.input<typeof proofSchema>) {
    const attempt = id(attemptId), proof = proofSchema.parse(input);
    proof.connectionId = id(proof.connectionId); proof.connectionVersion = id(proof.connectionVersion);
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const direct = await source(client, owner);
      const row = (await client.query<Row>("SELECT *,expires_at<=clock_timestamp() AS expired FROM direct_browser_connections WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner, attempt])).rows[0];
      if (!row || row.expired || !["pending", "connected"].includes(row.status) || row.connection_id !== direct.id || row.connection_version !== direct.publication_version
        || proof.connectionId !== direct.id || proof.connectionVersion !== direct.publication_version || proof.clientId !== direct.client_id || proof.login !== direct.login) throw new DomainError("Браузер не подтвердил текущий собственный кабинет.", 409);
      if (proof.expiresAt <= direct.clock || proof.expiresAt.getTime() > direct.clock.getTime() + 86400000 || (direct.token_expires_at && proof.expiresAt > direct.token_expires_at)) throw new DomainError("Неверный срок браузерного разрешения.", 409);
      const hash = createHash("sha256").update(JSON.stringify([proof.connectionId, proof.connectionVersion, proof.clientId, proof.login, proof.expiresAt.toISOString(), proof.state])).digest("hex");
      if (row.status === "connected") {
        if (row.completion_hash !== hash) throw new DomainError("Эта попытка уже завершена с другим содержимым.", 409);
        return { id: row.id, status: row.status, expiresAt: row.expires_at };
      }
      const envelope = sealBrowserState(proof.state, { owner, connectionId: direct.id, connectionVersion: direct.publication_version, attemptId: attempt }, this.key);
      await client.query("UPDATE direct_browser_connections SET status='connected',state_envelope=$3,completion_hash=$4,expires_at=$5,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2", [owner, attempt, envelope, hash, proof.expiresAt]);
      return { id: attempt, status: "connected", expiresAt: proof.expiresAt };
    });
  }
  async state(owner: string) {
    const rows = (await this.pool.query<{ id: string; status: string; effective_status: string; expires_at: Date }>(`SELECT b.id,b.status,b.expires_at,
      CASE WHEN b.status IN ('pending','connected') AND (b.expires_at<=clock_timestamp() OR d.id IS NULL) THEN 'expired' ELSE b.status END AS effective_status
      FROM direct_browser_connections b LEFT JOIN direct_connections d ON d.owner_id=b.owner_id AND d.id=b.connection_id
      AND d.publication_version=b.connection_version AND d.status='connected' AND (d.token_expires_at IS NULL OR d.token_expires_at>clock_timestamp())
      WHERE b.owner_id=$1 ORDER BY b.created_at DESC,b.id LIMIT 20`, [owner])).rows;
    const history = rows.map(r => ({ id: r.id, status: r.effective_status, expiresAt: r.expires_at }));
    return { current: history.find(r => ["pending", "connected"].includes(r.status)) ?? null, history };
  }
  async readUsableState(owner: string, attemptId: string) {
    const attempt = id(attemptId);
    const row = (await this.pool.query<Row>(`SELECT b.id,b.connection_id,b.connection_version,b.state_envelope FROM direct_browser_connections b
      JOIN direct_connections d ON d.owner_id=b.owner_id AND d.id=b.connection_id AND d.publication_version=b.connection_version
      WHERE b.owner_id=$1 AND b.id=$2 AND b.status='connected' AND b.expires_at>clock_timestamp() AND d.status='connected'
      AND (d.token_expires_at IS NULL OR d.token_expires_at>clock_timestamp())`, [owner, attempt])).rows[0];
    if (!row?.state_envelope) return null;
    return openBrowserState(row.state_envelope, { owner, connectionId: row.connection_id, connectionVersion: row.connection_version, attemptId: row.id }, this.key);
  }
  async withLiveAttempt<T>(owner: string, attemptId: string, action: (binding: BrowserRpcBinding) => Promise<T>): Promise<T> {
    const attempt = id(attemptId);
    return transaction(this.pool, async client => {
      await lockOwner(client, owner); const direct = await source(client, owner);
      const row = (await client.query<Row>("SELECT id,connection_id,connection_version,client_id,login,status,expires_at,expires_at<=clock_timestamp() AS expired FROM direct_browser_connections WHERE owner_id=$1 AND id=$2 FOR SHARE", [owner, attempt])).rows[0];
      if (!row || row.expired || !["pending", "connected"].includes(row.status) || row.connection_id !== direct.id || row.connection_version !== direct.publication_version || row.client_id !== direct.client_id || row.login !== direct.login) throw new DomainError("Браузерное разрешение изменилось или истекло.", 409);
      const expiresAt = Math.min(row.expires_at.getTime(), direct.token_expires_at?.getTime() ?? Infinity);
      let result: T;
      try {
        result = await action({ owner, attemptId: attempt, connectionId: direct.id, connectionVersion: direct.publication_version, clientId: direct.client_id, login: direct.login, expiresAt });
      } catch (error) {
        if (error instanceof UnknownBrowserRpcOutcome) {
          while (Date.now() < error.safeAfter) {
            await new Promise(resolve => setTimeout(resolve, Math.min(error.safeAfter - Date.now(), 1000)));
          }
        }
        throw error;
      }
      const clock = (await client.query<{ at: Date }>("SELECT clock_timestamp() AS at")).rows[0]!.at;
      if (clock.getTime() >= expiresAt) throw new DomainError("Срок разрешения истёк во время команды. Результат не применяется.", 409);
      return result;
    });
  }

  async revokeAttempt(owner: string, attemptId: string) {
    const attempt = id(attemptId);
    return transaction(this.pool, async client => {
      await lockOwner(client, owner);
      await client.query("SELECT id FROM direct_connections WHERE owner_id=$1 FOR SHARE", [owner]);
      const row = (await client.query<Row>("SELECT id,status,expires_at FROM direct_browser_connections WHERE owner_id=$1 AND id=$2 FOR UPDATE", [owner, attempt])).rows[0];
      if (!row) throw new DomainError("Попытка подключения не найдена.", 404);
      if (["pending", "connected"].includes(row.status)) {
        await client.query("UPDATE direct_browser_connections SET status='revoked',state_envelope=NULL,updated_at=clock_timestamp() WHERE owner_id=$1 AND id=$2", [owner, attempt]);
        row.status = "revoked";
      }
      return { id: row.id, status: row.status, expiresAt: row.expires_at };
    });
  }
  async disconnect(owner: string) {
    await transaction(this.pool, async client => {
      await lockOwner(client, owner);
      // Same row order as confirmation and Direct's own revocation trigger.
      await client.query("SELECT id FROM direct_connections WHERE owner_id=$1 FOR SHARE", [owner]);
      await client.query("UPDATE direct_browser_connections SET status='revoked',state_envelope=NULL,updated_at=clock_timestamp() WHERE owner_id=$1 AND status IN ('pending','connected')", [owner]);
    });
    return this.state(owner);
  }
}
