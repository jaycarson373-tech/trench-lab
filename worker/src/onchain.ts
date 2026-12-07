// On-chain facts the stream doesn't carry, fetched once per mint and cached: mint and freeze authority, and whether a
// sell can go through. For curve coins "sellable" means no freeze authority and none of the Token-2022 extensions that
// can block or tax a sell (non-transferable, transfer hook, permanent delegate, frozen-by-default, transfer fee over
// the cap). Migrated coins additionally need a Jupiter sell route. Lookups are rate limited and never block the engine:
// get() returns what's cached and queues a fetch.
import { z } from "zod";
import type { ChainFacts } from "./filters";
import type { Logger } from "./log";

export const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
export const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLvGzwhDEd8wDx8iGj";
export const WSOL = "So11111111111111111111111111111111111111112";
const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export function b58(bytes: Uint8Array): string {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}
const zero = (b: Uint8Array) => b.every((x) => x === 0);

export type MintInfo = { mintAuthority: string | null; freezeAuthority: string | null; decimals: number; blockers: string[]; transferFeeBps: number };

/** Parses an SPL Token or Token-2022 mint account. `blockers` lists extensions that can stop or drain a holder. */
export function parseMint(data: Uint8Array, owner: string): MintInfo {
  if (data.length < 82) throw new Error("not a mint account");
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const mintAuthority = dv.getUint32(0, true) === 1 ? b58(data.subarray(4, 36)) : null;
  const decimals = data[44];
  const freezeAuthority = dv.getUint32(46, true) === 1 ? b58(data.subarray(50, 82)) : null;
  const blockers: string[] = [];
  let transferFeeBps = 0;
  if (owner === TOKEN_2022_PROGRAM && data.length > 166 && data[165] === 1) {
    for (let o = 166; o + 4 <= data.length;) {
      const type = dv.getUint16(o, true), len = dv.getUint16(o + 2, true), v = data.subarray(o + 4, o + 4 + len);
      if (type === 0 && len === 0) break;
      if (type === 1 && len >= 108) transferFeeBps = Math.max(dv.getUint16(o + 4 + 88, true), dv.getUint16(o + 4 + 106, true));
      if (type === 6 && v[0] === 2) blockers.push("accounts frozen by default");
      if (type === 9) blockers.push("non-transferable");
      if (type === 12 && len >= 32 && !zero(v.subarray(0, 32))) blockers.push("permanent delegate");
      if (type === 14 && len >= 64 && !zero(v.subarray(32, 64))) blockers.push("transfer hook");
      o += 4 + len;
    }
  }
  return { mintAuthority, freezeAuthority, decimals, blockers, transferFeeBps };
}

const RpcAccount = z.object({ result: z.object({ value: z.object({ data: z.tuple([z.string(), z.literal("base64")]), owner: z.string() }).nullable() }) });
const JupQuote = z.object({ outAmount: z.string(), routePlan: z.array(z.unknown()).min(1) }).passthrough();

type Fetch = typeof fetch;
export type OnchainOptions = { rpcUrl?: string; fetch?: Fetch; log: Logger; maxTransferFeeBps?: number; concurrency?: number; ttlMs?: number };

export class Onchain {
  private cache = new Map<string, ChainFacts>();
  private routed = new Set<string>();                         // mints whose "sellable" includes a Jupiter route check
  private queued = new Set<string>();
  private queue: { mint: string; migrated: boolean }[] = [];
  private active = 0;
  private readonly f: Fetch;
  constructor(private o: OnchainOptions) { this.f = o.fetch ?? fetch; }

  /** Cached facts, or null while the first lookup is in flight (the filters treat null as "not checked yet"). */
  get(mint: string, migrated = false): ChainFacts | null {
    const c = this.cache.get(mint);
    const stale = !!c && Date.now() - c.checkedAt > (this.o.ttlMs ?? 15 * 60_000);
    const needsRoute = migrated && !this.routed.has(mint);
    if (!c || stale || needsRoute) this.enqueue(mint, migrated);
    if (!c) return null;
    return needsRoute ? { ...c, sellable: null } : c;
  }
  set(mint: string, f: ChainFacts) { this.cache.set(mint, f); }
  forget(mint: string) { this.cache.delete(mint); this.routed.delete(mint); }

  private enqueue(mint: string, migrated: boolean) {
    if (!this.o.rpcUrl || this.queued.has(mint)) return;
    this.queued.add(mint); this.queue.push({ mint, migrated }); this.pump();
  }
  private pump() {
    while (this.active < (this.o.concurrency ?? 4) && this.queue.length) {
      const { mint, migrated } = this.queue.shift() as { mint: string; migrated: boolean };
      this.active++;
      this.lookup(mint, migrated).then((f) => { this.cache.set(mint, f); if (migrated) this.routed.add(mint); })
        .catch((e: unknown) => this.o.log.warn("onchain lookup failed", { mint, error: e instanceof Error ? e.message : String(e) }))
        .finally(() => { this.active--; this.queued.delete(mint); this.pump(); });
    }
  }

  async lookup(mint: string, migrated = false): Promise<ChainFacts> {
    const r = await this.f(this.o.rpcUrl as string, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(10_000),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [mint, { encoding: "base64", commitment: "confirmed" }] }) });
    const acct = RpcAccount.parse(await r.json()).result.value;
    if (!acct) throw new Error("mint account not found");
    const info = parseMint(Buffer.from(acct.data[0], "base64"), acct.owner);
    let sellable = !info.freezeAuthority && info.blockers.length === 0 && info.transferFeeBps <= (this.o.maxTransferFeeBps ?? 100);
    if (sellable && migrated) sellable = await this.sellRoute(mint, info.decimals);
    if (info.blockers.length) this.o.log.info("token blockers", { mint, blockers: info.blockers });
    return { mintAuthority: info.mintAuthority, freezeAuthority: info.freezeAuthority, sellable, checkedAt: Date.now() };
  }

  /** Simulated sell: does Jupiter have a route from this token back to SOL for a small amount? */
  async sellRoute(mint: string, decimals: number): Promise<boolean> {
    const amount = (10n ** BigInt(decimals) * 1000n).toString();
    const u = `https://lite-api.jup.ag/swap/v1/quote?inputMint=${mint}&outputMint=${WSOL}&amount=${amount}&slippageBps=1000`;
    try {
      const r = await this.f(u, { signal: AbortSignal.timeout(8000) });
      return r.ok && JupQuote.safeParse(await r.json()).success;
    } catch { return false; }
  }
}

/** SOL/USD from Jupiter's price API, falling back to the configured price. */
export async function solUsd(fallback: number, f: Fetch = fetch): Promise<number> {
  try {
    const r = await f(`https://lite-api.jup.ag/price/v3?ids=${WSOL}`, { signal: AbortSignal.timeout(6000) });
    const j = z.record(z.object({ usdPrice: z.number().positive() })).parse(await r.json());
    return j[WSOL]?.usdPrice ?? fallback;
  } catch { return fallback; }
}
