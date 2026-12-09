import { z } from "zod";
import { expect, it, vi } from "vitest";
import { ledgerFetch } from "../src/lib/ledger-client";

it("зависшее чтение ответа ограничено по времени и отменяет только собственный запрос", async () => {
  vi.useFakeTimers(); const caller = new AbortController(); let observed: AbortSignal | undefined, aborted = 0;
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    observed = init.signal ?? undefined;
    return { ok: true, json: () => new Promise((_resolve, reject) => observed?.addEventListener("abort", () => { aborted++; reject(Error("Aborted")); })) };
  });
  const pending = ledgerFetch("/api/analytics/leads", z.object({}), { signal: caller.signal }).catch(error => error);
  try { await Promise.resolve(); await vi.advanceTimersByTimeAsync(30001); expect(observed?.aborted).toBe(true); expect(caller.signal.aborted).toBe(false); expect(aborted).toBe(1); }
  finally { caller.abort(); await pending; vi.unstubAllGlobals(); vi.useRealTimers(); }
});
