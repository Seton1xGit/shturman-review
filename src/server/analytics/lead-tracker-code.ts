import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const webAddress = z.url().refine(value => {
  const url = new URL(value);
  return !url.username && !url.password && (url.protocol === "https:" || (url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)));
});
const configuration = z.object({
  businessId: z.uuid(), sourceId: z.uuid(), origin: webAddress, endpoint: webAddress,
  publicKey: z.string().regex(/^[A-Za-z0-9_-]{43}$/), testMode: z.boolean(),
  counterId: z.string().regex(/^[1-9]\d{0,15}$/).refine(value => Number.isSafeInteger(Number(value))),
  eventName: z.string(),
}).strict().refine(value => {
  const endpoint = new URL(value.endpoint), origin = new URL(value.origin);
  return origin.origin === value.origin && endpoint.pathname === "/api/collect/leads" && !endpoint.hash &&
    [...endpoint.searchParams.keys()].join() === "source" && endpoint.searchParams.get("source") === value.sourceId &&
    value.eventName === `shturman_lead_${value.businessId.replaceAll("-", "")}`;
});

/** Returns inert text for the installation panel, never HTML to render in the dashboard. */
export function leadTrackerCode(input: unknown): string {
  const settings = configuration.parse(input);
  const runtime = readFileSync(join(process.cwd(), "src/server/analytics/lead-tracker-runtime.js"), "utf8");
  const nativeModule = readFileSync(join(process.cwd(), "src/server/analytics/lead-tracker-metrika-runtime.js"), "utf8");
  const nativeMarker = "/*__SHTURMAN_METRIKA__*/null";
  if (nativeModule.split("export default function").length !== 2 || /<\/script/i.test(nativeModule) || runtime.split(nativeMarker).length !== 2) throw Error("Invalid Metrika tracker asset");
  const factory = nativeModule.replace("export default function", "function");
  const marker = "/*__SHTURMAN_SETTINGS__*/null";
  if (runtime.split(marker).length !== 2 || /<\/script/i.test(runtime)) throw Error("Invalid lead tracker asset");
  const json = JSON.stringify(settings).replaceAll("<", "\\u003c").replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
  return `<script>${runtime.replace(nativeMarker, () => factory).replace(marker, () => json)}</script>`;
}
