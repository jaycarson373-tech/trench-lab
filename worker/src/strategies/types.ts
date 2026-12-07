// What every strategy implements: an entry check over a token's state, and an exit check for an open position.
// Both are pure (state in, decision out) so the live engine, the paper engine and the backtester share them.
import type { TokenState } from "../state";

export type EntrySignal = { reason: string; score: number; data: Record<string, number | string | boolean> };
export type ExitReason = "take-profit" | "trailing-stop" | "stop-loss" | "stall" | "time-stop" | "migration-pop" | "migration-timeout" | "curve-drop" | "kill-switch" | "manual";
export type ExitSignal = { reason: ExitReason; detail: string };

/** What a strategy knows about its own open position. Prices are SOL per token. */
export type PositionView = { mint: string; openedAt: number; entryPx: number; peakPx: number; entryProgress: number; tokens: number; costSol: number };

export interface Strategy<C> {
  readonly id: string;
  readonly name: string;
  /** Called on trades for tokens the strategy might buy. Null means no entry (not a rejection; filters log those). */
  entry(s: TokenState, now: number, c: C): EntrySignal | null;
  /** Called on every trade for the position's token and once a second. */
  exit(p: PositionView, s: TokenState, now: number, c: C): ExitSignal | null;
  /** Whether a token is still interesting enough to keep its (metered) trade stream subscribed. */
  watching(s: TokenState, now: number, c: C): boolean;
}

/** Shared exit ladder: take-profit multiple, trailing stop once armed, hard stop-loss, max hold. */
export type ExitLadder = { takeProfitX: number; trailArmX: number; trailPct: number; stopLossPct: number; maxHoldSec: number };
export function ladder(p: PositionView, px: number, now: number, c: ExitLadder): ExitSignal | null {
  const x = px / p.entryPx, peakX = Math.max(p.peakPx, px) / p.entryPx;
  if (x >= c.takeProfitX) return { reason: "take-profit", detail: `${x.toFixed(2)}x ≥ ${c.takeProfitX}x` };
  if (peakX >= c.trailArmX && px <= Math.max(p.peakPx, px) * (1 - c.trailPct)) return { reason: "trailing-stop", detail: `fell ${(c.trailPct * 100).toFixed(0)}% from ${peakX.toFixed(2)}x peak` };
  if (x <= 1 - c.stopLossPct) return { reason: "stop-loss", detail: `${((x - 1) * 100).toFixed(1)}%` };
  if ((now - p.openedAt) / 1000 >= c.maxHoldSec) return { reason: "time-stop", detail: `held ${Math.round((now - p.openedAt) / 1000)}s` };
  return null;
}
