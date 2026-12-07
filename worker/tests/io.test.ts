import { describe, expect, it } from "vitest";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseMint, b58, TOKEN_PROGRAM, TOKEN_2022_PROGRAM, Onchain } from "../src/onchain";
import { Recorder, readRecording, hourPath } from "../src/recorder";
import { TradeSubs } from "../src/pumpportal";
import { PaperBroker, rng, PAPER_DEFAULTS } from "../src/paper";
import { CostConfigSchema } from "../src/costs";
import { TokenState } from "../src/state";
import { priceSol } from "../src/curve";
import { Sim, addr, silentLog } from "./helpers";

function mint(opts: { mintAuth?: Uint8Array; freeze?: Uint8Array; ext?: { type: number; value: Uint8Array }[] } = {}) {
  const base = new Uint8Array(82);
  const dv = new DataView(base.buffer);
  if (opts.mintAuth) { dv.setUint32(0, 1, true); base.set(opts.mintAuth, 4); }
  base[44] = 6; base[45] = 1;
  if (opts.freeze) { dv.setUint32(46, 1, true); base.set(opts.freeze, 50); }
  if (!opts.ext) return base;
  const tlv = opts.ext.flatMap(({ type, value }) => [type & 255, type >> 8, value.length & 255, value.length >> 8, ...value]);
  const out = new Uint8Array(166 + tlv.length);
  out.set(base); out[165] = 1; out.set(tlv, 166);
  return out;
}
const key = (b: number) => new Uint8Array(32).fill(b);

describe("onchain", () => {
  it("reads authorities from an SPL mint", () => {
    expect(parseMint(mint(), TOKEN_PROGRAM)).toMatchObject({ mintAuthority: null, freezeAuthority: null, decimals: 6, blockers: [] });
    const m = parseMint(mint({ mintAuth: key(1), freeze: key(2) }), TOKEN_PROGRAM);
    expect(m.mintAuthority).toBe(b58(key(1)));
    expect(m.freezeAuthority).toBe(b58(key(2)));
  });
  it("spots Token-2022 extensions that trap holders, and ignores harmless ones", () => {
    const hook = new Uint8Array(64); hook.set(key(9), 32);
    expect(parseMint(mint({ ext: [{ type: 18, value: new Uint8Array(64) }, { type: 14, value: hook }] }), TOKEN_2022_PROGRAM).blockers).toEqual(["transfer hook"]);
    expect(parseMint(mint({ ext: [{ type: 12, value: key(3) }] }), TOKEN_2022_PROGRAM).blockers).toEqual(["permanent delegate"]);
    expect(parseMint(mint({ ext: [{ type: 9, value: new Uint8Array(0) }] }), TOKEN_2022_PROGRAM).blockers).toEqual(["non-transferable"]);
    expect(parseMint(mint({ ext: [{ type: 18, value: new Uint8Array(64) }, { type: 19, value: new Uint8Array(100) }] }), TOKEN_2022_PROGRAM).blockers).toEqual([]);
    const fee = new Uint8Array(108); new DataView(fee.buffer).setUint16(106, 500, true);
    expect(parseMint(mint({ ext: [{ type: 1, value: fee }] }), TOKEN_2022_PROGRAM).transferFeeBps).toBe(500);
  });
  it("looks a mint up over RPC once and caches it", async () => {
    let calls = 0;
    const data = Buffer.from(mint()).toString("base64");
    const f = (async () => { calls++; return new Response(JSON.stringify({ result: { value: { data: [data, "base64"], owner: TOKEN_PROGRAM } } })); }) as unknown as typeof fetch;
    const o = new Onchain({ rpcUrl: "https://rpc.example", fetch: f, log: silentLog });
    expect(o.get(addr("m"))).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(o.get(addr("m"))).toMatchObject({ freezeAuthority: null, sellable: true });
    expect(calls).toBe(1);
  });
});

describe("recorder", () => {
  it("writes hourly gzip JSONL and reads it back, across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rec-"));
    const t = Date.UTC(2026, 11, 7, 14, 5);
    const a = new Recorder(dir);
    a.write(JSON.stringify({ txType: "create", mint: "A" }), t);
    a.write(JSON.stringify({ txType: "buy", mint: "A" }), t + 1000);
    await a.close();
    const b = new Recorder(dir);
    b.write(JSON.stringify({ txType: "sell", mint: "A" }), t + 2000);
    b.write(JSON.stringify({ txType: "buy", mint: "B" }), t + 3600_000);       // next hour
    await b.close();
    expect(hourPath(dir, t)).toMatch(/2026-12-07\/14\.jsonl\.gz$/);
    const rows: { t: number; m: unknown }[] = [];
    for await (const r of readRecording(hourPath(dir, t))) rows.push(r);
    expect(rows.map((r) => (r.m as { txType: string }).txType)).toEqual(["create", "buy", "sell"]);
    expect(readdirSync(join(dir, "2026-12-07")).sort()).toEqual(["14.jsonl.gz", "15.jsonl.gz"]);
  });
});

describe("trade subscriptions", () => {
  it("probes new tokens within the cap, keeps held ones, drops idle ones, respects the budget", () => {
    const s = new TradeSubs(2, 5, 1000);
    expect(s.offer("a", 0)).toBe(true);
    expect(s.offer("b", 0)).toBe(true);
    expect(s.offer("c", 0)).toBe(false);                       // cap
    expect(s.drain()).toEqual([{ method: "subscribeTokenTrade", keys: ["a", "b"] }]);
    s.review(500, () => false, () => false);
    expect(s.active.size).toBe(2);                            // still probing
    s.review(1500, (m) => m === "a", () => false);
    expect([...s.active.keys()]).toEqual(["a"]);
    expect(s.drain()).toEqual([{ method: "unsubscribeTokenTrade", keys: ["b"] }]);
    for (let i = 0; i < 5; i++) s.countEvent(2000);
    expect(s.offer("d", 2000)).toBe(false);                    // budget spent
    s.keep("held", 2000);
    s.review(3000, () => true, (m) => m === "held");
    expect([...s.active.keys()]).toEqual(["held"]);
    expect(s.estSolToday).toBeCloseTo(0.000005);
  });
});

describe("paper fills", () => {
  const costs = CostConfigSchema.parse({ failedTxRate: 0 });
  it("buys fill worse than the mid price, after fees", () => {
    const sim = new Sim(), s = new TokenState(sim.create(0), 0);
    s.apply(sim.buy(addr("a"), 5), 1000);
    const f = new PaperBroker(costs, rng(1)).buy(s, 0.01);
    if (!f.ok) throw new Error("unexpected failure");
    expect(f.px).toBeGreaterThan(priceSol(s.reserves));
    expect(f.feesSol).toBeCloseTo(0.01 * 0.0175);
    expect(f.fixedSol).toBeCloseTo(0.000205);
  });
  it("an instant round trip always loses money", () => {
    const sim = new Sim(), s = new TokenState(sim.create(0), 0);
    s.apply(sim.buy(addr("a"), 5), 1000);
    const b = new PaperBroker(costs, rng(1));
    const buy = b.buy(s, 1 / 150);
    if (!buy.ok) throw new Error();
    const sell = b.sell(s, buy.tokens);
    if (!sell.ok) throw new Error();
    const pnl = sell.sol - sell.fixedSol - (buy.sol + buy.fixedSol);
    expect(pnl / buy.sol).toBeLessThan(-0.08);
  });
  it("delays every fill by at least 400ms and fails at the configured rate", () => {
    const b = new PaperBroker(CostConfigSchema.parse({ failedTxRate: 0.5 }), rng(3), PAPER_DEFAULTS);
    const d = Array.from({ length: 100 }, () => b.delayMs());
    expect(Math.min(...d)).toBeGreaterThanOrEqual(400);
    const sim = new Sim(), s = new TokenState(sim.create(1), 0);
    const fails = Array.from({ length: 400 }, () => b.buy(s, 0.01)).filter((f) => !f.ok).length;
    expect(fails / 400).toBeGreaterThan(0.4);
    expect(fails / 400).toBeLessThan(0.6);
  });
});
