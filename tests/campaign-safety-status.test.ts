import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CampaignSafetyStatus } from "../src/components/campaign-safety-status";
import type { SafetyStatus } from "../src/server/campaigns/safety-stops";

const row: SafetyStatus = { id: "safety-fixture", campaign_id: "101", channel: "search", reason: "analytics_unavailable", created_at: new Date("2026-12-06T08:00:00Z"),
  state: null, confirmed_at: null, access_available: true, job_state: "pending", resumed_at: null };
const render = (value: Partial<SafetyStatus> = {}) => renderToStaticMarkup(createElement(CampaignSafetyStatus, { rows: [{ ...row, ...value }] }));
it("does not announce success while the stop is still pending", () => {
  const html = render(); expect(html).toContain("Остановка пока не подтверждена"); expect(html).not.toContain("подтвердила отсутствие показов");
});
it("explains loss of Direct access and links to the existing account connection", () => {
  const html = render({ access_available: false }); expect(html).toContain("Подключите Директ заново"); expect(html).toContain('href="/dashboard/connections"');
});
it("dates the actual provider confirmation and never claims money was released", () => {
  const html = render({ state: "SUSPENDED", confirmed_at: new Date("2026-12-06T08:01:00Z"), job_state: "succeeded" });
  expect(html).toContain("Последняя проверка Директа подтвердила отсутствие показов"); expect(html).toContain("Денежный резерв сохранён"); expect(html).toContain("2026-12-06T08:01:00.000Z");
});
it("shows a later confirmed resumption instead of an obsolete access warning", () => {
  const html = render({ resumed_at: new Date("2026-12-06T08:02:00Z") }); expect(html).toContain("подтвердил новый запуск"); expect(html).not.toContain("Остановка пока не подтверждена");
});
