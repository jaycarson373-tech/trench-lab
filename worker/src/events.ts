// PumpPortal stream messages, parsed with zod (field names checked against live messages: create events carry
// initialBuy/name/symbol/uri/bondingCurveKey; trades carry txType buy|sell, tokenAmount, newTokenBalance; both carry
// vTokensInBondingCurve, vSolInBondingCurve, marketCapSol, pool). Anything that doesn't parse is counted and dropped.
import { z } from "zod";

const num = z.coerce.number().finite();
const base = { signature: z.string().min(40), mint: z.string().min(32).max(44), traderPublicKey: z.string().min(32).max(44), solAmount: num.default(0),
  vTokensInBondingCurve: num, vSolInBondingCurve: num, marketCapSol: num, pool: z.string().default("pump") };

export const CreateEvent = z.object({ ...base, txType: z.literal("create"), initialBuy: num.default(0), name: z.string().default(""), symbol: z.string().default(""),
  uri: z.string().default(""), bondingCurveKey: z.string().default(""), is_mayhem_mode: z.boolean().optional() });
export const TradeEvent = z.object({ ...base, vTokensInBondingCurve: num.optional(), vSolInBondingCurve: num.optional(), marketCapSol: num.optional(),
  txType: z.enum(["buy", "sell"]), tokenAmount: num, newTokenBalance: num.default(0), bondingCurveKey: z.string().optional() });
export const MigrationEvent = z.object({ txType: z.literal("migrate").optional(), mint: z.string().min(32).max(44), signature: z.string().optional(), pool: z.string().optional() }).passthrough();

export type Create = z.infer<typeof CreateEvent>;
export type Trade = z.infer<typeof TradeEvent>;
export type Migration = z.infer<typeof MigrationEvent>;
export type StreamEvent = { kind: "create"; at: number; e: Create } | { kind: "trade"; at: number; e: Trade } | { kind: "migration"; at: number; e: Migration };

/** One raw stream message to a typed event (or null for acks and anything malformed). `at`: when it was received. */
export function parseEvent(raw: unknown, at: number): StreamEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const t = (raw as { txType?: unknown }).txType;
  if (t === "create") { const r = CreateEvent.safeParse(raw); return r.success ? { kind: "create", at, e: r.data } : null; }
  if (t === "buy" || t === "sell") { const r = TradeEvent.safeParse(raw); return r.success ? { kind: "trade", at, e: r.data } : null; }
  if (t === "migrate" || ("mint" in raw && !("txType" in raw) && !("message" in raw))) { const r = MigrationEvent.safeParse(raw); return r.success ? { kind: "migration", at, e: r.data } : null; }
  return null;
}
