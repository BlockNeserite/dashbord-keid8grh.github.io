import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  calculateSMA,
  calculateEMA,
  calculateRSI,
  calculateStdDev,
  calculateBollingerBands,
  calculateDeviationPct,
  calculateDeviationRatio
} from '../js/engine/indicators.js';
import { PriceFeed, DEFAULT_ASSETS } from '../js/engine/priceFeed.js';
import { Portfolio } from '../js/engine/portfolio.js';
import { computeMarketIndicators, evaluateAssetStrategy } from '../js/engine/strategy.js';
import { TradingAgent, DEFAULT_CONFIG } from '../js/engine/tradingAgent.js';

describe('Indicators Math', () => {
  it('computes SMA accurately and handles edge cases', () => {
    assert.equal(calculateSMA([]), null);
    assert.equal(calculateSMA([10, 20, 30], 3), 20);
    assert.equal(calculateSMA([10, 20, 30, 40, 50], 3), 40);
    assert.equal(calculateSMA([100, 110], 14), 105);
  });

  it('computes EMA weighting recent prices higher than SMA', () => {
    assert.equal(calculateEMA([]), null);
    const prices = [100, 100, 100, 100, 100, 120];
    const sma = calculateSMA(prices, 5);
    const ema = calculateEMA(prices, 5);
    assert.ok(ema > sma, `Expected EMA (${ema}) > SMA (${sma}) after upward jump`);
  });

  it('computes RSI accurately for uptrends, downtrends, flat, and mixed series', () => {
    assert.equal(calculateRSI([100]), 50);
    assert.equal(calculateRSI([100, 100, 100, 100]), 50);

    const rising = Array.from({ length: 20 }, (_, i) => 100 + i * 2);
    assert.equal(calculateRSI(rising, 14), 100);

    const falling = Array.from({ length: 20 }, (_, i) => 200 - i * 2);
    assert.equal(calculateRSI(falling, 14), 0);

    const mixed = [100, 102, 101, 103, 102, 104, 103, 105, 104, 106, 105, 107, 106, 108, 107, 109];
    const rsi = calculateRSI(mixed, 14);
    assert.ok(rsi > 50 && rsi < 100, `Expected bullish RSI in (50, 100), got ${rsi}`);
  });

  it('computes StdDev, Bollinger Bands, and SMA deviation', () => {
    assert.equal(calculateStdDev([]), null);
    assert.equal(calculateStdDev([50]), 0);
    assert.equal(calculateStdDev([10, 10, 10, 10], 4), 0);

    const series = [10, 20, 30, 40];
    const std = calculateStdDev(series, 4);
    assert.ok(Math.abs(std - Math.sqrt(125)) < 1e-9);

    const bb = calculateBollingerBands(series, 4, 2);
    assert.equal(bb.middle, 25);
    assert.ok(Math.abs(bb.upper - (25 + 2 * std)) < 1e-9);
    assert.ok(Math.abs(bb.lower - (25 - 2 * std)) < 1e-9);

    assert.ok(Math.abs(calculateDeviationRatio(98, 100) - (-0.02)) < 1e-12);
    assert.ok(Math.abs(calculateDeviationPct(98, 100) - (-2.0)) < 1e-12);
    assert.equal(calculateDeviationPct(100, 0), 0);
  });
});

describe('PriceFeed Multi-Source Fallback & Simulator', () => {
  it('seeds 24 initial price points for all 8 default assets on startup', () => {
    const feed = new PriceFeed({ feedMode: 'sim', seed: 42 });
    const snap = feed.getSnapshot();
    assert.equal(Object.keys(snap.quotes).length, DEFAULT_ASSETS.length);
    for (const asset of DEFAULT_ASSETS) {
      const q = snap.quotes[asset.symbol];
      assert.equal(q.history.length, 24);
      assert.ok(q.price > 0);
      assert.ok(q.prevPrice > 0);
    }
  });

  it('uses Binance -> CoinGecko -> Kraken fallback chain and falls back to simulator in auto mode', async () => {
    // 1. Binance succeeds
    const binanceFetch = async (url) => {
      assert.ok(url.includes('binance.com'));
      return {
        ok: true,
        json: async () => DEFAULT_ASSETS.map((a) => ({
          symbol: a.pair,
          lastPrice: String(a.basePrice * 1.01),
          priceChangePercent: '1.5'
        }))
      };
    };
    const feed1 = new PriceFeed({ feedMode: 'auto', fetchImpl: binanceFetch, seed: 1 });
    const snap1 = await feed1.fetchPrices();
    assert.equal(snap1.feedSource, 'binance');
    assert.equal(snap1.feedStatus, 'live');

    // 2. Binance fails, CoinGecko succeeds
    const cgFetch = async (url) => {
      if (url.includes('binance.com')) throw new Error('Binance 451');
      if (url.includes('coingecko.com')) {
        return {
          ok: true,
          json: async () => ({
            bitcoin: { usd: 95000, usd_24h_change: 1.2 },
            ethereum: { usd: 3350, usd_24h_change: -0.5 },
            solana: { usd: 210, usd_24h_change: 2.1 },
            binancecoin: { usd: 675, usd_24h_change: 0.4 },
            ripple: { usd: 2.31, usd_24h_change: -1.1 },
            cardano: { usd: 1.02, usd_24h_change: 0.9 },
            dogecoin: { usd: 0.38, usd_24h_change: 3.0 },
            'avalanche-2': { usd: 45, usd_24h_change: -0.8 }
          })
        };
      }
      throw new Error('Unexpected URL');
    };
    const feed2 = new PriceFeed({ feedMode: 'auto', fetchImpl: cgFetch, seed: 2 });
    const snap2 = await feed2.fetchPrices();
    assert.equal(snap2.feedSource, 'coingecko');
    assert.equal(snap2.feedStatus, 'live');
    assert.equal(snap2.quotes.BTC.price, 95000);

    // 3. Binance & CoinGecko fail, Kraken succeeds
    const krakenFetch = async (url) => {
      if (url.includes('kraken.com')) {
        return {
          ok: true,
          json: async () => ({
            result: {
              XXBTZUSD: { c: ['94500.0'], o: '94000.0' },
              XETHZUSD: { c: ['3300.0'], o: '3250.0' },
              SOLUSD: { c: ['208.0'], o: '205.0' },
              XXRPZUSD: { c: ['2.30'], o: '2.25' },
              ADAUSD: { c: ['1.01'], o: '1.00' },
              XDGUSD: { c: ['0.37'], o: '0.36' },
              AVAXUSD: { c: ['44.5'], o: '44.0' }
            }
          })
        };
      }
      throw new Error('Provider down');
    };
    const feed3 = new PriceFeed({ feedMode: 'auto', fetchImpl: krakenFetch, seed: 3 });
    const snap3 = await feed3.fetchPrices();
    assert.equal(snap3.feedSource, 'kraken');
    assert.equal(snap3.feedStatus, 'live');
    assert.equal(snap3.quotes.BTC.price, 94500);

    // 4. All fail in 'auto' mode -> simulator fallback
    const failFetch = async () => { throw new Error('Network offline'); };
    const feed4 = new PriceFeed({ feedMode: 'auto', fetchImpl: failFetch, seed: 4 });
    const snap4 = await feed4.fetchPrices();
    assert.equal(snap4.feedSource, 'simulator');
    assert.equal(snap4.feedStatus, 'simulated');

    // 5. All fail in strict 'live' mode -> feedStatus === 'error'
    const feed5 = new PriceFeed({ feedMode: 'live', fetchImpl: failFetch, seed: 5 });
    const snap5 = await feed5.fetchPrices();
    assert.equal(snap5.feedStatus, 'error');
  });
});

describe('Portfolio Fee Math, DCA & Hard No-Loss-Sell Guardrail', () => {
  it('calculates exact buy fees, weighted DCA entry, breakevenPrice, and targetSellPrice', () => {
    const portfolio = new Portfolio({
      initialBalance: 10000,
      feeRate: 0.001,
      minProfitPct: 0.012
    });

    // Initial buy: spend 1000 USDT at $100
    const buy1 = portfolio.buy('TEST', 'TestCoin', 100, 1000, { isDca: false });
    assert.equal(buy1.executed, true);
    assert.ok(Math.abs(portfolio.cashBalance - 9000) < 1e-9);
    assert.ok(Math.abs((buy1.trade.notional + buy1.trade.fee) - 1000) < 1e-9);
    assert.ok(Math.abs(buy1.trade.fee - buy1.trade.notional * 0.001) < 1e-9);

    const pos1 = portfolio.getPosition('TEST');
    assert.equal(pos1.dcaCount, 0);
    assert.ok(Math.abs(pos1.totalCost - 1000) < 1e-9);

    // Verify exact breakeven formula: netProceeds at breakeven === totalCost
    const be1 = portfolio.getBreakevenPrice(pos1);
    const netAtBe1 = pos1.quantity * be1 * (1 - 0.001);
    assert.ok(Math.abs(netAtBe1 - pos1.totalCost) < 1e-9);

    // Verify exact targetSellPrice formula: netProceeds at target === totalCost * 1.012
    const target1 = portfolio.getTargetSellPrice(pos1);
    const netAtTarget1 = pos1.quantity * target1 * (1 - 0.001);
    assert.ok(Math.abs(netAtTarget1 - pos1.totalCost * 1.012) < 1e-9);

    // DCA buy: spend 1000 USDT at $80
    const dca1 = portfolio.buy('TEST', 'TestCoin', 80, 1000, { isDca: true });
    assert.equal(dca1.executed, true);
    assert.equal(dca1.trade.side, 'DCA');
    assert.ok(Math.abs(portfolio.cashBalance - 8000) < 1e-9);

    const pos2 = portfolio.getPosition('TEST');
    assert.equal(pos2.dcaCount, 1);
    assert.ok(Math.abs(pos2.totalCost - 2000) < 1e-9);

    // Weighted average entry price should be harmonic mean of 100 and 80 (= 88.8888...)
    const expectedWeightedAvg = 2 / (1 / 100 + 1 / 80);
    assert.ok(Math.abs(pos2.avgEntryPrice - expectedWeightedAvg) < 1e-9);

    // Verify accounting identity: totalPnl === realizedPnl + unrealizedPnl
    const summary = portfolio.getSummary({ TEST: 92 });
    assert.ok(Math.abs(summary.totalPnl - (summary.realizedPnl + summary.unrealizedPnl)) < 1e-9);
  });

  it('STRICTLY rejects any sell at a loss, at breakeven, or below targetSellPrice', () => {
    const portfolio = new Portfolio({
      initialBalance: 10000,
      feeRate: 0.001,
      minProfitPct: 0.012
    });

    portfolio.buy('BTC', 'Bitcoin', 100000, 1000);
    const pos = portfolio.getPosition('BTC');
    const breakeven = portfolio.getBreakevenPrice(pos);
    const target = portfolio.getTargetSellPrice(pos);

    // 1. Deep loss attempt -> MUST BE BLOCKED
    const resLoss = portfolio.sell('BTC', 90000, { reason: 'buggy stop-loss' });
    assert.equal(resLoss.executed, false);
    assert.equal(resLoss.blocked, true);
    assert.equal(portfolio.hasPosition('BTC'), true);
    assert.equal(portfolio.blockedLossSells, 1);

    // 2. Exact entry price (loss after buy+sell fees) -> MUST BE BLOCKED
    const resEntry = portfolio.sell('BTC', 100000, { reason: 'sell at entry' });
    assert.equal(resEntry.executed, false);
    assert.equal(resEntry.blocked, true);
    assert.equal(portfolio.blockedLossSells, 2);

    // 3. Exact breakeven price (0 net PnL) -> MUST BE BLOCKED
    const resBe = portfolio.sell('BTC', breakeven, { reason: 'sell at breakeven' });
    assert.equal(resBe.executed, false);
    assert.equal(resBe.blocked, true);
    assert.equal(portfolio.blockedLossSells, 3);

    // 4. Positive net PnL (+0.5%) but below minProfitPct (1.2%) -> MUST BE BLOCKED
    const midway = (breakeven + target) / 2;
    const resBelowTarget = portfolio.sell('BTC', midway, { reason: 'premature sell' });
    assert.equal(resBelowTarget.executed, false);
    assert.equal(resBelowTarget.blocked, true);
    assert.equal(portfolio.blockedLossSells, 4);
    assert.equal(portfolio.sellCount, 0);

    // 5. At exact targetSellPrice -> MUST SUCCEED with strictly positive net profit
    const resTarget = portfolio.sell('BTC', target, { reason: 'hit target profit' });
    assert.equal(resTarget.executed, true);
    assert.equal(resTarget.blocked, false);
    assert.equal(portfolio.hasPosition('BTC'), false);
    assert.ok(resTarget.trade.realizedPnl > 0);
    assert.ok(Math.abs(resTarget.trade.realizedPnl - 12.0) < 1e-6);
    assert.ok(Math.abs(resTarget.trade.realizedPnlPct - 1.2) < 1e-6);
    assert.equal(portfolio.getSummary({}).winRate, 100);
  });
});

describe('Strategy Trailing Take-Profit, DCA & Flash-Drop Guardrail', () => {
  it('arms trailing stop above target, tracks peak, and sells strictly in profit on pullback', () => {
    const config = { ...DEFAULT_CONFIG };
    const portfolio = new Portfolio({
      initialBalance: config.initialBalance,
      feeRate: config.feeRate,
      minProfitPct: config.minProfitPct
    });
    const asset = { symbol: 'ETH', name: 'Ethereum' };

    portfolio.buy('ETH', 'Ethereum', 3000, 1200);
    const pos = portfolio.getPosition('ETH');
    const target = portfolio.getTargetSellPrice(pos);

    // Tick 1: Price rises 2% above entry (above target ~3042) -> arm trailing
    const p1 = target * 1.01;
    const quote1 = { price: p1, prevPrice: 3000, history: [3000, 3010, 3030, p1] };
    const d1 = evaluateAssetStrategy({
      asset,
      quote: quote1,
      indicators: computeMarketIndicators(quote1),
      position: pos,
      portfolio,
      config,
      totalEquity: 10000,
      openPositionCount: 1,
      tickCount: 1
    });
    assert.equal(d1.action, 'NONE');
    assert.equal(d1.signal, 'TRAILING');
    assert.equal(d1.trailingUpdate.trailingActive, true);
    portfolio.updateTrailing('ETH', d1.trailingUpdate);

    // Tick 2: Price pushes higher -> peak updates, still trailing
    const p2 = target * 1.02;
    const quote2 = { price: p2, prevPrice: p1, history: [3000, 3030, p1, p2] };
    const d2 = evaluateAssetStrategy({
      asset,
      quote: quote2,
      indicators: computeMarketIndicators(quote2),
      position: pos,
      portfolio,
      config,
      totalEquity: 10000,
      openPositionCount: 1,
      tickCount: 2
    });
    assert.equal(d2.action, 'NONE');
    assert.equal(d2.signal, 'TRAILING');
    assert.equal(d2.trailingUpdate.peakPrice, p2);
    portfolio.updateTrailing('ETH', d2.trailingUpdate);

    // Tick 3: Price pulls back 0.6% from peak (>= 0.4% trailingStopPct) while STILL > targetSellPrice -> SELL!
    const p3 = p2 * (1 - 0.006);
    assert.ok(p3 > target, 'Pullback price must still exceed targetSellPrice');
    const quote3 = { price: p3, prevPrice: p2, history: [3030, p1, p2, p3] };
    const d3 = evaluateAssetStrategy({
      asset,
      quote: quote3,
      indicators: computeMarketIndicators(quote3),
      position: pos,
      portfolio,
      config,
      totalEquity: 10000,
      openPositionCount: 1,
      tickCount: 3
    });
    assert.equal(d3.action, 'SELL');
    assert.equal(d3.signal, 'SELL_PROFIT');

    const sellResult = portfolio.sell('ETH', p3, { reason: d3.signalReason });
    assert.equal(sellResult.executed, true);
    assert.ok(sellResult.trade.realizedPnl > 0);
  });

  it('blocks trailing exit if price flash-drops below targetSellPrice in one tick', () => {
    const config = { ...DEFAULT_CONFIG };
    const portfolio = new Portfolio({
      initialBalance: config.initialBalance,
      feeRate: config.feeRate,
      minProfitPct: config.minProfitPct
    });
    const asset = { symbol: 'SOL', name: 'Solana' };

    portfolio.buy('SOL', 'Solana', 200, 1200);
    const pos = portfolio.getPosition('SOL');
    const target = portfolio.getTargetSellPrice(pos);

    // Arm trailing at peak above target
    portfolio.updateTrailing('SOL', { trailingActive: true, peakPrice: target * 1.01 });

    // Sudden flash drop below breakeven/target!
    const crashPrice = 197;
    const quote = { price: crashPrice, prevPrice: target * 1.01, history: [200, target * 1.01, crashPrice] };
    const decision = evaluateAssetStrategy({
      asset,
      quote,
      indicators: computeMarketIndicators(quote),
      position: pos,
      portfolio,
      config,
      totalEquity: 10000,
      openPositionCount: 1,
      tickCount: 5
    });

    assert.equal(decision.action, 'NONE');
    assert.equal(decision.signal, 'HOLD_WAIT');
    assert.equal(decision.guardrailTriggered, true);
    assert.equal(decision.trailingUpdate.trailingActive, false);
  });

  it('triggers DCA safety buy when position drops by dcaDropPct * (dcaCount + 1)', () => {
    const config = { ...DEFAULT_CONFIG };
    const portfolio = new Portfolio({
      initialBalance: config.initialBalance,
      feeRate: config.feeRate,
      minProfitPct: config.minProfitPct
    });
    const asset = { symbol: 'AVAX', name: 'Avalanche' };

    portfolio.buy('AVAX', 'Avalanche', 50, 1200);
    const pos = portfolio.getPosition('AVAX');

    const dipPrice = 50 * (1 - 0.03); // -3.0% <= -2.5% dcaDropPct
    const quote = { price: dipPrice, prevPrice: 49.5, history: [50, 49.5, dipPrice] };
    const decision = evaluateAssetStrategy({
      asset,
      quote,
      indicators: computeMarketIndicators(quote),
      position: pos,
      portfolio,
      config,
      totalEquity: 10000,
      openPositionCount: 1,
      tickCount: 2
    });

    assert.equal(decision.action, 'DCA');
    assert.equal(decision.signal, 'DCA');
    assert.ok(decision.amountUsdt > 0);
  });
});

describe('TradingAgent Lifecycle, Concurrency Safety & 500-Tick Stress Simulation', () => {
  it('enforces concurrency-safe tick() and supports lifecycle methods', async () => {
    const agent = new TradingAgent({ feedMode: 'sim', pollIntervalMs: 5000 }, null, { seed: 101 });

    // Initial state has 8 markets with 24-point seeded histories
    const init = agent.getState();
    assert.equal(init.running, false);
    assert.equal(init.tickCount, 0);
    assert.equal(init.markets.length, DEFAULT_ASSETS.length);
    for (const m of init.markets) {
      assert.equal(m.history.length, 24);
      assert.ok(Number.isFinite(m.sma));
      assert.ok(Number.isFinite(m.rsi));
    }

    // Fire 3 concurrent ticks -> should coalesce into 1 tick execution
    const [s1, s2, s3] = await Promise.all([agent.tick(), agent.tick(), agent.tick()]);
    assert.equal(s1.tickCount, 1);
    assert.equal(s2.tickCount, 1);
    assert.equal(s3.tickCount, 1);

    // start() / pause() / updateConfig() / setFeedMode() / reset()
    agent.start();
    assert.equal(agent.getState().running, true);
    agent.updateConfig({ minProfitPct: 0.015, pollIntervalMs: 2500 });
    assert.equal(agent.getState().config.minProfitPct, 0.015);
    assert.equal(agent.getState().config.pollIntervalMs, 2500);
    agent.pause();
    assert.equal(agent.getState().running, false);

    agent.setFeedMode('sim');
    assert.equal(agent.getState().config.feedMode, 'sim');

    const resetState = agent.reset(25000);
    assert.equal(resetState.tickCount, 0);
    assert.equal(resetState.summary.initialBalance, 25000);
    assert.equal(resetState.summary.cashBalance, 25000);
    assert.equal(resetState.positions.length, 0);
    assert.equal(resetState.trades.length, 0);
  });

  it('passes 500-tick stress simulation with 100% winning sells, non-negative cash, and clean state round-trip', async () => {
    const agent = new TradingAgent({ feedMode: 'sim' }, null, { seed: 2026 });

    const seenTradeIds = new Set();
    const allSellTrades = [];

    for (let i = 0; i < 500; i += 1) {
      const state = await agent.tick();

      assert.equal(state.tickCount, i + 1);
      assert.ok(state.summary.cashBalance >= 0, `Cash went negative on tick ${i + 1}: ${state.summary.cashBalance}`);
      assert.ok(state.summary.totalEquity > 0, `Equity non-positive on tick ${i + 1}`);
      assert.ok(state.equityHistory.length <= 200);
      assert.ok(state.trades.length <= 200);
      assert.ok(state.logs.length <= 100);

      for (const market of state.markets) {
        assert.ok(market.history.length <= 40);
        assert.ok(market.price > 0);
        assert.ok(market.rsi >= 0 && market.rsi <= 100);
      }

      // Collect every unique trade executed across all 500 ticks (even beyond 200-item ring buffer)
      for (const trade of state.trades) {
        if (!seenTradeIds.has(trade.id)) {
          seenTradeIds.add(trade.id);
          if (trade.side === 'SELL') {
            allSellTrades.push(trade);
            assert.ok(
              trade.realizedPnl > 0,
              `CRITICAL INVARIANT VIOLATION: SELL trade ${trade.id} on ${trade.symbol} had realizedPnl=${trade.realizedPnl}`
            );
            assert.ok(
              trade.realizedPnlPct > 0,
              `SELL trade ${trade.id} had non-positive realizedPnlPct=${trade.realizedPnlPct}`
            );
          } else {
            assert.equal(trade.realizedPnl, null);
            assert.equal(trade.realizedPnlPct, null);
          }
        }
      }

      if (state.summary.sellCount > 0) {
        assert.equal(state.summary.winRate, 100);
      }
    }

    const finalState = agent.getState();
    assert.ok(finalState.summary.buyCount > 0, 'Expected agent to execute BUY/DCA orders during 500 ticks');
    assert.ok(finalState.summary.sellCount > 0, 'Expected agent to complete profitable SELL cycles during 500 ticks');
    assert.ok(allSellTrades.length === finalState.summary.sellCount);
    assert.ok(finalState.summary.realizedPnl > 0, `Expected positive realizedPnL, got ${finalState.summary.realizedPnl}`);
    assert.equal(finalState.summary.winRate, 100);
    assert.ok(
      finalState.summary.blockedLossSells > 0,
      'Expected No-Loss Guardrail to actively block at least one premature/losing exit over 500 ticks'
    );

    // Full JSON persistence round-trip test
    const exported = agent.exportState();
    const serialized = JSON.stringify(exported);
    const parsed = JSON.parse(serialized);
    const restored = TradingAgent.fromState(parsed, {}, { seed: 999 });
    const restoredState = restored.getState();

    assert.equal(restoredState.tickCount, finalState.tickCount);
    assert.equal(restoredState.running, false);
    assert.ok(Math.abs(restoredState.summary.cashBalance - finalState.summary.cashBalance) < 1e-9);
    assert.ok(Math.abs(restoredState.summary.realizedPnl - finalState.summary.realizedPnl) < 1e-9);
    assert.ok(Math.abs(restoredState.summary.totalEquity - finalState.summary.totalEquity) < 1e-9);
    assert.equal(restoredState.summary.buyCount, finalState.summary.buyCount);
    assert.equal(restoredState.summary.sellCount, finalState.summary.sellCount);
    assert.equal(restoredState.summary.blockedLossSells, finalState.summary.blockedLossSells);
    assert.equal(restoredState.positions.length, finalState.positions.length);
    assert.equal(restoredState.trades.length, finalState.trades.length);
    assert.equal(restoredState.equityHistory.length, finalState.equityHistory.length);
    assert.equal(restoredState.logs.length, finalState.logs.length);

    // Ensure restored agent continues ticking cleanly without breaking invariants
    const nextState = await restored.tick();
    assert.equal(nextState.tickCount, 501);
    assert.ok(nextState.summary.cashBalance >= 0);
    for (const t of nextState.trades) {
      if (t.side === 'SELL') {
        assert.ok(t.realizedPnl > 0);
      }
    }
  });
});
