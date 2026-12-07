// Callouts: one copy-ready message per entry, queued in the store for the operator to paste wherever they post. Every
// message says the wallet holds the coin. Optional auto-posting to a Discord webhook or a Telegram bot (official APIs
// only) is off unless CALLOUTS_ENABLED=true and a destination is configured.
import type { Logger } from "./log";
import type { CalloutRow, PositionRow, Store } from "./store";

export function formatCallout(p: Pick<PositionRow, "symbol" | "mint" | "strategy" | "entryReason">, mcapUsd: number, mode: "paper" | "live") {
  const cap = mcapUsd >= 1e6 ? `$${(mcapUsd / 1e6).toFixed(2)}M` : `$${(mcapUsd / 1e3).toFixed(1)}K`;
  return [
    `$${p.symbol || "?"} at ${cap} mcap`,
    `CA: ${p.mint}`,
    `Why: ${p.entryReason}`,
    `${mode === "paper" ? "Paper position" : "I'm holding this"} (${p.strategy}). Not financial advice; most early coins go to zero.`,
    `https://pump.fun/coin/${p.mint}`,
  ].join("\n");
}

export type CalloutTargets = { enabled: boolean; discordWebhook?: string; telegramBotToken?: string; telegramChatId?: string };

export class Callouts {
  constructor(private store: Store, private t: CalloutTargets, private log: Logger, private f: typeof fetch = fetch) {}

  async queue(c: CalloutRow) {
    await this.store.addCallout(c);
    if (!this.t.enabled) return;
    try {
      if (this.t.discordWebhook) {
        const r = await this.f(this.t.discordWebhook, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: c.text }), signal: AbortSignal.timeout(8000) });
        if (r.ok) await this.store.markCallout(c.id, "discord");
      }
      if (this.t.telegramBotToken && this.t.telegramChatId) {
        const r = await this.f(`https://api.telegram.org/bot${this.t.telegramBotToken}/sendMessage`, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ chat_id: this.t.telegramChatId, text: c.text, disable_web_page_preview: true }), signal: AbortSignal.timeout(8000) });
        if (r.ok) await this.store.markCallout(c.id, "telegram");
      }
    } catch (e) {
      this.log.warn("callout post failed", { id: c.id, error: e instanceof Error ? e.message : String(e) });
    }
  }
}
