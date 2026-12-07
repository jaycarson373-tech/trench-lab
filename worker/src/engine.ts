// The engine: feeds stream events into the token book, asks each wallet's strategy for entries and exits, runs every
// entry through the safety filters (logging each rejection once per wallet/coin/filter), enforces the per-wallet
// limits and kill switch, and executes through the paper broker. Every swap writes its audit row (unique idempotency
// key, status pending) before anything executes; the fill updates it. On boot it reconciles from the store.
import { createHash, randomUUID } from "node:crypto";
import type { WalletRun, Limits } from "./config";
import type { CostConfig } from "./costs";
import type { StreamEvent } from "./events";
import { screen, type ChainFacts } from "./filters";
import type { Logger } from "./log";
import { PaperBroker, type PaperFill } from "./paper";
import { TokenBook, type TokenState } from "./state";
import type { ExitSignal, PositionView } from "./strategies/types";
import type { KillState, OrderRow, PositionRow, RejectionRow, Store } from "./store";
import type { Callouts } from "./callouts";
import { formatCallout } from "./callouts";

export type EngineDeps = {
  wallets: WalletRun[]; costs: CostConfig; store: Store; broker: PaperBroker; log: Logger;
  chain: (mint: string, migrated: boolean) => ChainFacts | null;
  solUsd: () => number; callouts?: Callouts; now?: () => number;
  schedule?: (fn: () => void, ms: number) => void;
};

type Slot = { run: WalletRun; open: Map<string, PositionRow>; inflight: Set<string>; dayStart: number; dayPnlSol: number };
export type Counters = { events: number; entries: number; rejections: number; buys: number; sells: number; failedTx: number; blocked: Record<string, number> };

const dayStartOf = (t: number) => { const d = new Date(t); d.setUTCHours(0, 0, 0, 0); return d.getTime(); };
const keyOf = (...parts: (string | number)[]) => createHash("sha256").update(parts.join("|")).digest("hex").slice(0, 40);

export class Engine {
  readonly book = new TokenBook();
  readonly slots = new Map<number, Slot>();
  readonly counters: Counters = { events: 0, entries: 0, rejections: 0, buys: 0, sells: 0, failedTx: 0, blocked: {} };
  private kill: KillState = { global: false, slots: [] };
  private seenRejections = new Set<string>();
  private rejectionBuffer: RejectionRow[] = [];
  private sellAttempts = new Map<string, number>();
  private readonly now: () => number;
  private readonly schedule: (fn: () => void, ms: number) => void;

  constructor(private d: EngineDeps) {
    this.now = d.now ?? Date.now;
    this.schedule = d.schedule ?? ((fn, ms) => { setTimeout(fn, ms); });
    for (const run of d.wallets.filter((w) => w.enabled)) this.slots.set(run.slot, { run, open: new Map(), inflight: new Set(), dayStart: dayStartOf(this.now()), dayPnlSol: 0 });
  }

  /** Restore open positions and today's PnL; pending orders from a previous run never filled (paper), so close them out. */
  async reconcile() {
    const now = this.now(), today = dayStartOf(now);
    const pending = await this.d.store.pendingOrders();
    for (const o of pending) await this.d.store.updateOrder(o.key, { status: "abandoned", error: "worker restarted before the fill" });
    for (const p of await this.d.store.openPositions()) {
      const s = this.slots.get(p.slot);
      if (s && p.mode === "paper") s.open.set(p.mint, p);
    }
    for (const p of await this.d.store.closedSince(today)) { const s = this.slots.get(p.slot); if (s) s.dayPnlSol += p.pnlSol ?? 0; }
    for (const o of await this.d.store.failedSince(today)) { const s = this.slots.get(o.slot); if (s) s.dayPnlSol -= o.fixedSol ?? 0; }
    this.kill = await this.d.store.killState();
    const open = [...this.slots.values()].reduce((n, s) => n + s.open.size, 0);
    this.d.log.info("reconciled", { abandonedOrders: pending.length, openPositions: open, killGlobal: this.kill.global });
    return { abandoned: pending.length, open };
  }

  async refreshKill() { try { this.kill = await this.d.store.killState(); } catch (e) { this.d.log.warn("kill switch read failed; assuming engaged", { error: String(e) }); this.kill = { global: true, slots: [] }; } }
  killed(slot: number) { return this.kill.global || this.kill.slots.includes(slot); }

  /** Mints the stream should keep trade data for: open or in-flight positions, or anything a strategy is watching. */
  interested(mint: string): boolean {
    const s = this.book.tokens.get(mint);
    for (const slot of this.slots.values()) {
      if (slot.open.has(mint) || slot.inflight.has(mint)) return true;
      if (s && slot.run.strategy.watching(s, this.now(), slot.run.params)) return true;
    }
    return false;
  }
  holding(mint: string) { for (const s of this.slots.values()) if (s.open.has(mint) || s.inflight.has(mint)) return true; return false; }

  onEvent(ev: StreamEvent) {
    this.counters.events++;
    let s: TokenState | null = null;
    if (ev.kind === "create") s = this.book.onCreate(ev.e, ev.at);
    else if (ev.kind === "trade") s = this.book.onTrade(ev.e, ev.at);
    else s = this.book.onMigration(ev.e.mint, ev.at);
    if (!s) return;
    this.evaluate(s, ev.at, ev.kind === "trade");
  }

  /** Once a second: time-based exits, day rollover, pruning, rejection flush. */
  tick() {
    const now = this.now();
    for (const slot of this.slots.values()) {
      if (dayStartOf(now) !== slot.dayStart) { slot.dayStart = dayStartOf(now); slot.dayPnlSol = 0; }
      for (const mint of slot.open.keys()) { const s = this.book.tokens.get(mint); if (s) this.checkExit(slot, s, now); }
    }
    this.book.prune(now, 30 * 60_000, (m) => this.holding(m));
    void this.flushRejections();
  }

  private evaluate(s: TokenState, now: number, entries: boolean) {
    for (const slot of this.slots.values()) {
      if (slot.open.has(s.mint)) { this.checkExit(slot, s, now); continue; }
      if (!entries || slot.inflight.has(s.mint)) continue;
      const signal = slot.run.strategy.entry(s, now, slot.run.params);
      if (!signal) continue;
      this.counters.entries++;
      const rej = screen(s, slot.run.filters, this.d.chain(s.mint, s.migrated), now);
      if (rej) { this.reject(slot, s, rej.filter, rej.reason, rej.data, now); continue; }
      const block = this.blockReason(slot);
      if (block) { this.counters.blocked[block] = (this.counters.blocked[block] ?? 0) + 1; this.reject(slot, s, "limits", block, {}, now); continue; }
      void this.buy(slot, s, signal.reason, signal.data, now);
    }
  }

  /** Per-wallet limits and the kill switch, checked before every buy. */
  blockReason(slot: Slot): string | null {
    const l: Limits = slot.run.limits;
    if (this.killed(slot.run.slot)) return "kill switch engaged";
    if (slot.open.size + slot.inflight.size >= l.maxOpenPositions) return `max ${l.maxOpenPositions} open positions`;
    if (slot.dayPnlSol * this.d.solUsd() <= -l.dailyLossCapUsd) return `daily loss cap $${l.dailyLossCapUsd} hit`;
    return null;
  }

  private reject(slot: Slot, s: TokenState, filter: string, reason: string, data: Record<string, unknown>, now: number) {
    const k = `${slot.run.slot}|${s.mint}|${filter}`;
    if (this.seenRejections.has(k)) return;
    this.seenRejections.add(k);
    if (this.seenRejections.size > 200_000) this.seenRejections.clear();
    this.counters.rejections++;
    this.rejectionBuffer.push({ at: now, slot: slot.run.slot, strategy: slot.run.strategyId, mint: s.mint, symbol: s.symbol, filter, reason, data });
  }
  async flushRejections() {
    if (!this.rejectionBuffer.length) return;
    const rows = this.rejectionBuffer.splice(0);
    try { await this.d.store.logRejections(rows); } catch (e) { this.d.log.warn("rejection log failed", { error: String(e), dropped: rows.length }); }
  }

  private view(p: PositionRow): PositionView {
    return { mint: p.mint, openedAt: p.openedAt, entryPx: p.entryPx, peakPx: p.peakPx, entryProgress: p.entryProgress, tokens: p.tokens, costSol: p.costSol };
  }

  private checkExit(slot: Slot, s: TokenState, now: number) {
    const p = slot.open.get(s.mint);
    if (!p || slot.inflight.has(s.mint)) return;
    if (s.price > p.peakPx) p.peakPx = s.price;
    const sig: ExitSignal | null = this.killed(slot.run.slot) ? { reason: "kill-switch", detail: "kill switch engaged" } : slot.run.strategy.exit(this.view(p), s, now, slot.run.params);
    if (sig) void this.sell(slot, s, p, sig, now);
  }

  // ---------------------------------------------------------------- execution (paper)
  private async buy(slot: Slot, s: TokenState, reason: string, data: Record<string, unknown>, now: number) {
    const sol = slot.run.limits.tradeUsd / this.d.solUsd();
    const key = keyOf("paper", slot.run.slot, s.mint, "buy", Math.floor(now / 1000));
    slot.inflight.add(s.mint);
    const order: OrderRow = { key, slot: slot.run.slot, strategy: slot.run.strategyId, variant: slot.run.variant, mint: s.mint, side: "buy", mode: "paper", status: "pending",
      requestedSol: sol, requestedTokens: 0, createdAt: now, reason };
    try {
      if (!(await this.d.store.insertOrder(order))) { slot.inflight.delete(s.mint); return; }   // already attempted: idempotent no-op
    } catch (e) { slot.inflight.delete(s.mint); this.d.log.error("audit row failed; buy skipped", { mint: s.mint, error: String(e) }); return; }
    this.schedule(() => void this.fillBuy(slot, s, order, data), this.d.broker.delayMs());
  }

  private async fillBuy(slot: Slot, s: TokenState, order: OrderRow, data: Record<string, unknown>) {
    const at = this.now();
    try {
      const f: PaperFill = this.d.broker.buy(s, order.requestedSol);
      if (!f.ok) {
        this.counters.failedTx++;
        slot.dayPnlSol -= f.fixedSol;
        await this.d.store.updateOrder(order.key, { status: "failed", filledAt: at, fixedSol: f.fixedSol, error: f.error });
        return;
      }
      this.counters.buys++;
      await this.d.store.updateOrder(order.key, { status: "filled", filledAt: at, fillPx: f.px, tokens: f.tokens, sol: f.sol, feesSol: f.feesSol, fixedSol: f.fixedSol, slippageSol: f.slippageSol });
      const p: PositionRow = { id: randomUUID(), slot: slot.run.slot, strategy: slot.run.strategyId, variant: slot.run.variant, mint: s.mint, symbol: s.symbol, mode: "paper", status: "open",
        openedAt: at, entryPx: f.px, tokens: f.tokens, costSol: f.sol + f.fixedSol, entryProgress: s.progress, peakPx: f.px, entryReason: order.reason,
        entryData: { ...data, venue: f.venue, feesSol: f.feesSol, slippageSol: f.slippageSol }, solUsd: this.d.solUsd() };
      slot.open.set(s.mint, p);
      await this.d.store.upsertPosition(p);
      this.d.log.info("paper buy", { slot: p.slot, strategy: p.strategy, symbol: p.symbol, mint: p.mint, px: f.px, sol: f.sol, reason: p.entryReason });
      if (this.d.callouts) {
        const text = formatCallout(p, s.mcapSol * this.d.solUsd(), "paper");
        await this.d.callouts.queue({ id: randomUUID(), at, slot: p.slot, strategy: p.strategy, mint: p.mint, symbol: p.symbol, text, posted: false, channel: null });
      }
    } catch (e) {
      this.d.log.error("paper buy failed", { mint: s.mint, error: String(e) });
    } finally { slot.inflight.delete(s.mint); }
  }

  private async sell(slot: Slot, s: TokenState, p: PositionRow, sig: ExitSignal, now: number) {
    const attempt = (this.sellAttempts.get(p.id) ?? 0) + 1;
    this.sellAttempts.set(p.id, attempt);
    const key = keyOf("paper", p.id, "sell", attempt);
    slot.inflight.add(s.mint);
    const order: OrderRow = { key, slot: p.slot, strategy: p.strategy, variant: p.variant, mint: p.mint, side: "sell", mode: "paper", status: "pending",
      requestedSol: 0, requestedTokens: p.tokens, createdAt: now, reason: `${sig.reason}: ${sig.detail}` };
    try {
      if (!(await this.d.store.insertOrder(order))) { slot.inflight.delete(s.mint); return; }
    } catch (e) { slot.inflight.delete(s.mint); this.d.log.error("audit row failed; sell deferred", { mint: s.mint, error: String(e) }); return; }
    this.schedule(() => void this.fillSell(slot, s, p, order, sig), this.d.broker.delayMs());
  }

  private async fillSell(slot: Slot, s: TokenState, p: PositionRow, order: OrderRow, sig: ExitSignal) {
    const at = this.now();
    try {
      const f = this.d.broker.sell(s, p.tokens);
      if (!f.ok) {
        this.counters.failedTx++;
        p.costSol += f.fixedSol;                                // a failed sell still cost fees; the next tick retries
        await this.d.store.updateOrder(order.key, { status: "failed", filledAt: at, fixedSol: f.fixedSol, error: f.error });
        await this.d.store.upsertPosition(p);
        return;
      }
      this.counters.sells++;
      await this.d.store.updateOrder(order.key, { status: "filled", filledAt: at, fillPx: f.px, tokens: f.tokens, sol: f.sol, feesSol: f.feesSol, fixedSol: f.fixedSol, slippageSol: f.slippageSol });
      const proceeds = f.sol - f.fixedSol, pnlSol = proceeds - p.costSol;
      const closed: PositionRow = { ...p, status: "closed", closedAt: at, exitPx: f.px, proceedsSol: proceeds, pnlSol, pnlUsd: pnlSol * this.d.solUsd(), exitReason: `${sig.reason}: ${sig.detail}` };
      slot.open.delete(p.mint);
      slot.dayPnlSol += pnlSol;
      this.sellAttempts.delete(p.id);
      await this.d.store.upsertPosition(closed);
      this.d.log.info("paper sell", { slot: p.slot, strategy: p.strategy, symbol: p.symbol, mint: p.mint, pnlSol: +pnlSol.toFixed(6), pnlUsd: +(pnlSol * this.d.solUsd()).toFixed(3), exit: sig.reason });
    } catch (e) {
      this.d.log.error("paper sell failed", { mint: p.mint, error: String(e) });
    } finally { slot.inflight.delete(s.mint); }
  }
}
