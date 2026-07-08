/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export class MLOptimizer {
  private tradeHistory: { features: Record<string, number>; action: number; result: number }[] = [];
  private weights: Record<string, number> = {
    orderflow: 0.22,
    vol_regime: 0.18,
    liquidity: 0.15,
    funding: 0.12,
    correlation: 0.08,
    time_sniper: 0.15,
    volume_surge: 0.1,
  };
  private learningRate = 0.08;
  private modelTrained = false;
  private lastTraining = 0;

  // 🎯 Filter Attribution: real, per-filter (of the 14 individual physical/statistical
  // layers) win/loss tracking — NOT the same as the 7 broad `weights` categories above.
  // This answers "does this specific filter actually correlate with winning trades?" so the
  // win-probability gate's filter-agreement term can be reliability-weighted instead of a
  // naive headcount (a filter that's right 80% of the time should count more than one that's
  // right 52% of the time).
  private filterStats: Record<string, { wins: number; losses: number }> = {};

  /** Call once per closed trade with the set of filters that PASSED (agreed with the trade's direction) at entry. */
  recordFilterOutcome(passedFilterKeys: string[] | undefined, result: "win" | "loss") {
    if (!passedFilterKeys || passedFilterKeys.length === 0) return;
    for (const key of passedFilterKeys) {
      if (!this.filterStats[key]) this.filterStats[key] = { wins: 0, losses: 0 };
      if (result === "win") this.filterStats[key].wins += 1;
      else this.filterStats[key].losses += 1;
    }
  }

  /** Reliability (0-1 win-rate) of a single filter. Returns a neutral 0.55 prior until enough samples exist (avoids over-trusting noise from a handful of trades). */
  getFilterReliability(key: string): number {
    const s = this.filterStats[key];
    if (!s) return 0.55;
    const total = s.wins + s.losses;
    if (total < 8) return 0.55; // not enough samples yet — stay neutral
    return s.wins / total;
  }

  getAllFilterStats() {
    return this.filterStats;
  }

  /** Full internal state, for persistence across restarts. */
  exportState() {
    return {
      weights: this.weights,
      filterStats: this.filterStats,
      tradeHistory: this.tradeHistory.slice(-200),
      modelTrained: this.modelTrained,
      lastTraining: this.lastTraining,
    };
  }

  importState(state: any) {
    if (!state) return;
    if (state.weights) this.weights = state.weights;
    if (state.filterStats) this.filterStats = state.filterStats;
    if (state.tradeHistory) this.tradeHistory = state.tradeHistory;
    if (state.modelTrained !== undefined) this.modelTrained = state.modelTrained;
    if (state.lastTraining !== undefined) this.lastTraining = state.lastTraining;
  }

  recordTrade(subSignals: any, action: string, result: string) {
    if (!subSignals) return;
    
    // Extract actual numeric scores
    const features: Record<string, number> = {
      orderflow: subSignals.orderflow?.score ?? 0.5,
      vol_regime: subSignals.vol_regime?.score ?? 0.5,
      liquidity: subSignals.liquidity?.score ?? 0.5,
      funding: subSignals.funding?.score ?? 0.5,
      correlation: subSignals.correlation?.score ?? 0.5,
      time_sniper: subSignals.time_sniper?.score ?? 0.5,
      volume_surge: subSignals.volume_surge?.score ?? 0.5,
    };

    this.tradeHistory.push({
      features,
      action: action === "buy" ? 1 : 0,
      result: result === "win" ? 1 : 0,
    });

    if (this.tradeHistory.length > 200) this.tradeHistory.shift();
    
    // Auto-trigger learning model update on new record
    this.train();
  }

  train() {
    if (this.tradeHistory.length < 2) return false;

    try {
      // Delta rule adjustment: iterate over the trade history and apply gradient updates to weights
      const nextWeights = { ...this.weights };

      for (const trade of this.tradeHistory) {
        const error = trade.result === 1 ? 0.5 : -0.5; // Win (+0.5 gradient support), Loss (-0.5 penalty)

        for (const [key, weight] of Object.entries(nextWeights)) {
          const score = trade.features[key] ?? 0.5;
          // deviation from neutral (0.5 is neutral score)
          const deviation = score - 0.5;
          
          // Apply weight delta
          nextWeights[key] = Math.max(0.04, Math.min(0.40, weight + this.learningRate * deviation * error));
        }
      }

      // Re-normalize weights so they sum exactly to 1.0
      let totalWeight = 0;
      for (const w of Object.values(nextWeights)) {
        totalWeight += w;
      }
      
      if (totalWeight > 0) {
        for (const key of Object.keys(nextWeights)) {
          this.weights[key] = Math.round((nextWeights[key] / totalWeight) * 1000) / 1000;
        }
      }

      this.modelTrained = true;
      this.lastTraining = Date.now();
      return true;
    } catch (e) {
      console.error("[MLOptimizer] Error in model weight optimization training:", e);
      return false;
    }
  }

  getWeights() {
    return this.weights;
  }

  predictConfidence(subSignals: any) {
    if (!subSignals) return 0.5;
    
    let weightedSum = 0;
    let totalWeight = 0;

    for (const [key, weight] of Object.entries(this.weights)) {
      const score = subSignals[key]?.score ?? 0.5;
      weightedSum += score * weight;
      totalWeight += weight;
    }

    return totalWeight > 0 ? (weightedSum / totalWeight) : 0.5;
  }
}
