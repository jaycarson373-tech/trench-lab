// Every setting the worker reads, parsed and checked once at boot. The worker refuses to start on a bad value.
// Trading is off unless both flags say otherwise: LIVE_TRADING=true AND DRY_RUN=false. Phase 0 never trades live.
import { z } from "zod";

const flag = (def: boolean) => z.enum(["true", "false"]).default(def ? "true" : "false").transform((v) => v === "true");
const url = z.string().url();

export const EnvSchema = z.object({
  LIVE_TRADING: flag(false),
  DRY_RUN: flag(true),
  CALLOUTS_ENABLED: flag(false),

  PUMPPORTAL_WS: url.default("wss://pumpportal.fun/api/data"),
  PUMPPORTAL_API_KEY: z.string().min(1).optional(),            // metered trade data: 0.01 SOL per 10k events
  TRADE_EVENT_BUDGET_PER_DAY: z.coerce.number().int().positive().default(400_000),
  MAX_TRADE_SUBSCRIPTIONS: z.coerce.number().int().positive().default(400),
  TRADE_PROBE_SEC: z.coerce.number().int().positive().default(90),   // how long every new token keeps its trade stream before it must look interesting

  HELIUS_RPC_URL: url.optional(),
  SUPABASE_URL: url.optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(20).optional(),

  CALLOUT_DISCORD_WEBHOOK: url.optional(),
  CALLOUT_TELEGRAM_BOT_TOKEN: z.string().min(10).optional(),
  CALLOUT_TELEGRAM_CHAT_ID: z.string().min(1).optional(),

  RECORD_DIR: z.string().default("./data/recordings"),
  CONFIG_DIR: z.string().default("./config"),
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
  SOL_USD_FALLBACK: z.coerce.number().positive().default(150),
  PAPER_SEED: z.coerce.number().int().default(7),
});
export type Env = z.infer<typeof EnvSchema>;

/** Parses the environment. Throws with every problem listed, never with a value (values may be secrets). */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  // Blank values (e.g. "KEY=" copied from .env.example) mean "not set".
  const r = EnvSchema.safeParse(Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v.trim() !== "")));
  if (!r.success) throw new Error("Bad environment: " + r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "));
  return r.data;
}

/** Live orders only when both flags agree. Phase 0 has no live path at all; this is the gate Phase 3 will use. */
export const liveAllowed = (e: Pick<Env, "LIVE_TRADING" | "DRY_RUN">) => e.LIVE_TRADING && !e.DRY_RUN;
