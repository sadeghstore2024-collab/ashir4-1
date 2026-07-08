/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { XTClient } from "./xtClient";
import { CorrelationManager } from "./correlationManager";
import { Position } from "./types";
import { ATR, OrderFlowAnalyzer, GARCH11 } from "./indicators";

/**
 * 🛡️ Position Guard
 * ------------------
 * Supplies the "market pressure" context the Adaptive Exit Engine needs, built from a
 * SINGLE cached 5m-kline fetch per symbol (every 5 min) so all of the following come
 * "for free" together instead of costing four separate API calls per tick:
 *
 *  - ATR% (backward-looking realized volatility)
 *  - GARCH(1,1) one-step-ahead forecast volatility (forward-looking — reacts to rising
 *    volatility risk BEFORE it fully shows up in a simple trailing ATR window)
 *  - Volume-climax ratio (is the current candle's volume a multi-sigma spike vs recent
 *    average? Often marks capitulation/exhaustion rather than a clean trend continuation)
 *  - Candle-trend direction (last few 5m closes) for a cheap multi-timeframe confirmation
 *    check against the tick-level momentum signal
 *
 * It also supplies:
 *  - Correlation/sector stress: what fraction of other open positions in the same
 *    correlation group are currently losing alongside this one.
 *  - Signal invalidation: a throttled, TWICE-CONFIRMED recheck of the order-flow
 *    imbalance that originally supported the trade direction (requiring two consecutive
 *    confirmations ~20s apart makes this resistant to a single spoofed/faked orderbook
 *    wall rather than reacting to one noisy snapshot).
 */
export class PositionGuard {
  private client: XTClient;
  private corrMgr: CorrelationManager;
  private flow = new OrderFlowAnalyzer();

  private readingCache = new Map<string, { ts: number; atrPct: number; garchPct: number; volPct: number; volumeClimaxRatio: number; candleTrendDir: number }>();
  private invalidationCache = new Map<string, { ts: number; invalidated: boolean; reason?: string; pendingConfirm: boolean }>();

  private readonly READING_TTL_MS = 5 * 60 * 1000;     // refresh market reading at most every 5 minutes per symbol
  private readonly INVALIDATION_TTL_MS = 20 * 1000;    // recheck order-flow at most every 20 seconds per order
  private readonly IMBALANCE_FLIP_THRESHOLD = 0.18;    // how hard the book must flip to count as invalidation

  constructor(client: XTClient, corrMgr: CorrelationManager) {
    this.client = client;
    this.corrMgr = corrMgr;
  }

  clear(orderId: string) {
    this.invalidationCache.delete(orderId);
  }

  /**
   * Cached market reading built from one kline fetch: ATR%, GARCH forecast%, a blended
   * volPct (max of the two — whichever is warning of more risk wins), a volume-climax
   * ratio, and a cheap candle-trend direction for multi-timeframe confirmation.
   */
  private async getMarketReading(symbol: string) {
    const cached = this.readingCache.get(symbol);
    const now = Date.now();
    if (cached && now - cached.ts < this.READING_TTL_MS) return cached;

    try {
      const klines = await this.client.getKlines(symbol, "5m", 100);
      if (!klines || klines.close.length < 20) return cached ?? null;

      const { high, low, close, volume } = klines;
      const lastClose = close[close.length - 1];
      if (!lastClose) return cached ?? null;

      // ATR% (backward-looking)
      const atrValue = ATR.calculate(high, low, close, 14);
      const atrPct = atrValue / lastClose;

      // GARCH(1,1) one-step-ahead forecast volatility (forward-looking)
      const returns: number[] = [];
      for (let i = 1; i < close.length; i++) {
        if (close[i - 1] > 0) returns.push((close[i] - close[i - 1]) / close[i - 1]);
      }
      const garch = new GARCH11();
      garch.fit(returns);
      const garchPct = garch.latest_variance ? Math.sqrt(garch.latest_variance) : atrPct;

      // Take the more cautious of the two readings — react to whichever signal is more concerned
      const volPct = Math.max(atrPct, garchPct);

      // Volume-climax ratio: current candle volume vs recent average (capitulation detector)
      let volumeClimaxRatio = 1;
      if (volume && volume.length >= 20) {
        const recentAvg = volume.slice(-21, -1).reduce((a, b) => a + b, 0) / 20;
        const lastVol = volume[volume.length - 1];
        volumeClimaxRatio = recentAvg > 0 ? lastVol / recentAvg : 1;
      }

      // Cheap multi-timeframe trend direction from the last 3 candle closes
      const tail = close.slice(-4);
      let candleTrendDir = 0;
      if (tail.length >= 4) {
        const up = tail[3] > tail[2] && tail[2] > tail[1];
        const down = tail[3] < tail[2] && tail[2] < tail[1];
        candleTrendDir = up ? 1 : down ? -1 : 0;
      }

      const reading = { ts: now, atrPct, garchPct, volPct, volumeClimaxRatio, candleTrendDir };
      this.readingCache.set(symbol, reading);
      return reading;
    } catch {
      return cached ?? null;
    }
  }

  /** Public accessor used by the scanner to build the AdaptiveExitEngine's context each tick. */
  async getContext(symbol: string): Promise<{ atrPct: number | null; volumeClimaxRatio: number; candleTrendDir: number }> {
    const reading = await this.getMarketReading(symbol);
    if (!reading) return { atrPct: null, volumeClimaxRatio: 1, candleTrendDir: 0 };
    return { atrPct: reading.volPct, volumeClimaxRatio: reading.volumeClimaxRatio, candleTrendDir: reading.candleTrendDir };
  }

  /**
   * Fraction (0..1) of other *filled* positions in the same correlation group
   * that are currently in loss, alongside this order. 0 if this symbol has no
   * meaningful group, or it's the only open position in its group.
   */
  getCorrelationStress(order: Position, allOrders: Position[]): number {
    const group = this.corrMgr.getGroup(order.symbol);
    if (group === "other") return 0;
    const groupOrders = allOrders.filter(
      (o) => o.status === "filled" && this.corrMgr.getGroup(o.symbol) === group
    );
    if (groupOrders.length <= 1) return 0;
    const losing = groupOrders.filter((o) => (o.pnl_pct ?? 0) < 0).length;
    return losing / groupOrders.length;
  }

  /**
   * Throttled, TWICE-CONFIRMED recheck of whether the order-flow imbalance that supported
   * the original trade direction has flipped hard against it. Requiring the flip to persist
   * across two consecutive throttled checks (~20s apart) makes this resistant to a single
   * spoofed/faked orderbook wall rather than a momentary, possibly manipulated, snapshot.
   */
  async checkSignalInvalidated(order: Position): Promise<{ invalidated: boolean; reason?: string }> {
    const now = Date.now();
    const cached = this.invalidationCache.get(order.id);
    if (cached && now - cached.ts < this.INVALIDATION_TTL_MS) {
      return { invalidated: cached.invalidated, reason: cached.reason };
    }

    try {
      const ob = await this.client.getOrderbook(order.symbol, 50);
      if (!ob || !ob.bids?.length || !ob.asks?.length) {
        this.invalidationCache.set(order.id, { ts: now, invalidated: false, pendingConfirm: false });
        return { invalidated: false };
      }

      const currentPrice = order.current_price || order.entry_price;
      const { imbalance } = this.flow.analyze(ob.bids, ob.asks, currentPrice);

      let flipped = false;
      let reason: string | undefined;

      if (order.action === "buy" && imbalance <= -this.IMBALANCE_FLIP_THRESHOLD) {
        flipped = true;
        reason = `اوردربوک برخلاف خرید چرخید (عدم تعادل ${(imbalance * 100).toFixed(1)}٪ به نفع فروشندگان)`;
      } else if (order.action === "sell" && imbalance >= this.IMBALANCE_FLIP_THRESHOLD) {
        flipped = true;
        reason = `اوردربوک برخلاف فروش چرخید (عدم تعادل ${(imbalance * 100).toFixed(1)}٪ به نفع خریداران)`;
      }

      const wasPending = cached?.pendingConfirm ?? false;

      if (flipped && wasPending) {
        // Confirmed on two consecutive throttled checks — treat as a real invalidation.
        this.invalidationCache.set(order.id, { ts: now, invalidated: true, reason, pendingConfirm: true });
        return { invalidated: true, reason };
      } else if (flipped) {
        // First sighting — wait for a second confirmation before acting (spoof resistance).
        this.invalidationCache.set(order.id, { ts: now, invalidated: false, pendingConfirm: true });
        return { invalidated: false };
      } else {
        this.invalidationCache.set(order.id, { ts: now, invalidated: false, pendingConfirm: false });
        return { invalidated: false };
      }
    } catch {
      const result = cached ? { invalidated: cached.invalidated, reason: cached.reason } : { invalidated: false };
      return result;
    }
  }
}
