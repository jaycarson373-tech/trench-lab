// Strategy 2, graduation play: coins at 80-95% of the bonding curve with buying still ahead of selling. Buy before
// migration, sell into the post-migration pop (a short delay after the migration event), or on a time stop if it
// never graduates, or if the curve slides back.
import { z } from "zod";
import { ladder, type Strategy } from "./types";

export const GraduationConfig = z.object({
  minProgress: z.number().min(0).max(1).default(0.8),
  maxProgress: z.number().min(0).max(1).default(0.95),
  maxAgeSec: z.number().positive().default(6 * 3600),
  windowSec: z.number().positive().default(120),
  minBuyers: z.number().int().min(0).default(12),
  minNetSol: z.number().default(2),
  minVelocity: z.number().min(0).default(0.01),               // still climbing: progress per minute
  sellAfterMigrationSec: z.number().min(0).default(20),       // wait for the pop, then sell
  migrationTimeoutSec: z.number().positive().default(900),    // never graduated: time stop
  curveDropPct: z.number().gt(0).lt(1).default(0.08),         // progress fell this far below the entry progress
  takeProfitX: z.number().gt(1).default(1.8),
  trailArmX: z.number().gt(1).default(1.3),
  trailPct: z.number().gt(0).lt(1).default(0.2),
  stopLossPct: z.number().gt(0).lt(1).default(0.2),
  maxHoldSec: z.number().positive().default(1800),
});
export type GraduationConfig = z.infer<typeof GraduationConfig>;

export const graduation: Strategy<GraduationConfig> = {
  id: "s2-graduation",
  name: "Graduation play",
  entry(s, now, c) {
    if (s.migrated) return null;
    const p = s.progress, age = (now - s.createdAt) / 1000;
    if (p < c.minProgress || p > c.maxProgress || age > c.maxAgeSec) return null;
    const ms = c.windowSec * 1000;
    const buyers = s.uniqueBuyers(now, ms), net = s.netSol(now, ms), v = s.progressVelocity(now, ms);
    if (buyers < c.minBuyers || net < c.minNetSol || v < c.minVelocity) return null;
    return { reason: `curve at ${(p * 100).toFixed(1)}%, ${buyers} buyers, net +${net.toFixed(2)} SOL in ${c.windowSec}s`, score: p * 100 + buyers,
      data: { progress: +p.toFixed(4), buyers, netSol: +net.toFixed(3), velocity: +v.toFixed(4), ageSec: Math.round(age) } };
  },
  exit(p, s, now, c) {
    if (s.migrated && s.migratedAt !== null) {
      if ((now - s.migratedAt) / 1000 >= c.sellAfterMigrationSec) return { reason: "migration-pop", detail: `sold ${c.sellAfterMigrationSec}s after migration` };
      return null;                                            // hold through the pop window
    }
    const hit = ladder(p, s.price, now, c);
    if (hit) return hit;
    if ((now - p.openedAt) / 1000 >= c.migrationTimeoutSec) return { reason: "migration-timeout", detail: `didn't graduate within ${c.migrationTimeoutSec}s` };
    if (s.progress < p.entryProgress - c.curveDropPct) return { reason: "curve-drop", detail: `curve fell to ${(s.progress * 100).toFixed(1)}%` };
    return null;
  },
  watching(s, _now, c) {
    return !s.migrated && s.progress >= c.minProgress - 0.15;
  },
};
