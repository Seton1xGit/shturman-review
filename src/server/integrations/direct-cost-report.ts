import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { DomainError } from "../errors";
import { todayInTimeZone } from "../campaigns/budget-plan";
import { DirectClient, DirectError, DIRECT_REPORT_TRANSPORT } from "./yandex-direct";

const requestSchema = z.object({
  campaignIds: z.array(z.number().int().min(1).max(Number.MAX_SAFE_INTEGER)).min(1).max(10000)
    .refine(ids => new Set(ids).size === ids.length),
  currency: z.literal("RUB"), startsOn: z.iso.date(), endsOn: z.iso.date(),
}).strict();
const maximum = 9223372036854775807n;
const invalidReport = () => new DirectError("Директ вернул неполный или повреждённый итог расходов.");

function integer(value: string): bigint {
  if (!/^(?:0|[1-9][0-9]{0,18})$/.test(value)) throw invalidReport();
  const result = BigInt(value);
  if (result > maximum) throw invalidReport();
  return result;
}

function aggregate(tsv: string) {
  // Limits parsing work. The shared transport has already read the response text.
  if (new TextEncoder().encode(tsv).byteLength > 4096) throw invalidReport();
  const lines = tsv.replace(/\r\n/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  if (lines.shift() !== "Impressions\tClicks\tCost" || lines.length > 1) throw invalidReport();
  const empty = lines.length === 0;
  const cells = empty ? ["0", "0", "0"] : lines[0]!.split("\t");
  if (cells.length !== 3) throw invalidReport();
  const impressions = integer(cells[0]!), clicks = integer(cells[1]!), cost = integer(cells[2]!);
  if (cost % 10000n !== 0n) throw invalidReport();
  return { empty, totals: { impressions: impressions.toString(), clicks: clicks.toString(), costMicros: cost.toString(), costKopecks: (cost / 10000n).toString() } };
}

type ReportInput = z.infer<typeof requestSchema>;

function reportParametersV1(request: ReportInput, cycleId: string | null) {
  const definition = {
    SelectionCriteria: { DateFrom: request.startsOn, DateTo: request.endsOn, Filter: [{ Field: "CampaignId", Operator: "IN", Values: request.campaignIds.map(String) }] },
    FieldNames: ["Impressions", "Clicks", "Cost"], ReportType: "CUSTOM_REPORT", DateRangeType: "CUSTOM_DATE",
    Format: "TSV", IncludeVAT: "YES", IncludeSubscriptionDiscount: "YES",
  };
  const identity = cycleId === null ? definition : { definition, cycleId };
  return { ...definition, ReportName: `shturman-cost-v1-${createHash("sha256").update(JSON.stringify(identity)).digest("hex").slice(0, 32)}` };
}

export type SavedDirectCostReportRequest = {
  version: 1; cycleId: string | null; request: ReportInput;
  params: ReturnType<typeof reportParametersV1>; transport: typeof DIRECT_REPORT_TRANSPORT;
};

function assertReportPeriod(request: ReportInput, now: Date) {
  const today = todayInTimeZone("Europe/Moscow", now);
  const days = (Date.parse(request.endsOn) - Date.parse(request.startsOn)) / 86400000 + 1;
  const [year, month] = today.split("-").map(Number);
  const earliest = new Date(Date.UTC(year! - 3, month! - 1, 1)).toISOString().slice(0, 10);
  if (days < 1 || days > 90 || request.endsOn > today || request.startsOn < earliest) throw new DomainError("Выберите доступный прошедший или текущий период не длиннее 90 дней.");
}

export function prepareDirectCostReportRequest(input: unknown, cycleId?: unknown, now = new Date()): SavedDirectCostReportRequest {
  const cycle = z.uuid().optional().safeParse(cycleId);
  if (!cycle.success) throw new DomainError("Нужен сохранённый номер обновления отчёта.");
  const parsed = requestSchema.safeParse(input);
  if (!parsed.success) throw new DomainError("Нужны проверенные кампании, рублёвый кабинет и календарные даты отчёта.");
  const request = { ...parsed.data, campaignIds: [...parsed.data.campaignIds].sort((a, b) => a - b) };
  assertReportPeriod(request, now);
  const id = cycle.data?.toLowerCase() ?? null;
  return { version: 1, cycleId: id, request, params: reportParametersV1(request, id), transport: structuredClone(DIRECT_REPORT_TRANSPORT) };
}

const savedRequestSchema = z.object({
  version: z.literal(1), cycleId: z.uuid().nullable(), request: requestSchema, params: z.unknown(), transport: z.unknown(),
}).strict();

export function validateDirectCostReportRequest(input: unknown): SavedDirectCostReportRequest {
  const parsed = savedRequestSchema.safeParse(input);
  const invalid = () => new DomainError("Сохранённый запрос отчёта повреждён или имеет неподдерживаемую версию.");
  if (!parsed.success) throw invalid();
  const request = { ...parsed.data.request, campaignIds: [...parsed.data.request.campaignIds].sort((a, b) => a - b) };
  const cycleId = parsed.data.cycleId?.toLowerCase() ?? null;
  const days = (Date.parse(request.endsOn) - Date.parse(request.startsOn)) / 86400000 + 1;
  const params = reportParametersV1(request, cycleId);
  if (days < 1 || days > 90 || !isDeepStrictEqual(parsed.data.params, params) || !isDeepStrictEqual(parsed.data.transport, DIRECT_REPORT_TRANSPORT)) throw invalid();
  return { version: 1, cycleId, request, params, transport: structuredClone(DIRECT_REPORT_TRANSPORT) };
}

/** Reads an aggregate for campaign IDs already checked against the owner's journal. */
export class DirectCostReport {
  constructor(private readonly client: DirectClient, private readonly now: () => Date = () => new Date()) {}

  async read(input: unknown, cycleId?: unknown) {
    return this.readSaved(prepareDirectCostReportRequest(input, cycleId, this.now()));
  }

  async readSaved(input: unknown) {
    const saved = validateDirectCostReportRequest(input);
    assertReportPeriod(saved.request, this.now());
    const { request, params } = saved;
    const reportName = params.ReportName;
    const result = await this.client.report(params);
    if (result.status === "pending") return { ...result, reportName, request };
    return {
      status: "ready" as const, reportName, request, currency: "RUB" as const, timeZone: "Europe/Moscow" as const,
      fetchedAt: this.now().toISOString(), includesVAT: true as const, includesSubscriptionDiscount: true as const,
      preliminary: true as const, canReleaseBudget: false as const, ...aggregate(result.tsv),
    };
  }
}
