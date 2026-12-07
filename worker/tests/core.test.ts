import { describe, expect, it } from "vitest";
import { progress, buyOut, sellOut, INITIAL_VSOL, INITIAL_VTOKENS, CURVE_TOKENS } from "../src/curve";
import { CostConfigSchema, roundTrip, txOverheadSol } from "../src/costs";
import { FilterConfigSchema, screen, type ChainFacts } from "../src/filters";
import { TokenState } from "../src/state";
import { parseEvent } from "../src/events";
import { redact } from "../src/log";
import { loadEnv } from "../src/env";
import { Sim, addr } from "./helpers";

const ok: ChainFacts = { mintAuthority: null, freezeAuthority: null, sellable: true, checkedAt: 0 };
const costs = CostConfigSchema.parse({});

describe("curve", () => {
  it("progress runs 0 to 1 over the curve tokens", () => {
    expect(progress({ vSol: INITIAL_VSOL, vTokens: INITIAL_VTOKENS })).toBe(0);
    expect(progress({ vSol: 100, vTokens: INITIAL_VTOKENS - CURVE_TOKENS })).toBe(1);
  });
  it("a fee-free round trip returns the SOL; fees take their cut each way", () => {
    const r = { vSol: 40, vTokens: 800_000_000 };
    const b = buyOut(r, 1, 0), s = sellOut(b.after, b.tokens, 0);
    expect(s.sol).toBeCloseTo(1, 9);
    const bf = buyOut(r, 1, 100), sf = sellOut(bf.after, bf.tokens, 100);
    expect(sf.sol).toBeCloseTo(0.99 * 0.99, 2);
  });
});

describe("costs", () => {
  it("at $1 a trade, round-trip costs are several percent", () => {
    const rt = roundTrip(costs, 1 / 150, "curve", "curve");
    expect(rt.feesSol / rt.tradeSol).toBeCloseTo(0.035, 5);         // (125 + 50) bps each way
    expect(rt.pct).toBeGreaterThan(0.08);                             // fixed costs are ~6% of a $1 trade
    expect(txOverheadSol(costs)).toBeGreaterThan(0.000205);
  });
  it("Jupiter skips the PumpPortal fee", () => {
    expect(roundTrip(costs, 1, "jupiter", "jupiter").feesSol).toBe(0);
  });
});

describe("events", () => {
  it("parses creates and trades, drops junk", () => {
    const sim = new Sim();
    expect(parseEvent(sim.create(1), 1)?.kind).toBe("create");
    expect(parseEvent(sim.buy(addr("A"), 0.5), 2)?.kind).toBe("trade");
    expect(parseEvent({ message: "Successfully subscribed" }, 3)).toBeNull();
    expect(parseEvent({ txType: "buy", mint: "x" }, 3)).toBeNull();
    expect(parseEvent(sim.ammBuy(addr("B"), 1, 1e-7), 4)?.kind).toBe("trade");
  });
});

describe("state + filters", () => {
  const build = (devSol = 0.5, buyers = 30) => {
    const sim = new Sim(), t0 = 1_000_000;
    const s = new TokenState(sim.create(devSol), t0);
    for (let i = 0; i < buyers; i++) s.apply(sim.buy(addr("B" + i), 0.3), t0 + 5000 + i * 1000);
    return { sim, s, t0 };
  };
  it("tracks balances, buyers, velocity and the dev's sells", () => {
    const { sim, s, t0 } = build();
    expect(s.uniqueBuyers(t0 + 40_000, 60_000)).toBe(30);
    expect(s.progressVelocity(t0 + 35_000, 30_000)).toBeGreaterThan(0);
    s.apply(sim.sell(sim.dev, sim.bal.get(sim.dev)! * 0.8), t0 + 40_000);
    expect(s.devSoldTokens / s.devInitialTokens).toBeCloseTo(0.8);
  });
  it("passes a clean coin and rejects each failure with a reason", () => {
    const { sim, s, t0 } = build();
    const c = FilterConfigSchema.parse({});
    const now = t0 + 60_000;
    expect(screen(s, c, ok, now)).toBeNull();
    expect(screen(s, c, null, now)?.filter).toBe("authorities");
    expect(screen(s, c, { ...ok, freezeAuthority: addr("F") }, now)?.reason).toMatch(/freeze/);
    expect(screen(s, c, { ...ok, sellable: false }, now)?.filter).toBe("honeypot");
    expect(screen(s, c, ok, t0 + 5000)?.filter).toBe("age");
    expect(screen(s, { ...c, maxTop10Share: 0.01 }, ok, now)?.filter).toBe("top10");
    expect(screen(s, { ...c, maxDevShare: 0.001 }, ok, now)?.filter).toBe("dev");
    s.apply(sim.sell(sim.dev, sim.bal.get(sim.dev)! * 0.9), now);
    expect(screen(s, { ...c, maxDevShare: 1 }, ok, now)?.reason).toMatch(/dev sold/);
  });
  it("flags bundled launches", () => {
    const sim = new Sim(), t0 = 0;
    const s = new TokenState(sim.create(0), t0);
    for (let i = 0; i < 6; i++) s.apply(sim.buy(addr("X" + i), 1.5), t0 + 300 + i * 100);
    for (let i = 0; i < 20; i++) s.apply(sim.buy(addr("Y" + i), 0.1), t0 + 30_000 + i * 500);
    const b = s.bundle();
    expect(b.wallets).toBe(6);
    expect(b.sameSize).toBe(true);
    expect(screen(s, FilterConfigSchema.parse({ maxTop10Share: 1 }), ok, 60_000)?.filter).toBe("bundle");
  });
  it("switches to swap prices after migration", () => {
    const { sim, s, t0 } = build();
    s.apply(sim.ammBuy(addr("Z"), 2, 5e-7), t0 + 90_000);
    expect(s.migrated).toBe(true);
    expect(s.price).toBeCloseTo(5e-7);
  });
});

describe("safety plumbing", () => {
  it("redacts anything key-shaped", () => {
    const out = redact({ privateKey: "abc", publicKey: addr("P"), note: "x".repeat(3) + "5".repeat(88), arr: Array.from({ length: 64 }, (_, i) => i) }) as Record<string, unknown>;
    expect(out.privateKey).toBe("[redacted]");
    expect(out.publicKey).toBe(addr("P"));
    expect(String(out.note)).toContain("[redacted]");
    expect(out.arr).toBe("[redacted]");
  });
  it("env defaults to paper and never echoes values", () => {
    const e = loadEnv({});
    expect(e.LIVE_TRADING).toBe(false);
    expect(e.DRY_RUN).toBe(true);
    expect(() => loadEnv({ SUPABASE_SERVICE_ROLE_KEY: "short-secret" })).toThrow(/SUPABASE_SERVICE_ROLE_KEY/);
    try { loadEnv({ SUPABASE_SERVICE_ROLE_KEY: "short-secret" }); } catch (err) { expect(String(err)).not.toContain("short-secret"); }
  });
});
