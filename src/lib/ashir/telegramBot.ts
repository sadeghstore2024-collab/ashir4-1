/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import axios from "axios";
import { WaterfallScanner } from "./scanner";
import { TelegramReporter } from "./telegramReporter";

/**
 * 🎛️ Telegram Command Panel
 * --------------------------
 * The existing TelegramReporter only ever *sends* messages (signals, exit reports,
 * summaries). This adds the other direction: a long-polling command bot that listens
 * for incoming messages/button taps and answers on demand with a live snapshot of the
 * bot's state — an all-purpose panel right inside the same chat the alerts arrive in.
 *
 * Commands: /start or /menu shows the button panel. Each button is answered instantly
 * from in-memory scanner state (no extra exchange calls), so it's always up to date.
 */
export class TelegramCommandBot {
  private token: string;
  private offset = 0;
  private polling = false;

  constructor(private scanner: WaterfallScanner, private reporter: TelegramReporter, token: string, private defaultChatId: string) {
    this.token = token;
  }

  start() {
    if (!this.token || this.polling) return;
    this.polling = true;
    this.pollLoop().catch((e) => console.error("[TelegramCommandBot] poll loop crashed:", e));
  }

  stop() {
    this.polling = false;
  }

  private async pollLoop() {
    while (this.polling) {
      try {
        const res = await axios.get(`https://api.telegram.org/bot${this.token}/getUpdates`, {
          params: { offset: this.offset + 1, timeout: 25 },
          timeout: 30000,
        });
        const updates = res.data?.result || [];
        for (const upd of updates) {
          this.offset = upd.update_id;
          await this.handleUpdate(upd);
        }
      } catch (e) {
        // Network hiccup or Telegram rate limit — brief backoff and keep polling forever.
        await new Promise((r) => setTimeout(r, 3000));
      }
    }
  }

  // 🎛️ Persistent reply keyboard (sits above the message input box, not attached to a
  // single message bubble) — this is the "glass panel" that stays put next to where the
  // user types, exactly like the screenshot.
  private readonly BTN_STATUS = "📊 وضعیت کلی";
  private readonly BTN_POSITIONS = "📈 پوزیشن‌های باز";
  private readonly BTN_PNL = "💰 سود/ضرر کل";
  private readonly BTN_HISTORY = "📜 آخرین معاملات";
  private readonly BTN_RISK = "🛡️ ریسک و قفل‌سود";
  private readonly BTN_DIAGNOSTICS = "🔍 چرا معامله باز نشد؟";
  private readonly BTN_REVIEW = "📅 گزارش تحلیل عملکرد";

  private mainReplyKeyboard() {
    return {
      keyboard: [
        [{ text: this.BTN_PNL }, { text: this.BTN_HISTORY }],
        [{ text: this.BTN_RISK }, { text: this.BTN_DIAGNOSTICS }],
        [{ text: this.BTN_STATUS }, { text: this.BTN_POSITIONS }],
        [{ text: this.BTN_REVIEW }],
      ],
      resize_keyboard: true,
      is_persistent: true,
    };
  }

  private async sendMenu(chatId: string, text = "🐉 <b>پنل مدیریت اشیر ۴.۰</b>\nاز دکمه‌های کنار جعبه پیام استفاده کن:") {
    try {
      await axios.post(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        reply_markup: this.mainReplyKeyboard(),
      });
    } catch {}
  }

  private fmt(v: number) {
    return v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  private fmtPrice(v: number) {
    if (!v) return "0.0000";
    return v < 0.0001 ? v.toFixed(8) : v.toFixed(4);
  }

  private buildStatusText(): string {
    const s = this.scanner;
    const capital = s.tradingMode === "real" ? s.realBalance : s.rm.capital;
    const openCount = s.orders.filter((o) => o.status === "filled").length;
    const totalExposure = s.orders.reduce((a, o) => a + (o.position_value || 0), 0);
    const winRate = s.rm.totalTrades > 0 ? ((s.rm.winTrades / s.rm.totalTrades) * 100).toFixed(1) : "0.0";
    return `
📊 <b>وضعیت کلی ربات</b>
━━━━━━━━━━━━━━━━
${s.isRunning ? "🟢 اسکنر فعال است" : "🔴 اسکنر متوقف است"}
🏦 حالت معاملاتی: <b>${s.tradingMode === "real" ? "واقعی (Real)" : "شبیه‌سازی (Demo)"}</b>
💰 موجودی/دارایی: <b>$${this.fmt(capital)}</b>
📈 پوزیشن‌های باز: <b>${openCount}</b>
💎 درگیری سرمایه: <b>$${this.fmt(totalExposure)}</b>
🎯 کل معاملات: ${s.rm.totalTrades} | برد: ${s.rm.winTrades} (${winRate}٪)
    `.trim();
  }

  private buildPositionsText(): string {
    const open = this.scanner.orders.filter((o) => o.status === "filled");
    if (open.length === 0) return "📈 <b>پوزیشن‌های باز</b>\n\nهیچ معامله باز فعالی وجود ندارد.";
    let msg = `📈 <b>پوزیشن‌های باز (${open.length})</b>\n━━━━━━━━━━━━━━━━\n`;
    open.forEach((o) => {
      const pnlEmoji = (o.pnl_pct || 0) >= 0 ? "🟢" : "🔴";
      const lockIcon = o.trailing_active ? " 🔒" : "";
      msg += `${o.action === "buy" ? "🟢 LONG" : "🔴 SHORT"} <b>${o.symbol}</b>${lockIcon}\n`;
      msg += `  ورود: $${this.fmtPrice(o.entry_price)} | فعلی: $${this.fmtPrice(o.current_price || o.entry_price)}\n`;
      msg += `  ${pnlEmoji} سود/ضرر: <b>${(o.pnl_pct || 0).toFixed(2)}%</b> ($${(o.pnl_usd || 0).toFixed(2)})\n\n`;
    });
    return msg.trim();
  }

  private buildPnlText(): string {
    const open = this.scanner.orders.filter((o) => o.status === "filled");
    const openPnl = open.reduce((a, o) => a + (o.pnl_usd || 0), 0);
    const closed = this.scanner.closedOrders || [];
    const closedPnl = closed.reduce((a, o) => a + (o.pnl_usd || 0), 0);
    const winners = closed.filter((o) => (o.pnl_usd || 0) > 0).length;
    const winRate = closed.length > 0 ? ((winners / closed.length) * 100).toFixed(1) : "0.0";
    return `
💰 <b>گزارش سود/ضرر</b>
━━━━━━━━━━━━━━━━
🔓 سود/ضرر پوزیشن‌های باز: ${openPnl >= 0 ? "🟢" : "🔴"} <b>$${openPnl.toFixed(2)}</b>
🔒 سود/ضرر معاملات بسته‌شده: ${closedPnl >= 0 ? "🟢" : "🔴"} <b>$${closedPnl.toFixed(2)}</b>
📊 نرخ برد معاملات بسته‌شده: <b>${winRate}٪</b> (${winners}/${closed.length})
    `.trim();
  }

  private buildHistoryText(): string {
    const closed = (this.scanner.closedOrders || []).slice(0, 8);
    if (closed.length === 0) return "📜 <b>تاریخچه معاملات</b>\n\nهنوز معامله‌ای بسته نشده است.";
    let msg = `📜 <b>۸ معامله آخر بسته‌شده</b>\n━━━━━━━━━━━━━━━━\n`;
    closed.forEach((o) => {
      const emoji = (o.pnl_usd || 0) >= 0 ? "🟢" : "🔴";
      msg += `${emoji} <b>${o.symbol}</b>: ${(o.pnl_pct || 0).toFixed(2)}% ($${(o.pnl_usd || 0).toFixed(2)}) — ${o.exit_reason || ""}\n`;
    });
    return msg.trim();
  }

  private buildRiskText(): string {
    const s = this.scanner;
    const trailing = s.orders.filter((o) => o.trailing_active).length;
    const cooldownSymbols = Object.keys(s.symbolCooldown || {});
    return `
🛡️ <b>وضعیت مدیریت ریسک هوشمند</b>
━━━━━━━━━━━━━━━━
🔒 پوزیشن‌های با قفل سود فعال: <b>${trailing}</b>
📉 ضریب اهرم فعلی سیستم: ${(s.leverageMultiplier ?? 1).toFixed(2)}
🔁 زیان‌های متوالی اخیر: ${s.consecutiveLosses || 0}
🧊 نمادهای در دوره خنک‌سازی: ${cooldownSymbols.length ? cooldownSymbols.join(", ") : "هیچکدام"}
    `.trim();
  }

  private timeAgo(ts: number | null): string {
    if (!ts) return "هرگز";
    const diffSec = Math.floor((Date.now() - ts) / 1000);
    if (diffSec < 60) return `${diffSec} ثانیه پیش`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} دقیقه پیش`;
    const diffH = Math.floor(diffMin / 60);
    return `${diffH} ساعت پیش`;
  }

  private buildDiagnosticsText(): string {
    const d = this.scanner.getEntryDiagnostics();
    let msg = `🔍 <b>چرا معامله باز نشد؟ (تشخیص دستی)</b>\n━━━━━━━━━━━━━━━━\n`;
    msg += `${d.isRunning ? "🟢" : "🔴"} اسکنر: <b>${d.isRunning ? "فعال" : "متوقف!"}</b>\n`;
    msg += `⏱️ آخرین اسکن: ${this.timeAgo(d.lastScanTime)}\n`;
    if (d.lastError) msg += `⚠️ آخرین خطا: <code>${d.lastError}</code>\n`;
    msg += `📈 پوزیشن‌های باز: ${d.openPositions}/${d.maxPositions}${d.atCapacity ? " (ظرفیت پر است! 🚫)" : ""}\n`;
    msg += `🎚️ حساسیت: ${d.sensitivity} | استراتژی: ${d.strategy}\n`;
    msg += `🎯 حدنصاب احتمال برد (MIN_FINAL_SCORE): ${(d.minFinalScore * 100).toFixed(0)}٪\n`;

    if (d.cooldownSymbols.length > 0) {
      msg += `\n🧊 <b>نمادهای در دوره خنک‌سازی:</b>\n`;
      d.cooldownSymbols.forEach((c) => {
        msg += `  • ${c.symbol}: ${c.remainingMin} دقیقه دیگر\n`;
      });
    }

    if (d.recentRejections.length > 0) {
      msg += `\n📋 <b>آخرین سیگنال‌های رد‌شده:</b>\n`;
      d.recentRejections.forEach((r) => {
        msg += `  • <b>${r.symbol}</b> (${r.action}, امتیاز ${r.score.toFixed(2)} / آستانه ${r.threshold.toFixed(2)}):\n    ${r.reason}\n`;
      });
    } else {
      msg += `\nℹ️ هیچ سیگنالی اخیراً حتی رد هم نشده — یعنی یا بازار کاندید قوی نداشته، یا اسکن دچار مشکل شده (به «آخرین اسکن» و «آخرین خطا» بالا نگاه کن).`;
    }

    return msg.trim();
  }

  private async replyWithMenu(chatId: string, text: string) {
    try {
      await axios.post(`https://api.telegram.org/bot${this.token}/sendMessage`, {
        chat_id: chatId,
        text,
        parse_mode: "HTML",
        reply_markup: this.mainReplyKeyboard(),
      });
    } catch {}
  }

  private async handleUpdate(update: any) {
    try {
      if (update.message?.text) {
        const chatId = String(update.message.chat.id);
        const text: string = update.message.text.trim();

        if (text === "/start" || text === "/menu") {
          await this.sendMenu(chatId);
          return;
        }

        // Reply-keyboard buttons arrive as plain text matching their label (no callback_query).
        switch (text) {
          case this.BTN_STATUS:
          case "/status":
            await this.replyWithMenu(chatId, this.buildStatusText());
            break;
          case this.BTN_POSITIONS:
          case "/positions":
            await this.replyWithMenu(chatId, this.buildPositionsText());
            break;
          case this.BTN_PNL:
          case "/pnl":
            await this.replyWithMenu(chatId, this.buildPnlText());
            break;
          case this.BTN_HISTORY:
          case "/history":
            await this.replyWithMenu(chatId, this.buildHistoryText());
            break;
          case this.BTN_RISK:
          case "/risk":
            await this.replyWithMenu(chatId, this.buildRiskText());
            break;
          case this.BTN_DIAGNOSTICS:
          case "/diagnostics":
            await this.replyWithMenu(chatId, this.buildDiagnosticsText());
            break;
          case this.BTN_REVIEW:
          case "/review":
            await this.replyWithMenu(chatId, this.scanner.getWalkForwardReport(7));
            break;
        }
      }
    } catch {
      // swallow to keep the poll loop alive no matter what
    }
  }
}
