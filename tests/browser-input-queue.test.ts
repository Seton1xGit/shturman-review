import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BrowserInputQueue } from "../src/lib/browser-input-queue";
import type { BrowserConnectionFrame } from "../src/lib/direct-browser-connection";
import type { BrowserSurfaceInput } from "../src/lib/browser-interaction";

const frame = (pageId = "page-one", inputTarget: string | null = "phone"): BrowserConnectionFrame => ({
  attemptId: randomUUID(), frameId: randomUUID(), mimeType: "image/png", data: "AA==", width: 1100, height: 800,
  expiresAt: Date.now() + 10000, manualInputAvailable: true, verificationAvailable: true,
  interaction: { pageId, inputTarget, fields: [{ target: "phone", x: 10, y: 10, width: 200, height: 44 }] },
});
const turn = () => new Promise(resolve => setTimeout(resolve, 0));
describe("direct browser input queue", () => {
  it("keeps rapid typing after a click in order, combines text, then sends Enter", async () => {
    let release!: (value: BrowserConnectionFrame) => void;
    const calls: BrowserSurfaceInput[] = [];
    const send = vi.fn(async (_source: BrowserConnectionFrame, input: BrowserSurfaceInput) => {
      calls.push(input); if (calls.length === 1) return new Promise<BrowserConnectionFrame>(resolve => { release = resolve; });
      return frame();
    });
    const busy = vi.fn(), stopped = vi.fn(), queue = new BrowserInputQueue({ send, busy, stopped });
    queue.update(frame("page-one", null)); queue.click(20, 20); queue.insert("700"); queue.insert("0111"); queue.key("Enter");
    expect(calls).toHaveLength(1); release(frame()); await turn();
    expect(calls).toEqual([{ kind: "click", x: 20, y: 20 }, { kind: "insert", text: "7000111", target: "phone" }, { kind: "key", key: "Enter" }]);
    expect(stopped).not.toHaveBeenCalled(); expect(busy.mock.calls).toEqual([[true], [false]]);
  });
  it.each([null, "throw"])("does not replay unknown input %s or send its queued suffix", async outcome => {
    let release!: () => void;
    const send = vi.fn(async () => { await new Promise<void>(resolve => { release = resolve; }); if (outcome === "throw") throw Error(); return null; });
    const stopped = vi.fn(), queue = new BrowserInputQueue({ send, busy: vi.fn(), stopped }); queue.update(frame());
    queue.insert("first"); queue.insert("suffix"); queue.key("Enter"); release(); await turn(); queue.insert("later"); await turn();
    expect(send).toHaveBeenCalledTimes(1); expect(stopped).toHaveBeenCalledTimes(1);
  });
  it.each([frame("other-page"), frame("page-one", "code")])("discards text if the click leads to another page or field", async next => {
    let release!: (value: BrowserConnectionFrame) => void;
    const send = vi.fn(() => new Promise<BrowserConnectionFrame>(resolve => { release = resolve; }));
    const stopped = vi.fn(), queue = new BrowserInputQueue({ send, busy: vi.fn(), stopped });
    queue.update(frame("page-one", null)); queue.click(20, 20); queue.insert("not-for-another-field"); release(next); await turn();
    expect(send).toHaveBeenCalledTimes(1); expect(stopped).toHaveBeenCalledTimes(1);
  });
  it("uses the fresh frame returned by each action", async () => {
    const first = frame(), second = frame(), third = frame();
    const send = vi.fn<(source: BrowserConnectionFrame, input: BrowserSurfaceInput) => Promise<BrowserConnectionFrame | null>>(async () => second).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
    const queue = new BrowserInputQueue({ send, busy: vi.fn(), stopped: vi.fn() }); queue.update(first); queue.insert("a"); queue.key("Enter"); await turn();
    expect(send.mock.calls[0]?.[0]).toBe(first); expect(send.mock.calls[1]?.[0]).toBe(second);
  });
  it("unmount removes queued text without sending it after an in-flight reply", async () => {
    let release!: (value: BrowserConnectionFrame) => void;
    const send = vi.fn(() => new Promise<BrowserConnectionFrame>(resolve => { release = resolve; }));
    const queue = new BrowserInputQueue({ send, busy: vi.fn(), stopped: vi.fn() }); queue.update(frame()); queue.insert("first"); queue.insert("not-after-close"); queue.dispose(); release(frame()); await turn();
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("does not type when no editable field was selected", () => {
    const send = vi.fn(), stopped = vi.fn(), queue = new BrowserInputQueue({ send, busy: vi.fn(), stopped }); queue.update(frame("page-one", null)); queue.insert("private");
    expect(send).not.toHaveBeenCalled(); expect(stopped).toHaveBeenCalledTimes(1);
  });
});
