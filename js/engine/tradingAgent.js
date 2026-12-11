/**
 * Autonomous Multi-Crypto No-Loss Trading Agent.
 * Zero external dependencies; works identically in Node.js 22+ and modern browsers.
 */

import { PriceFeed, DEFAULT_ASSETS } from './priceFeed.js';
import { Portfolio, createId } from './portfolio.js';
import { computeMarketIndicators, evaluateAssetStrategy } from './strategy.js';

export { DEFAULT_ASSETS };

export const DEFAULT_CONFIG = Object.freeze({
  initialBalance: 10000,       // Starting USDT balance
  feeRate: 0.001,              // 0.1% per trade
  minProfitPct: 0.012,         // 1.2% net minimum profit after fees before selling allowed
  trailingStopPct: 0.004,      // 0.4% pullback from peak triggers trailing take-profit
  tradeSizePct: 0.12,          // 12% of initial/available balance per entry tranche
  maxAllocationPerCoin: 0.25,  // Max 25% of total equity in a single coin
  minCashReservePct: 0.15,     // Always keep at least 15% cash reserve for DCA/safety
  dipThresholdPct: 0.008,      // 0.8% drop below SMA triggers buy signal
  rsiBuyThreshold: 44,         // RSI <= 44 favors buying
  dcaDropPct: 0.025,           // 2.5% drop below avg entry triggers DCA safety buy
  maxDcaOrders: 3,             // Max 3 DCA buys per position
  pollIntervalMs: 4000,        // Tick interval in ms
  feedMode: 'auto'             // 'auto' (live API w/ sim fallback) | 'live' | 'sim'
});

const MAX_EQUITY_HISTORY = 200;
const MAX_LOGS = 100;

/**
 * Clamp a number into [min, max] if finite, otherwise return fallback.
 */
function clampNumber(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

/**
 * Validate and merge partial config overrides onto a base config.
 * @param {object} base
 * @param {object} [partial]
 */
function mergeValidatedConfig(base, partial = {}) {
  if (!partial || typeof partial !== 'object') {
    return { ...base };
  }

  const next = { ...base };
  if ('initialBalance' in partial) {
    next.initialBalance = clampNumber(partial.initialBalance, 100, 1e9, base.initialBalance);
  }
  if ('feeRate' in partial) {
    next.feeRate = clampNumber(partial.feeRate, 0, 0.05, base.feeRate);
  }
  if ('minProfitPct' in partial) {
    // Strictly positive to uphold the No-Loss-Sell invariant
    next.minProfitPct = clampNumber(partial.minProfitPct, 0.001, 0.5, base.minProfitPct);
  }
  if ('trailingStopPct' in partial) {
    next.trailingStopPct = clampNumber(partial.trailingStopPct, 0.0005, 0.25, base.trailingStopPct);
  }
  if ('tradeSizePct' in partial) {
    next.tradeSizePct = clampNumber(partial.tradeSizePct, 0.01, 0.5, base.tradeSizePct);
  }
  if ('maxAllocationPerCoin' in partial) {
    next.maxAllocationPerCoin = clampNumber(partial.maxAllocationPerCoin, 0.05, 1.0, base.maxAllocationPerCoin);
  }
  if ('minCashReservePct' in partial) {
    next.minCashReservePct = clampNumber(partial.minCashReservePct, 0, 0.8, base.minCashReservePct);
  }
  if ('dipThresholdPct' in partial) {
    next.dipThresholdPct = clampNumber(partial.dipThresholdPct, 0.001, 0.2, base.dipThresholdPct);
  }
  if ('rsiBuyThreshold' in partial) {
    next.rsiBuyThreshold = clampNumber(partial.rsiBuyThreshold, 10, 70, base.rsiBuyThreshold);
  }
  if ('dcaDropPct' in partial) {
    next.dcaDropPct = clampNumber(partial.dcaDropPct, 0.005, 0.3, base.dcaDropPct);
  }
  if ('maxDcaOrders' in partial) {
    next.maxDcaOrders = Math.round(clampNumber(partial.maxDcaOrders, 0, 10, base.maxDcaOrders));
  }
  if ('pollIntervalMs' in partial) {
    next.pollIntervalMs = Math.round(clampNumber(partial.pollIntervalMs, 500, 60000, base.pollIntervalMs));
  }
  if ('feedMode' in partial && ['auto', 'live', 'sim'].includes(partial.feedMode)) {
    next.feedMode = partial.feedMode;
  }

  return next;
}

export class TradingAgent {
  /**
   * @param {Partial<typeof DEFAULT_CONFIG>} [configOverrides={}]
   * @param {object|null} [savedState=null]
   * @param {object} [options={}] Optional engine hooks (fetchImpl, seed, timeoutMs, liveRetryCooldownMs, assets)
   */
  constructor(configOverrides = {}, savedState = null, options = {}) {
    this._options = { ...options };
    this.assets = (options.assets || DEFAULT_ASSETS).map((a) => ({ ...a }));

    const baseConfig = savedState?.config
      ? mergeValidatedConfig(DEFAULT_CONFIG, savedState.config)
      : { ...DEFAULT_CONFIG };
    this.config = mergeValidatedConfig(baseConfig, configOverrides);

    this.running = false;
    this.tickCount = 0;
    this.lastUpdated = new Date().toISOString();
    this.feedSource = 'simulator';
    this.feedStatus = 'simulated';

    this._timer = null;
    this._pendingTick = null;
    this._epoch = 0;
    this._lastGuardTicks = new Map();
    this._lastErrorLogTick = -100;

    this._priceFeed = new PriceFeed({
      assets: this.assets,
      feedMode: this.config.feedMode,
      fetchImpl: options.fetchImpl,
      seed: options.seed,
      timeoutMs: options.timeoutMs,
      liveRetryCooldownMs: options.liveRetryCooldownMs
    });

    this._portfolio = new Portfolio({
      initialBalance: this.config.initialBalance,
      feeRate: this.config.feeRate,
      minProfitPct: this.config.minProfitPct
    });

    /** @type {Array<object>} */
    this.markets = [];
    /** @type {Array<object>} */
    this.equityHistory = [];
    /** @type {Array<object>} */
    this.logs = [];

    if (savedState && typeof savedState === 'object') {
      this._restoreFromSavedState(savedState);
      // Re-apply explicit configOverrides on top of restored state
      if (configOverrides && Object.keys(configOverrides).length > 0) {
        this.config = mergeValidatedConfig(this.config, configOverrides);
        this._portfolio.updateParameters({
          feeRate: this.config.feeRate,
          minProfitPct: this.config.minProfitPct
        });
        this._priceFeed.setFeedMode(this.config.feedMode);
      }
    } else {
      this._buildInitialMarketsSnapshot();
      this._recordEquitySnapshot(this.lastUpdated);
      this._addLog(
        'info',
        null,
        `Trading agent initialized with $${this.config.initialBalance.toFixed(2)} USDT (No-Loss Guardrail active, min net profit ${(this.config.minProfitPct * 100).toFixed(2)}%)`,
        this.lastUpdated
      );
    }
  }

  /**
   * Reconstruct a TradingAgent instance from exported or snapshot state.
   * @param {object} state
   * @param {Partial<typeof DEFAULT_CONFIG>} [configOverrides={}]
   * @param {object} [options={}]
   * @returns {TradingAgent}
   */
  static fromState(state, configOverrides = {}, options = {}) {
    return new TradingAgent(configOverrides, state, options);
  }

  /**
   * Concurrency-safe tick execution.
   * Prevents overlapping async ticks from double-executing trades.
   * @returns {Promise<ReturnType<TradingAgent['getState']>>}
   */
  async tick() {
    if (this._pendingTick) {
      return this._pendingTick;
    }

    const epochAtStart = this._epoch;
    this._pendingTick = this._executeTick(epochAtStart).finally(() => {
      this._pendingTick = null;
    });
    return this._pendingTick;
  }

  async _executeTick(epochAtStart) {
    const feedSnapshot = await this._priceFeed.fetchPrices(this.config.feedMode);

    // If reset() happened while awaiting async network fetch, discard stale tick
    if (epochAtStart !== this._epoch) {
      return this.getState();
    }

    const nowIso = new Date().toISOString();
    this.tickCount += 1;
    this.lastUpdated = nowIso;
    this.feedSource = feedSnapshot.feedSource;
    this.feedStatus = feedSnapshot.feedStatus;

    if (this.feedStatus === 'error' && this.tickCount - this._lastErrorLogTick >= 3) {
      this._lastErrorLogTick = this.tickCount;
      this._addLog(
        'warn',
        null,
        'Live price feeds unreachable in strict live mode; holding last known prices',
        nowIso
      );
    }

    const priceMap = this._extractPriceMap(feedSnapshot.quotes);

    // Precompute indicators for every asset
    const indicatorsBySymbol = new Map();
    for (const asset of this.assets) {
      const quote = feedSnapshot.quotes[asset.symbol];
      if (!quote) continue;
      indicatorsBySymbol.set(asset.symbol, computeMarketIndicators(quote));
    }

    // Evaluate held positions first (so profitable SELLs free up cash before new BUYs)
    // Then evaluate unheld assets ordered by strongest dip / lowest RSI opportunity
    const heldAssets = [];
    const watchAssets = [];
    for (const asset of this.assets) {
      if (this._portfolio.hasPosition(asset.symbol)) {
        heldAssets.push(asset);
      } else {
        watchAssets.push(asset);
      }
    }

    watchAssets.sort((a, b) => {
      const indA = indicatorsBySymbol.get(a.symbol);
      const indB = indicatorsBySymbol.get(b.symbol);
      const scoreA = (indA?.deviationRatio ?? 0) * 100 + ((indA?.rsi ?? 50) - 50) * 0.1;
      const scoreB = (indB?.deviationRatio ?? 0) * 100 + ((indB?.rsi ?? 50) - 50) * 0.1;
      return scoreA - scoreB;
    });

    const evalOrder = [...heldAssets, ...watchAssets];
    const signalsBySymbol = new Map();

    // Only execute trades if feedStatus is healthy ('live' or 'simulated')
    const canTrade = this.feedStatus !== 'error';

    for (const asset of evalOrder) {
      const quote = feedSnapshot.quotes[asset.symbol];
      const indicators = indicatorsBySymbol.get(asset.symbol);
      if (!quote || !indicators) continue;

      const summaryNow = this._portfolio.getSummary(priceMap);
      const position = this._portfolio.getPosition(asset.symbol);
      const lastGuardTick = this._lastGuardTicks.get(asset.symbol) ?? -100;

      const decision = evaluateAssetStrategy({
        asset,
        quote,
        indicators,
        position,
        portfolio: this._portfolio,
        config: this.config,
        totalEquity: summaryNow.totalEquity,
        openPositionCount: this._portfolio.positions.size,
        tickCount: this.tickCount,
        lastGuardTick
      });

      if (decision.trailingUpdate && position) {
        this._portfolio.updateTrailing(asset.symbol, decision.trailingUpdate);
      }

      if (decision.guardrailTriggered) {
        this._portfolio.recordBlockedLossSell();
        this._lastGuardTicks.set(asset.symbol, this.tickCount);
        this._addLog('guard', asset.symbol, decision.signalReason, nowIso);
      }

      if (canTrade && decision.action === 'SELL') {
        const result = this._portfolio.sell(asset.symbol, quote.price, {
          reason: decision.signalReason,
          timestamp: nowIso
        });
        if (result.executed) {
          this._lastGuardTicks.delete(asset.symbol);
          this._addLog(
            'sell',
            asset.symbol,
            `SELL ${asset.symbol} @ $${quote.price} | Net Profit +$${result.trade.realizedPnl.toFixed(2)} (+${result.trade.realizedPnlPct.toFixed(2)}%) — ${decision.signalReason}`,
            nowIso
          );
        } else if (result.blocked) {
          this._lastGuardTicks.set(asset.symbol, this.tickCount);
          this._addLog('guard', asset.symbol, result.reason, nowIso);
          decision.signal = 'HOLD_WAIT';
          decision.signalReason = result.reason;
        }
      } else if (canTrade && (decision.action === 'BUY' || decision.action === 'DCA')) {
        const isDca = decision.action === 'DCA';
        const result = this._portfolio.buy(
          asset.symbol,
          asset.name,
          quote.price,
          decision.amountUsdt,
          {
            isDca,
            reason: decision.signalReason,
            timestamp: nowIso
          }
        );
        if (result.executed) {
          this._addLog(
            'buy',
            asset.symbol,
            `${isDca ? 'DCA' : 'BUY'} ${asset.symbol} @ $${quote.price} ($${(result.trade.notional + result.trade.fee).toFixed(2)} USDT) — ${decision.signalReason}`,
            nowIso
          );
        }
      }

      signalsBySymbol.set(asset.symbol, {
        signal: decision.signal,
        signalReason: decision.signalReason
      });
    }

    // Rebuild canonical-order markets array matching contract.md
    this.markets = this.assets.map((asset) => {
      const quote = feedSnapshot.quotes[asset.symbol];
      const indicators = indicatorsBySymbol.get(asset.symbol);
      const sig = signalsBySymbol.get(asset.symbol) || { signal: 'WATCH', signalReason: 'Monitoring' };
      return {
        symbol: asset.symbol,
        name: asset.name,
        price: quote.price,
        prevPrice: quote.prevPrice,
        change24hPct: quote.change24hPct,
        sma: indicators.sma,
        rsi: indicators.rsi,
        deviationPct: indicators.deviationPct,
        signal: sig.signal,
        signalReason: sig.signalReason,
        history: quote.history.slice(-40)
      };
    });

    this._recordEquitySnapshot(nowIso, priceMap);
    return this.getState();
  }

  /**
   * Start autonomous polling timer (no-op if already running).
   */
  start() {
    if (this.running) {
      return this.getState();
    }
    this.running = true;
    this._addLog('info', null, `Agent started (poll interval ${this.config.pollIntervalMs}ms, feedMode: ${this.config.feedMode})`);
    this._startTimer();
    return this.getState();
  }

  /**
   * Pause autonomous polling timer.
   */
  pause() {
    const wasRunning = this.running;
    this.running = false;
    this._stopTimer();
    if (wasRunning) {
      this._addLog('info', null, 'Agent paused');
    }
    return this.getState();
  }

  /**
   * Merge validated config updates and update interval timer if running.
   * @param {Partial<typeof DEFAULT_CONFIG>} partialConfig
   */
  updateConfig(partialConfig = {}) {
    const prevInterval = this.config.pollIntervalMs;
    const prevFeedMode = this.config.feedMode;
    const prevInitialBalance = this.config.initialBalance;

    this.config = mergeValidatedConfig(this.config, partialConfig);

    // Keep initialBalance locked once trades exist until reset() is invoked
    if (this._portfolio.totalTrades > 0) {
      this.config.initialBalance = prevInitialBalance;
    } else if (this.config.initialBalance !== prevInitialBalance) {
      this._portfolio.reset(this.config.initialBalance);
    }

    this._portfolio.updateParameters({
      feeRate: this.config.feeRate,
      minProfitPct: this.config.minProfitPct
    });

    if (this.config.feedMode !== prevFeedMode) {
      this._priceFeed.setFeedMode(this.config.feedMode);
      this.feedSource = this._priceFeed.feedSource;
      this.feedStatus = this._priceFeed.feedStatus;
    }

    if (this.running && this.config.pollIntervalMs !== prevInterval) {
      this._stopTimer();
      this._startTimer();
    }

    this._addLog(
      'info',
      null,
      `Config updated (minProfit ${(this.config.minProfitPct * 100).toFixed(2)}%, trailing ${(this.config.trailingStopPct * 100).toFixed(2)}%, feedMode: ${this.config.feedMode})`
    );
    return this.getState();
  }

  /**
   * Reset portfolio to a fresh balance, clearing positions, trades, equity history, and logs.
   * @param {number} [newInitialBalance]
   */
  reset(newInitialBalance) {
    this._epoch += 1;
    const balance = Number.isFinite(Number(newInitialBalance)) && Number(newInitialBalance) >= 100
      ? Number(newInitialBalance)
      : this.config.initialBalance;

    this.config = { ...this.config, initialBalance: balance };
    this._portfolio.reset(balance);
    this._portfolio.updateParameters({
      feeRate: this.config.feeRate,
      minProfitPct: this.config.minProfitPct
    });

    this.tickCount = 0;
    this.lastUpdated = new Date().toISOString();
    this._lastGuardTicks.clear();
    this._lastErrorLogTick = -100;
    this.equityHistory = [];
    this.logs = [];

    this._buildInitialMarketsSnapshot();
    this._recordEquitySnapshot(this.lastUpdated);
    this._addLog(
      'info',
      null,
      `Portfolio reset to $${balance.toFixed(2)} USDT`,
      this.lastUpdated
    );
    return this.getState();
  }

  /**
   * Set market price feed mode ('auto' | 'live' | 'sim').
   * @param {'auto'|'live'|'sim'} mode
   */
  setFeedMode(mode) {
    if (!['auto', 'live', 'sim'].includes(mode)) {
      return this.getState();
    }
    this.config = { ...this.config, feedMode: mode };
    this._priceFeed.setFeedMode(mode);
    this.feedSource = this._priceFeed.feedSource;
    this.feedStatus = this._priceFeed.feedStatus;
    this._addLog('info', null, `Feed mode switched to '${mode}'`);
    return this.getState();
  }

  /**
   * Return full serializable state snapshot strictly matching docs/contract.md.
   */
  getState() {
    const feedSnap = this._priceFeed.getSnapshot();
    const priceMap = this._extractPriceMap(feedSnap.quotes);
    const summary = this._portfolio.getSummary(priceMap);
    const positions = this._portfolio.getPositionsSnapshot(priceMap);

    return {
      running: this.running,
      tickCount: this.tickCount,
      lastUpdated: this.lastUpdated,
      feedSource: this.feedSource,
      feedStatus: this.feedStatus,
      config: { ...this.config },
      summary,
      markets: this.markets.map((m) => ({
        ...m,
        history: m.history.slice(-40)
      })),
      positions,
      trades: this._portfolio.getTrades(),
      equityHistory: this.equityHistory.map((e) => ({ ...e })),
      logs: this.logs.map((l) => ({ ...l }))
    };
  }

  /**
   * Export full JSON-serializable state for persistence (data/state.json or localStorage).
   */
  exportState() {
    const state = this.getState();
    return {
      version: 1,
      ...state,
      portfolio: this._portfolio.exportState(),
      priceFeed: this._priceFeed.exportState(),
      lastGuardTicks: Object.fromEntries(this._lastGuardTicks.entries())
    };
  }

  _startTimer() {
    this._stopTimer();
    this._timer = setInterval(() => {
      this.tick().catch(() => {
        // Guard against unhandled timer rejections
      });
    }, this.config.pollIntervalMs);
  }

  _stopTimer() {
    if (this._timer !== null) {
      clearInterval(this._timer);
      this._timer = null;
    }
  }

  _extractPriceMap(quotes) {
    const priceMap = {};
    for (const asset of this.assets) {
      const q = quotes[asset.symbol];
      if (q && Number.isFinite(q.price) && q.price > 0) {
        priceMap[asset.symbol] = q.price;
      }
    }
    return priceMap;
  }

  _buildInitialMarketsSnapshot() {
    const snap = this._priceFeed.getSnapshot();
    this.feedSource = snap.feedSource;
    this.feedStatus = snap.feedStatus;
    const priceMap = this._extractPriceMap(snap.quotes);
    const summary = this._portfolio.getSummary(priceMap);

    this.markets = this.assets.map((asset) => {
      const quote = snap.quotes[asset.symbol];
      const indicators = computeMarketIndicators(quote);
      const position = this._portfolio.getPosition(asset.symbol);
      const preview = evaluateAssetStrategy({
        asset,
        quote,
        indicators,
        position,
        portfolio: this._portfolio,
        config: this.config,
        totalEquity: summary.totalEquity,
        openPositionCount: this._portfolio.positions.size,
        tickCount: this.tickCount,
        lastGuardTick: this.tickCount // avoid passive guard trigger before first tick
      });

      return {
        symbol: asset.symbol,
        name: asset.name,
        price: quote.price,
        prevPrice: quote.prevPrice,
        change24hPct: quote.change24hPct,
        sma: indicators.sma,
        rsi: indicators.rsi,
        deviationPct: indicators.deviationPct,
        signal: preview.signal,
        signalReason: preview.signalReason,
        history: quote.history.slice(-40)
      };
    });
  }

  _recordEquitySnapshot(timestamp, priceMap) {
    const prices = priceMap || this._extractPriceMap(this._priceFeed.getSnapshot().quotes);
    const summary = this._portfolio.getSummary(prices);
    this.equityHistory.push({
      timestamp,
      totalEquity: summary.totalEquity,
      cashBalance: summary.cashBalance,
      holdingsValue: summary.holdingsValue,
      realizedPnl: summary.realizedPnl
    });
    if (this.equityHistory.length > MAX_EQUITY_HISTORY) {
      this.equityHistory = this.equityHistory.slice(-MAX_EQUITY_HISTORY);
    }
  }

  /**
   * @param {'info'|'buy'|'sell'|'guard'|'warn'} level
   * @param {string|null} symbol
   * @param {string} message
   * @param {string} [timestamp]
   */
  _addLog(level, symbol, message, timestamp = new Date().toISOString()) {
    this.logs.unshift({
      id: createId('log'),
      timestamp,
      level,
      symbol,
      message
    });
    if (this.logs.length > MAX_LOGS) {
      this.logs.length = MAX_LOGS;
    }
  }

  _restoreFromSavedState(saved) {
    if (Number.isFinite(saved.tickCount) && saved.tickCount >= 0) {
      this.tickCount = saved.tickCount;
    }
    if (typeof saved.lastUpdated === 'string') {
      this.lastUpdated = saved.lastUpdated;
    }
    if (['binance', 'coingecko', 'kraken', 'simulator'].includes(saved.feedSource)) {
      this.feedSource = saved.feedSource;
    }
    if (['live', 'simulated', 'error'].includes(saved.feedStatus)) {
      this.feedStatus = saved.feedStatus;
    }

    // Restore price feed (supports both exportState() and raw getState() format)
    if (saved.priceFeed) {
      this._priceFeed.restoreState(saved.priceFeed);
    } else if (Array.isArray(saved.markets)) {
      const series = {};
      for (const m of saved.markets) {
        if (!m || !m.symbol) continue;
        series[m.symbol] = {
          price: m.price,
          prevPrice: m.prevPrice,
          change24hPct: m.change24hPct,
          history: m.history
        };
      }
      this._priceFeed.restoreState({
        feedMode: this.config.feedMode,
        feedSource: this.feedSource,
        feedStatus: this.feedStatus,
        series
      });
    }

    // Restore portfolio (supports both exportState() and raw getState() format)
    if (saved.portfolio) {
      this._portfolio.restoreState(saved.portfolio);
    } else if (saved.summary) {
      this._portfolio.restoreState({
        initialBalance: saved.summary.initialBalance,
        cashBalance: saved.summary.cashBalance,
        feeRate: this.config.feeRate,
        minProfitPct: this.config.minProfitPct,
        realizedPnl: saved.summary.realizedPnl,
        totalFeesPaid: saved.summary.totalFeesPaid,
        totalTrades: saved.summary.totalTrades,
        buyCount: saved.summary.buyCount,
        sellCount: saved.summary.sellCount,
        winningSells: saved.summary.sellCount,
        blockedLossSells: saved.summary.blockedLossSells,
        positions: saved.positions || [],
        trades: saved.trades || []
      });
    }

    if (saved.lastGuardTicks && typeof saved.lastGuardTicks === 'object') {
      this._lastGuardTicks = new Map(
        Object.entries(saved.lastGuardTicks).filter(([, v]) => Number.isFinite(v))
      );
    }

    if (Array.isArray(saved.equityHistory) && saved.equityHistory.length > 0) {
      this.equityHistory = saved.equityHistory.slice(-MAX_EQUITY_HISTORY).map((e) => ({ ...e }));
    } else {
      this._recordEquitySnapshot(this.lastUpdated);
    }

    if (Array.isArray(saved.logs)) {
      this.logs = saved.logs.slice(0, MAX_LOGS).map((l) => ({ ...l }));
    }

    if (Array.isArray(saved.markets) && saved.markets.length === this.assets.length) {
      this.markets = saved.markets.map((m) => ({
        ...m,
        history: Array.isArray(m.history) ? m.history.slice(-40) : []
      }));
    } else {
      this._buildInitialMarketsSnapshot();
    }
  }
}
