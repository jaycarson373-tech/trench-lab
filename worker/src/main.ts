// Worker boot: parse env, load configs, open the store and reconcile, then stream → record → engine. Phase 0 is paper
// only: there is no code path that signs or sends a transaction, whatever the flags say.
import { loadEnv, liveAllowed } from "./env";
import { makeLogger } from "./log";
import { loadConfig } from "./config";
import { MemoryStore, SupabaseStore, type Store } from "./store";
import { Onchain, solUsd } from "./onchain";
import { PaperBroker, rng } from "./paper";
import { Engine } from "./engine";
import { Recorder } from "./recorder";
import { PumpPortalStream } from "./pumpportal";
import { Callouts } from "./callouts";
import { parseEvent } from "./events";
import { roundTrip } from "./costs";

async function main() {
  const env = loadEnv();
  const log = makeLogger(env.LOG_LEVEL);
  if (liveAllowed(env)) log.warn("LIVE_TRADING=true and DRY_RUN=false, but Phase 0 has no live execution; running paper only");
  const cfg = loadConfig(env.CONFIG_DIR);

  const store: Store = env.SUPABASE_URL && env.SUPABASE_SERVICE_ROLE_KEY ? new SupabaseStore(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY) : new MemoryStore();
  if (store.kind === "memory") log.warn("Supabase not configured: using the in-memory store (nothing survives a restart)");
  if (!env.HELIUS_RPC_URL) log.warn("HELIUS_RPC_URL not set: authority and sell checks can't run, so the filters reject every coin");

  let sol = env.SOL_USD_FALLBACK;
  const refreshSol = async () => { sol = await solUsd(env.SOL_USD_FALLBACK); };
  await refreshSol();

  const onchain = new Onchain({ rpcUrl: env.HELIUS_RPC_URL, log });
  const callouts = new Callouts(store, { enabled: env.CALLOUTS_ENABLED, discordWebhook: env.CALLOUT_DISCORD_WEBHOOK, telegramBotToken: env.CALLOUT_TELEGRAM_BOT_TOKEN, telegramChatId: env.CALLOUT_TELEGRAM_CHAT_ID }, log);
  const engine = new Engine({ wallets: cfg.wallets, costs: cfg.costs, store, broker: new PaperBroker(cfg.costs, rng(env.PAPER_SEED)), log,
    chain: (m, migrated) => onchain.get(m, migrated), solUsd: () => sol, callouts });
  await engine.reconcile();

  for (const w of cfg.wallets) {
    const sizeSol = w.limits.tradeUsd / sol, rt = roundTrip(cfg.costs, sizeSol, "curve", "curve");
    log.info("wallet", { slot: w.slot, label: w.label, strategy: w.strategyId, variant: w.variant, enabled: w.enabled, tradeUsd: w.limits.tradeUsd,
      roundTripCostPct: +(rt.pct * 100).toFixed(2), breakEvenMove: `+${(rt.pct * 100).toFixed(1)}% just to break even on the curve` });
  }

  const recorder = new Recorder(env.RECORD_DIR);
  let malformed = 0;
  const stream = new PumpPortalStream({
    url: env.PUMPPORTAL_WS, apiKey: env.PUMPPORTAL_API_KEY, maxTradeSubs: env.MAX_TRADE_SUBSCRIPTIONS, eventBudgetPerDay: env.TRADE_EVENT_BUDGET_PER_DAY,
    probeSec: env.TRADE_PROBE_SEC, log, interested: (m) => engine.interested(m),
    onMessage: (raw, at) => {
      recorder.write(raw, at);
      let msg: unknown;
      try { msg = JSON.parse(raw); } catch { malformed++; return; }
      const ev = parseEvent(msg, at);
      if (!ev) return;
      if (ev.kind === "create") { stream.watch(ev.e.mint); onchain.get(ev.e.mint); }
      engine.onEvent(ev);
      if (ev.kind !== "create" && engine.holding(ev.e.mint)) stream.hold(ev.e.mint);
    },
  }, (m) => engine.holding(m));
  stream.start();

  const timers = [
    setInterval(() => engine.tick(), 1000),
    setInterval(() => void engine.refreshKill(), 5000),
    setInterval(() => void refreshSol(), 5 * 60_000),
    setInterval(() => log.info("status", { ...engine.counters, tokens: engine.book.tokens.size, tradeSubs: stream.subs.active.size, tradeEventsToday: stream.subs.eventsToday,
      estDataCostSolToday: +stream.subs.estSolToday.toFixed(4), recorded: recorder.lines, malformed, solUsd: sol,
      open: [...engine.slots.values()].map((s) => ({ slot: s.run.slot, open: s.open.size, dayPnlUsd: +(s.dayPnlSol * sol).toFixed(2) })) }), 60_000),
  ];

  const shutdown = async (sig: string) => {
    log.info("shutting down", { sig });
    timers.forEach(clearInterval);
    stream.stop();
    await engine.flushRejections();
    await recorder.close();
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e: unknown) => {
  process.stderr.write(JSON.stringify({ level: "error", msg: "boot failed", error: e instanceof Error ? e.message : String(e) }) + "\n");
  process.exit(1);
});
