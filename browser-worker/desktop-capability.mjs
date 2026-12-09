import { createHmac, createPrivateKey, createPublicKey, randomUUID, sign, verify } from 'node:crypto';

const fields = ['owner', 'attemptId', 'connectionId', 'connectionVersion', 'clientId', 'login', 'expiresAt'];
const purposes = ['start', 'stop', 'status', 'browser', 'view'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const invalid = () => { throw Error('Desktop permission rejected'); };
function exact(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) invalid();
}
export function desktopBinding(value) {
  exact(value, fields);
  for (const name of ['owner', 'login']) if (typeof value[name] !== 'string' || !value[name].length || value[name].length > 320 || value[name] !== value[name].trim()) invalid();
  for (const name of ['attemptId', 'connectionId', 'connectionVersion']) if (typeof value[name] !== 'string' || !uuid.test(value[name])) invalid();
  if (typeof value.clientId !== 'string' || !/^[1-9][0-9]{0,19}$/.test(value.clientId) || !Number.isSafeInteger(value.expiresAt)) invalid();
  return Object.fromEntries(fields.map(name => [name, value[name]]));
}
export const desktopBindingKey = binding => JSON.stringify(desktopBinding(binding));
export function desktopSigningKey(rpcKey) {
  if (typeof rpcKey !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(rpcKey) || Buffer.from(rpcKey, 'base64').length !== 32) invalid();
  const seed = createHmac('sha256', Buffer.from(rpcKey, 'base64')).update('shturman-desktop-ed25519-v1').digest();
  return createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' });
}
export function desktopPublicKey(privateKey) { return createPublicKey(privateKey).export({ format: 'der', type: 'spki' }).toString('base64'); }
export function signDesktopPermission(privateKey, purpose, binding, now = Date.now()) {
  if (!purposes.includes(purpose)) invalid();
  const b = desktopBinding(binding);
  if (!Number.isSafeInteger(now) || (purpose === 'stop' ? b.expiresAt < now - 60000 : b.expiresAt <= now) || b.expiresAt > now + 600000) invalid();
  const payload = { version: 1, purpose, binding: b, nonce: randomUUID(), issuedAt: now, expiresAt: purpose === 'stop' ? now + 30000 : Math.min(now + 30000, b.expiresAt) };
  const data = Buffer.from(JSON.stringify(payload));
  return data.toString('base64url') + '.' + sign(null, data, privateKey).toString('base64url');
}
export class DesktopPermissionGuard {
  #key; #seen = new Map();
  constructor(publicKey) {
    this.#key = createPublicKey({ key: Buffer.from(publicKey, 'base64'), format: 'der', type: 'spki' });
    if (this.#key.asymmetricKeyType !== 'ed25519') invalid();
  }
  accept(token, purpose, now = Date.now()) {
    if (typeof token !== 'string' || token.length > 4096 || !purposes.includes(purpose) || !Number.isSafeInteger(now)) invalid();
    const parts = /^([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(token); if (!parts) invalid();
    const data = Buffer.from(parts[1], 'base64url'), signature = Buffer.from(parts[2], 'base64url');
    if (data.toString('base64url') !== parts[1] || signature.length !== 64 || signature.toString('base64url') !== parts[2] || !verify(null, data, this.#key, signature)) invalid();
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data));
    exact(value, ['version', 'purpose', 'binding', 'nonce', 'issuedAt', 'expiresAt']); const b = desktopBinding(value.binding);
    if (value.version !== 1 || value.purpose !== purpose || !uuid.test(value.nonce) || !Number.isSafeInteger(value.issuedAt) || !Number.isSafeInteger(value.expiresAt)
      || value.issuedAt > now + 1000 || value.issuedAt < now - 30000 || value.expiresAt <= now || value.expiresAt > value.issuedAt + 30000
      || (purpose !== 'stop' && value.expiresAt > b.expiresAt) || b.expiresAt > value.issuedAt + 600000 || (purpose === 'stop' ? b.expiresAt < now - 60000 : b.expiresAt <= now)) invalid();
    for (const [nonce, expiry] of this.#seen) if (expiry <= now) this.#seen.delete(nonce);
    if (this.#seen.has(value.nonce) || this.#seen.size >= 4096) invalid();
    this.#seen.set(value.nonce, value.expiresAt); return b;
  }
}
