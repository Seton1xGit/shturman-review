import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { transaction } from "../db";
import { encryptToken, decryptToken } from "../auth/token-crypto";
import { DomainError } from "../errors";
import { authorizationLink, exchangeCode, newVerifier, type OAuthConfiguration } from "../integrations/yandex-oauth";
import { readDirectAccount, type DirectAccount } from "../integrations/direct-account";
import { recordEvent } from "../businesses/store";

const configurationSchema = z.object({ clientId: z.string().trim().min(1).max(255), clientSecret: z.string().min(1).max(2048), encryptionKey: z.string().regex(/^[A-Za-z0-9+/]{43}=$/) });
export type DirectConfiguration = OAuthConfiguration & { encryptionKey: string };
export function directConfiguration(env: Readonly<Record<string, string | undefined>> = process.env): DirectConfiguration | null {
  const parsed = configurationSchema.safeParse({ clientId: env.YANDEX_DIRECT_CLIENT_ID, clientSecret: env.YANDEX_DIRECT_CLIENT_SECRET, encryptionKey: env.TOKEN_ENCRYPTION_KEY });
  return parsed.success ? parsed.data : null;
}
type Attempt = { id: string; state: string; account: DirectAccount | null; expires_at: Date; tokens_envelope: string; token_expires_at: Date | null };
type Connection = { id: string; login: string; currency: string; status: string; token_expires_at: Date | null; verified_at: Date; expired: boolean };
const purpose = (owner: string, id: string, kind: string) => `${owner}:direct:${kind}:${id}`;
async function lockOwner(client: PoolClient, owner: string) {
  const result = await client.query('SELECT id FROM "user" WHERE id=$1 FOR UPDATE', [owner]);
  if (!result.rowCount) throw new DomainError("Владелец не найден", 404);
}

export class DirectConnections {
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration | null, private readonly fetcher: typeof fetch = fetch) {}
  private settings(): DirectConfiguration {
    if (!this.config) throw new DomainError("Подключение Директа ещё не настроено", 503);
    return this.config;
  }
  async state(owner: string) {
    // Explicit columns: credentials must never be included in the browser response.
    const connection = await this.pool.query<Connection>("SELECT id,login,currency,status,token_expires_at,verified_at,COALESCE(token_expires_at<=clock_timestamp(),false) expired FROM direct_connections WHERE owner_id=$1", [owner]);
    const attempt = await this.pool.query<Pick<Attempt, "id" | "state" | "account" | "expires_at">>("SELECT id,state,account,expires_at FROM direct_connection_attempts WHERE owner_id=$1 AND expires_at>clock_timestamp() AND state IN ('pending','exchanging','review')", [owner]);
    return { configured: this.config !== null, connection: connection.rows[0] ?? null, attempt: attempt.rows[0] ?? null };
  }
  async begin(owner: string) {
    const config = this.settings();
    const id = randomUUID(); const verifier = newVerifier();
    const sealed = encryptToken(verifier, purpose(owner, id, "verifier"), config.encryptionKey);
    await transaction(this.pool, async client => {
      await lockOwner(client, owner);
      await client.query(`INSERT INTO direct_connection_attempts(owner_id,id,state,verifier_envelope,expires_at)
        VALUES($1,$2,'pending',$3,clock_timestamp()+interval '10 minutes')
        ON CONFLICT(owner_id) DO UPDATE SET id=excluded.id,state='pending',verifier_envelope=excluded.verifier_envelope,
        tokens_envelope=NULL,account=NULL,token_expires_at=NULL,expires_at=excluded.expires_at,created_at=now()`, [owner, id, sealed]);
    });
    return { attemptId: id, authorizationUrl: authorizationLink(config.clientId, verifier) };
  }
  async redeem(owner: string, id: string, code: string) {
    const config = this.settings();
    const claimed = await this.pool.query<{ verifier_envelope: string }>(`WITH candidate AS (
      SELECT owner_id,verifier_envelope FROM direct_connection_attempts WHERE owner_id=$1 AND id=$2 AND state='pending' AND expires_at>clock_timestamp() FOR UPDATE)
      UPDATE direct_connection_attempts a SET state='exchanging',verifier_envelope=NULL FROM candidate c
      WHERE a.owner_id=c.owner_id RETURNING c.verifier_envelope`, [owner, id]);
    if (!claimed.rows[0]) throw new DomainError("Попытка истекла или уже использована. Начните подключение заново.", 409);
    try {
      const verifier = decryptToken(claimed.rows[0].verifier_envelope, purpose(owner, id, "verifier"), config.encryptionKey);
      const tokens = await exchangeCode(config, code, verifier, this.fetcher);
      const account = await readDirectAccount(tokens.accessToken, this.fetcher);
      const expires = tokens.expiresIn === 0 ? null : new Date(Date.now() + tokens.expiresIn * 1000);
      if (expires && !Number.isFinite(expires.getTime())) throw new DomainError("Яндекс вернул неверный срок разрешения", 502);
      const sealed = encryptToken(JSON.stringify(tokens), purpose(owner, id, "tokens"), config.encryptionKey);
      const saved = await this.pool.query(`UPDATE direct_connection_attempts SET state='review',tokens_envelope=$3,account=$4,token_expires_at=$5
        WHERE owner_id=$1 AND id=$2 AND state='exchanging' AND expires_at>clock_timestamp()`, [owner, id, sealed, JSON.stringify(account), expires]);
      if (!saved.rowCount) throw new DomainError("Попытка изменилась или истекла. Начните подключение заново.", 409);
      return { attemptId: id, account };
    } catch (error) {
      await this.pool.query("UPDATE direct_connection_attempts SET state='failed',verifier_envelope=NULL,tokens_envelope=NULL,account=NULL,token_expires_at=NULL WHERE owner_id=$1 AND id=$2", [owner, id]);
      throw error;
    }
  }
  async confirm(owner: string, id: string) {
    await transaction(this.pool, async client => {
      await lockOwner(client, owner);
      const existing = await client.query("SELECT id FROM direct_connections WHERE owner_id=$1 AND id=$2 AND status='connected'", [owner, id]);
      if (existing.rowCount) return;
      const result = await client.query<Attempt>("SELECT id,state,account,expires_at,tokens_envelope,token_expires_at FROM direct_connection_attempts WHERE owner_id=$1 AND id=$2 AND state='review' AND expires_at>clock_timestamp() AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp()) FOR UPDATE", [owner, id]);
      const attempt = result.rows[0];
      if (!attempt?.account) throw new DomainError("Нет проверенного кабинета. Начните подключение заново.", 409);
      const account = attempt.account;
      await client.query(`INSERT INTO direct_connections(owner_id,id,client_id,login,currency,account_type,status,tokens_envelope,token_expires_at,verified_at)
        VALUES($1,$2,$3,$4,$5,$6,'connected',$7,$8,clock_timestamp())
        ON CONFLICT(owner_id) DO UPDATE SET id=excluded.id,client_id=excluded.client_id,login=excluded.login,currency=excluded.currency,
        account_type=excluded.account_type,status='connected',tokens_envelope=excluded.tokens_envelope,token_expires_at=excluded.token_expires_at,verified_at=excluded.verified_at,updated_at=now()`, [owner, id, account.clientId, account.login, account.currency, account.type, attempt.tokens_envelope, attempt.token_expires_at]);
      await client.query("UPDATE direct_connection_attempts SET state='confirmed',tokens_envelope=NULL,token_expires_at=NULL WHERE owner_id=$1 AND id=$2", [owner, id]);
      await recordEvent(client, owner, null, `direct:connected:${id}`, "direct_connected", `Подключён кабинет Яндекс Директа ${account.login}. Доступ к данным проверен; показы через сервис не запускались.`, { login: account.login, clientId: account.clientId });
    });
    return this.state(owner);
  }
  async disconnect(owner: string) {
    await transaction(this.pool, async client => {
      await lockOwner(client, owner);
      await client.query("DELETE FROM direct_connection_attempts WHERE owner_id=$1", [owner]);
      const changed = await client.query<{ id: string }>("UPDATE direct_connections SET status='disconnected',tokens_envelope=NULL,token_expires_at=NULL,updated_at=now() WHERE owner_id=$1 AND status='connected' RETURNING id", [owner]);
      if (changed.rows[0]) await recordEvent(client, owner, null, `direct:disconnected:${changed.rows[0].id}`, "direct_disconnected", "Доступ кабинета удалён из сервиса. Это не останавливает рекламу в Яндексе и не отзывает разрешение на стороне Яндекса.", {});
    });
    return this.state(owner);
  }
}
