// Pump.fun bonding-curve math (constant product on virtual reserves), in the units PumpPortal reports: SOL and whole
// tokens (6 decimals). Every pump.fun curve starts at 30 SOL / 1,073,000,000 virtual tokens; 793,100,000 tokens are sold
// on the curve before it completes and migrates.
export const INITIAL_VTOKENS = 1_073_000_000;
export const INITIAL_VSOL = 30;
export const CURVE_TOKENS = 793_100_000;
export const TOTAL_SUPPLY = 1_000_000_000;

export type Reserves = { vSol: number; vTokens: number };

/** How far along the curve a coin is, 0-1. */
export const progress = (r: Reserves) => Math.min(1, Math.max(0, (INITIAL_VTOKENS - r.vTokens) / CURVE_TOKENS));
/** Price of one token in SOL. */
export const priceSol = (r: Reserves) => r.vSol / r.vTokens;
/** Market cap in SOL (fully diluted, 1B supply). */
export const mcapSol = (r: Reserves) => priceSol(r) * TOTAL_SUPPLY;

/** Tokens out for `sol` in, after the curve fee (bps of the SOL in). */
export function buyOut(r: Reserves, sol: number, feeBps: number) {
  const net = sol * (1 - feeBps / 10_000);
  const k = r.vSol * r.vTokens, vSol = r.vSol + net, vTokens = k / vSol;
  return { tokens: r.vTokens - vTokens, after: { vSol, vTokens } };
}
/** SOL out for `tokens` in, after the curve fee (bps of the SOL out). */
export function sellOut(r: Reserves, tokens: number, feeBps: number) {
  const k = r.vSol * r.vTokens, vTokens = r.vTokens + tokens, vSol = k / vTokens, gross = r.vSol - vSol;
  return { sol: gross * (1 - feeBps / 10_000), after: { vSol, vTokens } };
}
/** Price impact of a buy of `sol`: how much worse than the current price the average fill is. */
export function buyImpact(r: Reserves, sol: number, feeBps: number) {
  const { tokens } = buyOut(r, sol, feeBps);
  return tokens > 0 ? sol / tokens / priceSol(r) - 1 : 1;
}
