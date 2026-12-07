// Config files, all checked with zod at boot so a typo fails loudly instead of trading on a default:
//   config/wallets.json        which wallet slot runs which strategy, with which config file, and its limits
//   config/costs.json          the fee/tip/failure model (worker/src/costs.ts)
//   config/filters.json        default safety-filter thresholds; a strategy file can override any of them
//   config/strategies/*.json   one file per strategy variant: { "strategy": "<id>", "params": {...}, "filters": {...} }
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { CostConfigSchema, type CostConfig } from "./costs";
import { FilterConfigSchema, type FilterConfig } from "./filters";
import { CurveMomentumConfig, curveMomentum } from "./strategies/curve-momentum";
import { GraduationConfig, graduation } from "./strategies/graduation";
import type { Strategy } from "./strategies/types";

/** Every strategy the worker can run, with the schema for its params. Phase 1 adds 3-6 here. */
export const STRATEGIES = {
  [curveMomentum.id]: { strategy: curveMomentum, schema: CurveMomentumConfig },
  [graduation.id]: { strategy: graduation, schema: GraduationConfig },
} as const;
export type StrategyId = string;

// Hard ceilings from the spec. A wallet config may tighten them, never loosen them.
export const HARD_LIMITS = { maxTradeUsd: 2, maxOpenPositions: 3, dailyLossCapUsd: 10 } as const;

export const LimitsSchema = z.object({
  tradeUsd: z.number().positive().max(HARD_LIMITS.maxTradeUsd).default(1),
  maxOpenPositions: z.number().int().positive().max(HARD_LIMITS.maxOpenPositions).default(3),
  dailyLossCapUsd: z.number().positive().max(HARD_LIMITS.dailyLossCapUsd).default(10),
});
export type Limits = z.infer<typeof LimitsSchema>;

export const WalletSlotSchema = z.object({
  slot: z.number().int().min(1).max(32),
  label: z.string().min(1),
  enabled: z.boolean().default(true),
  config: z.string().regex(/^[\w.-]+\.json$/),               // file name in config/strategies
  publicKey: z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/).optional(),   // public address only; keys never live in config
  limits: LimitsSchema.default({}),
});
export const WalletsSchema = z.object({ wallets: z.array(WalletSlotSchema).min(1) }).superRefine((v, ctx) => {
  const seen = new Set<number>();
  for (const w of v.wallets) { if (seen.has(w.slot)) ctx.addIssue({ code: "custom", message: `slot ${w.slot} appears twice` }); seen.add(w.slot); }
});

export const StrategyFileSchema = z.object({
  strategy: z.string(),
  variant: z.string().default("a"),
  params: z.record(z.unknown()).default({}),
  filters: FilterConfigSchema.partial().default({}),
});

export type WalletRun = {
  slot: number; label: string; enabled: boolean; publicKey?: string; limits: Limits;
  strategyId: StrategyId; variant: string; configFile: string;
  strategy: Strategy<unknown>; params: unknown; filters: FilterConfig;
};
export type LoadedConfig = { wallets: WalletRun[]; costs: CostConfig; filters: FilterConfig };

const readJson = (path: string): unknown => {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (e) { throw new Error(`Can't read ${path}: ${e instanceof Error ? e.message : String(e)}`); }
};
const parse = <T>(schema: z.ZodType<T, z.ZodTypeDef, unknown>, value: unknown, where: string): T => {
  const r = schema.safeParse(value);
  if (!r.success) throw new Error(`Bad config in ${where}: ` + r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; "));
  return r.data;
};

export function loadConfig(dir: string): LoadedConfig {
  const costs = parse(CostConfigSchema, readJson(join(dir, "costs.json")), "costs.json");
  const filters = parse(FilterConfigSchema, readJson(join(dir, "filters.json")), "filters.json");
  const { wallets } = parse(WalletsSchema, readJson(join(dir, "wallets.json")), "wallets.json");
  const files = new Set(readdirSync(join(dir, "strategies")));
  const runs = wallets.map((w): WalletRun => {
    if (!files.has(w.config)) throw new Error(`wallets.json slot ${w.slot}: config/strategies/${w.config} doesn't exist`);
    const file = parse(StrategyFileSchema, readJson(join(dir, "strategies", w.config)), `strategies/${w.config}`);
    const entry = (STRATEGIES as Record<string, { strategy: Strategy<unknown>; schema: z.ZodTypeAny } | undefined>)[file.strategy];
    if (!entry) throw new Error(`strategies/${w.config}: unknown strategy "${file.strategy}" (known: ${Object.keys(STRATEGIES).join(", ")})`);
    const params = parse(entry.schema as z.ZodType<unknown, z.ZodTypeDef, unknown>, file.params, `strategies/${w.config} params`);
    return { slot: w.slot, label: w.label, enabled: w.enabled, publicKey: w.publicKey, limits: w.limits, strategyId: file.strategy as StrategyId, variant: file.variant,
      configFile: w.config, strategy: entry.strategy as Strategy<unknown>, params, filters: { ...filters, ...file.filters } };
  });
  return { wallets: runs, costs, filters };
}
