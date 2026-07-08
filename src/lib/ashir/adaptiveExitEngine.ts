/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { Position } from "./types";

export interface TrailTier {
  profitPct: number;
  trailPct: number;
}

export interface PartialCutTier {
  /** Loss ratio (0-1, fraction of distance to hard stop) at which this tier fires */
  lossRatio: number;
  /** Fraction (0-1) of the *current* remaining size to cut when this tier is reached */
  cutFraction: number;
}

export interface AdaptiveExitConfig {
  trailingEnabled: boolean;
  trailTiers: TrailTier[];

  earlyExitEnabled: boolean;
  earlyExitMinLossRatio: number;
  momentumZThreshold: number;
  confirmTicks: number;
  windowSize: number;

  partialCutEnabled: boolean;
  /** Ordered, ascending list of partial-cut tiers — fires once per tier, in order */
  partialCutTiers: PartialCutTier[];

  baselineAtrPct: number;

  /** Require the recent 5m-candle trend direction to agree with tick momentum before a full early exit fires */
  multiTimeframeConfirmEnabled: boolean;
  /** Pause (skip confirming) an early exit for one tick if a volume-climax candle is detected — likely capitulation/exhaustion, not a clean continuation */
  volumeClimaxPauseEnabled: boolean;
  volumeClimaxRatioThreshold: number;
}

export const DEFAULT_ADAPTIVE_EXIT_CONFIG: AdaptiveExitConfig = {
  trailingEnabled: true,
  trailTiers: [
    { profitPct: 0.008, trailPct: 0.006 },
    { profitPct: 0.015, trailPct: 0.004 },
    { profitPct: 0.030, trailPct: 0.0025 },
    { profitPct: 0.050, trailPct: 0.0015 },
  ],
  earlyExitEnabled: true,
  earlyExitMinLossRatio: 0.45,
  momentumZThreshold: 1.0,
  confirmTicks: 4,
  windowSize: 20,
  partialCutEnabled: true,
  partialCutTiers: [
    { lossRatio: 0.25, cutFraction: 0.25 },
    { lossRatio: 0.38, cutFraction: 0.30 },
  ],
  baselineAtrPct: 0.01,
  multiTimeframeConfirmEnabled: true,
  volumeClimaxPauseEnabled: true,
  volumeClimaxRatioThreshold: 3.0,
};

export interface MarketPressureContext {
  /** Blended ATR/GARCH-forecast volatility as a fraction of price */
  atrPct?: number;
  /** 0 (no stress) .. 1 (all correlated positions currently losing) sector/correlation stress level */
  correlationStress?: number;
  signalInvalidated?: boolean;
  invalidationReason?: string;
  /** Current-candle volume vs recent average (>~3 often marks a capitulation/exhaustion spike) */
  volumeClimaxRatio?: number;
  /** -1/0/+1 recent 5m-candle trend direction, for a cheap multi-timeframe confirmation check */
  candleTrendDir?: number;
}

interface OrderTrackState {
  prices: number[];
  peak: number;
  confirm: number;
  activeTierPct: number | null;
  partialCutsDone: number; // how many partial-cut tiers have already fired, in order
}

export interface ExitDecision {
  newStopLoss?: number;
  trailTierChanged?: boolean;

  shouldEarlyExit?: boolean;
  earlyExitReason?: string;

  shouldPartialCut?: boolean;
  partialCutFraction?: number;
  partialCutReason?: string;

  debug?: { lossRatio?: number; momentumZ?: number; confirm?: number; effZThreshold?: number; effConfirmTicks?: number; volRatio?: number };
}

export class AdaptiveExitEngine {
  private state = new Map<string, OrderTrackState>();
  private cfg: AdaptiveExitConfig;

  constructor(cfg: Partial<AdaptiveExitConfig> = {}) {
    this.cfg = { ...DEFAULT_ADAPTIVE_EXIT_CONFIG, ...cfg };
  }

  register(order: Position) {
    if (!this.state.has(order.id)) {
      this.state.set(order.id, { prices: [order.entry_price], peak: order.entry_price, confirm: 0, activeTierPct: null, partialCutsDone: 0 });
    }
  }

  clear(orderId: string) {
    this.state.delete(orderId);
  }

  evaluate(order: Position, livePrice: number, pnlPct: number, context: MarketPressureContext = {}): ExitDecision {
    const isBuy = order.action === "buy";
    let st = this.state.get(order.id);
    if (!st) {
      st = { prices: [order.entry_price], peak: order.entry_price, confirm: 0, activeTierPct: null, partialCutsDone: 0 };
      this.state.set(order.id, st);
    }

    st.prices.push(livePrice);
    if (st.prices.length > this.cfg.windowSize) st.prices.shift();
    st.peak = isBuy ? Math.max(st.peak, livePrice) : Math.min(st.peak, livePrice);

    const decision: ExitDecision = {};
    const leverage = order.leverage || 1;
    const pricePct = pnlPct / 100 / leverage;

    // ---- 0) Signal invalidation — highest priority, overrides everything ----
    if (context.signalInvalidated) {
      decision.shouldEarlyExit = true;
      decision.earlyExitReason = `ابطال سیگنال ورود${context.invalidationReason ? ` (${context.invalidationReason})` : ""} — مبنای فنی معامله دیگر برقرار نیست`;
      return decision;
    }

    // ---- 1) Profit-lock trailing stop ----
    if (this.cfg.trailingEnabled && pricePct > 0) {
      const tierPct = this.pickTrailTier(pricePct);
      if (tierPct !== null) {
        const candidateStop = isBuy ? st.peak * (1 - tierPct) : st.peak * (1 + tierPct);
        const improves = isBuy ? candidateStop > order.stop_loss : candidateStop < order.stop_loss;
        if (improves) {
          decision.newStopLoss = candidateStop;
          decision.trailTierChanged = st.activeTierPct !== tierPct;
          st.activeTierPct = tierPct;
        }
      }
    }

    // ---- 2..8) Loss-pressure handling ----
    if (pricePct < 0 && st.prices.length >= 5) {
      const lossRatio = this.lossRatio(order, livePrice);

      // Volatility scaling (ATR/GARCH blend): choppier/riskier markets need stronger confirmation
      const volRatio = context.atrPct && context.atrPct > 0 ? context.atrPct / this.cfg.baselineAtrPct : 1;
      const volFactor = Math.min(1.8, Math.max(0.6, volRatio));

      // Correlation/sector stress: whole-group bleeding is a stronger, more trustworthy signal
      const stress = Math.min(1, Math.max(0, context.correlationStress ?? 0));
      const stressFactor = 1 - 0.35 * stress;

      // Confidence-scaled sensitivity: a trade that entered on a weaker signal (lower score)
      // gets cut faster — it had less margin for error to begin with.
      const entryScore = order.estimated_win_probability ?? order.score ?? 0.75;
      const confidenceFactor = Math.max(0.75, Math.min(1.25, 1.25 - (entryScore - 0.5)));

      const effZThreshold = this.cfg.momentumZThreshold * volFactor * stressFactor;
      const effConfirmTicks = Math.max(2, Math.round(this.cfg.confirmTicks * volFactor * stressFactor * confidenceFactor));
      const effMinLossRatio = Math.max(0.15, this.cfg.earlyExitMinLossRatio * stressFactor * confidenceFactor);

      // Multi-stage partial de-risking: fires each tier at most once, in ascending order
      if (this.cfg.partialCutEnabled && st.partialCutsDone < this.cfg.partialCutTiers.length) {
        const nextTier = this.cfg.partialCutTiers[st.partialCutsDone];
        if (lossRatio >= nextTier.lossRatio) {
          st.partialCutsDone += 1;
          decision.shouldPartialCut = true;
          decision.partialCutFraction = nextTier.cutFraction;
          decision.partialCutReason = `کاهش حجم پله‌ای مرحله ${st.partialCutsDone} (ضرر ${(lossRatio * 100).toFixed(0)}٪ فاصله تا حد ضرر — کاهش ریسک بدون بستن کامل)`;
        }
      }

      // Full early exit: requires deeper loss + confirmed, decisive, robust-statistic
      // momentum against the position, optionally gated by multi-timeframe agreement
      // and paused for one tick on a volume-climax (likely capitulation) candle.
      if (lossRatio >= effMinLossRatio) {
        const z = this.momentumRobustZ(st.prices, isBuy);
        const priorPrices = st.prices.slice(0, -1);
        const extendingAgainstPosition = isBuy
          ? livePrice <= Math.min(...priorPrices)
          : livePrice >= Math.max(...priorPrices);

        const isVolumeClimax = this.cfg.volumeClimaxPauseEnabled && (context.volumeClimaxRatio ?? 1) >= this.cfg.volumeClimaxRatioThreshold;
        const adverseDir = isBuy ? -1 : 1;
        const timeframeAgrees = !this.cfg.multiTimeframeConfirmEnabled || (context.candleTrendDir ?? 0) === 0 || (context.candleTrendDir ?? 0) === adverseDir;

        if (z >= effZThreshold && extendingAgainstPosition && !isVolumeClimax && timeframeAgrees) {
          st.confirm += 1;
        } else {
          st.confirm = Math.max(0, st.confirm - 1);
        }

        decision.debug = { lossRatio, momentumZ: z, confirm: st.confirm, effZThreshold, effConfirmTicks, volRatio };

        if (st.confirm >= effConfirmTicks) {
          const notes: string[] = [];
          if (stress > 0.5) notes.push("فشار همبستگی گروهی بالا");
          if (confidenceFactor > 1) notes.push("سیگنال ورود از ابتدا ضعیف‌تر بود");
          const noteStr = notes.length ? ` | ${notes.join(" | ")}` : "";
          decision.shouldEarlyExit = true;
          decision.earlyExitReason = `خروج هوشمند زودهنگام (ادامه‌دار بودن روند ضرر تأیید شد، پیشرفت ${(lossRatio * 100).toFixed(0)}٪ تا حد ضرر${noteStr})`;
        }
      } else {
        st.confirm = 0;
      }
    } else if (pricePct >= 0) {
      st.confirm = 0;
    }

    return decision;
  }

  private pickTrailTier(pricePct: number): number | null {
    let selected: number | null = null;
    for (const t of this.cfg.trailTiers) {
      if (pricePct >= t.profitPct) selected = t.trailPct;
    }
    return selected;
  }

  private lossRatio(order: Position, livePrice: number): number {
    const isBuy = order.action === "buy";
    const totalDist = isBuy ? order.entry_price - order.stop_loss : order.stop_loss - order.entry_price;
    if (totalDist <= 0) return 0;
    const covered = isBuy ? order.entry_price - livePrice : livePrice - order.entry_price;
    return Math.max(0, covered / totalDist);
  }

  /**
   * Robust (median/MAD-based) z-score of recent momentum in the adverse direction.
   * Using the median and Median Absolute Deviation instead of mean/std makes this
   * resistant to a single outlier tick (a wick or a bad print) skewing the estimate.
   */
  private momentumRobustZ(prices: number[], isBuy: boolean): number {
    if (prices.length < 4) return 0;
    const rets: number[] = [];
    for (let i = 1; i < prices.length; i++) {
      rets.push((prices[i] - prices[i - 1]) / prices[i - 1]);
    }

    const sorted = [...rets].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const absDevs = rets.map((r) => Math.abs(r - median)).sort((a, b) => a - b);
    const mad = absDevs[Math.floor(absDevs.length / 2)] || 1e-9;
    // 1.4826 scales MAD to be comparable to a standard deviation for normally distributed data
    const robustSd = Math.max(mad * 1.4826, 1e-9);

    const recentSlice = rets.slice(-Math.max(3, Math.floor(rets.length / 2)));
    const recentMedian = [...recentSlice].sort((a, b) => a - b)[Math.floor(recentSlice.length / 2)];

    const direction = isBuy ? -1 : 1;
    return (direction * recentMedian) / robustSd;
  }
}
