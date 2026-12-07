// Strategy 1, curve momentum: young pump.fun coins whose bonding curve is filling fast while the number of distinct
// buyers is rising and net SOL flow is positive. Exits at a target multiple, a trailing stop, a hard stop, or when
// the curve stalls (no progress for a while after entry).
import { z } from "zod";
import { ladder, type Strategy } from "./types";

export const CurveMomentumConfig = z.object({
  maxAgeSec: z.number().positive().default(900),
  minProgress: z.number().min(0).max(1).default(0.05),
  maxProgress: z.number().min(0).max(1).default(0.5),
  windowSec: z.number().positive().default(60),
  minVelocity: z.number().min(0).default(0.04),              // curve progress gained per minute over the window
  minBuyers: z.number().int().min(0).default(10),            // distinct buyers in the window
  buyersRising: z.boolean().default(true),                   // more distinct buyers this window than the one before
  minNetSol: z.number().default(1.5),                        // buys minus sells in the window, SOL
  maxSellShare: z.number().min(0).max(1).default(0.45),      // sell volume / total volume in the window
  takeProfitX: z.number().gt(1).default(2),
  trailArmX: z.number().gt(1).default(1.4),
  trailPct: z.number().gt(0).lt(1).default(0.25),
  stopLossPct: z.number().gt(0).lt(1).default(0.3),
  maxHoldSec: z.number().positive().default(1200),
  stallSec: z.number().positive().default(120),              // exit when progress hasn't risen for this long
  minHoldBeforeStallSec: z.number().min(0).default(60),
});
export type CurveMomentumConfig = z.infer<typeof CurveMomentumConfig>;

export const curveMomentum: Strategy<CurveMomentumConfig> = {
  id: "s1-curve-momentum",
  name: "Curve momentum",
  entry(s, now, c) {
    if (s.migrated) return null;
    const age = (now - s.createdAt) / 1000, p = s.progress;
    if (age > c.maxAgeSec || p < c.minProgress || p > c.maxProgress) return null;
    const ms = c.windowSec * 1000;
    const velocity = s.progressVelocity(now, ms);
    if (velocity < c.minVelocity) return null;
    const buyers = s.uniqueBuyers(now, ms);
    if (buyers < c.minBuyers) return null;
    const before = new Set(s.trades.filter((t) => t.buy && t.at > now - 2 * ms && t.at <= now - ms).map((t) => t.trader)).size;
    if (c.buyersRising && buyers <= before) return null;
    const w = s.window(now, ms);
    const buyVol = w.filter((t) => t.buy).reduce((a, t) => a + t.sol, 0), sellVol = w.filter((t) => !t.buy).reduce((a, t) => a + t.sol, 0);
    const net = buyVol - sellVol;
    if (net < c.minNetSol) return null;
    const sellShare = buyVol + sellVol > 0 ? sellVol / (buyVol + sellVol) : 0;
    if (sellShare > c.maxSellShare) return null;
    return { reason: `curve +${(velocity * 100).toFixed(1)}%/min, ${buyers} buyers (was ${before}), net +${net.toFixed(2)} SOL`, score: velocity * 100 + buyers,
      data: { progress: +p.toFixed(4), velocity: +velocity.toFixed(4), buyers, buyersBefore: before, netSol: +net.toFixed(3), sellShare: +sellShare.toFixed(3), ageSec: Math.round(age) } };
  },
  exit(p, s, now, c) {
    const hit = ladder(p, s.price, now, c);
    if (hit) return hit;
    const held = (now - p.openedAt) / 1000;
    if (!s.migrated && held >= c.minHoldBeforeStallSec) {
      const recent = s.progressVelocity(now, c.stallSec * 1000);
      if (recent <= 0 && held >= c.stallSec) return { reason: "stall", detail: `no curve progress in ${c.stallSec}s` };
    }
    return null;
  },
  watching(s, now, c) {
    const age = (now - s.createdAt) / 1000;
    return !s.migrated && age <= c.maxAgeSec && s.progress <= c.maxProgress;
  },
};
