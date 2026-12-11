/**
 * Multi-source live crypto price feed (Binance -> CoinGecko -> Kraken)
 * with realistic mean-reverting GBM market simulator fallback.
 * Zero external dependencies; works in Node.js 22+ and modern browsers.
 */

export const DEFAULT_ASSETS = [
  { symbol: 'BTC', name: 'Bitcoin', pair: 'BTCUSDT', basePrice: 96000, volatility: 0.012 },
  { symbol: 'ETH', name: 'Ethereum', pair: 'ETHUSDT', basePrice: 3400, volatility: 0.016 },
  { symbol: 'SOL', name: 'Solana', pair: 'SOLUSDT', basePrice: 215, volatility: 0.022 },
  { symbol: 'BNB', name: 'BNB', pair: 'BNBUSDT', basePrice: 680, volatility: 0.014 },
  { symbol: 'XRP', name: 'XRP', pair: 'XRPUSDT', basePrice: 2.35, volatility: 0.020 },
  { symbol: 'ADA', name: 'Cardano', pair: 'ADAUSDT', basePrice: 1.05, volatility: 0.021 },
  { symbol: 'DOGE', name: 'Dogecoin', pair: 'DOGEUSDT', basePrice: 0.39, volatility: 0.026 },
  { symbol: 'AVAX', name: 'Avalanche', pair: 'AVAXUSDT', basePrice: 46, volatility: 0.023 }
];

const COINGECKO_IDS = {
  BTC: 'bitcoin',
  ETH: 'ethereum',
  SOL: 'solana',
  BNB: 'binancecoin',
  XRP: 'ripple',
  ADA: 'cardano',
  DOGE: 'dogecoin',
  AVAX: 'avalanche-2'
};

const KRAKEN_QUERY_PAIRS = {
  BTC: 'XBTUSD',
  ETH: 'ETHUSD',
  SOL: 'SOLUSD',
  XRP: 'XRPUSD',
  ADA: 'ADAUSD',
  DOGE: 'XDGUSD',
  AVAX: 'AVAXUSD'
};

const KRAKEN_RESPONSE_ALIASES = {
  BTC: ['XXBTZUSD', 'XBTUSD', 'BTCUSD'],
  ETH: ['XETHZUSD', 'ETHUSD'],
  SOL: ['SOLUSD'],
  BNB: ['BNBUSD'],
  XRP: ['XXRPZUSD', 'XRPUSD'],
  ADA: ['ADAUSD'],
  DOGE: ['XDGUSD', 'XXDGZUSD', 'DOGEUSD'],
  AVAX: ['AVAXUSD']
};

const MAX_HISTORY_LENGTH = 40;
const INITIAL_HISTORY_POINTS = 24;
const DEFAULT_TIMEOUT_MS = 3500;
const DEFAULT_LIVE_RETRY_COOLDOWN_MS = 30000;

/**
 * Deterministic Mulberry32 PRNG when a numeric seed is supplied.
 * @param {number} seed
 * @returns {() => number}
 */
function createSeededRng(seed) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Box-Muller standard normal sample N(0, 1).
 * @param {() => number} rng
 * @returns {number}
 */
function sampleNormal(rng) {
  const u1 = Math.max(1e-12, rng());
  const u2 = rng();
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Round price cleanly based on magnitude.
 * @param {number} price
 * @returns {number}
 */
export function roundPrice(price) {
  if (!Number.isFinite(price) || price <= 0) return 0;
  if (price >= 1000) return Math.round(price * 100) / 100;
  if (price >= 10) return Math.round(price * 1000) / 1000;
  if (price >= 1) return Math.round(price * 10000) / 10000;
  return Math.round(price * 100000) / 100000;
}

/**
 * Fetch JSON with AbortController timeout (Node.js & Browser compatible).
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {number} timeoutMs
 * @returns {Promise<any>}
 */
async function fetchJsonWithTimeout(fetchImpl, url, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
  let timer = null;
  try {
    if (controller && timeoutMs > 0) {
      timer = setTimeout(() => controller.abort(), timeoutMs);
    }
    const response = await fetchImpl(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller ? controller.signal : undefined
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${url}`);
    }
    return await response.json();
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

export class PriceFeed {
  /**
   * @param {object} [options]
   * @param {Array<{symbol:string,name:string,pair:string,basePrice:number,volatility:number}>} [options.assets]
   * @param {'auto'|'live'|'sim'} [options.feedMode='auto']
   * @param {number} [options.timeoutMs=3500]
   * @param {number} [options.liveRetryCooldownMs=30000]
   * @param {typeof fetch} [options.fetchImpl]
   * @param {number} [options.seed]
   */
  constructor(options = {}) {
    this.assets = (options.assets || DEFAULT_ASSETS).map((a) => ({ ...a }));
    this.feedMode = ['auto', 'live', 'sim'].includes(options.feedMode) ? options.feedMode : 'auto';
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.liveRetryCooldownMs = Number.isFinite(options.liveRetryCooldownMs)
      ? options.liveRetryCooldownMs
      : (options.fetchImpl ? 0 : DEFAULT_LIVE_RETRY_COOLDOWN_MS);
    this.fetchImpl = options.fetchImpl || (typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null);
    this._rng = Number.isFinite(options.seed) ? createSeededRng(options.seed) : () => Math.random();

    this.feedSource = 'simulator';
    this.feedStatus = 'simulated';
    this._liveCalibrated = false;
    this._lastLiveFailAt = 0;
    this._simStep = 0;
    this._volatilityRegime = 1.0;

    /** @type {Map<string, { price: number, prevPrice: number, open24hPrice: number, change24hPct: number, anchorPrice: number, phase: number, cyclePeriod: number, history: number[] }>} */
    this._series = new Map();
    this._initSeededHistories();
  }

  /**
   * Seed 24 realistic initial price points around basePrice for every asset
   * so SMA, RSI(14), deviation, and sparklines render immediately on tick 1.
   */
  _initSeededHistories() {
    this._series.clear();
    this._simStep = 0;
    this._volatilityRegime = 1.0;

    this.assets.forEach((asset, idx) => {
      // Spread initial phases so some coins start on a slight dip, some neutral, some rising
      const phase = (idx * 1.15) % (Math.PI * 2);
      const cyclePeriod = 18 + (idx % 5) * 4;
      const anchor = asset.basePrice;
      const history = [];
      let logPrice = Math.log(anchor);

      for (let i = 0; i < INITIAL_HISTORY_POINTS; i += 1) {
        const wave = Math.sin(((i + 1) / cyclePeriod) * Math.PI * 2 + phase) * asset.volatility * 0.65;
        const meanRev = 0.22 * (Math.log(anchor) - logPrice);
        const shock = sampleNormal(this._rng) * asset.volatility * 0.35;
        logPrice = logPrice + meanRev + wave * 0.28 + shock;
        const price = roundPrice(Math.max(anchor * 0.5, Math.exp(logPrice)));
        history.push(price);
      }

      const currentPrice = history[history.length - 1];
      const prevPrice = history[history.length - 2] ?? currentPrice;
      const open24hPrice = history[0] ?? anchor;
      const change24hPct = open24hPrice > 0 ? ((currentPrice - open24hPrice) / open24hPrice) * 100 : 0;

      this._series.set(asset.symbol, {
        price: currentPrice,
        prevPrice,
        open24hPrice,
        change24hPct,
        referencePrice: anchor,
        anchorPrice: anchor,
        phase,
        cyclePeriod,
        history
      });
    });
  }

  /**
   * @param {'auto'|'live'|'sim'} mode
   */
  setFeedMode(mode) {
    if (['auto', 'live', 'sim'].includes(mode)) {
      const prevMode = this.feedMode;
      this.feedMode = mode;
      if (mode === 'live' || mode === 'auto') {
        this._lastLiveFailAt = 0;
      }
      if (mode === 'sim') {
        if (prevMode !== 'sim') {
          for (const s of this._series.values()) {
            if (Number.isFinite(s.price) && s.price > 0) {
              s.referencePrice = s.price;
              s.anchorPrice = s.price;
            }
          }
        }
        this.feedSource = 'simulator';
        this.feedStatus = 'simulated';
      }
    }
  }

  /**
   * Return current snapshot of all asset prices & histories without advancing a tick.
   */
  getSnapshot() {
    const quotes = {};
    for (const asset of this.assets) {
      const s = this._series.get(asset.symbol);
      if (s) {
        quotes[asset.symbol] = {
          symbol: asset.symbol,
          name: asset.name,
          price: s.price,
          prevPrice: s.prevPrice,
          change24hPct: s.change24hPct,
          history: s.history.slice(-MAX_HISTORY_LENGTH)
        };
      }
    }
    return {
      feedSource: this.feedSource,
      feedStatus: this.feedStatus,
      quotes
    };
  }

  /**
   * Fetch/advance prices according to feedMode ('auto' | 'live' | 'sim').
   * @param {'auto'|'live'|'sim'} [modeOverride]
   */
  async fetchPrices(modeOverride) {
    const mode = ['auto', 'live', 'sim'].includes(modeOverride) ? modeOverride : this.feedMode;

    if (mode === 'sim') {
      this._advanceSimulator();
      this.feedSource = 'simulator';
      this.feedStatus = 'simulated';
      return this.getSnapshot();
    }

    const now = Date.now();
    const inCooldown =
      mode === 'auto' &&
      this.liveRetryCooldownMs > 0 &&
      this._lastLiveFailAt > 0 &&
      now - this._lastLiveFailAt < this.liveRetryCooldownMs;

    if (!inCooldown && this.fetchImpl) {
      const liveResult = await this._tryLiveSources();
      if (liveResult) {
        this._applyLiveQuotes(liveResult.quotes);
        this.feedSource = liveResult.source;
        this.feedStatus = 'live';
        this._lastLiveFailAt = 0;
        return this.getSnapshot();
      }
      this._lastLiveFailAt = now;
    }

    if (mode === 'live') {
      // In strict live mode, do not fabricate simulated prices; report error and retain last quotes
      this.feedStatus = 'error';
      return this.getSnapshot();
    }

    // 'auto' mode fallback to realistic simulator
    this._advanceSimulator();
    this.feedSource = 'simulator';
    this.feedStatus = 'simulated';
    return this.getSnapshot();
  }

  /**
   * Attempt Binance -> CoinGecko -> Kraken in order.
   * @returns {Promise<{ source: 'binance'|'coingecko'|'kraken', quotes: Record<string, { price: number, change24hPct: number }> }|null>}
   */
  async _tryLiveSources() {
    const providers = [
      { source: 'binance', fn: () => this._fetchBinance() },
      { source: 'coingecko', fn: () => this._fetchCoinGecko() },
      { source: 'kraken', fn: () => this._fetchKraken() }
    ];

    for (const provider of providers) {
      try {
        const quotes = await provider.fn();
        const validCount = Object.keys(quotes).length;
        if (validCount >= Math.ceil(this.assets.length * 0.6)) {
          return { source: provider.source, quotes };
        }
      } catch {
        // Silently fall through to next live provider
      }
    }
    return null;
  }

  async _fetchBinance() {
    const pairs = this.assets.map((a) => a.pair);
    const url = `https://api.binance.com/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(pairs))}`;
    const data = await fetchJsonWithTimeout(this.fetchImpl, url, this.timeoutMs);
    if (!Array.isArray(data)) {
      throw new Error('Invalid Binance payload');
    }

    const byPair = new Map();
    for (const item of data) {
      if (item && typeof item.symbol === 'string') {
        byPair.set(item.symbol.toUpperCase(), item);
      }
    }

    const quotes = {};
    for (const asset of this.assets) {
      const row = byPair.get(asset.pair.toUpperCase());
      if (!row) continue;
      const price = Number(row.lastPrice);
      const change24hPct = Number(row.priceChangePercent);
      if (Number.isFinite(price) && price > 0) {
        quotes[asset.symbol] = {
          price: roundPrice(price),
          change24hPct: Number.isFinite(change24hPct) ? change24hPct : 0
        };
      }
    }
    return quotes;
  }

  async _fetchCoinGecko() {
    const ids = this.assets
      .map((a) => COINGECKO_IDS[a.symbol])
      .filter(Boolean);
    const url = `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.join(','))}&vs_currencies=usd&include_24hr_change=true`;
    const data = await fetchJsonWithTimeout(this.fetchImpl, url, this.timeoutMs);
    if (!data || typeof data !== 'object') {
      throw new Error('Invalid CoinGecko payload');
    }

    const quotes = {};
    for (const asset of this.assets) {
      const id = COINGECKO_IDS[asset.symbol];
      const row = id ? data[id] : null;
      if (!row) continue;
      const price = Number(row.usd);
      const change24hPct = Number(row.usd_24h_change);
      if (Number.isFinite(price) && price > 0) {
        quotes[asset.symbol] = {
          price: roundPrice(price),
          change24hPct: Number.isFinite(change24hPct) ? change24hPct : 0
        };
      }
    }
    return quotes;
  }

  async _fetchKraken() {
    const queryPairs = this.assets
      .map((a) => KRAKEN_QUERY_PAIRS[a.symbol])
      .filter(Boolean);
    const url = `https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(queryPairs.join(','))}`;
    const data = await fetchJsonWithTimeout(this.fetchImpl, url, this.timeoutMs);
    if (!data || !data.result || typeof data.result !== 'object') {
      throw new Error('Invalid Kraken payload');
    }

    const quotes = {};
    for (const asset of this.assets) {
      const aliases = KRAKEN_RESPONSE_ALIASES[asset.symbol] || [`${asset.symbol}USD`];
      let row = null;
      for (const key of aliases) {
        if (data.result[key]) {
          row = data.result[key];
          break;
        }
      }
      if (!row || !Array.isArray(row.c)) continue;
      const price = Number(row.c[0]);
      const open = Number(row.o);
      if (Number.isFinite(price) && price > 0) {
        const change24hPct = Number.isFinite(open) && open > 0 ? ((price - open) / open) * 100 : 0;
        quotes[asset.symbol] = {
          price: roundPrice(price),
          change24hPct
        };
      }
    }
    return quotes;
  }

  /**
   * Apply incoming live quotes to internal series.
   * On the very first live fetch, smoothly rescale seeded history so indicators
   * do not distort when live market prices differ from default basePrice.
   * @param {Record<string, { price: number, change24hPct: number }>} liveQuotes
   */
  _applyLiveQuotes(liveQuotes) {
    const shouldCalibrate = !this._liveCalibrated;
    for (const asset of this.assets) {
      const s = this._series.get(asset.symbol);
      const quote = liveQuotes[asset.symbol];
      if (!s) continue;

      if (quote && Number.isFinite(quote.price) && quote.price > 0) {
        if (shouldCalibrate && s.price > 0) {
          const ratio = quote.price / s.price;
          if (Math.abs(ratio - 1) > 0.03) {
            s.history = s.history.map((p) => roundPrice(p * ratio));
            s.open24hPrice = roundPrice(s.open24hPrice * ratio);
            s.prevPrice = s.history[s.history.length - 1] ?? quote.price;
          }
          s.anchorPrice = quote.price;
          s.referencePrice = quote.price;
        }

        s.prevPrice = s.price;
        s.price = quote.price;
        s.referencePrice = quote.price;
        s.anchorPrice = quote.price;
        s.change24hPct = Number.isFinite(quote.change24hPct) ? quote.change24hPct : s.change24hPct;
        s.history.push(quote.price);
        if (s.history.length > MAX_HISTORY_LENGTH) {
          s.history = s.history.slice(-MAX_HISTORY_LENGTH);
        }
      } else {
        // Minor fallback step if a secondary provider (e.g. Kraken) omits one symbol
        s.prevPrice = s.price;
        s.history.push(s.price);
        if (s.history.length > MAX_HISTORY_LENGTH) {
          s.history = s.history.slice(-MAX_HISTORY_LENGTH);
        }
      }
    }
    this._liveCalibrated = true;
  }

  /**
   * Advance all assets by one simulated tick using mean-reverting GBM +
   * cyclical oscillation + volatility regimes, creating natural dips,
   * drawdowns, and profitable rebounds.
   */
  _advanceSimulator() {
    this._simStep += 1;

    // Smooth regime shifts between calm (0.75x), normal (1.0x), and active (1.45x) volatility
    if (this._simStep % 15 === 0) {
      const r = this._rng();
      if (r < 0.25) this._volatilityRegime = 0.78;
      else if (r < 0.75) this._volatilityRegime = 1.05;
      else this._volatilityRegime = 1.42;
    }

    // Gentle market-wide macro wave so coins partially correlate while retaining independence
    const marketWave = Math.sin(this._simStep * 0.22) * 0.0032;

    for (const asset of this.assets) {
      const s = this._series.get(asset.symbol);
      if (!s) continue;

      const refPrice = Number.isFinite(s.referencePrice) && s.referencePrice > 0
        ? s.referencePrice
        : asset.basePrice;

      // Slowly drift anchor upward slightly (0.015%/tick) with soft bounds around current referencePrice
      const anchorDrift = 1 + 0.00015 + sampleNormal(this._rng) * 0.0006;
      s.anchorPrice = Math.max(
        refPrice * 0.75,
        Math.min(refPrice * 1.45, s.anchorPrice * anchorDrift)
      );

      const logCurr = Math.log(Math.max(1e-9, s.price));
      const logAnchor = Math.log(s.anchorPrice);

      // Ornstein-Uhlenbeck mean reversion pulls extended dips/peaks back smoothly
      const meanReversion = 0.14 * (logAnchor - logCurr);

      // Coin-specific oscillation creates realistic 2-5% dips and recoveries
      const cycleTheta = ((this._simStep + INITIAL_HISTORY_POINTS) / s.cyclePeriod) * Math.PI * 2 + s.phase;
      const cycleSlope = Math.cos(cycleTheta) * asset.volatility * 0.42;

      // Stochastic Gaussian shock scaled by volatility regime
      const sigma = asset.volatility * 0.48 * this._volatilityRegime;
      const shock = sampleNormal(this._rng) * sigma;

      // Clamp single-tick move to [-5.5%, +5.5%] for realistic tick cadence
      const logReturn = Math.max(-0.055, Math.min(0.055, meanReversion + cycleSlope + marketWave + shock));
      const rawNext = Math.exp(logCurr + logReturn);
      const floorPrice = refPrice * 0.25;
      const nextPrice = roundPrice(Math.max(floorPrice, rawNext));

      s.prevPrice = s.price;
      s.price = nextPrice;
      s.history.push(nextPrice);
      if (s.history.length > MAX_HISTORY_LENGTH) {
        s.history = s.history.slice(-MAX_HISTORY_LENGTH);
      }
      s.change24hPct = s.open24hPrice > 0 ? ((nextPrice - s.open24hPrice) / s.open24hPrice) * 100 : 0;
    }
  }

  /**
   * Inject explicit prices (useful for deterministic testing & replay scenarios).
   * @param {Record<string, number>} priceMap
   * @param {Record<string, number>} [change24hMap]
   */
  setPrices(priceMap, change24hMap = {}) {
    for (const asset of this.assets) {
      const s = this._series.get(asset.symbol);
      const next = priceMap[asset.symbol];
      if (!s || !Number.isFinite(next) || next <= 0) continue;

      s.prevPrice = s.price;
      s.price = roundPrice(next);
      s.history.push(s.price);
      if (s.history.length > MAX_HISTORY_LENGTH) {
        s.history = s.history.slice(-MAX_HISTORY_LENGTH);
      }
      if (Number.isFinite(change24hMap[asset.symbol])) {
        s.change24hPct = change24hMap[asset.symbol];
      } else if (s.open24hPrice > 0) {
        s.change24hPct = ((s.price - s.open24hPrice) / s.open24hPrice) * 100;
      }
    }
  }

  /**
   * Export serializable state for persistence.
   */
  exportState() {
    const series = {};
    for (const [symbol, s] of this._series.entries()) {
      series[symbol] = {
        price: s.price,
        prevPrice: s.prevPrice,
        open24hPrice: s.open24hPrice,
        change24hPct: s.change24hPct,
        referencePrice: s.referencePrice ?? s.anchorPrice,
        anchorPrice: s.anchorPrice,
        phase: s.phase,
        cyclePeriod: s.cyclePeriod,
        history: s.history.slice(-MAX_HISTORY_LENGTH)
      };
    }
    return {
      feedMode: this.feedMode,
      feedSource: this.feedSource,
      feedStatus: this.feedStatus,
      liveCalibrated: this._liveCalibrated,
      simStep: this._simStep,
      volatilityRegime: this._volatilityRegime,
      series
    };
  }

  /**
   * Restore previously exported feed state.
   * @param {any} saved
   */
  restoreState(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (['auto', 'live', 'sim'].includes(saved.feedMode)) {
      this.feedMode = saved.feedMode;
    }
    if (['binance', 'coingecko', 'kraken', 'simulator'].includes(saved.feedSource)) {
      this.feedSource = saved.feedSource;
    }
    if (['live', 'simulated', 'error'].includes(saved.feedStatus)) {
      this.feedStatus = saved.feedStatus;
    }
    if (typeof saved.liveCalibrated === 'boolean') {
      this._liveCalibrated = saved.liveCalibrated;
    }
    if (Number.isFinite(saved.simStep)) {
      this._simStep = saved.simStep;
    }
    if (Number.isFinite(saved.volatilityRegime)) {
      this._volatilityRegime = saved.volatilityRegime;
    }

    if (saved.series && typeof saved.series === 'object') {
      for (const asset of this.assets) {
        const savedSeries = saved.series[asset.symbol];
        const existing = this._series.get(asset.symbol);
        if (!savedSeries || !existing) continue;
        const history = Array.isArray(savedSeries.history)
          ? savedSeries.history.filter((p) => Number.isFinite(p) && p > 0).slice(-MAX_HISTORY_LENGTH)
          : existing.history;
        const price = Number.isFinite(savedSeries.price) && savedSeries.price > 0
          ? savedSeries.price
          : (history[history.length - 1] ?? existing.price);
        const anchorPrice = Number.isFinite(savedSeries.anchorPrice) && savedSeries.anchorPrice > 0
          ? savedSeries.anchorPrice
          : price;
        const referencePrice = Number.isFinite(savedSeries.referencePrice) && savedSeries.referencePrice > 0
          ? savedSeries.referencePrice
          : anchorPrice;
        this._series.set(asset.symbol, {
          price,
          prevPrice: Number.isFinite(savedSeries.prevPrice) ? savedSeries.prevPrice : existing.prevPrice,
          open24hPrice: Number.isFinite(savedSeries.open24hPrice) ? savedSeries.open24hPrice : existing.open24hPrice,
          change24hPct: Number.isFinite(savedSeries.change24hPct) ? savedSeries.change24hPct : 0,
          referencePrice,
          anchorPrice,
          phase: Number.isFinite(savedSeries.phase) ? savedSeries.phase : existing.phase,
          cyclePeriod: Number.isFinite(savedSeries.cyclePeriod) ? savedSeries.cyclePeriod : existing.cyclePeriod,
          history: history.length > 0 ? history : existing.history
        });
      }
    }
  }
}
