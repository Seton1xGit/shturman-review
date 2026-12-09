import { parseDirectJson } from "./direct-identifiers";
import { MetrikaError, validateMetrikaToken } from "./metrika";
import { MetrikaMutationRejected, UnknownMetrikaMutationError } from "./metrika-management";

export type MetrikaTransferFetch = (url: URL, init: RequestInit) => Promise<Response>;

export async function metrikaTransferJson(token: string, method: "GET" | "POST", path: string, query: Record<string, string>, body: FormData | undefined, fetcher: MetrikaTransferFetch): Promise<unknown> {
  const text = await metrikaTransferText(token, method, path, query, body, fetcher);
  try { return parseDirectJson(text); }
  catch { throw method === "POST" ? new UnknownMetrikaMutationError() : new MetrikaError("invalid_response"); }
}

/** Fixed provider host; one request, including bounded response reading. Never retries. */
export async function metrikaTransferText(token: string, method: "GET" | "POST", path: string, query: Record<string, string>, body: FormData | undefined, fetcher: MetrikaTransferFetch, maxBytes = 1048576): Promise<string> {
  validateMetrikaToken(token);
  const offline = /^\/management\/v1\/counter\/[1-9][0-9]*\/offline_conversions\/(?:upload|uploadings|uploading\/[1-9][0-9]*)$/.test(path);
  const logs = method === "GET"
    ? /^\/management\/v1\/counter\/[1-9][0-9]*\/(?:logrequests\/evaluate|logrequest\/[1-9][0-9]*(?:\/part\/(?:0|[1-9][0-9]*)\/download)?)$/.test(path)
    : /^\/management\/v1\/counter\/[1-9][0-9]*\/(?:logrequests|logrequest\/[1-9][0-9]*\/clean)$/.test(path);
  if ((!offline && !logs) || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 8388608) throw new MetrikaError("invalid_response");
  const url = new URL(path, "https://api-metrika.yandex.net"); url.search = new URLSearchParams(query).toString();
  const controller = new AbortController(); let reader: ReadableStreamDefaultReader<Uint8Array> | undefined, timer: ReturnType<typeof setTimeout> | undefined;
  const failure = (unavailable = false) => method === "POST" ? new UnknownMetrikaMutationError() : new MetrikaError(unavailable ? "unavailable" : "invalid_response");
  const operation = async () => {
    let response: Response;
    try { response = await fetcher(url, { method, headers: { Authorization: `OAuth ${token}`, Accept: path.endsWith("/download") ? "*/*" : "application/json" }, body, redirect: "error", cache: "no-store", signal: controller.signal }); }
    catch { throw failure(true); }
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => undefined);
      const delay = Number(response.headers.get("Retry-After")), retry = Number.isSafeInteger(delay) && delay > 0 ? Math.min(delay, 3600) : 60;
      if (method === "POST") {
        const codes = new Map<number, ConstructorParameters<typeof MetrikaMutationRejected>[0]>([[400, "invalid_request"], [401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [429, "quota"]]);
        const code = codes.get(response.status);
        if (code) throw new MetrikaMutationRejected(code, code === "quota" ? retry : undefined);
      } else {
        if (response.status === 401) throw new MetrikaError("unauthorized");
        if (response.status === 403) throw new MetrikaError("forbidden");
        if (response.status === 429) throw new MetrikaError("quota", retry);
      }
      throw failure(true);
    }
    try {
      const length = response.headers.get("Content-Length");
      if (length !== null && (!/^[0-9]+$/.test(length) || Number(length) > maxBytes)) throw failure();
      reader = response.body?.getReader(); if (!reader) throw failure();
      const parts: Uint8Array[] = []; let size = 0;
      while (true) {
        const chunk = await reader.read(); if (chunk.done) break;
        size += chunk.value.byteLength; if (size > maxBytes) throw failure(); parts.push(chunk.value);
      }
      return new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(parts));
    } catch { throw failure(); }
  };
  try {
    return await Promise.race([operation(), new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { reject(failure(true)); controller.abort(); void reader?.cancel().catch(() => undefined); }, 15000);
    })]);
  } finally {
    if (timer) clearTimeout(timer); controller.abort();
    void reader?.cancel().catch(() => undefined);
  }
}
