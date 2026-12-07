// Persistence: orders (the audit trail, one row per swap attempt, written BEFORE the swap with a unique idempotency
// key), positions, filter rejections, the kill switch, and the callout queue. Supabase in production; an in-memory
// store for tests and local runs. The dashboard reads the same tables.
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

export type Mode = "paper" | "live";
export type OrderStatus = "pending" | "filled" | "failed" | "abandoned";
export type OrderRow = {
  key: string; slot: number; strategy: string; variant: string; mint: string; side: "buy" | "sell"; mode: Mode; status: OrderStatus;
  requestedSol: number; requestedTokens: number; createdAt: number; reason: string;
  filledAt?: number; fillPx?: number; tokens?: number; sol?: number; feesSol?: number; fixedSol?: number; slippageSol?: number; signature?: string; error?: string;
};
export type PositionRow = {
  id: string; slot: number; strategy: string; variant: string; mint: string; symbol: string; mode: Mode; status: "open" | "closed";
  openedAt: number; entryPx: number; tokens: number; costSol: number; entryProgress: number; peakPx: number; entryReason: string; entryData: Record<string, unknown>;
  closedAt?: number; exitPx?: number; proceedsSol?: number; pnlSol?: number; pnlUsd?: number; exitReason?: string; solUsd: number;
};
export type RejectionRow = { at: number; slot: number; strategy: string; mint: string; symbol: string; filter: string; reason: string; data: Record<string, unknown> };
export type CalloutRow = { id: string; at: number; slot: number; strategy: string; mint: string; symbol: string; text: string; posted: boolean; channel: string | null };
export type KillState = { global: boolean; slots: number[] };

export interface Store {
  readonly kind: "memory" | "supabase";
  /** Inserts the audit row. Returns false (and writes nothing) when the idempotency key already exists. */
  insertOrder(o: OrderRow): Promise<boolean>;
  updateOrder(key: string, patch: Partial<OrderRow>): Promise<void>;
  pendingOrders(): Promise<OrderRow[]>;
  failedSince(t: number): Promise<OrderRow[]>;
  upsertPosition(p: PositionRow): Promise<void>;
  openPositions(): Promise<PositionRow[]>;
  closedSince(t: number): Promise<PositionRow[]>;
  logRejections(rows: RejectionRow[]): Promise<void>;
  killState(): Promise<KillState>;
  addCallout(c: CalloutRow): Promise<void>;
  markCallout(id: string, channel: string): Promise<void>;
}

export class MemoryStore implements Store {
  readonly kind = "memory" as const;
  orders = new Map<string, OrderRow>();
  positions = new Map<string, PositionRow>();
  rejections: RejectionRow[] = [];
  callouts: CalloutRow[] = [];
  kill: KillState = { global: false, slots: [] };
  async insertOrder(o: OrderRow) { if (this.orders.has(o.key)) return false; this.orders.set(o.key, { ...o }); return true; }
  async updateOrder(key: string, patch: Partial<OrderRow>) { const o = this.orders.get(key); if (o) this.orders.set(key, { ...o, ...patch }); }
  async pendingOrders() { return [...this.orders.values()].filter((o) => o.status === "pending"); }
  async failedSince(t: number) { return [...this.orders.values()].filter((o) => o.status === "failed" && o.createdAt >= t); }
  async upsertPosition(p: PositionRow) { this.positions.set(p.id, { ...p }); }
  async openPositions() { return [...this.positions.values()].filter((p) => p.status === "open"); }
  async closedSince(t: number) { return [...this.positions.values()].filter((p) => p.status === "closed" && (p.closedAt ?? 0) >= t); }
  async logRejections(rows: RejectionRow[]) { this.rejections.push(...rows); if (this.rejections.length > 50_000) this.rejections.splice(0, 10_000); }
  async killState() { return this.kill; }
  async addCallout(c: CalloutRow) { this.callouts.push(c); }
  async markCallout(id: string, channel: string) { const c = this.callouts.find((x) => x.id === id); if (c) { c.posted = true; c.channel = channel; } }
}

// ---------------------------------------------------------------- Supabase (tables in supabase/migrations)
const iso = (t?: number) => (t === undefined ? null : new Date(t).toISOString());
const ms = (v: unknown) => (typeof v === "string" ? Date.parse(v) : undefined);
const num = (v: unknown) => (v === null || v === undefined ? undefined : Number(v));
type Row = Record<string, unknown>;

const orderToRow = (o: Partial<OrderRow>): Row => {
  const r: Row = {
    idempotency_key: o.key, slot: o.slot, strategy: o.strategy, variant: o.variant, mint: o.mint, side: o.side, mode: o.mode, status: o.status,
    requested_sol: o.requestedSol, requested_tokens: o.requestedTokens, created_at: iso(o.createdAt), reason: o.reason, filled_at: iso(o.filledAt), fill_px: o.fillPx,
    tokens: o.tokens, sol: o.sol, fees_sol: o.feesSol, fixed_sol: o.fixedSol, slippage_sol: o.slippageSol, signature: o.signature, error: o.error,
  };
  return Object.fromEntries(Object.entries(r).filter(([, v]) => v !== undefined && !(v === null && false)));
};
const rowToOrder = (r: Row): OrderRow => ({
  key: String(r.idempotency_key), slot: Number(r.slot), strategy: String(r.strategy), variant: String(r.variant), mint: String(r.mint), side: r.side as OrderRow["side"],
  mode: r.mode as Mode, status: r.status as OrderStatus, requestedSol: Number(r.requested_sol), requestedTokens: Number(r.requested_tokens), createdAt: ms(r.created_at) ?? 0,
  reason: String(r.reason ?? ""), filledAt: ms(r.filled_at), fillPx: num(r.fill_px), tokens: num(r.tokens), sol: num(r.sol), feesSol: num(r.fees_sol), fixedSol: num(r.fixed_sol),
  slippageSol: num(r.slippage_sol), signature: (r.signature as string | null) ?? undefined, error: (r.error as string | null) ?? undefined,
});
const posToRow = (p: PositionRow): Row => ({
  id: p.id, slot: p.slot, strategy: p.strategy, variant: p.variant, mint: p.mint, symbol: p.symbol, mode: p.mode, status: p.status, opened_at: iso(p.openedAt),
  entry_px: p.entryPx, tokens: p.tokens, cost_sol: p.costSol, entry_progress: p.entryProgress, peak_px: p.peakPx, entry_reason: p.entryReason, entry_data: p.entryData,
  closed_at: iso(p.closedAt), exit_px: p.exitPx ?? null, proceeds_sol: p.proceedsSol ?? null, pnl_sol: p.pnlSol ?? null, pnl_usd: p.pnlUsd ?? null, exit_reason: p.exitReason ?? null, sol_usd: p.solUsd,
});
const rowToPos = (r: Row): PositionRow => ({
  id: String(r.id), slot: Number(r.slot), strategy: String(r.strategy), variant: String(r.variant), mint: String(r.mint), symbol: String(r.symbol ?? ""), mode: r.mode as Mode,
  status: r.status as PositionRow["status"], openedAt: ms(r.opened_at) ?? 0, entryPx: Number(r.entry_px), tokens: Number(r.tokens), costSol: Number(r.cost_sol),
  entryProgress: Number(r.entry_progress), peakPx: Number(r.peak_px), entryReason: String(r.entry_reason ?? ""), entryData: (r.entry_data as Record<string, unknown>) ?? {},
  closedAt: ms(r.closed_at), exitPx: num(r.exit_px), proceedsSol: num(r.proceeds_sol), pnlSol: num(r.pnl_sol), pnlUsd: num(r.pnl_usd), exitReason: (r.exit_reason as string | null) ?? undefined, solUsd: Number(r.sol_usd),
});

export class SupabaseStore implements Store {
  readonly kind = "supabase" as const;
  private db: SupabaseClient;
  constructor(url: string, serviceKey: string) { this.db = createClient(url, serviceKey, { auth: { persistSession: false } }); }
  private check(error: { message: string; code?: string } | null, what: string) { if (error) throw new Error(`supabase ${what}: ${error.message}`); }

  async insertOrder(o: OrderRow) {
    const { error } = await this.db.from("orders").insert(orderToRow(o));
    if (error?.code === "23505") return false;                // unique violation on idempotency_key
    this.check(error, "insert order");
    return true;
  }
  async updateOrder(key: string, patch: Partial<OrderRow>) {
    const { error } = await this.db.from("orders").update(orderToRow(patch)).eq("idempotency_key", key);
    this.check(error, "update order");
  }
  async pendingOrders() {
    const { data, error } = await this.db.from("orders").select("*").eq("status", "pending");
    this.check(error, "pending orders"); return (data ?? []).map(rowToOrder);
  }
  async failedSince(t: number) {
    const { data, error } = await this.db.from("orders").select("*").eq("status", "failed").gte("created_at", iso(t));
    this.check(error, "failed orders"); return (data ?? []).map(rowToOrder);
  }
  async upsertPosition(p: PositionRow) { const { error } = await this.db.from("positions").upsert(posToRow(p)); this.check(error, "upsert position"); }
  async openPositions() {
    const { data, error } = await this.db.from("positions").select("*").eq("status", "open");
    this.check(error, "open positions"); return (data ?? []).map(rowToPos);
  }
  async closedSince(t: number) {
    const { data, error } = await this.db.from("positions").select("*").eq("status", "closed").gte("closed_at", iso(t));
    this.check(error, "closed positions"); return (data ?? []).map(rowToPos);
  }
  async logRejections(rows: RejectionRow[]) {
    if (!rows.length) return;
    const { error } = await this.db.from("rejections").insert(rows.map((r) => ({ at: iso(r.at), slot: r.slot, strategy: r.strategy, mint: r.mint, symbol: r.symbol, filter: r.filter, reason: r.reason, data: r.data })));
    this.check(error, "log rejections");
  }
  async killState() {
    const { data, error } = await this.db.from("kill_switch").select("slot, engaged");
    this.check(error, "kill switch");
    const rows = (data ?? []) as { slot: number; engaged: boolean }[];
    return { global: rows.some((r) => r.slot === 0 && r.engaged), slots: rows.filter((r) => r.slot > 0 && r.engaged).map((r) => r.slot) };
  }
  async addCallout(c: CalloutRow) {
    const { error } = await this.db.from("callouts").insert({ id: c.id, at: iso(c.at), slot: c.slot, strategy: c.strategy, mint: c.mint, symbol: c.symbol, text: c.text, posted: c.posted, channel: c.channel });
    this.check(error, "add callout");
  }
  async markCallout(id: string, channel: string) { const { error } = await this.db.from("callouts").update({ posted: true, channel }).eq("id", id); this.check(error, "mark callout"); }
}
