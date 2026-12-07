// Safety filters every strategy runs before any buy. Each returns a reason when it rejects; the engine logs every
// rejection (strategy, mint, filter, reason, numbers) so the dashboard can show why coins were skipped.
import { z } from "zod";
import type { TokenState } from "./state";

export const FilterConfigSchema = z.object({
  requireAuthoritiesRevoked: z.boolean().default(true),
  maxTop10Share: z.number().min(0).max(1).default(0.30),
  maxDevShare: z.number().min(0).max(1).default(0.08),
  maxDevSoldShare: z.number().min(0).max(1).default(0.5),        // share of the dev's initial buy already sold
  rejectBundled: z.boolean().default(true),
  maxBundleWallets: z.number().int().min(0).default(4),
  maxBundleShare: z.number().min(0).max(1).default(0.15),
  minProgress: z.number().min(0).max(1).default(0.02),
  maxProgress: z.number().min(0).max(1).default(1),
  minAgeSec: z.number().min(0).default(20),
  maxAgeSec: z.number().min(0).default(6 * 3600),
  requireSellable: z.boolean().default(true),
  rejectMayhem: z.boolean().default(false),
});
export type FilterConfig = z.infer<typeof FilterConfigSchema>;

/** On-chain facts the filters need that the stream doesn't carry (filled by onchain.ts, cached per mint). */
export type ChainFacts = { mintAuthority: string | null; freezeAuthority: string | null; sellable: boolean | null; checkedAt: number };

export type Rejection = { filter: string; reason: string; data: Record<string, number | string | boolean | null> };

/** The first failing filter, or null when the token passes every one. */
export function screen(s: TokenState, c: FilterConfig, chain: ChainFacts | null, now: number): Rejection | null {
  const age = (now - s.createdAt) / 1000;
  if (age < c.minAgeSec) return { filter: "age", reason: `only ${age.toFixed(0)}s old`, data: { ageSec: Math.round(age) } };
  if (age > c.maxAgeSec) return { filter: "age", reason: `${(age / 60).toFixed(0)} min old`, data: { ageSec: Math.round(age) } };
  if (c.rejectMayhem && s.mayhem) return { filter: "mayhem", reason: "mayhem-mode launch", data: {} };
  if (c.requireAuthoritiesRevoked) {
    if (!chain) return { filter: "authorities", reason: "mint and freeze authority not checked yet", data: {} };
    if (chain.mintAuthority) return { filter: "authorities", reason: "mint authority not revoked", data: { mintAuthority: chain.mintAuthority } };
    if (chain.freezeAuthority) return { filter: "authorities", reason: "freeze authority not revoked", data: { freezeAuthority: chain.freezeAuthority } };
  }
  const p = s.progress;
  if (p < c.minProgress || p > c.maxProgress) return { filter: "progress", reason: `curve at ${(p * 100).toFixed(1)}%`, data: { progress: +p.toFixed(4) } };
  const top10 = s.top10Share();
  if (top10 > c.maxTop10Share) return { filter: "top10", reason: `top 10 wallets hold ${(top10 * 100).toFixed(1)}%`, data: { top10: +top10.toFixed(4) } };
  const dev = s.devShare();
  if (dev > c.maxDevShare) return { filter: "dev", reason: `dev holds ${(dev * 100).toFixed(1)}%`, data: { devShare: +dev.toFixed(4) } };
  if (s.devInitialTokens > 0 && s.devSoldTokens / s.devInitialTokens > c.maxDevSoldShare)
    return { filter: "dev", reason: `dev sold ${((s.devSoldTokens / s.devInitialTokens) * 100).toFixed(0)}% of their buy`, data: { devSold: +(s.devSoldTokens / s.devInitialTokens).toFixed(3) } };
  if (c.rejectBundled) {
    const b = s.bundle();
    if (b.wallets > c.maxBundleWallets || b.share > c.maxBundleShare || b.sameSize)
      return { filter: "bundle", reason: `bundled launch: ${b.wallets} wallets bought ${(b.share * 100).toFixed(1)}% in the first 1.5s${b.sameSize ? ", same-size buys" : ""}`, data: { wallets: b.wallets, share: +b.share.toFixed(4), sameSize: b.sameSize } };
  }
  if (c.requireSellable) {
    if (!chain || chain.sellable === null) return { filter: "honeypot", reason: "sell not simulated yet", data: {} };
    if (!chain.sellable) return { filter: "honeypot", reason: "sell simulation failed", data: {} };
  }
  return null;
}
