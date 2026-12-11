# Shared Interface Contract — Crypto No-Loss Trading Agent & Dashboard

All modules use native ES Modules (`"type": "module"` in `package.json`) with **zero external npm dependencies**, so `js/engine/*` works identically in **Node.js 22** and **modern Browsers (GitHub Pages)**.

## 1. Directory Ownership
- **Strategy Agent** owns:
  - `js/engine/indicators.js`
  - `js/engine/priceFeed.js`
  - `js/engine/portfolio.js`
  - `js/engine/strategy.js`
  - `js/engine/tradingAgent.js`
  - `tests/engine.test.js`
- **Backend Agent** owns:
  - `agent/server.js`
  - `tests/api.test.js`
  - `README.md`
  - `.gitignore`
- **Dashboard Agent** owns:
  - `index.html`
  - `styles.css`
  - `js/ui/charts.js`
  - `js/ui/components.js`
  - `js/ui/app.js`

## 2. Supported Assets (Default)
`['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'ADA', 'DOGE', 'AVAX']`
Each asset has metadata `{ symbol, name, pair, basePrice, volatility }`:
- `BTC` (Bitcoin, `BTCUSDT`, ~96000)
- `ETH` (Ethereum, `ETHUSDT`, ~3400)
- `SOL` (Solana, `SOLUSDT`, ~215)
- `BNB` (BNB, `BNBUSDT`, ~680)
- `XRP` (XRP, `XRPUSDT`, ~2.35)
- `ADA` (Cardano, `ADAUSDT`, ~1.05)
- `DOGE` (Dogecoin, `DOGEUSDT`, ~0.39)
- `AVAX` (Avalanche, `AVAXUSDT`, ~46)

## 3. Default Config Shape (`DEFAULT_CONFIG`)
```js
{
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
}
```

## 4. `TradingAgent` Public Class API (`js/engine/tradingAgent.js`)
Named exports: `TradingAgent`, `DEFAULT_CONFIG`, `DEFAULT_ASSETS`.

```js
const agent = new TradingAgent(configOverrides?, savedState?);
```
Methods:
- `async tick()`: Fetches/updates latest prices, evaluates strategy for all assets, executes valid BUY/DCA/SELL orders, records equity snapshot, returns `getState()`.
- `start()`: Starts internal interval timer calling `tick()` (no-op if already running).
- `pause()`: Stops internal interval timer.
- `updateConfig(partialConfig)`: Merges validated config updates, updates timer interval if running, returns `getState()`.
- `reset(newInitialBalance?)`: Resets portfolio to fresh balance, clears trades/positions/logs, returns `getState()`.
- `setFeedMode(mode)`: Sets `'auto' | 'live' | 'sim'`.
- `getState()`: Returns serializable snapshot object:
```js
{
  running: boolean,
  tickCount: number,
  lastUpdated: string,         // ISO timestamp
  feedSource: 'binance' | 'coingecko' | 'kraken' | 'simulator',
  feedStatus: 'live' | 'simulated' | 'error',
  config: { ... },
  summary: {
    initialBalance: number,
    cashBalance: number,
    holdingsValue: number,
    totalEquity: number,
    totalPnl: number,
    totalPnlPct: number,
    realizedPnl: number,
    unrealizedPnl: number,
    totalFeesPaid: number,
    winRate: number,           // % of closed sells with net profit > 0 (always 100 when closedTrades > 0)
    totalTrades: number,
    buyCount: number,
    sellCount: number,
    blockedLossSells: number   // Count of times the no-loss guardrail prevented a losing sell
  },
  markets: [
    {
      symbol: string,
      name: string,
      price: number,
      prevPrice: number,
      change24hPct: number,
      sma: number,
      rsi: number,
      deviationPct: number,
      signal: 'BUY' | 'DCA' | 'SELL_PROFIT' | 'TRAILING' | 'HOLD_WAIT' | 'WATCH',
      signalReason: string,
      history: number[]        // Last up to 40 prices for sparkline
    }
  ],
  positions: [
    {
      symbol: string,
      name: string,
      quantity: number,
      avgEntryPrice: number,
      totalCost: number,       // Total USDT spent including buy fees
      breakevenPrice: number,  // Price where net sell proceeds == totalCost
      targetSellPrice: number, // Price where net profit >= minProfitPct
      currentPrice: number,
      marketValue: number,
      unrealizedPnl: number,
      unrealizedPnlPct: number,
      trailingActive: boolean,
      peakPrice: number,
      dcaCount: number,
      progressToTargetPct: number, // 0..100+ visual progress toward targetSellPrice
      openedAt: string
    }
  ],
  trades: [                    // Most recent first (max 200)
    {
      id: string,
      timestamp: string,
      symbol: string,
      side: 'BUY' | 'DCA' | 'SELL',
      price: number,
      quantity: number,
      notional: number,
      fee: number,
      realizedPnl: number | null,     // Strictly > 0 for 'SELL', null for 'BUY'/'DCA'
      realizedPnlPct: number | null,
      reason: string
    }
  ],
  equityHistory: [             // Chronological (max 200)
    {
      timestamp: string,
      totalEquity: number,
      cashBalance: number,
      holdingsValue: number,
      realizedPnl: number
    }
  ],
  logs: [                      // Most recent first (max 100)
    {
      id: string,
      timestamp: string,
      level: 'info' | 'buy' | 'sell' | 'guard' | 'warn',
      symbol: string | null,
      message: string
    }
  ]
}
```
- `exportState()` / `TradingAgent.fromState(state)`: For JSON persistence (`data/state.json` and `localStorage`).

## 5. Backend REST API Contract (`agent/server.js`)
Default port: `process.env.PORT || 3000`.
Serves static files from repo root (`index.html`, `styles.css`, `js/...`) AND JSON API:
- `GET /api/health` -> `{ ok: true, mode: 'server', uptimeSec }`
- `GET /api/state` -> `agent.getState()`
- `GET /api/trades` -> `{ trades: agent.getState().trades }`
- `GET /api/equity` -> `{ equityHistory: agent.getState().equityHistory }`
- `POST /api/agent/start` -> starts agent, returns `agent.getState()`
- `POST /api/agent/pause` -> pauses agent, returns `agent.getState()`
- `POST /api/agent/tick` -> runs `await agent.tick()`, persists, returns `agent.getState()`
- `POST /api/config` -> JSON body with partial config, updates & persists, returns `agent.getState()`
- `POST /api/reset` -> JSON body `{ initialBalance?: number }`, resets & persists, returns `agent.getState()`

## 6. Hard No-Loss-Sell Invariant
Every SELL order MUST satisfy:
```js
const grossProceeds = quantity * price;
const sellFee = grossProceeds * feeRate;
const netProceeds = grossProceeds - sellFee;
const realizedPnl = netProceeds - position.totalCost;
// STRICT GUARD:
if (realizedPnl <= 0 || price < targetSellPrice) {
  // MUST REFUSE SELL and increment blockedLossSells if exit was considered
}
```
No closed trade may EVER have `realizedPnl <= 0`.
