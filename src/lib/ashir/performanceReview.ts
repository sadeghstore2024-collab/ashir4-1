/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Position } from "./types";

/**
 * 📅 Walk-Forward Performance Review (item 8)
 * --------------------------------------------
 * Looks back over recently closed trades and answers the question static config can't:
 * "given what ACTUALLY happened, which settings are working and which aren't?"
 *
 * Buckets trades by:
 *  - entry_sensitivity / entry_strategy (which operating mode was active at entry)
 *  - estimated_win_probability tier (does the win-probability gate's own estimate actually
 *    track real outcomes — i.e. do "90%+" trades really win more than "68-75%" trades?)
 *
 * This is intentionally simple and transparent (no black-box auto-changes to config) — it
 * produces a readable report with concrete suggestions, and a human decides whether to act
 * on them.
 */

interface BucketStats {
  label: string;
  trades: number;
  wins: number;
  totalPnlUsd: number;
  avgPnlPct: number;
}

function summarizeBucket(label: string, trades: Position[]): BucketStats {
  const wins = trades.filter((t) => (t.pnl_usd || 0) >= 0).length;
  const totalPnlUsd = trades.reduce((a, t) => a + (t.pnl_usd || 0), 0);
  const avgPnlPct = trades.length > 0 ? trades.reduce((a, t) => a + (t.pnl_pct || 0), 0) / trades.length : 0;
  return { label, trades: trades.length, wins, totalPnlUsd, avgPnlPct };
}

function bucketLine(b: BucketStats): string {
  const winRate = b.trades > 0 ? (b.wins / b.trades) * 100 : 0;
  const pnlEmoji = b.totalPnlUsd >= 0 ? "🟢" : "🔴";
  return `  • <b>${b.label}</b>: ${b.trades} معامله | برد ${winRate.toFixed(0)}٪ | ${pnlEmoji} $${b.totalPnlUsd.toFixed(2)} | میانگین ${b.avgPnlPct.toFixed(2)}٪`;
}

export function buildWalkForwardReport(closedOrders: Position[], windowDays = 7): string {
  const cutoff = Date.now() - windowDays * 24 * 60 * 60 * 1000;
  const recent = closedOrders.filter((o) => (o.closed_at || 0) >= cutoff);

  if (recent.length === 0) {
    return `📅 <b>گزارش تحلیل عملکرد (${windowDays} روز اخیر)</b>\n\nدر این بازه هیچ معامله‌ای بسته نشده — گزارشی برای تحلیل وجود ندارد.`;
  }

  let msg = `📅 <b>گزارش تحلیل عملکرد (${windowDays} روز اخیر)</b>\n━━━━━━━━━━━━━━━━\n`;
  msg += `📊 مجموع معاملات بسته‌شده: <b>${recent.length}</b>\n\n`;

  // --- Bucket by sensitivity ---
  const bySensitivity = new Map<string, Position[]>();
  recent.forEach((o) => {
    const key = o.entry_sensitivity || "نامشخص";
    if (!bySensitivity.has(key)) bySensitivity.set(key, []);
    bySensitivity.get(key)!.push(o);
  });
  if (bySensitivity.size > 1) {
    msg += `🎚️ <b>بر اساس حساسیت:</b>\n`;
    bySensitivity.forEach((trades, key) => {
      msg += bucketLine(summarizeBucket(key, trades)) + "\n";
    });
    msg += "\n";
  }

  // --- Bucket by strategy ---
  const byStrategy = new Map<string, Position[]>();
  recent.forEach((o) => {
    const key = o.entry_strategy || "نامشخص";
    if (!byStrategy.has(key)) byStrategy.set(key, []);
    byStrategy.get(key)!.push(o);
  });
  if (byStrategy.size > 1) {
    msg += `🧭 <b>بر اساس استراتژی:</b>\n`;
    byStrategy.forEach((trades, key) => {
      msg += bucketLine(summarizeBucket(key, trades)) + "\n";
    });
    msg += "\n";
  }

  // --- Bucket by estimated win-probability tier — validates the win-probability gate itself ---
  const tiers: { label: string; min: number; max: number }[] = [
    { label: "۶۸-۷۵٪ (مرزی)", min: 0.68, max: 0.75 },
    { label: "۷۵-۸۵٪ (خوب)", min: 0.75, max: 0.85 },
    { label: "۸۵٪+ (عالی)", min: 0.85, max: 1.01 },
  ];
  const withProb = recent.filter((o) => o.estimated_win_probability !== undefined);
  if (withProb.length > 0) {
    msg += `🎯 <b>اعتبارسنجی گیت احتمال برد:</b>\n`;
    tiers.forEach((t) => {
      const inTier = withProb.filter((o) => (o.estimated_win_probability || 0) >= t.min && (o.estimated_win_probability || 0) < t.max);
      if (inTier.length > 0) {
        msg += bucketLine(summarizeBucket(t.label, inTier)) + "\n";
      }
    });
    msg += "\n";
  }

  // --- Concrete suggestions (never auto-applied — just surfaced for a human decision) ---
  const suggestions: string[] = [];
  bySensitivity.forEach((trades, key) => {
    if (trades.length >= 5) {
      const wr = (trades.filter((t) => (t.pnl_usd || 0) >= 0).length / trades.length) * 100;
      if (wr < 40) suggestions.push(`⚠️ حساسیت «${key}» با ${trades.length} معامله فقط ${wr.toFixed(0)}٪ برد داشته — شاید بهتره فعلاً کمتر ازش استفاده بشه.`);
    }
  });
  if (withProb.length >= 5) {
    const highTier = withProb.filter((o) => (o.estimated_win_probability || 0) >= 0.85);
    const lowTier = withProb.filter((o) => (o.estimated_win_probability || 0) < 0.75);
    if (highTier.length >= 3 && lowTier.length >= 3) {
      const highWr = (highTier.filter((t) => (t.pnl_usd || 0) >= 0).length / highTier.length) * 100;
      const lowWr = (lowTier.filter((t) => (t.pnl_usd || 0) >= 0).length / lowTier.length) * 100;
      if (highWr <= lowWr) {
        suggestions.push(`⚠️ معاملات با احتمال برد تخمینی بالاتر (۸۵٪+) در عمل بهتر از معاملات مرزی (زیر ۷۵٪) عمل نکردن — ممکنه فرمول گیت احتمال برد نیاز به بازبینی داشته باشه.`);
      } else {
        suggestions.push(`✅ گیت احتمال برد درست کار می‌کنه: معاملات ۸۵٪+ واقعاً بردشون (${highWr.toFixed(0)}٪) از معاملات مرزی (${lowWr.toFixed(0)}٪) بیشتره.`);
      }
    }
  }

  if (suggestions.length > 0) {
    msg += `💡 <b>پیشنهادها:</b>\n`;
    suggestions.forEach((s) => (msg += `${s}\n`));
  }

  return msg.trim();
}
