// Every cost of a trade, as SOL and as a share of the trade. At $1-2 a trade the fixed costs (priority fee, Jito tip,
// network fee) are a big part of the trade, so they're modeled as SOL amounts, not percentages. A strategy only counts
// as profitable after all of these, both ways.
import { z } from "zod";

export const CostConfigSchema = z.object({
  pumpFeeBps: z.number().min(0).max(1000).default(125),        // pump.fun curve fee on each buy and sell (protocol + creator)
  pumpSwapFeeBps: z.number().min(0).max(1000).default(30),     // PumpSwap pool fee after migration
  jupiterFeeBps: z.number().min(0).max(1000).default(0),       // Jupiter adds none; the route's pool fees are in its quote
  pumpPortalFeeBps: z.number().min(0).max(1000).default(50),   // PumpPortal's local trade API takes 0.5% per trade
  priorityFeeSol: z.number().min(0).default(0.0001),           // per transaction
  jitoTipSol: z.number().min(0).default(0.0001),               // per transaction, when sent through Jito
  baseFeeSol: z.number().min(0).default(0.000005),             // Solana signature fee
  ataRentSol: z.number().min(0).default(0.00203928),           // token account rent on a first buy, refunded when closed on the sell
  failedTxRate: z.number().min(0).max(1).default(0.08),        // share of transactions that land as failures (fees still paid)
});
export type CostConfig = z.infer<typeof CostConfigSchema>;

export type Venue = "curve" | "pumpswap" | "jupiter";

/** Fixed SOL spent per attempt to land one transaction, including the expected cost of failed attempts. */
export function txOverheadSol(c: CostConfig) {
  const once = c.priorityFeeSol + c.jitoTipSol + c.baseFeeSol;
  return once / (1 - Math.min(0.9, c.failedTxRate));
}

/** Percentage fees on one side of a trade at a venue (bps). */
export function sideFeeBps(c: CostConfig, venue: Venue) {
  const pool = venue === "curve" ? c.pumpFeeBps : venue === "pumpswap" ? c.pumpSwapFeeBps : c.jupiterFeeBps;
  return pool + (venue === "jupiter" ? 0 : c.pumpPortalFeeBps);
}

export type RoundTrip = { tradeSol: number; feesSol: number; fixedSol: number; slippageSol: number; totalSol: number; pct: number };

/**
 * The full round-trip cost of a trade of `tradeSol`: fees both ways, fixed transaction costs both ways, and the
 * slippage of both fills (from the curve or the quote, passed in). `pct` is the share of the trade lost to costs if the
 * price didn't move at all: the bar a trade has to clear just to break even.
 */
export function roundTrip(c: CostConfig, tradeSol: number, buyVenue: Venue, sellVenue: Venue, slippageSol = 0): RoundTrip {
  const feesSol = tradeSol * (sideFeeBps(c, buyVenue) + sideFeeBps(c, sellVenue)) / 10_000;
  const fixedSol = 2 * txOverheadSol(c);
  const totalSol = feesSol + fixedSol + slippageSol;
  return { tradeSol, feesSol, fixedSol, slippageSol, totalSol, pct: tradeSol > 0 ? totalSol / tradeSol : 1 };
}
