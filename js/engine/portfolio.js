/**
 * Portfolio & Position Accounting Engine with Hard No-Loss-Sell Guardrail.
 * Zero external dependencies; works in Node.js 22+ and modern browsers.
 */

const MAX_TRADES = 200;

/**
 * Generate a unique trade/log ID compatible with Node.js and all browsers.
 * @param {string} [prefix='trd']
 * @returns {string}
 */
export function createId(prefix = 'trd') {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return `${prefix}_${globalThis.crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
  }
  const ts = Date.now().toString(36);
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${ts}_${rand}`;
}

export class Portfolio {
  /**
   * @param {object} [options]
   * @param {number} [options.initialBalance=10000]
   * @param {number} [options.feeRate=0.001]
   * @param {number} [options.minProfitPct=0.012]
   */
  constructor(options = {}) {
    this.initialBalance = Number.isFinite(options.initialBalance) && options.initialBalance > 0
      ? options.initialBalance
      : 10000;
    this.feeRate = Number.isFinite(options.feeRate) && options.feeRate >= 0
      ? options.feeRate
      : 0.001;
    this.minProfitPct = Number.isFinite(options.minProfitPct) && options.minProfitPct > 0
      ? options.minProfitPct
      : 0.012;

    this.reset(this.initialBalance);
  }

  /**
   * Reset portfolio to fresh starting balance.
   * @param {number} [newInitialBalance]
   */
  reset(newInitialBalance) {
    if (Number.isFinite(newInitialBalance) && newInitialBalance > 0) {
      this.initialBalance = newInitialBalance;
    }
    this.cashBalance = this.initialBalance;
    this.realizedPnl = 0;
    this.totalFeesPaid = 0;
    this.totalTrades = 0;
    this.buyCount = 0;
    this.sellCount = 0;
    this.winningSells = 0;
    this.blockedLossSells = 0;

    /** @type {Map<string, { symbol: string, name: string, quantity: number, avgEntryPrice: number, totalCost: number, totalBuyFees: number, trailingActive: boolean, peakPrice: number, dcaCount: number, openedAt: string }>} */
    this.positions = new Map();
    /** @type {Array<object>} */
    this.trades = [];
  }

  /**
   * Sync feeRate and minProfitPct when user updates config.
   * @param {{ feeRate?: number, minProfitPct?: number }} params
   */
  updateParameters({ feeRate, minProfitPct }) {
    if (Number.isFinite(feeRate) && feeRate >= 0 && feeRate < 0.5) {
      this.feeRate = feeRate;
    }
    if (Number.isFinite(minProfitPct) && minProfitPct > 0 && minProfitPct < 5) {
      this.minProfitPct = minProfitPct;
    }
  }

  /**
   * @param {string} symbol
   */
  getPosition(symbol) {
    return this.positions.get(symbol) || null;
  }

  /**
   * @param {string} symbol
   */
  hasPosition(symbol) {
    return this.positions.has(symbol);
  }

  /**
   * Exact breakeven price where net sell proceeds after sell fee == totalCost (including buy fees).
   * @param {{ quantity: number, totalCost: number }} position
   * @returns {number}
   */
  getBreakevenPrice(position) {
    if (!position || position.quantity <= 0) return 0;
    const denom = position.quantity * (1 - this.feeRate);
    return denom > 0 ? position.totalCost / denom : 0;
  }

  /**
   * Exact minimum profitable target sell price where net proceeds == totalCost * (1 + minProfitPct).
   * @param {{ quantity: number, totalCost: number }} position
   * @returns {number}
   */
  getTargetSellPrice(position) {
    if (!position || position.quantity <= 0) return 0;
    const denom = position.quantity * (1 - this.feeRate);
    return denom > 0 ? (position.totalCost * (1 + this.minProfitPct)) / denom : 0;
  }

  /**
   * Execute a BUY or DCA order spending up to `budgetUsdt` (inclusive of buy fee).
   * Guarantees cashBalance never goes negative.
   *
   * @param {string} symbol
   * @param {string} name
   * @param {number} price
   * @param {number} budgetUsdt Total USDT allocated from cashBalance (notional + fee)
   * @param {object} [meta]
   * @param {boolean} [meta.isDca=false]
   * @param {string} [meta.reason='']
   * @param {string} [meta.timestamp]
   */
  buy(symbol, name, price, budgetUsdt, meta = {}) {
    if (!symbol || !Number.isFinite(price) || price <= 0) {
      return { executed: false, error: 'INVALID_PRICE' };
    }
    if (!Number.isFinite(budgetUsdt) || budgetUsdt <= 0) {
      return { executed: false, error: 'INVALID_AMOUNT' };
    }
    if (this.cashBalance <= 1e-8) {
      return { executed: false, error: 'INSUFFICIENT_CASH' };
    }

    const totalSpent = Math.min(budgetUsdt, this.cashBalance);
    const notional = totalSpent / (1 + this.feeRate);
    const fee = totalSpent - notional;
    const quantity = notional / price;

    if (!Number.isFinite(quantity) || quantity <= 0) {
      return { executed: false, error: 'INVALID_QUANTITY' };
    }

    const timestamp = meta.timestamp || new Date().toISOString();
    const existing = this.positions.get(symbol);
    const isDca = Boolean(meta.isDca && existing);

    this.cashBalance -= totalSpent;
    if (this.cashBalance < 1e-9) {
      this.cashBalance = 0;
    }

    if (existing) {
      const combinedQuantity = existing.quantity + quantity;
      const weightedEntry =
        (existing.quantity * existing.avgEntryPrice + quantity * price) / combinedQuantity;
      existing.quantity = combinedQuantity;
      existing.avgEntryPrice = weightedEntry;
      existing.totalCost += totalSpent;
      existing.totalBuyFees += fee;
      if (isDca) {
        existing.dcaCount += 1;
      }
      // Reset trailing trigger so new lower target must be reached cleanly
      existing.trailingActive = false;
      existing.peakPrice = Math.max(existing.peakPrice, price);
    } else {
      this.positions.set(symbol, {
        symbol,
        name: name || symbol,
        quantity,
        avgEntryPrice: price,
        totalCost: totalSpent,
        totalBuyFees: fee,
        trailingActive: false,
        peakPrice: price,
        dcaCount: 0,
        openedAt: timestamp
      });
    }

    this.totalFeesPaid += fee;
    this.buyCount += 1;
    this.totalTrades += 1;

    const trade = {
      id: createId('trd'),
      timestamp,
      symbol,
      side: isDca ? 'DCA' : 'BUY',
      price,
      quantity,
      notional,
      fee,
      realizedPnl: null,
      realizedPnlPct: null,
      reason: meta.reason || (isDca ? 'DCA safety order' : 'Dip entry buy')
    };

    this._pushTrade(trade);
    return { executed: true, trade, position: this.positions.get(symbol) };
  }

  /**
   * Execute a SELL order ONLY if the HARD No-Loss-Sell Invariant is strictly satisfied:
   *   1. netProceeds (after sell fee) > position.totalCost (realizedPnl > 0)
   *   2. price >= targetSellPrice
   *   3. realizedPnl / position.totalCost >= minProfitPct
   *
   * Even if called directly by a buggy caller with a losing or below-target price,
   * this method MUST refuse the sell and increment `blockedLossSells`.
   *
   * @param {string} symbol
   * @param {number} price
   * @param {object} [meta]
   * @param {string} [meta.reason='']
   * @param {string} [meta.timestamp]
   */
  sell(symbol, price, meta = {}) {
    const position = this.positions.get(symbol);
    if (!position) {
      return { executed: false, blocked: false, error: 'NO_POSITION' };
    }
    if (!Number.isFinite(price) || price <= 0) {
      return { executed: false, blocked: false, error: 'INVALID_PRICE' };
    }

    const breakevenPrice = this.getBreakevenPrice(position);
    const targetSellPrice = this.getTargetSellPrice(position);
    const grossProceeds = position.quantity * price;
    const sellFee = grossProceeds * this.feeRate;
    const netProceeds = grossProceeds - sellFee;
    const realizedPnl = netProceeds - position.totalCost;
    const realizedPnlRatio = position.totalCost > 0 ? realizedPnl / position.totalCost : 0;

    // HARD NO-LOSS-SELL INVARIANT:
    // Strictly refuse ANY sell where net profit <= 0 OR price is below targetSellPrice.
    const priceEps = targetSellPrice * 1e-11;
    const ratioEps = 1e-9;
    if (
      realizedPnl <= 0 ||
      price < targetSellPrice - priceEps ||
      realizedPnlRatio < this.minProfitPct - ratioEps
    ) {
      this.blockedLossSells += 1;
      const reason = realizedPnl <= 0
        ? `No-Loss Guardrail blocked losing sell on ${symbol} (net PnL ${realizedPnl.toFixed(2)} <= 0)`
        : `No-Loss Guardrail blocked below-target sell on ${symbol} (price ${price} < target ${targetSellPrice})`;
      return {
        executed: false,
        blocked: true,
        projectedPnl: realizedPnl,
        breakevenPrice,
        targetSellPrice,
        reason
      };
    }

    const timestamp = meta.timestamp || new Date().toISOString();
    this.cashBalance += netProceeds;
    this.realizedPnl += realizedPnl;
    this.totalFeesPaid += sellFee;
    this.sellCount += 1;
    this.winningSells += 1;
    this.totalTrades += 1;

    this.positions.delete(symbol);

    const trade = {
      id: createId('trd'),
      timestamp,
      symbol,
      side: 'SELL',
      price,
      quantity: position.quantity,
      notional: grossProceeds,
      fee: sellFee,
      realizedPnl,
      realizedPnlPct: realizedPnlRatio * 100,
      reason: meta.reason || 'Profitable exit'
    };

    this._pushTrade(trade);
    return { executed: true, blocked: false, trade };
  }

  /**
   * Update trailing take-profit state on an open position.
   * @param {string} symbol
   * @param {{ trailingActive?: boolean, peakPrice?: number }} update
   */
  updateTrailing(symbol, update) {
    const position = this.positions.get(symbol);
    if (!position || !update) return;
    if (typeof update.trailingActive === 'boolean') {
      position.trailingActive = update.trailingActive;
    }
    if (Number.isFinite(update.peakPrice) && update.peakPrice > 0) {
      position.peakPrice = Math.max(position.peakPrice, update.peakPrice);
    }
  }

  /**
   * Increment blocked loss sells counter when strategy guardrail actively prevents an exit.
   */
  recordBlockedLossSell() {
    this.blockedLossSells += 1;
  }

  /**
   * Build serializable positions array matching contract.md.
   * @param {Record<string, number>} priceMap
   */
  getPositionsSnapshot(priceMap = {}) {
    const list = [];
    for (const pos of this.positions.values()) {
      const currentPrice = Number.isFinite(priceMap[pos.symbol]) && priceMap[pos.symbol] > 0
        ? priceMap[pos.symbol]
        : pos.avgEntryPrice;
      const breakevenPrice = this.getBreakevenPrice(pos);
      const targetSellPrice = this.getTargetSellPrice(pos);
      const marketValue = pos.quantity * currentPrice;
      const unrealizedPnl = marketValue - pos.totalCost;
      const unrealizedPnlPct = pos.totalCost > 0 ? (unrealizedPnl / pos.totalCost) * 100 : 0;

      const span = targetSellPrice - pos.avgEntryPrice;
      const rawProgress = span > 0 ? ((currentPrice - pos.avgEntryPrice) / span) * 100 : 100;
      const progressToTargetPct = Math.max(0, rawProgress);

      list.push({
        symbol: pos.symbol,
        name: pos.name,
        quantity: pos.quantity,
        avgEntryPrice: pos.avgEntryPrice,
        totalCost: pos.totalCost,
        breakevenPrice,
        targetSellPrice,
        currentPrice,
        marketValue,
        unrealizedPnl,
        unrealizedPnlPct,
        trailingActive: pos.trailingActive,
        peakPrice: pos.peakPrice,
        dcaCount: pos.dcaCount,
        progressToTargetPct,
        openedAt: pos.openedAt
      });
    }
    return list;
  }

  /**
   * Build portfolio summary matching contract.md.
   * @param {Record<string, number>} priceMap
   */
  getSummary(priceMap = {}) {
    let holdingsValue = 0;
    let unrealizedPnl = 0;
    for (const pos of this.positions.values()) {
      const currentPrice = Number.isFinite(priceMap[pos.symbol]) && priceMap[pos.symbol] > 0
        ? priceMap[pos.symbol]
        : pos.avgEntryPrice;
      const marketValue = pos.quantity * currentPrice;
      holdingsValue += marketValue;
      unrealizedPnl += marketValue - pos.totalCost;
    }

    const totalEquity = this.cashBalance + holdingsValue;
    const totalPnl = totalEquity - this.initialBalance;
    const totalPnlPct = this.initialBalance > 0 ? (totalPnl / this.initialBalance) * 100 : 0;
    const winRate = this.sellCount > 0 ? (this.winningSells / this.sellCount) * 100 : 0;

    return {
      initialBalance: this.initialBalance,
      cashBalance: this.cashBalance,
      holdingsValue,
      totalEquity,
      totalPnl,
      totalPnlPct,
      realizedPnl: this.realizedPnl,
      unrealizedPnl,
      totalFeesPaid: this.totalFeesPaid,
      winRate,
      totalTrades: this.totalTrades,
      buyCount: this.buyCount,
      sellCount: this.sellCount,
      blockedLossSells: this.blockedLossSells
    };
  }

  /**
   * Return shallow copy of trades (most recent first, max 200).
   */
  getTrades() {
    return this.trades.map((t) => ({ ...t }));
  }

  _pushTrade(trade) {
    this.trades.unshift(trade);
    if (this.trades.length > MAX_TRADES) {
      this.trades.length = MAX_TRADES;
    }
  }

  /**
   * Export serializable internal portfolio state.
   */
  exportState() {
    const positions = [];
    for (const pos of this.positions.values()) {
      positions.push({ ...pos });
    }
    return {
      initialBalance: this.initialBalance,
      cashBalance: this.cashBalance,
      feeRate: this.feeRate,
      minProfitPct: this.minProfitPct,
      realizedPnl: this.realizedPnl,
      totalFeesPaid: this.totalFeesPaid,
      totalTrades: this.totalTrades,
      buyCount: this.buyCount,
      sellCount: this.sellCount,
      winningSells: this.winningSells,
      blockedLossSells: this.blockedLossSells,
      positions,
      trades: this.trades.map((t) => ({ ...t }))
    };
  }

  /**
   * Restore portfolio state from exported or snapshot object.
   * @param {any} saved
   */
  restoreState(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (Number.isFinite(saved.initialBalance) && saved.initialBalance > 0) {
      this.initialBalance = saved.initialBalance;
    }
    if (Number.isFinite(saved.cashBalance) && saved.cashBalance >= 0) {
      this.cashBalance = saved.cashBalance;
    }
    if (Number.isFinite(saved.feeRate) && saved.feeRate >= 0) {
      this.feeRate = saved.feeRate;
    }
    if (Number.isFinite(saved.minProfitPct) && saved.minProfitPct > 0) {
      this.minProfitPct = saved.minProfitPct;
    }
    if (Number.isFinite(saved.realizedPnl)) this.realizedPnl = saved.realizedPnl;
    if (Number.isFinite(saved.totalFeesPaid)) this.totalFeesPaid = saved.totalFeesPaid;
    if (Number.isFinite(saved.totalTrades)) this.totalTrades = saved.totalTrades;
    if (Number.isFinite(saved.buyCount)) this.buyCount = saved.buyCount;
    if (Number.isFinite(saved.sellCount)) this.sellCount = saved.sellCount;
    if (Number.isFinite(saved.winningSells)) {
      this.winningSells = saved.winningSells;
    } else if (Number.isFinite(saved.sellCount)) {
      this.winningSells = saved.sellCount;
    }
    if (Number.isFinite(saved.blockedLossSells)) this.blockedLossSells = saved.blockedLossSells;

    this.positions.clear();
    if (Array.isArray(saved.positions)) {
      for (const p of saved.positions) {
        if (!p || !p.symbol || !Number.isFinite(p.quantity) || p.quantity <= 0) continue;
        this.positions.set(p.symbol, {
          symbol: p.symbol,
          name: p.name || p.symbol,
          quantity: p.quantity,
          avgEntryPrice: Number.isFinite(p.avgEntryPrice) ? p.avgEntryPrice : 0,
          totalCost: Number.isFinite(p.totalCost) ? p.totalCost : 0,
          totalBuyFees: Number.isFinite(p.totalBuyFees) ? p.totalBuyFees : 0,
          trailingActive: Boolean(p.trailingActive),
          peakPrice: Number.isFinite(p.peakPrice) ? p.peakPrice : (p.avgEntryPrice || 0),
          dcaCount: Number.isFinite(p.dcaCount) ? p.dcaCount : 0,
          openedAt: typeof p.openedAt === 'string' ? p.openedAt : new Date().toISOString()
        });
      }
    }

    this.trades = Array.isArray(saved.trades)
      ? saved.trades.slice(0, MAX_TRADES).map((t) => ({ ...t }))
      : [];
  }
}
