import { randomUUID } from 'node:crypto';

const messages = {
  stale_frame: 'Страница обновилась. Дождитесь нового изображения.',
  page_not_allowed: 'Ручной ввод доступен только на странице входа Яндекса.',
  invalid_input: 'Выберите подходящее поле или кнопку на текущем изображении.',
  busy: 'Дождитесь завершения предыдущего действия.',
  unknown_outcome: 'Результат действия неизвестен. Не повторяйте его автоматически.',
};
export class LoginInputError extends Error {
  constructor(code) { super(messages[code]); this.code = code; }
}
const keys = new Set(['Enter', 'Tab', 'Backspace', 'Delete', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Escape', 'Home', 'End', 'Shift+Tab', 'ControlOrMeta+A']);
const fail = code => { throw new LoginInputError(code); };

function installMarker(key) {
  if (globalThis[key]) return;
  let revision = 0, nextFieldId = 0;
  const fieldIds = new WeakMap();
  const documentId = [...crypto.getRandomValues(new Uint32Array(4))].join(':');
  for (const event of ['input', 'change', 'scroll']) document.addEventListener(event, () => { ++revision; }, true);
  Object.defineProperty(globalThis, key, { value: Object.freeze({ read: () => {
    const fields = [...document.querySelectorAll('input,textarea,select')].filter(node => {
      const r = node.getBoundingClientRect(); return node.type !== 'hidden' && r.width > 0 && r.height > 0;
    });
    const formSignature = fields.length > 128 ? null : JSON.stringify(fields.map(node => {
      if (!fieldIds.has(node)) fieldIds.set(node, ++nextFieldId);
      const r = node.getBoundingClientRect();
      return [fieldIds.get(node), node.tagName, node.type, node.id, node.getAttribute('name'), node.getAttribute('autocomplete'),
        node.getAttribute('placeholder'), node.getAttribute('aria-label'), node.disabled, node.readOnly,
        node.value, node.checked ?? null, ...[r.x, r.y, r.width, r.height].map(n => Math.round(n * 100) / 100)];
    }));
    const targets = fields.filter(node => !node.disabled && !node.readOnly && (node.tagName === 'TEXTAREA' || node.tagName === 'INPUT' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color', 'file', 'hidden', 'image'].includes(node.type))).map(node => {
      const r = node.getBoundingClientRect();
      return { target: documentId + ':' + fieldIds.get(node), x: r.x, y: r.y, width: r.width, height: r.height };
    });
    const activeId = fieldIds.get(document.activeElement);
    const inputTarget = targets.some(field => field.target === documentId + ':' + activeId) ? documentId + ':' + activeId : null;
    return { documentId, revision, formSignature: formSignature && formSignature.length <= 65536 ? formSignature : null,
      interaction: { pageId: documentId, inputTarget, fields: targets } };
  } }) });
}

function describeControl(node) {
  if (!(node instanceof HTMLElement) || node.ownerDocument !== document || !node.isConnected) return null;
  const tag = node.tagName, type = (node.getAttribute('type') ?? '').toLowerCase();
  if (!['INPUT', 'BUTTON', 'A', 'TEXTAREA', 'LABEL'].includes(tag) && node.getAttribute('role') !== 'button') return null;
  if (tag === 'INPUT' && ['file', 'hidden', 'image'].includes(type)) return null;
  const r = node.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0 || node.hasAttribute('disabled') || node.getAttribute('aria-disabled') === 'true') return null;
  const editable = (tag === 'TEXTAREA' || tag === 'INPUT' && !['button', 'submit', 'reset', 'checkbox', 'radio', 'range', 'color'].includes(type)) && !node.hasAttribute('readonly');
  const signature = JSON.stringify([tag, type, node.id, node.getAttribute('name'), node.getAttribute('href'), node.getAttribute('formaction'),
    node.getAttribute('role'), node.getAttribute('aria-label'), node.getAttribute('placeholder'), node.getAttribute('autocomplete'),
    editable ? [...(node.labels ?? [])].map(label => label.textContent?.slice(0, 512)) : node.textContent?.slice(0, 4096)]);
  return { tag, type, editable, signature, focused: document.activeElement === node, x: r.x, y: r.y, width: r.width, height: r.height };
}

class LoginController {
  #session; #key; #ttlMs; #frames = new Map(); #busy = false; #additionalPage;
  constructor(session, key, ttlMs, additionalPage) {
    this.#session = session; this.#key = key; this.#ttlMs = ttlMs; this.#additionalPage = additionalPage;
    session.page.on('framenavigated', frame => { if (frame === session.page.mainFrame()) { this.#frames.clear(); } });
    session.page.on('close', () => { this.#frames.clear(); });
  }
  manualInputAvailable() {
    const url = new URL(this.#session.page.url());
    return (url.origin === 'https://passport.yandex.ru' && (url.pathname === '/auth' || url.pathname.startsWith('/auth/') || url.pathname === '/pwl-yandex/auth/add'))
      || Boolean(this.#additionalPage?.(url.toString()));
  }
  async #exclusive(operation) {
    if (this.#busy) return fail('busy'); this.#busy = true;
    try { return await operation(); }
    catch (error) { if (error instanceof LoginInputError) throw error; return fail('unknown_outcome'); }
    finally { this.#busy = false; }
  }
  async #marker() {
    const marker = await this.#session.page.evaluate(key => globalThis[key]?.read(), this.#key);
    if (!marker) return fail('stale_frame');
    if (typeof marker.formSignature !== 'string') return fail('invalid_input');
    return marker;
  }
  async frame() {
    return this.#exclusive(async () => {
      const { page, channel } = this.#session, url = page.url(), marker = await this.#marker();
      const manualInputAvailable = this.manualInputAvailable(), controls = [];
      if (manualInputAvailable) {
        const snapshot = await channel.call('browser_snapshot', { depth: 8 });
        if (snapshot.isError) return fail('unknown_outcome');
        const text = snapshot.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') ?? '';
        const refs = [...new Set([...text.matchAll(/\[ref=([A-Za-z0-9]+)\]/g)].map(match => match[1]))];
        if (refs.length > 128) return fail('invalid_input');
        for (const ref of refs) {
          const locator = page.locator(`aria-ref=${ref}`);
          const data = await locator.evaluate(describeControl, undefined, { timeout: 500 });
          if (data) controls.push({ ref, ...data });
        }
      }
      const png = await page.screenshot({ type: 'png', animations: 'allow', caret: 'initial', timeout: 5000 });
      if (png.length > 1024 * 1024) return fail('invalid_input');
      const after = await this.#marker();
      if (url !== page.url() || marker.documentId !== after.documentId || marker.revision !== after.revision || marker.formSignature !== after.formSignature) return fail('stale_frame');
      const viewport = page.viewportSize();
      const frame = { id: randomUUID(), url, marker: after, expiresAt: Date.now() + this.#ttlMs, controls, width: viewport.width, height: viewport.height };
      for (const [id, previous] of this.#frames) if (previous.expiresAt <= Date.now()) this.#frames.delete(id);
      this.#frames.set(frame.id, frame);
      while (this.#frames.size > 8) this.#frames.delete(this.#frames.keys().next().value);
      return { frameId: frame.id, mimeType: 'image/png', data: png.toString('base64'), width: frame.width, height: frame.height, expiresAt: frame.expiresAt, manualInputAvailable, interaction: manualInputAvailable ? after.interaction : { pageId: after.documentId, inputTarget: null, fields: [] } };
    });
  }
  async input(frameId, input) {
    return this.#exclusive(async () => {
      const { page, channel } = this.#session;
      if (!this.manualInputAvailable()) return fail('page_not_allowed');
      const frame = this.#frames.get(frameId);
      if (!frame || frame.id !== frameId || frame.expiresAt <= Date.now() || frame.url !== page.url()) return fail('stale_frame');
      const marker = await this.#marker();
      if (marker.documentId !== frame.marker.documentId || marker.revision !== frame.marker.revision || marker.formSignature !== frame.marker.formSignature) return fail('stale_frame');
      if (!input || typeof input !== 'object' || Array.isArray(input)) return fail('invalid_input');
      let action, args, selected;
      const unchanged = async control => {
        const current = await page.locator(`aria-ref=${control.ref}`).evaluate(describeControl, undefined, { timeout: 500 });
        return current && current.signature === control.signature && current.editable === control.editable;
      };
      if (input.kind === 'click') {
        if (!Number.isSafeInteger(input.x) || !Number.isSafeInteger(input.y) || input.x < 0 || input.y < 0 || input.x >= frame.width || input.y >= frame.height) return fail('invalid_input');
        const candidates = frame.controls.filter(c => input.x >= c.x && input.x < c.x + c.width && input.y >= c.y && input.y < c.y + c.height).sort((a, b) => a.width * a.height - b.width * b.height);
        let target;
        for (const candidate of candidates) {
          const matches = await page.locator(`aria-ref=${candidate.ref}`).evaluate((node, point) => { const hit = document.elementFromPoint(point.x, point.y); return node === hit || node.contains(hit); }, { x: input.x, y: input.y }, { timeout: 500 });
          if (matches) { if (!await unchanged(candidate)) return fail('stale_frame'); selected = candidate; target = candidate.ref; break; }
        }
        if (!target) return fail('invalid_input');
        action = 'browser_click'; args = { target };
      } else if (input.kind === 'type' || input.kind === 'insert') {
        if (typeof input.text !== 'string' || input.text.length < 1 || input.text.length > 4096) return fail('invalid_input');
        const target = frame.controls.find(control => control.focused && control.editable);
        if (!target || !await page.locator(`aria-ref=${target.ref}`).evaluate(node => document.activeElement === node, undefined, { timeout: 500 })) return fail('invalid_input');
        if (!await unchanged(target)) return fail('stale_frame'); selected = target;
        if (input.kind === 'insert' && (typeof input.target !== 'string' || input.target !== marker.interaction.inputTarget)) return fail('stale_frame');
        if (input.kind === 'insert') {
          const field = await page.locator(`aria-ref=${target.ref}`).evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd }), undefined, { timeout: 500 });
          channel.protectValue(field.value);
          const start = field.start ?? field.value.length, end = field.end ?? field.value.length;
          if (field.value.length - (end - start) + input.text.length > 4096) return fail('invalid_input');
          channel.protectValue(field.value.slice(0, start) + input.text + field.value.slice(end));
        }
        action = 'browser_type'; args = { target: target.ref, text: input.text, submit: false, ...(input.kind === 'insert' ? { slowly: true } : {}) };
      } else if (input.kind === 'key') {
        if (!keys.has(input.key)) return fail('invalid_input');
        const focused = frame.controls.find(control => control.focused);
        if (!['Tab', 'Shift+Tab', 'Escape'].includes(input.key) && (!focused || !await page.locator(`aria-ref=${focused.ref}`).evaluate(node => document.activeElement === node, undefined, { timeout: 500 }))) return fail('invalid_input');
        if (focused && !await unchanged(focused)) return fail('stale_frame'); selected = focused;
        if (focused?.editable) {
          const field = await page.locator(`aria-ref=${focused.ref}`).evaluate(node => ({ value: node.value, start: node.selectionStart, end: node.selectionEnd }), undefined, { timeout: 500 });
          channel.protectValue(field.value);
          if (['Backspace', 'Delete'].includes(input.key)) {
            const boundaries = [0, ...[...new Intl.Segmenter('ru', { granularity: 'grapheme' }).segment(field.value)].map(s => s.index + s.segment.length)];
            if (Number.isInteger(field.start) && Number.isInteger(field.end)) {
              let start = field.start, end = field.end;
              if (start === end && input.key === 'Backspace') start = boundaries.filter(n => n < start).at(-1) ?? 0;
              if (start === end && input.key === 'Delete') end = boundaries.find(n => n > end) ?? field.value.length;
              channel.protectValue(field.value.slice(0, start) + field.value.slice(end));
            } else {
              if (boundaries.length > 128) return fail('invalid_input');
              for (let i = 1; i < boundaries.length; i++) channel.protectValue(field.value.slice(0, boundaries[i - 1]) + field.value.slice(boundaries[i]));
            }
          }
        }
        action = 'browser_press_key'; args = { key: input.key };
      } else return fail('invalid_input');
      const current = await this.#marker();
      if (frame.expiresAt <= Date.now() || frame.url !== page.url() || current.documentId !== marker.documentId || current.revision !== marker.revision || current.formSignature !== marker.formSignature) return fail('stale_frame');
      if (selected && !await unchanged(selected)) return fail('stale_frame');
      this.#frames.clear();
      const result = await channel.call(action, args);
      if (result.isError) return fail('unknown_outcome');
      return { state: 'pending', manualInputAvailable: this.manualInputAvailable() };
    });
  }
}

export async function createLoginController(session, { ttlMs = 10000, additionalPage } = {}) {
  if (!Number.isSafeInteger(ttlMs) || ttlMs < 100 || ttlMs > 10000) throw Error('Invalid frame lifetime');
  const key = '__shturmanGate_' + randomUUID().replaceAll('-', '');
  await session.context.addInitScript(installMarker, key);
  await session.page.evaluate(installMarker, key);
  return new LoginController(session, key, ttlMs, additionalPage);
}
