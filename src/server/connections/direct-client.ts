import type { Pool } from "pg";
import { z } from "zod";
import { decryptToken } from "../auth/token-crypto";
import { DomainError } from "../errors";
import { readDirectAccount } from "../integrations/direct-account";
import { DirectClient } from "../integrations/yandex-direct";
import type { DirectConfiguration } from "./direct";

export type DirectClientSource = { connectionId: string; connectionVersion: string; clientId: string; currency: string };

/** Resolves only the current connection belonging to this owner and verifies it with Direct. */
export async function verifiedDirectClient(pool: Pool, owner: string, source: DirectClientSource, config: DirectConfiguration | null, fetcher: typeof fetch = fetch) {
  if (!config) throw new DomainError("Не настроено подключение Директа.", 503);
  const connection = (await pool.query<{ id: string; tokens_envelope: string; client_id: string; currency: string; login: string; account_type: string }>(`SELECT id,tokens_envelope,client_id,currency,login,account_type FROM direct_connections
    WHERE owner_id=$1 AND id=$2 AND publication_version=$3 AND status='connected'
    AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())`, [owner, source.connectionId, source.connectionVersion])).rows[0];
  if (!connection || connection.client_id !== source.clientId || connection.currency !== source.currency) throw new DomainError("Подключение кабинета изменилось. Нужна повторная проверка.", 409);
  const tokens = z.object({ accessToken: z.string().min(1) }).parse(JSON.parse(decryptToken(connection.tokens_envelope, `${owner}:direct:tokens:${connection.id}`, config.encryptionKey)));
  const account = await readDirectAccount(tokens.accessToken, fetcher);
  if (account.clientId !== source.clientId || account.currency !== source.currency || account.login !== connection.login || account.type !== connection.account_type) throw new DomainError("Ответ Директа относится к другому кабинету.", 409);
  return new DirectClient({ token: tokens.accessToken, ...(account.type === "SUBCLIENT" ? { login: account.login } : {}), fetcher });
}
