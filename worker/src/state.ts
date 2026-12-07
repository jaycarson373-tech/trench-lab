// What the worker knows about each token, built only from stream events: curve reserves, every trade, every holder's
// balance (from newTokenBalance), the dev's share and sells, and launch-bundle signals. Strategies and safety filters
// read this; it holds nothing they can't recompute from a recording.
import { progress, priceSol, type Reserves } from "./curve";
import type { Create, Trade } from "./events";

export type TradeRow = { at: number; buy: boolean; trader: string; sol: number; tokens: number; balanceAfter: number; reserves: Reserves; signature: string; pool: string };

export class TokenState {
  readonly mint: string;
  readonly dev: string;
  readonly createdAt: number;
  name = ""; symbol = ""; uri = ""; pool = "pump"; mayhem = false;
  reserves: Reserves;
  devInitialTokens: number;
  migrated = false; migratedAt: number | null = null;
  trades: TradeRow[] = [];
  balances = new Map<string, number>();
  firstBuyAt = new Map<string, number>();
  devSoldTokens = 0;
  peakProgress = 0;
  /** Last traded price in SOL per token: the curve price while on the curve, the swap's own price after migration. */
  lastPx = 0;

  constructor(e: Create, at: number) {
    this.mint = e.mint; this.dev = e.traderPublicKey; this.createdAt = at;
    this.name = e.name; this.symbol = e.symbol; this.uri = e.uri; this.pool = e.pool; this.mayhem = !!e.is_mayhem_mode;
    this.reserves = { vSol: e.vSolInBondingCurve, vTokens: e.vTokensInBondingCurve };
    this.devInitialTokens = e.initialBuy;
    if (e.initialBuy > 0) { this.balances.set(this.dev, e.initialBuy); this.firstBuyAt.set(this.dev, at); }
    this.peakProgress = progress(this.reserves);
    this.lastPx = priceSol(this.reserves);
  }

  apply(e: Trade, at: number) {
    const onCurve = e.pool === "pump" && e.vSolInBondingCurve !== undefined && e.vTokensInBondingCurve !== undefined;
    if (onCurve) {
      this.reserves = { vSol: e.vSolInBondingCurve as number, vTokens: e.vTokensInBondingCurve as number };
      this.peakProgress = Math.max(this.peakProgress, progress(this.reserves));
      this.lastPx = priceSol(this.reserves);
    } else {
      this.migrated = true;
      if (e.solAmount > 0 && e.tokenAmount > 0) this.lastPx = e.solAmount / e.tokenAmount;
    }
    const reserves = this.reserves;
    const buy = e.txType === "buy";
    this.trades.push({ at, buy, trader: e.traderPublicKey, sol: e.solAmount, tokens: e.tokenAmount, balanceAfter: e.newTokenBalance, reserves, signature: e.signature, pool: e.pool });
    if (e.newTokenBalance > 0) this.balances.set(e.traderPublicKey, e.newTokenBalance); else this.balances.delete(e.traderPublicKey);
    if (buy && !this.firstBuyAt.has(e.traderPublicKey)) this.firstBuyAt.set(e.traderPublicKey, at);
    if (!buy && e.traderPublicKey === this.dev) this.devSoldTokens += e.tokenAmount;
    if (this.trades.length > 5000) this.trades.splice(0, this.trades.length - 5000);
  }

  get ageMs() { return (this.trades.at(-1)?.at ?? this.createdAt) - this.createdAt; }
  get progress() { return progress(this.reserves); }
  get price() { return this.lastPx; }
  get mcapSol() { return this.lastPx * 1_000_000_000; }

  /** Trades in the window ending at `now`. */
  window(now: number, ms: number) { return this.trades.filter((t) => t.at > now - ms && t.at <= now); }
  lastTradeAt() { return this.trades.at(-1)?.at ?? this.createdAt; }
  uniqueBuyers(now: number, ms: number) { return new Set(this.window(now, ms).filter((t) => t.buy).map((t) => t.trader)).size; }
  netSol(now: number, ms: number) { return this.window(now, ms).reduce((s, t) => s + (t.buy ? t.sol : -t.sol), 0); }
  /** Curve progress gained per minute over the window. */
  progressVelocity(now: number, ms: number) {
    const w = this.window(now, ms);
    if (!w.length) return 0;
    const before = this.trades.filter((t) => t.at <= now - ms).at(-1)?.reserves ?? w[0].reserves;
    return (progress(w[w.length - 1].reserves) - progress(before)) / (ms / 60_000);
  }
  /** Share of the 1B supply held by the 10 biggest wallets we've seen (the curve's own tokens excluded). */
  top10Share() {
    return [...this.balances.values()].sort((a, b) => b - a).slice(0, 10).reduce((s, v) => s + v, 0) / 1_000_000_000;
  }
  devShare() { return (this.balances.get(this.dev) ?? 0) / 1_000_000_000; }
  /** Launch-bundle signals: buys landing in the first `ms` after creation, from wallets other than the dev. */
  bundle(ms = 1500) {
    const early = this.trades.filter((t) => t.buy && t.at - this.createdAt <= ms && t.trader !== this.dev);
    const wallets = new Set(early.map((t) => t.trader));
    const tokens = early.reduce((s, t) => s + t.tokens, 0);
    const sizes = early.map((t) => Math.round(t.sol * 1000));
    const sameSize = sizes.length >= 3 && new Set(sizes).size <= Math.ceil(sizes.length / 3);
    return { wallets: wallets.size, share: tokens / 1_000_000_000, sameSize };
  }
}

export class TokenBook {
  tokens = new Map<string, TokenState>();
  onCreate(e: Create, at: number) { const s = new TokenState(e, at); this.tokens.set(e.mint, s); return s; }
  onTrade(e: Trade, at: number) { const s = this.tokens.get(e.mint); if (s) s.apply(e, at); return s ?? null; }
  onMigration(mint: string, at: number) { const s = this.tokens.get(mint); if (s) { s.migrated = true; s.migratedAt = at; } return s ?? null; }
  /** Drop tokens with no trade for `idleMs` (and no position, checked by the caller). */
  prune(now: number, idleMs: number, keep: (mint: string) => boolean) {
    for (const [m, s] of this.tokens) if (!keep(m) && now - (s.trades.at(-1)?.at ?? s.createdAt) > idleMs) this.tokens.delete(m);
  }
}
