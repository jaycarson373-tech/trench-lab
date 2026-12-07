// Builds realistic synthetic stream events: trades move the curve reserves exactly as pump.fun would.
import { buyOut, sellOut, INITIAL_VSOL, INITIAL_VTOKENS, type Reserves } from "../src/curve";
import type { Create, Trade } from "../src/events";
import { createHash } from "node:crypto";

let n = 0;
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** A unique, valid-looking base58 address for any tag. */
export const addr = (tag: string) => [...createHash("sha256").update(tag).digest()].map((x) => B58[x % 58]).join("").slice(0, 44);
const sig = () => `sig${(n++).toString().padStart(6, "0")}`.padEnd(88, "1");

export class Sim {
  r: Reserves = { vSol: INITIAL_VSOL, vTokens: INITIAL_VTOKENS };
  bal = new Map<string, number>();
  constructor(readonly mint = addr("Mint" + n++), readonly dev = addr("Dev" + n++)) {}
  create(devBuySol = 0): Create {
    let initialBuy = 0;
    if (devBuySol > 0) { const o = buyOut(this.r, devBuySol, 0); initialBuy = o.tokens; this.r = o.after; this.bal.set(this.dev, initialBuy); }
    return { signature: sig(), mint: this.mint, traderPublicKey: this.dev, txType: "create", initialBuy, solAmount: devBuySol, vSolInBondingCurve: this.r.vSol,
      vTokensInBondingCurve: this.r.vTokens, marketCapSol: (this.r.vSol / this.r.vTokens) * 1e9, name: "Test", symbol: "TEST", uri: "", bondingCurveKey: "", pool: "pump" };
  }
  buy(trader: string, sol: number): Trade {
    const o = buyOut(this.r, sol, 0); this.r = o.after;
    const b = (this.bal.get(trader) ?? 0) + o.tokens; this.bal.set(trader, b);
    return { signature: sig(), mint: this.mint, traderPublicKey: trader, txType: "buy", tokenAmount: o.tokens, solAmount: sol, newTokenBalance: b,
      vSolInBondingCurve: this.r.vSol, vTokensInBondingCurve: this.r.vTokens, marketCapSol: (this.r.vSol / this.r.vTokens) * 1e9, pool: "pump" };
  }
  sell(trader: string, tokens: number): Trade {
    const o = sellOut(this.r, tokens, 0); this.r = o.after;
    const b = Math.max(0, (this.bal.get(trader) ?? 0) - tokens); this.bal.set(trader, b);
    return { signature: sig(), mint: this.mint, traderPublicKey: trader, txType: "sell", tokenAmount: tokens, solAmount: o.sol, newTokenBalance: b,
      vSolInBondingCurve: this.r.vSol, vTokensInBondingCurve: this.r.vTokens, marketCapSol: (this.r.vSol / this.r.vTokens) * 1e9, pool: "pump" };
  }
  /** A post-migration PumpSwap trade at a given price (SOL per token). */
  ammBuy(trader: string, sol: number, px: number): Trade {
    return { signature: sig(), mint: this.mint, traderPublicKey: trader, txType: "buy", tokenAmount: sol / px, solAmount: sol, newTokenBalance: sol / px, pool: "pump-amm" };
  }
}

export const silentLog = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
