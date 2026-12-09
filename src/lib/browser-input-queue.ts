import type { BrowserConnectionFrame } from "./direct-browser-connection";
import type { BrowserSurfaceInput } from "./browser-interaction";

type Entry = { input: BrowserSurfaceInput; pageId: string; target: string | null };
type Options = {
  send: (frame: BrowserConnectionFrame, input: BrowserSurfaceInput) => Promise<BrowserConnectionFrame | null>;
  busy: (value: boolean) => void; stopped: (message: string) => void;
};
export class BrowserInputQueue {
  private entries: Entry[] = [];
  private frame: BrowserConnectionFrame | null = null;
  private running = false;
  private closed = false;
  private blocked = false;
  private selected: string | null = null;
  constructor(private readonly options: Options) {}
  update(frame: BrowserConnectionFrame) {
    if (this.closed || this.running) return;
    if (this.frame?.frameId !== frame.frameId) this.blocked = false;
    this.frame = frame; this.selected = frame.interaction?.inputTarget ?? null;
  }
  click(x: number, y: number) {
    const frame = this.frame;
    if (this.closed || this.running || !frame?.manualInputAvailable || !frame.interaction) return false;
    const field = frame.interaction.fields.filter(f => x >= f.x && y >= f.y && x < f.x + f.width && y < f.y + f.height)
      .sort((a, b) => a.width * a.height - b.width * b.height)[0];
    this.selected = field?.target ?? null;
    this.entries.push({ input: { kind: "click", x, y }, pageId: frame.interaction.pageId, target: null });
    void this.drain(); return true;
  }
  insert(text: string) {
    const frame = this.frame;
    if (this.closed || this.blocked || !text || !frame?.manualInputAvailable || !frame.interaction) return;
    if (!this.selected) { this.options.stopped("Сначала нажмите нужное поле в окне Яндекса."); return; }
    if (text.length > 4096 || this.entries.length >= 32 || this.entries.reduce((n, item) => n + (item.input.kind === "insert" ? item.input.text.length : 0), 0) + text.length > 4096) {
      this.stop("Слишком много неотправленного текста. Дождитесь экрана и повторите только неотправленную часть."); return;
    }
    const last = this.entries.at(-1);
    if (last?.input.kind === "insert" && last.target === this.selected && last.pageId === frame.interaction.pageId) last.input.text += text;
    else this.entries.push({ input: { kind: "insert", text, target: this.selected }, pageId: frame.interaction.pageId, target: this.selected });
    void this.drain();
  }
  key(key: string) {
    const frame = this.frame;
    if (this.closed || this.blocked || !frame?.manualInputAvailable || !frame.interaction) return;
    if (this.entries.length >= 32) { this.stop("Очередь ввода переполнена. Дождитесь обновления экрана."); return; }
    this.entries.push({ input: { kind: "key", key }, pageId: frame.interaction.pageId, target: this.selected });
    if (key === "Tab" || key === "Shift+Tab") this.selected = null;
    void this.drain();
  }
  dispose() { this.closed = true; this.entries = []; this.frame = null; this.selected = null; }
  private stop(message: string) { this.blocked = true; this.entries = []; this.selected = null; this.options.stopped(message); }
  private async drain() {
    if (this.closed || this.running || !this.entries.length) return;
    this.running = true; this.options.busy(true);
    try {
      while (!this.closed && this.entries.length) {
        const entry = this.entries.shift()!, frame = this.frame;
        if (!frame?.manualInputAvailable || !frame.interaction || frame.interaction.pageId !== entry.pageId
          || entry.input.kind !== "click" && entry.target !== null && frame.interaction.inputTarget !== entry.target) {
          this.stop("Страница или выбранное поле изменились. Неотправленный ввод удалён. Проверьте экран."); break;
        }
        const next = await this.options.send(frame, entry.input);
        if (this.closed) break;
        if (!next?.interaction) { this.stop("Ввод остановлен. Сначала обновите экран; отправленные действия автоматически не повторяются."); break; }
        this.frame = next;
      }
    } catch { if (!this.closed) this.stop("Ответ не получен. Не повторяйте ввод: сначала обновите экран."); }
    finally {
      this.running = false;
      if (!this.closed) { this.selected = this.frame?.interaction?.inputTarget ?? null; this.options.busy(false); }
    }
  }
}
