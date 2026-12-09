/* This is a standalone browser asset. No server tokens or automatic form listeners. */
(function (settings) {
  "use strict";
  const w = window, prefix = `shturman:v1:${settings.businessId}:${settings.testMode ? "test" : "live"}:`;
  const previous = w.shturmanLead;
  const installationConflict = Boolean(previous && (previous.protocolVersion !== 1 || previous.businessId !== settings.businessId));
  if (previous) {
    if (!installationConflict && previous.sourceId === settings.sourceId && previous.runtimeVersion === 2 && previous.testMode === settings.testMode && !previous.stopped) return;
    if (previous.protocolVersion === 1) previous.stop();
  }
  const retention = 7 * 86400000, uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  let stopped = false, running = null, wakeTimer = null, storageError = false, lastRequestAt = 0;
  const native = (/*__SHTURMAN_METRIKA__*/null)(w, settings, prefix, normalize);
  function normalize(input) {
    if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !["externalId", "occurredAt", "clientId", "yclid"].includes(key))) throw Error("invalid_receipt");
    if (typeof input.externalId !== "string" || !uuid.test(input.externalId) || typeof input.occurredAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(input.occurredAt)) throw Error("invalid_receipt");
    const time = new Date(input.occurredAt).getTime();
    if (!Number.isFinite(time) || new Date(time).toISOString() !== input.occurredAt) throw Error("invalid_receipt");
    const data = { externalId: input.externalId.toLowerCase(), occurredAt: input.occurredAt };
    for (const [key, limit] of [["clientId", 32], ["yclid", 64]]) {
      if (input[key] !== undefined) {
        if (typeof input[key] !== "string" || !new RegExp(`^\\d{1,${limit}}$`).test(input[key])) throw Error("invalid_receipt");
        data[key] = input[key];
      }
    }
    return data;
  }
  function keys() {
    const storage = w.localStorage;
    if (storage.length > 10000) throw Error("storage_unavailable");
    const result = [];
    for (let i = 0; i < storage.length; i++) { const key = storage.key(i); if (key && key.startsWith(prefix + "receipt:")) result.push(key); }
    return result.sort();
  }
  function state(id) {
    const raw = w.localStorage.getItem(prefix + "state:" + id);
    if (!raw) return { service: "pending", attempts: 0, nextAt: 0 };
    const value = JSON.parse(raw);
    if (!value || !["pending", "accepted", "paused"].includes(value.service) || !Number.isSafeInteger(value.attempts) || value.attempts < 0 || !Number.isFinite(value.nextAt) || value.nextAt < 0) throw Error("storage_corrupted");
    return value;
  }
  function read(key) {
    const data = normalize(JSON.parse(w.localStorage.getItem(key)));
    if (key !== prefix + "receipt:" + data.externalId) throw Error("storage_corrupted");
    return data;
  }
  function saveState(id, next) {
    if (state(id).service !== "accepted") w.localStorage.setItem(prefix + "state:" + id, JSON.stringify(next));
  }
  function schedule(delay = 1000) {
    if (stopped || wakeTimer !== null) return;
    wakeTimer = w.setTimeout(() => { wakeTimer = null; void flush(); }, Math.max(1000, Math.min(delay, 60000)));
  }
  function status() {
    try {
      storageError = false;
      return keys().map(key => {
        try {
          const data = read(key), current = state(data.externalId);
          return { externalId: data.externalId, service: current.service === "pending" && Date.now() - new Date(data.occurredAt).getTime() > retention ? "expired" : current.service, reason: current.reason, metrikaDelivery: native.status(data, current.service) };
        } catch { return { externalId: key.slice((prefix + "receipt:").length), service: "paused", reason: "storage_corrupted", metrikaDelivery: "unknown" }; }
      });
    } catch { storageError = true; return [{ externalId: null, service: "paused", reason: "storage_unavailable", metrikaDelivery: "unknown" }]; }
  }
  function accepted(input) {
    if (installationConflict) return { queued: false, reason: "installation_conflict" };
    if (stopped) return { queued: false, reason: "stopped" };
    if (w.location.origin !== settings.origin) return { queued: false, reason: "wrong_origin" };
    let data;
    try { data = normalize(input); } catch { return { queued: false, reason: "invalid_receipt" }; }
    const age = Date.now() - new Date(data.occurredAt).getTime();
    if (age < 0 || age > retention) return { queued: false, reason: "invalid_receipt" };
    try {
      const key = prefix + "receipt:" + data.externalId, body = JSON.stringify(data), old = w.localStorage.getItem(key);
      if (old !== null) {
        if (JSON.stringify(read(key)) !== body) return { queued: false, reason: "conflict" };
      } else {
        for (const candidate of keys()) {
          try {
            const receipt = read(candidate);
            if (state(receipt.externalId).service === "accepted" && Date.now() - new Date(receipt.occurredAt).getTime() > retention) {
              w.localStorage.removeItem(candidate); w.localStorage.removeItem(prefix + "state:" + receipt.externalId); native.remove(receipt.externalId);
            }
          } catch { /* Corrupted entries remain visible for diagnosis. */ }
        }
        if (keys().length >= 500) return { queued: false, reason: "queue_full" };
        w.localStorage.setItem(key, body);
        if (w.localStorage.getItem(key) !== body) return { queued: false, reason: "conflict" };
      }
      native.propose(data); storageError = false; schedule(); return { queued: true };
    } catch { storageError = true; return { queued: false, reason: "storage_unavailable" }; }
  }
  async function deliver(data, current) {
    const controller = new AbortController(), timer = w.setTimeout(() => controller.abort(), 8000);
    let reason = "network_error", delay = Math.min(60000, 1000 * 2 ** Math.min(current.attempts, 6));
    try {
      lastRequestAt = Date.now();
      const response = await w.fetch(settings.endpoint, { method: "POST", credentials: "omit", cache: "no-store", signal: controller.signal,
        headers: { "Content-Type": "application/json", "X-Shturman-Key": settings.publicKey }, body: JSON.stringify(data) });
      if (!response.ok) {
        reason = `http_${response.status}`;
        if (response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)) {
          saveState(data.externalId, { service: "paused", reason, attempts: current.attempts + 1, nextAt: 0 }); return;
        }
        const retry = response.headers.get("Retry-After");
        if (retry) { const milliseconds = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - Date.now(); if (Number.isFinite(milliseconds)) delay = Math.max(delay, Math.min(3600000, milliseconds)); }
      } else {
        const answer = await response.json();
        if (answer && Object.keys(answer).sort().join() === "accepted,externalId,provenance,testMode" && answer.accepted === true && answer.externalId === data.externalId && answer.testMode === settings.testMode && answer.provenance === "website_reported") {
          saveState(data.externalId, { service: "accepted", attempts: current.attempts + 1, nextAt: 0 });
          native.markAccepted(data, response.headers.get("X-Shturman-First-Receipt")); return;
        }
        reason = "invalid_acknowledgement";
      }
    } catch { /* Keep the same receipt for an uncertain response. */ }
    finally { w.clearTimeout(timer); }
    saveState(data.externalId, { service: "pending", reason, attempts: current.attempts + 1, nextAt: Date.now() + delay });
  }
  async function processQueue() {
    if (stopped || installationConflict || w.location.origin !== settings.origin) return;
    let pending = false, nativeCandidate = null;
    try {
      for (const key of keys()) {
        if (stopped) break;
        let data, current;
        try { data = read(key); current = state(data.externalId); } catch { continue; }
        if (current.service === "accepted" && native.needsWork(data) && !nativeCandidate) {
          try { nativeCandidate = normalize(await native.prepare(data)); } catch { continue; }
        }
        if (current.service !== "pending" || Date.now() - new Date(data.occurredAt).getTime() > retention) continue;
        pending = true;
        if (new Date(data.occurredAt).getTime() > Date.now() || current.nextAt > Date.now() || lastRequestAt > Date.now() - 1000) continue;
        // One request per pass prevents a retry burst against the business quota.
        let payload;
        try { payload = normalize(await native.prepare(data)); }
        catch { saveState(data.externalId, { ...current, service: "paused", reason: "storage_corrupted" }); continue; }
        if (stopped) break;
        await deliver(payload, current);
        if (state(data.externalId).service === "accepted" && native.needsWork(payload)) nativeCandidate = payload;
        break;
      }
      if (nativeCandidate && !stopped) { await native.flush(nativeCandidate); pending = native.needsWork(nativeCandidate) || pending; }
      storageError = false;
    } catch { storageError = true; }
    if (pending && !storageError) schedule();
  }
  function flush() {
    if (stopped) return Promise.resolve();
    if (running) return running;
    running = Promise.resolve().then(() => w.navigator.locks ? w.navigator.locks.request(prefix, { ifAvailable: true }, lock => lock ? processQueue() : schedule()) : processQueue()).catch(() => { storageError = true; }).finally(() => { running = null; });
    return running;
  }
  function retry(id) {
    if (stopped || installationConflict || w.location.origin !== settings.origin) return { queued: false, reason: "unavailable" };
    if (typeof id !== "string" || !uuid.test(id)) return { queued: false, reason: "invalid_receipt" };
    id = id.toLowerCase();
    try {
      const data = read(prefix + "receipt:" + id), current = state(id);
      if (current.service !== "paused" || Date.now() - new Date(data.occurredAt).getTime() > retention) return { queued: false, reason: "not_paused" };
      saveState(id, { ...current, service: "pending", nextAt: 0, reason: "manual_retry" }); schedule(); return { queued: true };
    } catch { return { queued: false, reason: "storage_unavailable" }; }
  }
  function wake(event) { if (!event || !event.key || event.key.startsWith(prefix)) schedule(); }
  function stop() {
    stopped = true; native.stop(); if (wakeTimer !== null) w.clearTimeout(wakeTimer); wakeTimer = null;
    w.removeEventListener("online", wake); w.removeEventListener("storage", wake);
  }
  w.shturmanLead = { protocolVersion: 1, runtimeVersion: 2, businessId: settings.businessId, sourceId: settings.sourceId, testMode: settings.testMode,
    get stopped() { return stopped; }, createReceipt: () => ({ externalId: w.crypto.randomUUID(), occurredAt: new Date().toISOString() }), accepted, flush, status, stop, retry };
  w.addEventListener("online", wake); w.addEventListener("storage", wake); schedule();
})(/*__SHTURMAN_SETTINGS__*/null);
