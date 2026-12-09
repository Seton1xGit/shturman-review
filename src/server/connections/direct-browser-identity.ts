import type { Pool } from "pg";
import { z } from "zod";
import { decryptToken } from "../auth/token-crypto";
import { DomainError } from "../errors";
import { readDirectAccount } from "../integrations/direct-account";
import { exchangeCode } from "../integrations/yandex-oauth";
import type { BrowserRpcBinding, BrowserRpcStorageState } from "../integrations/browser-rpc-protocol";
import type { DirectConfiguration } from "./direct";

const profile = z.object({ cookies: z.array(z.unknown()).max(300), origins: z.array(z.unknown()).max(100) }).strict();
const common = { flowId: z.uuid(), oauthClientId: z.string().regex(/^[0-9a-f]{32}$/i), storageState: profile };
const claimSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("oauth"), ...common, code: z.string().regex(/^[A-Za-z0-9_-]{4,512}$/), verifier: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/) }).strict(),
  z.object({ kind: z.literal("restored"), ...common }).strict(),
]);
const metadata = z.object({ version: z.literal(1), flowId: z.uuid(), oauthClientId: z.string().regex(/^[0-9a-f]{32}$/i),
  accessToken: z.string().min(1).max(8192), tokenExpiresAt: z.iso.datetime().nullable(), expiresAt: z.iso.datetime() }).strict();
const savedProfile = z.object({ cookies: z.array(z.unknown()).max(300), origins: z.array(z.unknown()).max(100), shturmanBrowserIdentity: metadata }).strict();

export function browserRestoreData(value: unknown, appId?: string) {
  const parsed = savedProfile.safeParse(value);
  if (!parsed.success || (appId && parsed.data.shturmanBrowserIdentity.oauthClientId !== appId)) throw new DomainError("Подключите отдельный браузер заново.", 409);
  const saved = parsed.data, stamp = saved.shturmanBrowserIdentity;
  if (new Date(stamp.expiresAt).getTime() <= Date.now() || (stamp.tokenExpiresAt && new Date(stamp.tokenExpiresAt).getTime() <= Date.now())) throw new DomainError("Срок браузерного разрешения истёк. Подключите его заново.", 409);
  // Application-only identity metadata, including the grant, never enters Playwright.
  return { flowId: stamp.flowId, storageState: { cookies: saved.cookies, origins: saved.origins } satisfies BrowserRpcStorageState };
}

export class DirectBrowserIdentity {
  constructor(private readonly pool: Pool, private readonly config: DirectConfiguration, private readonly fetcher: typeof fetch = fetch) {}

  restore(value: unknown) { return browserRestoreData(value, this.config.clientId); }

  async verify(binding: BrowserRpcBinding, input: unknown, saved: unknown) {
    const parsed = claimSchema.safeParse(input);
    if (!parsed.success || parsed.data.oauthClientId !== this.config.clientId) throw new DomainError("Браузер не подтвердил приложение сервиса.", 409);
    const claim = parsed.data;
    if (Buffer.byteLength(JSON.stringify(claim.storageState)) > 1024 * 1024) throw new DomainError("Браузер вернул слишком большой профиль.", 502);
    const source = (await this.pool.query<{ tokens_envelope: string; token_expires_at: Date | null; currency: string; account_type: string }>(
      "SELECT tokens_envelope,token_expires_at,currency,account_type FROM direct_connections WHERE owner_id=$1 AND id=$2 AND publication_version=$3 AND client_id=$4 AND login=$5 AND status='connected' AND (token_expires_at IS NULL OR token_expires_at>clock_timestamp())",
      [binding.owner, binding.connectionId, binding.connectionVersion, binding.clientId, binding.login])).rows[0];
    if (!source) throw new DomainError("Разрешение рекламного кабинета изменилось.", 409);
    const original = z.object({ accessToken: z.string().min(1) }).parse(JSON.parse(decryptToken(source.tokens_envelope, `${binding.owner}:direct:tokens:${binding.connectionId}`, this.config.encryptionKey)));
    let stamp: z.infer<typeof metadata>, state: z.infer<typeof savedProfile>;
    const alreadyStored = saved !== null;
    if (alreadyStored) {
      const current = savedProfile.safeParse(saved);
      if (!current.success || current.data.shturmanBrowserIdentity.flowId !== claim.flowId
        || current.data.shturmanBrowserIdentity.oauthClientId !== this.config.clientId) throw new DomainError("Подтверждение браузера относится к другой попытке. Подключите его заново.", 409);
      state = current.data; stamp = state.shturmanBrowserIdentity;
      browserRestoreData(state, this.config.clientId);
      if (new Date(stamp.expiresAt).getTime() > binding.expiresAt) throw new DomainError("Срок сохранённого подтверждения не совпал с разрешением.", 409);
    } else {
      if (claim.kind !== "oauth") throw new DomainError("Сохранённое подтверждение браузера не найдено.", 409);
      const tokens = await exchangeCode(this.config, claim.code, claim.verifier, this.fetcher);
      const tokenExpiresAt = tokens.expiresIn === 0 ? null : new Date(Date.now() + tokens.expiresIn * 1000);
      const end = Math.min(Date.now() + 23 * 60 * 60 * 1000, tokenExpiresAt?.getTime() ?? Infinity, source.token_expires_at?.getTime() ?? Infinity);
      if (!Number.isFinite(end) || end <= Date.now()) throw new DomainError("Яндекс не подтвердил срок браузерного разрешения.", 409);
      stamp = { version: 1, flowId: claim.flowId, oauthClientId: this.config.clientId, accessToken: tokens.accessToken,
        tokenExpiresAt: tokenExpiresAt?.toISOString() ?? null, expiresAt: new Date(end).toISOString() };
      state = { ...claim.storageState, shturmanBrowserIdentity: stamp };
    }
    const [existingAccount, browserAccount] = await Promise.all([
      readDirectAccount(original.accessToken, this.fetcher), readDirectAccount(stamp.accessToken, this.fetcher),
    ]);
    for (const account of [existingAccount, browserAccount]) {
      if (account.clientId !== binding.clientId || account.login !== binding.login || account.currency !== source.currency || account.type !== source.account_type) {
        throw new DomainError("В отдельном браузере открыт другой рекламный кабинет. Выберите тот же аккаунт Яндекса.", 409);
      }
    }
    return { alreadyStored, flowId: claim.flowId, proof: { connectionId: binding.connectionId, connectionVersion: binding.connectionVersion,
      clientId: binding.clientId, login: binding.login, expiresAt: new Date(stamp.expiresAt), state } };
  }
}
