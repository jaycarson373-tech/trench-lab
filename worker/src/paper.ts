// Pessimistic paper fills. A buy or sell is filled against the token's state as it is when the fill lands (the engine
// adds 400ms+ of delay first), through the curve math with every fee, plus the fixed transaction costs. A seeded RNG
// fails a share of transactions (fees still paid, nothing filled). After migration there are no curve reserves, so
// fills go through a constant-product pool sized from the last traded price, plus extra slippage for latency.
import { buyOut, sellOut, priceSol } from "./curve";
import { sideFeeBps, type CostConfig } from "./costs";
import type { TokenState } from "./state";

export type PaperFill =
  | { ok: true; px: number; tokens: number; sol: number; feesSol: number; fixedSol: number; slippageSol: number; venue: "curve" | "pumpswap" }
  | { ok: false; fixedSol: number; error: string };

export type PaperOptions = { ammSolReserve: number; extraSlippageBps: number; minDelayMs: number; jitterMs: number };
export const PAPER_DEFAULTS: PaperOptions = { ammSolReserve: 80, extraSlippageBps: 50, minDelayMs: 400, jitterMs: 400 };

/** Small deterministic PRNG (mulberry32) so paper runs are reproducible from PAPER_SEED. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

const fixed = (c: CostConfig) => c.priorityFeeSol + c.jitoTipSol + c.baseFeeSol;

export class PaperBroker {
  constructor(private c: CostConfig, private random: () => number, private o: PaperOptions = PAPER_DEFAULTS) {}

  delayMs() { return this.o.minDelayMs + Math.floor(this.random() * this.o.jitterMs); }

  private failed(): PaperFill | null {
    return this.random() < this.c.failedTxRate ? { ok: false, fixedSol: fixed(this.c), error: "simulated failed transaction" } : null;
  }

  /** Spend `sol` (before fees) on the token. */
  buy(s: TokenState, sol: number): PaperFill {
    const f = this.failed();
    if (f) return f;
    const extra = 1 - this.o.extraSlippageBps / 10_000;
    if (!s.migrated) {
      const feeBps = sideFeeBps(this.c, "curve");
      const mid = priceSol(s.reserves);
      const { tokens } = buyOut(s.reserves, sol, feeBps);
      const got = tokens * extra;
      const feesSol = sol * feeBps / 10_000;
      return { ok: true, px: sol / got, tokens: got, sol, feesSol, fixedSol: fixed(this.c), slippageSol: Math.max(0, sol - feesSol - got * mid), venue: "curve" };
    }
    const feeBps = sideFeeBps(this.c, "pumpswap");
    const r = { vSol: this.o.ammSolReserve, vTokens: this.o.ammSolReserve / s.lastPx };
    const { tokens } = buyOut(r, sol, feeBps);
    const got = tokens * extra;
    const feesSol = sol * feeBps / 10_000;
    return { ok: true, px: sol / got, tokens: got, sol, feesSol, fixedSol: fixed(this.c), slippageSol: Math.max(0, sol - feesSol - got * s.lastPx), venue: "pumpswap" };
  }

  /** Sell `tokens`; `sol` in the fill is what lands in the wallet after fees (before fixed costs). */
  sell(s: TokenState, tokens: number): PaperFill {
    const f = this.failed();
    if (f) return f;
    const extra = 1 - this.o.extraSlippageBps / 10_000;
    const venue = s.migrated ? "pumpswap" : "curve";
    const feeBps = sideFeeBps(this.c, venue);
    const mid = s.migrated ? s.lastPx : priceSol(s.reserves);
    const r = s.migrated ? { vSol: this.o.ammSolReserve, vTokens: this.o.ammSolReserve / s.lastPx } : s.reserves;
    const { sol: net } = sellOut(r, tokens, feeBps);
    const sol = net * extra;
    const gross = sol / (1 - feeBps / 10_000);
    return { ok: true, px: sol / tokens, tokens, sol, feesSol: gross - sol, fixedSol: fixed(this.c), slippageSol: Math.max(0, tokens * mid - gross), venue };
  }
}
