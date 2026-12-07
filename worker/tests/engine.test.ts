import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { CostConfigSchema } from "../src/costs";
import { FilterConfigSchema, type ChainFacts } from "../src/filters";
import { loadConfig, LimitsSchema, type WalletRun } from "../src/config";
import { curveMomentum, CurveMomentumConfig } from "../src/strategies/curve-momentum";
import { graduation, GraduationConfig } from "../src/strategies/graduation";
import { TokenState } from "../src/state";
import { Engine } from "../src/engine";
import { PaperBroker, rng } from "../src/paper";
import { MemoryStore } from "../src/store";
import { Callouts } from "../src/callouts";
import type { Strategy } from "../src/strategies/types";
import { Sim, addr, silentLog } from "./helpers";

const ok: ChainFacts = { mintAuthority: null, freezeAuthority: null, sellable: true, checkedAt: 0 };
const T0 = 1_800_000_000_000;
const flush = async (e?: Engine) => { for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r)); await e?.flushRejections(); };

function run(slot: number, strategy: Strategy<unknown>, params: unknown, limits = {}): WalletRun {
  return { slot, label: `W${slot}`, enabled: true, limits: LimitsSchema.parse(limits), strategyId: strategy.id, variant: "a", configFile: "x.json", strategy, params,
    filters: FilterConfigSchema.parse({}) };
}

function setup(wallets: WalletRun[], o: { failedTxRate?: number } = {}) {
  let now = T0;
  const store = new MemoryStore();
  const costs = CostConfigSchema.parse({ failedTxRate: o.failedTxRate ?? 0 });
  const engine = new Engine({ wallets, costs, store, broker: new PaperBroker(costs, rng(1)), log: silentLog, chain: () => ok, solUsd: () => 150,
    callouts: new Callouts(store, { enabled: false }, silentLog), now: () => now, schedule: (fn) => fn() });
  return { store, engine, at: (t: number) => { now = t; }, now: () => now };
}

/** A coin with a quiet first minute, then a rush of new buyers: curve momentum should fire in the second minute. */
function momentum(e: Engine, at: (t: number) => void, sim = new Sim()) {
  const send = (t: number, ev: Parameters<Engine["onEvent"]>[0]) => { at(t); e.onEvent(ev); };
  send(T0, { kind: "create", at: T0, e: sim.create(0.3) });
  for (let i = 0; i < 4; i++) send(T0 + 5000 + i * 10_000, { kind: "trade", at: T0 + 5000 + i * 10_000, e: sim.buy(addr(`q${sim.mint}${i}`), 0.2) });
  for (let i = 0; i < 16; i++) send(T0 + 62_000 + i * 3000, { kind: "trade", at: T0 + 62_000 + i * 3000, e: sim.buy(addr(`r${sim.mint}${i}`), 0.35) });
  return { sim, send };
}

describe("strategies", () => {
  it("curve momentum fires on a buyer rush, not on a quiet curve", () => {
    const sim = new Sim(), c = CurveMomentumConfig.parse({});
    const s = new TokenState(sim.create(0.3), T0);
    for (let i = 0; i < 4; i++) s.apply(sim.buy(addr("a" + i), 0.2), T0 + 5000 + i * 10_000);
    expect(curveMomentum.entry(s, T0 + 50_000, c)).toBeNull();
    for (let i = 0; i < 16; i++) s.apply(sim.buy(addr("b" + i), 0.35), T0 + 62_000 + i * 3000);
    const sig = curveMomentum.entry(s, T0 + 108_000, c);
    expect(sig?.reason).toMatch(/buyers/);
  });
  it("curve momentum exits on take-profit, trailing stop, stop-loss and stall", () => {
    const sim = new Sim(), c = CurveMomentumConfig.parse({});
    const s = new TokenState(sim.create(0), T0);
    s.apply(sim.buy(addr("x"), 1), T0 + 1000);
    const px = s.price, p = { mint: sim.mint, openedAt: T0 + 1000, entryPx: px, peakPx: px, entryProgress: s.progress, tokens: 1, costSol: 0.01 };
    s.apply(sim.buy(addr("y"), 30), T0 + 2000);
    expect(curveMomentum.exit(p, s, T0 + 2000, c)?.reason).toBe("take-profit");
    expect(curveMomentum.exit({ ...p, peakPx: px * 1.9 }, { ...s, price: px * 1.3, migrated: false, progressVelocity: () => 1 } as unknown as TokenState, T0 + 3000, c)?.reason).toBe("trailing-stop");
    expect(curveMomentum.exit(p, { ...s, price: px * 0.6, migrated: false, progressVelocity: () => 1 } as unknown as TokenState, T0 + 3000, c)?.reason).toBe("stop-loss");
    expect(curveMomentum.exit(p, { ...s, price: px * 1.1, migrated: false, progressVelocity: () => 0 } as unknown as TokenState, T0 + 200_000, c)?.reason).toBe("stall");
  });
  it("graduation buys late on the curve and sells into the migration pop", () => {
    const sim = new Sim(), c = GraduationConfig.parse({});
    const s = new TokenState(sim.create(0), T0);
    let t = T0;
    for (let i = 0; s.progress < 0.84; i++) s.apply(sim.buy(addr("w" + (i % 40)), 2), (t += 2000));
    for (let i = 0; i < 14; i++) s.apply(sim.buy(addr("late" + i), 0.3), (t += 4000));
    const sig = graduation.entry(s, t, c);
    expect(sig).not.toBeNull();
    const p = { mint: sim.mint, openedAt: t, entryPx: s.price, peakPx: s.price, entryProgress: s.progress, tokens: 1, costSol: 0.01 };
    s.migrated = true; s.migratedAt = t + 60_000;
    expect(graduation.exit(p, s, t + 65_000, c)).toBeNull();
    expect(graduation.exit(p, s, t + 81_000, c)?.reason).toBe("migration-pop");
    const s2 = new TokenState(new Sim().create(0), T0);
    expect(graduation.exit({ ...p, entryPx: s2.price, peakPx: s2.price }, s2, p.openedAt + 901_000, c)?.reason).toBe("migration-timeout");
  });
});

describe("engine (paper)", () => {
  it("buys on a signal with an audit row first, then exits with PnL after costs", async () => {
    const { engine, store, at } = setup([run(1, curveMomentum as Strategy<unknown>, CurveMomentumConfig.parse({}))]);
    const { sim, send } = momentum(engine, at);
    await flush();
    const open = await store.openPositions();
    expect(open).toHaveLength(1);
    const buys = [...store.orders.values()].filter((o) => o.side === "buy");
    expect(buys).toHaveLength(1);
    expect(buys[0].status).toBe("filled");
    expect(buys[0].requestedSol).toBeCloseTo(1 / 150);
    expect(store.callouts[0].text).toContain(sim.mint);
    expect(store.callouts[0].text).toMatch(/Paper position/);
    // a whale pushes it past 2x: take-profit
    send(T0 + 120_000, { kind: "trade", at: T0 + 120_000, e: sim.buy(addr("whale"), 25) });
    await flush();
    const closed = await store.closedSince(0);
    expect(closed).toHaveLength(1);
    expect(closed[0].exitReason).toMatch(/take-profit/);
    expect(closed[0].pnlSol).toBeGreaterThan(0);
    expect(closed[0].pnlSol!).toBeLessThan(closed[0].proceedsSol!);                    // costs came out
    expect([...store.orders.values()].every((o) => o.status === "filled")).toBe(true);
  });

  it("enforces max open positions, the daily loss cap and the kill switch", async () => {
    const { engine, store, at } = setup([run(1, curveMomentum as Strategy<unknown>, CurveMomentumConfig.parse({}), { maxOpenPositions: 2 })]);
    for (let i = 0; i < 3; i++) momentum(engine, at);
    await flush(engine);
    expect(await store.openPositions()).toHaveLength(2);
    expect(store.rejections.some((r) => r.filter === "limits" && /max 2 open/.test(r.reason))).toBe(true);

    const slot = engine.slots.get(1)!;
    slot.open.clear();
    slot.dayPnlSol = -11 / 150;                                                            // -$11 today
    momentum(engine, at);
    await flush(engine);
    expect(store.rejections.some((r) => /daily loss cap/.test(r.reason))).toBe(true);
    slot.dayPnlSol = 0;

    store.kill = { global: true, slots: [] };
    await engine.refreshKill();
    momentum(engine, at);
    await flush(engine);
    expect(store.rejections.some((r) => /kill switch/.test(r.reason))).toBe(true);
  });

  it("the kill switch closes open positions", async () => {
    const { engine, store, at } = setup([run(1, curveMomentum as Strategy<unknown>, CurveMomentumConfig.parse({}))]);
    momentum(engine, at);
    await flush();
    expect(await store.openPositions()).toHaveLength(1);
    store.kill = { global: false, slots: [1] };
    await engine.refreshKill();
    engine.tick();
    await flush();
    expect((await store.closedSince(0))[0].exitReason).toMatch(/kill-switch/);
  });

  it("logs filter rejections once per wallet, coin and filter", async () => {
    let facts: ChainFacts | null = { ...ok, freezeAuthority: addr("freezer") };
    const store = new MemoryStore(), costs = CostConfigSchema.parse({ failedTxRate: 0 });
    let now = T0;
    const engine = new Engine({ wallets: [run(1, curveMomentum as Strategy<unknown>, CurveMomentumConfig.parse({}))], costs, store, broker: new PaperBroker(costs, rng(1)),
      log: silentLog, chain: () => facts, solUsd: () => 150, now: () => now, schedule: (fn) => fn() });
    momentum(engine, (t) => { now = t; });
    await engine.flushRejections();
    const r = store.rejections.filter((x) => x.filter === "authorities");
    expect(r).toHaveLength(1);
    expect(r[0].reason).toMatch(/freeze authority/);
    expect(await store.openPositions()).toHaveLength(0);
    facts = null;
  });

  it("failed transactions cost fees and count against the day", async () => {
    const { engine, store, at } = setup([run(1, curveMomentum as Strategy<unknown>, CurveMomentumConfig.parse({}))], { failedTxRate: 1 });
    momentum(engine, at);
    await flush();
    const failed = [...store.orders.values()].filter((o) => o.status === "failed");
    expect(failed.length).toBeGreaterThan(0);
    expect(engine.slots.get(1)!.dayPnlSol).toBeLessThan(0);
    expect(await store.openPositions()).toHaveLength(0);
  });

  it("idempotency keys stop a duplicate swap; reconcile abandons stale pending orders and restores positions", async () => {
    const store = new MemoryStore();
    const row = { key: "k1", slot: 1, strategy: "s", variant: "a", mint: addr("m"), side: "buy" as const, mode: "paper" as const, status: "pending" as const, requestedSol: 0.01, requestedTokens: 0, createdAt: T0, reason: "" };
    expect(await store.insertOrder(row)).toBe(true);
    expect(await store.insertOrder(row)).toBe(false);
    await store.upsertPosition({ id: "p1", slot: 1, strategy: "s1-curve-momentum", variant: "a", mint: addr("held"), symbol: "H", mode: "paper", status: "open", openedAt: T0, entryPx: 1e-8,
      tokens: 1000, costSol: 0.007, entryProgress: 0.1, peakPx: 1e-8, entryReason: "", entryData: {}, solUsd: 150 });
    await store.upsertPosition({ id: "p0", slot: 1, strategy: "s1-curve-momentum", variant: "a", mint: addr("old"), symbol: "O", mode: "paper", status: "closed", openedAt: T0, closedAt: T0 + 1, entryPx: 1e-8,
      tokens: 1000, costSol: 0.007, entryProgress: 0.1, peakPx: 1e-8, entryReason: "", entryData: {}, solUsd: 150, pnlSol: -0.004 });
    const costs = CostConfigSchema.parse({});
    const engine = new Engine({ wallets: [run(1, curveMomentum as Strategy<unknown>, CurveMomentumConfig.parse({}))], costs, store, broker: new PaperBroker(costs, rng(1)), log: silentLog,
      chain: () => ok, solUsd: () => 150, now: () => T0 + 10 });
    const r = await engine.reconcile();
    expect(r).toEqual({ abandoned: 1, open: 1 });
    expect(store.orders.get("k1")!.status).toBe("abandoned");
    expect(engine.holding(addr("held"))).toBe(true);
    expect(engine.slots.get(1)!.dayPnlSol).toBeCloseTo(-0.004);
  });
});

describe("config", () => {
  it("loads the shipped config: wallet slots map to strategy files", () => {
    const c = loadConfig(join(__dirname, "../../config"));
    expect(c.wallets.map((w) => [w.slot, w.strategyId])).toEqual([[1, "s1-curve-momentum"], [2, "s2-graduation"], [7, "s1-curve-momentum"], [8, "s2-graduation"]]);
    expect(c.wallets[2].variant).toBe("b-early");
    expect(c.wallets[2].filters.maxTop10Share).toBe(0.35);
    expect(c.wallets.every((w) => w.limits.tradeUsd <= 2 && w.limits.maxOpenPositions <= 3 && w.limits.dailyLossCapUsd <= 10)).toBe(true);
  });
  it("refuses limits above the hard caps", () => {
    expect(LimitsSchema.safeParse({ tradeUsd: 3 }).success).toBe(false);
    expect(LimitsSchema.safeParse({ maxOpenPositions: 4 }).success).toBe(false);
    expect(LimitsSchema.safeParse({ dailyLossCapUsd: 25 }).success).toBe(false);
  });
});
