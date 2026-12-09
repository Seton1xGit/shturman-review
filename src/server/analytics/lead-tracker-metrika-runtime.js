/* Embedded browser module. The official Metrika counter must already be installed. */
export default function createMetrikaDelivery(w, settings, prefix, normalize) {
  "use strict";
  const documentId = w.crypto.randomUUID(), captures = new Map(), errors = new Map(), freshFor = 5 * 60000;
  let stopped = false;
  const key = (kind, id) => prefix + kind + ":" + id;
  const read = name => { const raw = w.localStorage.getItem(name); return raw === null ? null : JSON.parse(raw); };
  const write = (name, value) => w.localStorage.setItem(name, JSON.stringify(value));
  function bounded(invoke, milliseconds) {
    return new Promise(resolve => {
      let done = false;
      const timer = w.setTimeout(() => finish(null), milliseconds);
      function finish(value) { if (done) return; done = true; w.clearTimeout(timer); resolve(value); }
      try { invoke(finish); } catch { finish(null); }
    });
  }
  function clientId() {
    if (stopped || typeof w.ym !== "function") return Promise.resolve(null);
    return bounded(done => w.ym(Number(settings.counterId), "getClientID", value => done(typeof value === "string" && /^\d{1,32}$/.test(value) ? value : null)), 1000);
  }
  function propose(data) {
    if (stopped || captures.has(data.externalId)) return;
    const existing = read(key("metrika", data.externalId));
    if (existing && existing.state !== "eligible") return;
    let yclid = null;
    try { const value = new URL(w.location.href).searchParams.get("yclid"); if (value && /^\d{1,64}$/.test(value)) yclid = value; } catch { /* No invented identifier. */ }
    const proposal = { documentId, sourceId: settings.sourceId, at: Date.now(), deadline: Date.now() + 1000, yclid };
    write(key("proposal", data.externalId + ":" + documentId), proposal);
    const capture = clientId().then(id => {
      write(key("capture", data.externalId + ":" + documentId), { clientId: stopped ? null : id });
    }).catch(() => { /* An absent identifier does not block the site's receipt. */ });
    captures.set(data.externalId, capture);
  }
  function proposal(id) {
    const candidates = [];
    for (let i = 0; i < w.localStorage.length; i++) {
      const name = w.localStorage.key(i);
      if (!name || !name.startsWith(key("proposal", id) + ":")) continue;
      const value = read(name);
      if (value && typeof value.documentId === "string" && typeof value.sourceId === "string" && Number.isFinite(value.at) && Number.isFinite(value.deadline)) candidates.push(value);
      if (candidates.length > 20) return null;
    }
    return candidates.sort((a, b) => a.at - b.at || a.documentId.localeCompare(b.documentId))[0] ?? null;
  }
  function sealed(data) {
    const saved = read(key("sealed", data.externalId));
    if (!saved) return null;
    const payload = normalize(saved.data);
    if (Object.keys(data).some(field => payload[field] !== data[field])) throw Error("storage_corrupted");
    return { ...saved, data: payload };
  }
  async function prepare(data) {
    const saved = sealed(data); if (saved) return saved.data;
    let original = proposal(data.externalId);
    if (original?.documentId === documentId && captures.has(data.externalId)) await captures.get(data.externalId);
    else if (original && original.deadline > Date.now() && !read(key("capture", data.externalId + ":" + original.documentId))) {
      await new Promise(resolve => w.setTimeout(resolve, Math.min(1000, original.deadline - Date.now())));
    }
    original = proposal(data.externalId);
    const captured = original ? read(key("capture", data.externalId + ":" + original.documentId)) : null;
    const payload = { ...data };
    if (payload.clientId === undefined && captured && /^\d{1,32}$/.test(captured.clientId)) payload.clientId = captured.clientId;
    if (payload.yclid === undefined && original?.yclid && /^\d{1,64}$/.test(original.yclid)) payload.yclid = original.yclid;
    write(key("sealed", data.externalId), { data: payload, origin: original });
    return payload;
  }
  function markAccepted(data, firstReceipt) {
    const name = key("metrika", data.externalId), old = read(name); if (old) return;
    const original = read(key("sealed", data.externalId))?.origin ?? null;
    const state = settings.testMode ? "test_disabled" : firstReceipt !== "1" ? "unknown" : !w.navigator.locks ? "unsupported" : !original ? "unknown" : "eligible";
    write(name, { state, origin: original, sourceId: settings.sourceId, occurredAt: data.occurredAt });
  }
  function status(data, service) {
    sealed(data);
    const id = data.externalId;
    if (errors.has(id)) return errors.get(id);
    if (settings.testMode) return "test_disabled";
    const current = read(key("metrika", id));
    if (!current) return service === "accepted" ? "unknown" : "pending_service";
    if (current.state === "attempted") return "unknown";
    if (current.state === "eligible") {
      if (Date.now() - new Date(current.occurredAt).getTime() > freshFor) return "expired";
      return current.origin?.documentId === documentId && current.origin?.sourceId === settings.sourceId ? "pending_counter" : "waiting_original_page";
    }
    return ["sent_from_browser", "unknown", "expired", "test_disabled", "unsupported"].includes(current.state) ? current.state : "unknown";
  }
  function needsWork(data) {
    if (stopped || settings.testMode) return false;
    const current = read(key("metrika", data.externalId));
    return current?.state === "eligible" && (Date.now() - new Date(data.occurredAt).getTime() > freshFor ||
      (current.origin?.documentId === documentId && current.origin?.sourceId === settings.sourceId && current.sourceId === settings.sourceId));
  }
  async function flush(data) {
    if (!needsWork(data)) return;
    const name = key("metrika", data.externalId), current = read(name);
    if (Date.now() - new Date(data.occurredAt).getTime() > freshFor) { write(name, { ...current, state: "expired" }); return; }
    if (!w.navigator.locks) { write(name, { ...current, state: "unsupported" }); return; }
    const id = await clientId();
    if (stopped || !id) return;
    const captured = read(key("capture", data.externalId + ":" + documentId));
    const expected = data.clientId ?? captured?.clientId;
    if (expected && expected !== id) { write(name, { ...current, state: "unknown", reason: "visitor_changed" }); return; }
    if (Date.now() - new Date(data.occurredAt).getTime() > freshFor) { write(name, { ...current, state: "expired" }); return; }
    if (read(name)?.state !== "eligible") return;
    try { write(name, { ...current, state: "attempted" }); errors.delete(data.externalId); }
    catch { errors.set(data.externalId, "storage_unavailable"); return; }
    const sent = await bounded(done => w.ym(Number(settings.counterId), "reachGoal", settings.eventName, { shturman_lead_uuid: data.externalId }, () => done(true)), 2000);
    // This write happens while the caller still owns the common browser lock.
    write(name, { ...current, state: sent ? "sent_from_browser" : "unknown" });
  }
  function remove(id) {
    captures.delete(id); errors.delete(id);
    const names = [];
    for (let i = 0; i < w.localStorage.length; i++) {
      const name = w.localStorage.key(i);
      if (name && (name === key("sealed", id) || name === key("metrika", id) || name.startsWith(key("proposal", id) + ":") || name.startsWith(key("capture", id) + ":"))) names.push(name);
    }
    for (const name of names) w.localStorage.removeItem(name);
  }
  return { propose, prepare, markAccepted, status, needsWork, flush, remove, stop: () => { stopped = true; } };
}
