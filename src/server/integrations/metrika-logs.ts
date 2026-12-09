import { createHash } from "node:crypto";
import { z } from "zod";
import { DomainError } from "../errors";
import { MetrikaError, validateMetrikaToken } from "./metrika";
import { UnknownMetrikaMutationError } from "./metrika-management";
import { metrikaTransferJson, metrikaTransferText, type MetrikaTransferFetch } from "./metrika-transfer-http";

const counter = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const requestId = z.string().regex(/^[1-9][0-9]{0,19}$/).refine(value => BigInt(value) <= 18446744073709551615n);
const providerId = z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String), requestId]).pipe(requestId);
const planInput = z.object({ day: z.string().regex(/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/), timeZone: z.string().min(1).max(100), source: z.enum(["hits", "visits"]) }).strict();
const identityInput = planInput.extend({ counterId: counter, requestId }).strict();
const hitFields = ["ym:pv:counterID", "ym:pv:watchID", "ym:pv:visitID", "ym:pv:clientID", "ym:pv:dateTime", "ym:pv:offlineUploadingID", "ym:pv:goalsID"];
const visitFields = ["ym:s:counterID", "ym:s:visitID", "ym:s:clientID", "ym:s:dateTime", "ym:s:automaticDirectClickOrder", "ym:s:automaticDirectBannerGroup", "ym:s:automaticDirectClickBanner", "ym:s:goalsID"];
const part = z.object({ part_number: z.number().int().min(0).max(9999), size: z.number().int().min(0).max(8388608) });
const responseRecord = z.object({ request_id: providerId, counter_id: counter, source: z.enum(["hits", "visits"]), date1: z.string(), date2: z.string(), fields: z.array(z.string()).max(32),
  attribution: z.literal("AUTOMATIC"), status: z.enum(["created", "canceled", "processed", "cleaned_by_user", "cleaned_automatically_as_too_old", "processing_failed", "awaiting_retry"]),
  size: z.number().int().min(0).max(16777216), parts: z.array(part).max(100).optional(),
}).refine(value => new Set((value.parts ?? []).map(item => item.part_number)).size === (value.parts ?? []).length)
  .refine(value => value.status !== "processed" || (value.parts !== undefined && value.parts.reduce((sum, item) => sum + item.size, 0) <= 16777216 && (value.size === 0 || value.parts.reduce((sum, item) => sum + item.size, 0) === value.size)));
type Identity = z.infer<typeof identityInput>;

/** Counter-local calendar date: no implicit machine time zone or dateTimeUTC assumption. */
export function metrikaLogPlan(input: unknown, now: Date) {
  const parsed = planInput.parse(input);
  try {
    if (!Number.isFinite(now.getTime()) || new Date(parsed.day + "T00:00:00Z").toISOString().slice(0, 10) !== parsed.day) throw Error();
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: parsed.timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(now);
    const value = (type: string) => parts.find(item => item.type === type)?.value;
    const today = `${value("year")}-${value("month")}-${value("day")}`;
    if (parsed.day >= today) throw Error();
  } catch { throw new DomainError("Выгрузка доступна только за прошедший день в часовом поясе счётчика."); }
  return { ...parsed, fields: [...(parsed.source === "hits" ? hitFields : visitFields)] };
}

export class MetrikaLogs {
  constructor(private token: string, private fetcher: MetrikaTransferFetch = fetch, private now: () => Date = () => new Date()) { validateMetrikaToken(token); }
  private query(input: unknown) {
    const plan = metrikaLogPlan(input, this.now());
    return { plan, query: { date1: plan.day, date2: plan.day, source: plan.source, fields: plan.fields.join(",") } };
  }
  private known(input: unknown) {
    const known = identityInput.parse(input);
    return { known, ...this.query({ day: known.day, timeZone: known.timeZone, source: known.source }) };
  }
  private parse(body: unknown, known: Omit<Identity, "requestId"> & { requestId?: string }, mutation = false) {
    try {
      const result = z.object({ log_request: responseRecord }).parse(body).log_request;
      const expected = this.query({ day: known.day, timeZone: known.timeZone, source: known.source }).plan;
      if (result.counter_id !== known.counterId || (known.requestId && result.request_id !== known.requestId) || result.source !== known.source || result.date1 !== known.day || result.date2 !== known.day ||
        result.fields.length !== expected.fields.length || new Set(result.fields).size !== result.fields.length || !expected.fields.every(field => result.fields.includes(field))) throw Error();
      const total = (result.parts ?? []).reduce((sum, item) => sum + item.size, 0);
      // Some processed exports report a zero total while their parts have nonzero sizes.
      const zeroTotal = result.status === "processed" && result.size === 0 && total > 0;
      return { ...known, requestId: result.request_id, status: result.status, size: zeroTotal ? total : result.size, ...(zeroTotal ? { reportedSize: 0 as const } : {}), parts: (result.parts ?? []).map(item => ({ partNumber: item.part_number, bytes: item.size })) };
    } catch { throw mutation ? new UnknownMetrikaMutationError() : new MetrikaError("invalid_response"); }
  }
  async evaluate(counterId: number, input: unknown) {
    counter.parse(counterId); const { query } = this.query(input);
    const body = await metrikaTransferJson(this.token, "GET", `/management/v1/counter/${counterId}/logrequests/evaluate`, query, undefined, this.fetcher);
    try { return z.object({ log_request_evaluation: z.object({ possible: z.boolean(), max_possible_day_quantity: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER) }) }).parse(body).log_request_evaluation; }
    catch { throw new MetrikaError("invalid_response"); }
  }
  async create(counterId: number, input: unknown) {
    counter.parse(counterId); const { plan, query } = this.query(input);
    const evaluation = await this.evaluate(counterId, input);
    if (!evaluation.possible) throw new DomainError("Метрика пока не может подготовить выгрузку. Повторите позже.");
    const body = await metrikaTransferJson(this.token, "POST", `/management/v1/counter/${counterId}/logrequests`, { ...query, attribution: "AUTOMATIC" }, undefined, this.fetcher);
    return this.parse(body, { counterId, day: plan.day, timeZone: plan.timeZone, source: plan.source }, true);
  }
  async get(input: unknown) {
    const { known } = this.known(input);
    const body = await metrikaTransferJson(this.token, "GET", `/management/v1/counter/${known.counterId}/logrequest/${known.requestId}`, {}, undefined, this.fetcher);
    return this.parse(body, known);
  }
  async download(input: unknown, partNumber: number) {
    z.number().int().min(0).max(9999).parse(partNumber);
    const current = await this.get(input), expected = current.parts.find(item => item.partNumber === partNumber);
    if (current.status !== "processed" || !expected) throw new MetrikaError("invalid_response");
    const text = await metrikaTransferText(this.token, "GET", `/management/v1/counter/${current.counterId}/logrequest/${current.requestId}/part/${partNumber}/download`, {}, undefined, this.fetcher, 8388608);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes !== expected.bytes) {
      const end = text.indexOf("\n"), header = end >= 0 ? text.slice(0, end).replace(/\r$/, "").split("\t") : [];
      const fields = this.query({ day: current.day, timeZone: current.timeZone, source: current.source }).plan.fields;
      if (header.length !== fields.length || new Set(header).size !== header.length || !fields.every(field => header.includes(field)) || Buffer.byteLength(text.slice(end + 1), "utf8") !== expected.bytes) throw new MetrikaError("invalid_response");
    }
    return { partNumber, bytes, providerBytes: expected.bytes, sha256: createHash("sha256").update(text, "utf8").digest("hex"), text };
  }
  /** Caller must supply identity from its persisted request and receipts from committed storage. */
  async clean(input: unknown, storedParts: unknown) {
    const current = await this.get(input);
    const receipts = z.array(z.object({ partNumber: z.number().int().min(0).max(9999), bytes: z.number().int().min(0).max(8388608), providerBytes: z.number().int().min(0).max(8388608).optional(), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict()).max(100).parse(storedParts);
    if (current.status !== "processed" || receipts.length !== current.parts.length || new Set(receipts.map(item => item.partNumber)).size !== receipts.length ||
      !current.parts.every(part => receipts.some(item => item.partNumber === part.partNumber && (item.providerBytes ?? item.bytes) === part.bytes && item.bytes >= part.bytes))) throw new MetrikaError("invalid_response");
    const body = await metrikaTransferJson(this.token, "POST", `/management/v1/counter/${current.counterId}/logrequest/${current.requestId}/clean`, {}, undefined, this.fetcher);
    const { counterId, requestId, day, timeZone, source } = current;
    const result = this.parse(body, { counterId, requestId, day, timeZone, source }, true);
    if (result.status !== "cleaned_by_user") throw new UnknownMetrikaMutationError();
    return result;
  }
}
