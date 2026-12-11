/**
 * Autonomous No-Loss-Sell Risk Strategy Evaluator.
 * Zero external dependencies; works in Node.js 22+ and modern browsers.
 */

import {
  calculateSMA,
  calculateEMA,
  calculateRSI,
  calculateBollingerBands,
  calculateDeviationRatio,
  calculateDeviationPct,
  calculateMomentum
} from './indicators.js';

const SMA_PERIOD = 14;
const RSI_PERIOD = 14;
const BB_PERIOD = 20;
const GUARD_LOG_COOLDOWN_TICKS = 4;

/**
 * Format compact price string for human-readable signal reasons.
 * @param {number} price
 * @returns {string}
 */
function fmtPrice(price) {
  if (!Number.isFinite(price)) return '0';
  if (price >= 1000) return price.toFixed(2);
  if (price >= 10) return price.toFixed(3);
  return price.toFixed(4);
}

/**
 * Compute all technical indicators for a market quote + price history.
 * @param {{ price: number, history: number[] }} quote
 */
export function computeMarketIndicators(quote) {
  const history = Array.isArray(quote.history) && quote.history.length > 0
    ? quote.history
    : [quote.price];
  const sma = calculateSMA(history, SMA_PERIOD) ?? quote.price;
  const ema = calculateEMA(history, SMA_PERIOD) ?? quote.price;
  const rsi = calculateRSI(history, RSI_PERIOD);
  const deviationRatio = calculateDeviationRatio(quote.price, sma);
  const deviationPct = calculateDeviationPct(quote.price, sma);
  const bollinger = calculateBollingerBands(history, BB_PERIOD, 2);
  const momentum = calculateMomentum(history, 2);

  return {
    sma,
    ema,
    rsi,
    deviationRatio,
    deviationPct,
    bollinger,
    momentum
  };
}

/**
 * Evaluate trading decision for a single asset on the current tick.
 *
 * @param {object} params
 * @param {{ symbol: string, name: string }} params.asset
 * @param {{ price: number, prevPrice: number, history: number[] }} params.quote
 * @param {ReturnType<typeof computeMarketIndicators>} params.indicators
 * @param {object|null} params.position
 * @param {import('./portfolio.js').Portfolio} params.portfolio
 * @param {object} params.config
 * @param {number} params.totalEquity
 * @param {number} params.openPositionCount
 * @param {number} [params.tickCount=0]
 * @param {number} [params.lastGuardTick=-100]
 */
export function evaluateAssetStrategy({
  asset,
  quote,
  indicators,
  position,
  portfolio,
  config,
  totalEquity,
  openPositionCount = 0,
  tickCount = 0,
  lastGuardTick = -100
}) {
  const price = quote.price;
  const minCashReserve = totalEquity * config.minCashReservePct;
  const availableCash = Math.max(0, portfolio.cashBalance - minCashReserve);
  const baseTranche = Math.max(config.initialBalance, totalEquity) * config.tradeSizePct;
  const maxCoinCap = totalEquity * config.maxAllocationPerCoin;
  const minOrderUsdt = Math.max(10, totalEquity * 0.01);

  // =========================================================================
  // 1. NO OPEN POSITION -> EVALUATE DIP / OVERSOLD BUY ENTRY
  // =========================================================================
  if (!position) {
    const isDipBelowSma = indicators.deviationRatio <= -config.dipThresholdPct;
    const isOversoldRsi = indicators.rsi <= config.rsiBuyThreshold;
    const isLowerBollinger = Boolean(
      indicators.bollinger && price <= indicators.bollinger.lower * 1.001
    );
    const isStarterDip =
      openPositionCount < 3 &&
      indicators.deviationRatio <= -(config.dipThresholdPct * 0.4) &&
      indicators.rsi <= Math.min(52, config.rsiBuyThreshold + 8);

    const wantsBuy = isDipBelowSma || isOversoldRsi || isLowerBollinger || isStarterDip;
    const orderAmount = Math.min(baseTranche, maxCoinCap, availableCash);

    if (wantsBuy) {
      if (orderAmount >= minOrderUsdt) {
        let reason;
        if (isDipBelowSma && isOversoldRsi) {
          reason = `Dip ${indicators.deviationPct.toFixed(2)}% below SMA & oversold RSI ${indicators.rsi.toFixed(1)}`;
        } else if (isDipBelowSma) {
          reason = `Price dipped ${indicators.deviationPct.toFixed(2)}% below SMA(${SMA_PERIOD})`;
        } else if (isOversoldRsi) {
          reason = `Oversold RSI ${indicators.rsi.toFixed(1)} <= ${config.rsiBuyThreshold}`;
        } else if (isLowerBollinger) {
          reason = `Price touched lower Bollinger Band ($${fmtPrice(indicators.bollinger.lower)})`;
        } else {
          reason = `Opportunistic dip entry (${indicators.deviationPct.toFixed(2)}% vs SMA, RSI ${indicators.rsi.toFixed(1)})`;
        }

        return {
          action: 'BUY',
          signal: 'BUY',
          signalReason: reason,
          amountUsdt: orderAmount,
          trailingUpdate: null,
          guardrailTriggered: false
        };
      }

      return {
        action: 'NONE',
        signal: 'WATCH',
        signalReason: `Dip signal on ${asset.symbol}, holding cash reserve (${(config.minCashReservePct * 100).toFixed(0)}%)`,
        amountUsdt: 0,
        trailingUpdate: null,
        guardrailTriggered: false
      };
    }

    return {
      action: 'NONE',
      signal: 'WATCH',
      signalReason: `Watching ${asset.symbol} (${indicators.deviationPct >= 0 ? '+' : ''}${indicators.deviationPct.toFixed(2)}% vs SMA, RSI ${indicators.rsi.toFixed(1)})`,
      amountUsdt: 0,
      trailingUpdate: null,
      guardrailTriggered: false
    };
  }

  // =========================================================================
  // 2. OPEN POSITION -> EVALUATE PROFIT TARGET, TRAILING, DCA, OR GUARDRAIL
  // =========================================================================
  const targetSellPrice = portfolio.getTargetSellPrice(position);
  const breakevenPrice = portfolio.getBreakevenPrice(position);
  const grossProceeds = position.quantity * price;
  const netProceeds = grossProceeds * (1 - config.feeRate);
  const netProfitRatio = position.totalCost > 0
    ? (netProceeds - position.totalCost) / position.totalCost
    : 0;
  const unrealizedDropRatio = position.avgEntryPrice > 0
    ? (price - position.avgEntryPrice) / position.avgEntryPrice
    : 0;

  const meetsTargetPrice = price >= targetSellPrice * (1 - 1e-11);
  const meetsMinProfit = netProfitRatio >= config.minProfitPct - 1e-9;
  const isStrictlyProfitable = netProceeds > position.totalCost;

  // --- 2A. PROFITABLE ZONE: TRAILING TAKE-PROFIT & SURGE LOCK-IN ---
  if (meetsTargetPrice && meetsMinProfit && isStrictlyProfitable) {
    const prevPeak = position.trailingActive ? Math.max(position.peakPrice, price) : price;
    const nextPeak = Math.max(prevPeak, price);
    const pullbackRatio = nextPeak > 0 ? (nextPeak - price) / nextPeak : 0;

    // Trigger 1: Trailing stop pullback from peak while strictly in profit >= minProfitPct
    if (position.trailingActive && pullbackRatio >= config.trailingStopPct) {
      return {
        action: 'SELL',
        signal: 'SELL_PROFIT',
        signalReason: `Trailing take-profit (+${(netProfitRatio * 100).toFixed(2)}% net, pulled back ${(pullbackRatio * 100).toFixed(2)}% from $${fmtPrice(nextPeak)})`,
        amountUsdt: 0,
        trailingUpdate: { trailingActive: true, peakPrice: nextPeak },
        guardrailTriggered: false
      };
    }

    // Trigger 2: Strong profit surge (>= 2.5x minProfitPct) as momentum cools
    if (netProfitRatio >= config.minProfitPct * 2.5 && indicators.momentum < 0) {
      return {
        action: 'SELL',
        signal: 'SELL_PROFIT',
        signalReason: `Profit surge lock-in (+${(netProfitRatio * 100).toFixed(2)}% net after fees as momentum cooled)`,
        amountUsdt: 0,
        trailingUpdate: { trailingActive: true, peakPrice: nextPeak },
        guardrailTriggered: false
      };
    }

    return {
      action: 'NONE',
      signal: 'TRAILING',
      signalReason: `Trailing profit armed (+${(netProfitRatio * 100).toFixed(2)}% net, peak $${fmtPrice(nextPeak)})`,
      amountUsdt: 0,
      trailingUpdate: { trailingActive: true, peakPrice: nextPeak },
      guardrailTriggered: false
    };
  }

  // --- 2B. BELOW TARGET SELL PRICE: NEVER SELL! ---

  // If trailing was active and price gapped below targetSellPrice, immediately block exit!
  if (position.trailingActive) {
    return {
      action: 'NONE',
      signal: 'HOLD_WAIT',
      signalReason: `No-Loss Guardrail blocked trailing exit below target $${fmtPrice(targetSellPrice)} (breakeven $${fmtPrice(breakevenPrice)})`,
      amountUsdt: 0,
      trailingUpdate: { trailingActive: false, peakPrice: position.peakPrice },
      guardrailTriggered: true
    };
  }

  // Check DCA safety buy on deeper drawdown
  const requiredDcaDrop = -config.dcaDropPct * (position.dcaCount + 1);
  if (
    position.dcaCount < config.maxDcaOrders &&
    unrealizedDropRatio <= requiredDcaDrop
  ) {
    const currentPositionValue = position.quantity * price;
    const remainingCoinRoom = Math.max(0, maxCoinCap - currentPositionValue);
    const dcaOrder = Math.min(baseTranche, remainingCoinRoom, availableCash);

    if (dcaOrder >= minOrderUsdt) {
      return {
        action: 'DCA',
        signal: 'DCA',
        signalReason: `DCA safety buy #${position.dcaCount + 1} at ${(unrealizedDropRatio * 100).toFixed(2)}% below avg entry`,
        amountUsdt: dcaOrder,
        trailingUpdate: null,
        guardrailTriggered: false
      };
    }
  }

  // Check No-Loss Guardrail active intervention when market signals would otherwise trigger a losing/premature exit
  const canLogGuard = tickCount - lastGuardTick >= GUARD_LOG_COOLDOWN_TICKS;
  const overboughtBelowTarget = indicators.rsi >= 64;
  const shallowBounceBelowTarget = price > position.avgEntryPrice && indicators.momentum < 0;
  const drawdownPanicPressure = unrealizedDropRatio <= -0.02 && indicators.momentum < -0.004;

  if (canLogGuard && (overboughtBelowTarget || shallowBounceBelowTarget || drawdownPanicPressure)) {
    let guardDetail;
    if (overboughtBelowTarget) {
      guardDetail = `overbought RSI ${indicators.rsi.toFixed(1)} while below target $${fmtPrice(targetSellPrice)}`;
    } else if (shallowBounceBelowTarget) {
      guardDetail = `bounce $${fmtPrice(price)} below net profit target $${fmtPrice(targetSellPrice)}`;
    } else {
      guardDetail = `drawdown ${(unrealizedDropRatio * 100).toFixed(2)}% (refusing stop-loss sell)`;
    }

    return {
      action: 'NONE',
      signal: 'HOLD_WAIT',
      signalReason: `No-Loss Guardrail: Blocked exit on ${guardDetail}`,
      amountUsdt: 0,
      trailingUpdate: null,
      guardrailTriggered: true
    };
  }

  const pctToTarget = price > 0 ? ((targetSellPrice - price) / price) * 100 : 0;
  return {
    action: 'NONE',
    signal: 'HOLD_WAIT',
    signalReason: `Holding for profit target $${fmtPrice(targetSellPrice)} (+${Math.max(0, pctToTarget).toFixed(2)}% needed)`,
    amountUsdt: 0,
    trailingUpdate: null,
    guardrailTriggered: false
  };
}
