// PumpPortal data stream: one WebSocket (their limit), new tokens and migrations always on, and per-token trade
// subscriptions managed against a budget because trade data is metered (0.01 SOL per 10,000 events, needs an API
// key). Each new token gets a probe window; after it, the token keeps its trade stream only while the engine says it's
// interesting (a strategy is watching it or a wallet holds it). Subscription changes are batched (limits: 200
// messages/s, 5,000 keys per message). Reconnects with backoff and resubscribes everything.
import WebSocket from "ws";
import type { Logger } from "./log";

export type StreamOptions = {
  url: string; apiKey?: string; maxTradeSubs: number; eventBudgetPerDay: number; probeSec: number;
  log: Logger; onMessage: (raw: string, at: number) => void; interested: (mint: string) => boolean; now?: () => number;
};

const MAX_KEYS_PER_MSG = 500;

/** The bookkeeping half of the client, kept free of sockets so it can be tested. */
export class TradeSubs {
  readonly active = new Map<string, number>();                // mint -> subscribed at
  private toSub = new Set<string>();
  private toUnsub = new Set<string>();
  eventsToday = 0;
  private day = "";
  exhaustedLogged = false;
  constructor(private max: number, private budget: number, private probeMs: number) {}

  private roll(now: number) { const d = new Date(now).toISOString().slice(0, 10); if (d !== this.day) { this.day = d; this.eventsToday = 0; this.exhaustedLogged = false; } }
  get budgetLeft() { return this.budget - this.eventsToday; }
  get estSolToday() { return (this.eventsToday / 10_000) * 0.01; }

  countEvent(now: number) { this.roll(now); this.eventsToday++; }
  /** A new token: probe it if there's room and budget. */
  offer(mint: string, now: number) {
    this.roll(now);
    if (this.active.has(mint) || this.active.size >= this.max || this.eventsToday >= this.budget) return false;
    this.active.set(mint, now); this.toSub.add(mint); this.toUnsub.delete(mint);
    return true;
  }
  /** Force-keep (a held position must never lose its stream), even past the cap. */
  keep(mint: string, now: number) { if (!this.active.has(mint)) { this.active.set(mint, now); this.toSub.add(mint); this.toUnsub.delete(mint); } }
  /** Drop tokens past their probe window that nobody cares about; if over budget, drop everything not held. */
  review(now: number, interested: (mint: string) => boolean, held: (mint: string) => boolean) {
    this.roll(now);
    const over = this.eventsToday >= this.budget;
    for (const [mint, since] of this.active) {
      if (held(mint)) continue;
      if (over || (now - since > this.probeMs && !interested(mint))) { this.active.delete(mint); this.toUnsub.add(mint); this.toSub.delete(mint); }
    }
    return over;
  }
  /** Pending subscription messages, at most MAX_KEYS_PER_MSG keys each. */
  drain(): { method: "subscribeTokenTrade" | "unsubscribeTokenTrade"; keys: string[] }[] {
    const out: { method: "subscribeTokenTrade" | "unsubscribeTokenTrade"; keys: string[] }[] = [];
    const chunk = (method: "subscribeTokenTrade" | "unsubscribeTokenTrade", set: Set<string>) => {
      const all = [...set]; set.clear();
      for (let i = 0; i < all.length; i += MAX_KEYS_PER_MSG) out.push({ method, keys: all.slice(i, i + MAX_KEYS_PER_MSG) });
    };
    chunk("unsubscribeTokenTrade", this.toUnsub);
    chunk("subscribeTokenTrade", this.toSub);
    return out;
  }
  resubscribeAll() { this.toUnsub.clear(); for (const m of this.active.keys()) this.toSub.add(m); }
}

export class PumpPortalStream {
  private ws: WebSocket | null = null;
  private retry = 0;
  private lastMsg = 0;
  private timers: NodeJS.Timeout[] = [];
  private stopped = false;
  readonly subs: TradeSubs;
  private readonly now: () => number;
  messages = 0;

  constructor(private o: StreamOptions, private held: (mint: string) => boolean) {
    this.subs = new TradeSubs(o.maxTradeSubs, o.eventBudgetPerDay, o.probeSec * 1000);
    this.now = o.now ?? Date.now;
    if (!o.apiKey) o.log.warn("PUMPPORTAL_API_KEY not set: trade streams are off, so only creates and migrations arrive and no strategy can enter");
  }

  start() {
    this.connect();
    this.timers.push(setInterval(() => this.flush(), 250));
    this.timers.push(setInterval(() => {
      const over = this.subs.review(this.now(), this.o.interested, this.held);
      if (over && !this.subs.exhaustedLogged) { this.subs.exhaustedLogged = true; this.o.log.warn("trade event budget used up for today; only held coins keep their stream", { events: this.subs.eventsToday }); }
    }, 10_000));
    this.timers.push(setInterval(() => { if (this.ws && this.now() - this.lastMsg > 60_000) { this.o.log.warn("stream silent for 60s; reconnecting"); this.ws.terminate(); } }, 15_000));
  }
  stop() { this.stopped = true; this.timers.forEach(clearInterval); this.ws?.close(); }

  /** Called for every new token and for every held coin. */
  watch(mint: string) { if (this.o.apiKey) this.subs.offer(mint, this.now()); }
  hold(mint: string) { if (this.o.apiKey) this.subs.keep(mint, this.now()); }

  private connect() {
    const url = this.o.apiKey ? `${this.o.url}?api-key=${encodeURIComponent(this.o.apiKey)}` : this.o.url;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.on("open", () => {
      this.retry = 0; this.lastMsg = this.now();
      this.o.log.info("stream connected", { tradeSubs: this.subs.active.size });
      ws.send(JSON.stringify({ method: "subscribeNewToken" }));
      ws.send(JSON.stringify({ method: "subscribeMigration" }));
      this.subs.resubscribeAll();
      this.flush();
    });
    ws.on("message", (data) => {
      const at = this.now();
      this.lastMsg = at; this.messages++;
      const raw = data.toString();
      if (raw.includes('"txType":"buy"') || raw.includes('"txType":"sell"')) this.subs.countEvent(at);
      try { this.o.onMessage(raw, at); } catch (e) { this.o.log.error("message handler threw", { error: e instanceof Error ? e.message : String(e) }); }
    });
    ws.on("close", () => {
      this.ws = null;
      if (this.stopped) return;
      const wait = Math.min(30_000, 1000 * 2 ** this.retry++);
      this.o.log.warn("stream closed; reconnecting", { inMs: wait });
      setTimeout(() => this.connect(), wait);
    });
    ws.on("error", (e) => this.o.log.warn("stream error", { error: e.message }));
  }

  private flush() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    for (const m of this.subs.drain()) this.ws.send(JSON.stringify(m));
  }
}
