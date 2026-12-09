import { createHash, randomBytes, randomUUID } from 'node:crypto';

const callbackOrigin = 'https://oauth.yandex.ru';
const callbackPath = '/verification_code';
const uuid = value => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export class BrowserOAuthFlow {
  #session; #binding; #appId; #nonce; #verifier; #claim; #restored; #failed = false; #landed = false; #activated = false;
  constructor(session, binding, appId, restored) {
    if (!/^[0-9a-f]{32}$/i.test(appId ?? '') || !binding?.login) throw Error('Browser OAuth is not configured');
    if (restored && !uuid(restored.flowId)) throw Error('Invalid restoration receipt');
    this.#session = session; this.#binding = binding; this.#appId = appId;
    this.#nonce = restored?.flowId ?? randomUUID(); this.#restored = Boolean(restored);
    this.#verifier = randomBytes(32).toString('base64url');
    if (restored) this.#claim = { kind: 'restored', flowId: this.#nonce, oauthClientId: appId };
    session.channel.protectValue(this.#verifier);
  }
  authorizationUrl() {
    const url = new URL('/authorize', callbackOrigin);
    url.search = new URLSearchParams({ response_type: 'code', client_id: this.#appId,
      redirect_uri: callbackOrigin + callbackPath, scope: 'direct:api', state: this.#nonce,
      code_challenge_method: 'S256', code_challenge: createHash('sha256').update(this.#verifier).digest('base64url') }).toString();
    return url.toString();
  }
  allowsManualInput(value) {
    if (this.#activated || this.#failed || this.#claim) return false;
    try {
      const url = new URL(value), keys = [...url.searchParams.keys()];
      return url.origin === callbackOrigin && url.pathname === '/authorize' && !url.username && !url.password && !url.hash
        && new Set(keys).size === keys.length && keys.every(k => ['response_type', 'client_id', 'redirect_uri', 'scope', 'state', 'code_challenge_method', 'code_challenge'].includes(k))
        && url.searchParams.get('response_type') === 'code' && url.searchParams.get('client_id') === this.#appId
        && url.searchParams.get('state') === this.#nonce && url.searchParams.get('scope') === 'direct:api'
        && url.searchParams.get('redirect_uri') === callbackOrigin + callbackPath
        && url.searchParams.get('code_challenge_method') === 'S256'
        && url.searchParams.get('code_challenge') === createHash('sha256').update(this.#verifier).digest('base64url');
    } catch { return false; }
  }
  async install() {
    this.#session.page.on('framenavigated', frame => {
      if (frame !== this.#session.page.mainFrame() || !this.#claim) return;
      const url = new URL(frame.url());
      if (url.origin === 'https://passport.yandex.ru' && (url.pathname === '/auth' || url.pathname.startsWith('/auth/') || url.pathname === '/pwl-yandex/auth/add')) this.#failed = true;
    });
    await this.#session.context.route('https://oauth.yandex.ru/verification_code*', async route => {
      const request = route.request();
      if (!request.isNavigationRequest() || request.frame() !== this.#session.page.mainFrame()) { await route.abort(); return; }
      const url = new URL(request.url()), code = url.searchParams.get('code');
      // Protect the value before allowing navigation to complete or MCP to produce a transcript.
      for (const value of url.searchParams.getAll('code')) if (value) this.#session.channel.protectValue(value);
      const keys = [...url.searchParams.keys()];
      if (url.origin !== callbackOrigin || url.pathname !== callbackPath || url.username || url.password || url.hash
        || new Set(keys).size !== keys.length || keys.some(k => !['code', 'state'].includes(k))
        || url.searchParams.get('state') !== this.#nonce || !/^[A-Za-z0-9_-]{4,512}$/.test(code ?? '') || this.#claim || this.#restored) this.#failed = true;
      else this.#claim = { kind: 'oauth', flowId: this.#nonce, oauthClientId: this.#appId, code, verifier: this.#verifier };
      await route.fulfill({ status: 200, contentType: 'text/html', headers: { 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'" },
        body: '<!doctype html><meta charset="utf-8"><title>Проверяем подключение</title>' });
    });
  }
  directUrl() {
    const url = new URL('https://direct.yandex.ru/registered/main.pl'); url.searchParams.set('ulogin', this.#binding.login); return url.toString();
  }
  async start() {
    await this.install();
    const result = await this.#session.channel.call('browser_navigate', { url: this.#restored ? this.directUrl() : this.authorizationUrl() });
    if (result.isError) throw Error('Browser authorization navigation failed');
    if (this.#restored) this.#landed = true;
    return this.status();
  }
  async #settle() {
    if (this.#failed) throw Error('Browser authorization was not verified');
    if (this.#claim && !this.#landed) {
      const result = await this.#session.channel.call('browser_navigate', { url: this.directUrl() });
      if (result.isError) throw Error('Own cabinet navigation failed');
      this.#landed = true;
    }
  }
  async #atTarget() {
    const url = new URL(this.#session.page.url());
    if (url.origin !== 'https://direct.yandex.ru' || url.username || url.password || url.hash || url.searchParams.getAll('ulogin').length !== 1
      || url.searchParams.get('ulogin') !== this.#binding.login || !this.#claim || !this.#landed) return false;
    // Visible account text is only a supplementary check; the application verifies OAuth through Clients.get.
    const locator = this.#session.page.getByText(this.#binding.login, { exact: true });
    const count = await locator.count();
    if (count > 20) return false;
    for (let i = 0; i < count; i++) if (await locator.nth(i).isVisible()) return true;
    return false;
  }
  async status() {
    await this.#settle(); const ready = await this.#atTarget();
    if (!ready) this.#activated = false;
    return { state: this.#activated ? 'connected' : 'pending', identityVerificationAvailable: ready && !this.#activated,
      identityVerified: this.#activated };
  }
  async beforeFrame() { await this.#settle(); }
  async finish() {
    await this.#settle();
    if (!await this.#atTarget()) throw Error('The own cabinet is not ready');
    const storageState = await this.#session.context.storageState();
    return { ...this.#claim, storageState };
  }
  async activate(flowId) {
    if (!uuid(flowId) || flowId !== this.#nonce || !await this.#atTarget()) throw Error('Browser identity receipt does not match');
    this.#activated = true; return { state: 'connected', identityVerified: true };
  }
}
