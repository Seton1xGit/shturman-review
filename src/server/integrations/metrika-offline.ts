import { z } from "zod";
import { DomainError } from "../errors";
import { MetrikaError, validateMetrikaToken } from "./metrika";
import { UnknownMetrikaMutationError } from "./metrika-management";
import { metrikaTransferJson, type MetrikaTransferFetch } from "./metrika-transfer-http";

const counter = z.number().int().positive().max(4294967295);
const longId = z.string().regex(/^[1-9][0-9]{0,18}$/).refine(value => BigInt(value) <= 9223372036854775807n);
const providerId = z.union([z.number().int().positive().max(Number.MAX_SAFE_INTEGER).transform(String), longId]).pipe(longId);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const uploading = z.object({ id: providerId, create_time: z.iso.datetime({ offset: true }), source_quantity: count, line_quantity: count,
  comment: z.string().max(255), type: z.literal("BASIC"), client_id_type: z.enum(["USER_ID", "CLIENT_ID", "YCLID"]),
  status: z.enum(["PREPARED", "UPLOADED", "EXPORTED", "MATCHED", "PROCESSED", "LINKAGE_FAILURE"]),
}).refine(value => value.line_quantity <= value.source_quantity);
const csvInput = z.object({
  target: z.string().regex(/^shturman_first_paid_[a-f0-9]{32}$/), occurredAt: z.iso.datetime({ precision: 3, offset: true }),
  identifier: z.object({ type: z.enum(["ClientId", "Yclid"]), value: z.string().regex(/^[0-9]{1,32}$/).refine(value => BigInt(value) > 0n) }).strict(),
}).strict();
export function offlinePaymentCsv(input: unknown, now: Date) {
  const data = csvInput.parse(input), time = Date.parse(data.occurredAt), current = now.getTime();
  if (!Number.isFinite(current) || time <= 0 || time > current) throw new DomainError("Укажите прошедшее время подтверждённой оплаты.");
  const unixSeconds = String(Math.floor(time / 1000));
  return { csv: `${data.identifier.type},Target,DateTime\r\n${data.identifier.value},${data.target},${unixSeconds}\r\n`,
    occurredAt: new Date(time).toISOString(), unixSeconds, clientIdType: data.identifier.type === "ClientId" ? "CLIENT_ID" : "YCLID" };
}
export class MetrikaOffline {
  constructor(private token: string, private fetcher: MetrikaTransferFetch = fetch, private now: () => Date = () => new Date()) { validateMetrikaToken(token); }
  async upload(counterId: number, comment: string, input: unknown) {
    counter.parse(counterId); z.string().regex(/^[A-Za-z0-9]{1,128}$/).parse(comment);
    const data = offlinePaymentCsv(input, this.now()), form = new FormData();
    form.set("file", new Blob([data.csv], { type: "text/csv;charset=utf-8" }), "payment.csv");
    const body = await metrikaTransferJson(this.token, "POST", `/management/v1/counter/${counterId}/offline_conversions/upload`, { type: "BASIC", comment }, form, this.fetcher);
    try {
      const result = z.object({ uploading }).parse(body).uploading;
      if (result.comment !== comment || result.client_id_type !== data.clientIdType || result.source_quantity > 1) throw Error();
      return result;
    } catch { throw new UnknownMetrikaMutationError(); }
  }
  async get(counterId: number, uploadId: string) {
    counter.parse(counterId); longId.parse(uploadId);
    const body = await metrikaTransferJson(this.token, "GET", `/management/v1/counter/${counterId}/offline_conversions/uploading/${uploadId}`, {}, undefined, this.fetcher);
    try {
      const result = z.object({ uploading }).parse(body).uploading;
      if (result.id !== uploadId) throw Error(); return result;
    } catch { throw new MetrikaError("invalid_response"); }
  }
  async page(counterId: number, input: unknown) {
    counter.parse(counterId);
    const { offset, limit } = z.object({ offset: z.number().int().min(0).max(10000), limit: z.number().int().min(1).max(100) }).strict().parse(input);
    const body = await metrikaTransferJson(this.token, "GET", `/management/v1/counter/${counterId}/offline_conversions/uploadings`, { type: "BASIC", offset: String(offset), limit: String(limit) }, undefined, this.fetcher);
    try {
      const rows = z.object({ uploadings: z.array(uploading).max(limit) }).parse(body).uploadings;
      if (new Set(rows.map(row => row.id)).size !== rows.length) throw Error();
      return { uploadings: rows, offset, limit, nextOffset: rows.length === limit ? offset + limit : null };
    } catch { throw new MetrikaError("invalid_response"); }
  }
}
