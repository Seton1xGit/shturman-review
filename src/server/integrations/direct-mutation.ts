import { z } from "zod";
import { adIdSchema, type AdId } from "./direct-identifiers";
import { DirectClient, UnknownMutationError } from "./yandex-direct";

const notifications = z.array(z.object({ Code: z.number().int(), Message: z.string().max(2000).optional() }));
const entrySchema = z.object({ Id: z.number().int().positive().safe().optional(), Errors: notifications.optional(), Warnings: notifications.optional() });
const entityNames = { campaigns: "Campaigns", adgroups: "AdGroups", ads: "Ads", keywords: "Keywords" } as const;
type Method = "add" | "update" | "suspend" | "resume" | "moderate";
type Notice = { code: number; message: string };
export type MutationResult = { index: number; status: "applied"; id: AdId; warnings: Notice[] } | { index: number; status: "rejected"; errors: Notice[]; warnings: Notice[] } | { index: number; status: "unknown" };
const notice = (item: { Code: number; Message?: string }): Notice => ({ code: item.Code, message: item.Message ?? `Сообщение площадки: ${item.Code}` });

/** Object-level failures never become success just because HTTP status was 200. No retries here. */
export async function mutateDirect(client: DirectClient, service: keyof typeof entityNames, method: Method, params: unknown, expectedCount: number): Promise<MutationResult[]> {
  if (!Object.hasOwn(entityNames, service) || !["add", "update", "suspend", "resume", "moderate"].includes(method) || !Number.isSafeInteger(expectedCount) || expectedCount < 1 || expectedCount > 1000) throw new Error("Некорректные параметры операции Директа");
  if (!params || typeof params !== "object") throw new Error("Не переданы объекты операции Директа");
  const input = params as Record<string, unknown>;
  let count: number;
  if (["add", "update"].includes(method)) {
    const items = input[entityNames[service]];
    count = Array.isArray(items) ? items.length : -1;
  } else {
    const selected = z.object({ Ids: z.array((service === "ads" || (service === "campaigns" && method === "suspend")) ? adIdSchema : z.number().int().positive().safe()) }).safeParse(input.SelectionCriteria);
    count = selected.success ? selected.data.Ids.length : -1;
  }
  if (count !== expectedCount || (service === "campaigns" && method === "add" && count > 10)) throw new Error("Количество объектов не соответствует ожидаемым результатам");
  const result = await client.call(service, method, params);
  const key = `${method[0]?.toUpperCase()}${method.slice(1)}Results`;
  const rows = result[key];
  if (!Array.isArray(rows) || rows.length !== expectedCount) throw new UnknownMutationError();
  return rows.map((row: unknown, index: number): MutationResult => {
    const parsed = ((service === "ads" || (service === "campaigns" && method === "suspend")) ? entrySchema.extend({ Id: adIdSchema.optional() }) : entrySchema).safeParse(row);
    if (!parsed.success) return { index, status: "unknown" };
    const item = parsed.data;
    const warnings = (item.Warnings ?? []).map(notice);
    if (item.Id !== undefined && !item.Errors?.length) return { index, status: "applied", id: item.Id, warnings };
    if (item.Id === undefined && item.Errors?.length) return { index, status: "rejected", errors: item.Errors.map(notice), warnings };
    return { index, status: "unknown" };
  });
}
