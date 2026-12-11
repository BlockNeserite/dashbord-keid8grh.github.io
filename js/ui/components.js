/**
 * Pure formatting and DOM rendering helpers for the No-Loss Crypto Dashboard.
 */

import { drawSparkline } from './charts.js';

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function formatUsd(value, { signed = false, decimals = 2 } = {}) {
  const num = Number(value);
  if (!Number.isFinite(num)) return '$0.00';
  const sign = num < 0 ? '-' : signed && num > 0 ? '+' : '';
  const abs = Math.abs(num);
  return `${sign}$${abs.toLocaleString('ru-RU', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })}`;
}

export function formatPrice(price) {
  const num = Number(price);
  if (!Number.isFinite(num) || num <= 0) return '$0.00';
  let decimals = 2;
  if (num < 1) decimals = 5;
  else if (num < 10) decimals = 4;
  else if (num < 100) decimals = 2;
  return `$${num.toLocaleString('ru-RU', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals
  })}`;
}

export function formatQty(qty) {
  const num = Number(qty);
  if (!Number.isFinite(num)) return '0';
  let decimals = 4;
  if (num >= 1000) decimals = 2;
  else if (num >= 10) decimals = 3;
  else if (num < 0.1) decimals = 6;
  return num.toLocaleString('ru-RU', {
    minimumFractionDigits: 0,
    maximumFractionDigits: decimals
  });
}

export function formatPct(value, { signed = true, decimals = 2, isDecimal = false } = {}) {
  const raw = Number(value);
  if (!Number.isFinite(raw)) return '0.00%';
  const pct = isDecimal ? raw * 100 : raw;
  const sign = pct < 0 ? '-' : signed && pct > 0 ? '+' : '';
  return `${sign}${Math.abs(pct).toFixed(decimals)}%`;
}

export function formatTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

const FEED_SOURCE_LABELS = {
  binance: 'Binance Live',
  coingecko: 'CoinGecko Live',
  kraken: 'Kraken Live',
  simulator: 'Симулятор'
};

const SIGNAL_META = {
  BUY: { label: 'ПОКУПКА', cls: 'badge-emerald' },
  DCA: { label: 'DCA ДОКУПКА', cls: 'badge-sky' },
  SELL_PROFIT: { label: 'ПРОДАЖА +', cls: 'badge-emerald' },
  TRAILING: { label: 'ТРЕЙЛИНГ', cls: 'badge-amber' },
  HOLD_WAIT: { label: 'УДЕРЖАНИЕ', cls: 'badge-amber' },
  WATCH: { label: 'НАБЛЮДЕНИЕ', cls: 'badge-neutral' }
};

const SIDE_META = {
  BUY: { label: 'ПОКУПКА', cls: 'badge-sky' },
  DCA: { label: 'DCA', cls: 'badge-amber' },
  SELL: { label: 'ПРОДАЖА', cls: 'badge-emerald' }
};

/**
 * Render top status badges (Server/Browser mode, Feed source, Running/Paused state).
 */
export function renderStatusBadges(dom, state, runtimeMode, connectionError = false) {
  if (dom.badgeRuntimeMode) {
    if (connectionError) {
      dom.badgeRuntimeMode.className = 'badge badge-coral';
      dom.badgeRuntimeMode.innerHTML = `<span class="status-dot dot-coral"></span>Нет связи с сервером`;
    } else if (runtimeMode === 'server') {
      dom.badgeRuntimeMode.className = 'badge badge-sky';
      dom.badgeRuntimeMode.innerHTML = `<span class="status-dot dot-sky"></span>Режим: Сервер`;
    } else {
      dom.badgeRuntimeMode.className = 'badge badge-neutral';
      dom.badgeRuntimeMode.innerHTML = `<span class="status-dot dot-sky"></span>Режим: Браузер`;
    }
  }

  if (dom.badgeFeedSource) {
    const srcKey = state?.feedSource || 'simulator';
    const srcLabel = FEED_SOURCE_LABELS[srcKey] || srcKey;
    const isLive = state?.feedStatus === 'live';
    const cls = isLive ? 'badge-emerald' : state?.feedStatus === 'error' ? 'badge-coral' : 'badge-amber';
    const dot = isLive ? 'dot-emerald' : state?.feedStatus === 'error' ? 'dot-coral' : 'dot-amber';
    dom.badgeFeedSource.className = `badge ${cls}`;
    dom.badgeFeedSource.innerHTML = `<span class="status-dot ${dot}"></span>Поток: ${escapeHtml(srcLabel)}`;
  }

  if (dom.badgeAgentState) {
    const running = Boolean(state?.running);
    dom.badgeAgentState.className = `badge ${running ? 'badge-emerald' : 'badge-amber'}`;
    dom.badgeAgentState.innerHTML = `<span class="status-dot ${running ? 'dot-emerald' : 'dot-amber'}"></span>${running ? 'Активен' : 'Пауза'}`;
  }

  if (dom.btnToggleAgent && dom.toggleAgentLabel && dom.toggleAgentIcon) {
    const running = Boolean(state?.running);
    dom.btnToggleAgent.classList.toggle('is-running', running);
    dom.toggleAgentLabel.textContent = running ? 'Пауза' : 'Старт';
    dom.toggleAgentIcon.innerHTML = running
      ? `<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><rect x="2" y="1.5" width="3" height="9" rx="0.8"/><rect x="7" y="1.5" width="3" height="9" rx="0.8"/></svg>`
      : `<svg width="11" height="11" viewBox="0 0 12 12" fill="currentColor"><path d="M2.5 1.7a.6.6 0 0 1 .9-.52l7 4.3a.6.6 0 0 1 0 1.04l-7 4.3A.6.6 0 0 1 2.5 10.3V1.7Z"/></svg>`;
  }
}

/**
 * Render 4 KPI cards.
 */
export function renderKpis(dom, state) {
  const s = state?.summary || {};
  const cfg = state?.config || {};
  const positions = Array.isArray(state?.positions) ? state.positions : [];

  const totalEquity = Number(s.totalEquity) || 0;
  const initialBalance = Number(s.initialBalance) || Number(cfg.initialBalance) || 10000;
  const totalPnl = Number(s.totalPnl) || 0;
  const totalPnlPct = Number(s.totalPnlPct) || 0;
  const cashBalance = Number(s.cashBalance) || 0;
  const holdingsValue = Number(s.holdingsValue) || 0;
  const realizedPnl = Math.max(0, Number(s.realizedPnl) || 0);
  const unrealizedPnl = Number(s.unrealizedPnl) || 0;
  const sellCount = Number(s.sellCount) || 0;
  const winRate = Number(s.winRate) || 0;

  // 1. Total Equity
  if (dom.kpiEquityValue) dom.kpiEquityValue.textContent = formatUsd(totalEquity);
  if (dom.kpiEquityDelta) {
    const deltaCls = totalPnl > 0 ? 'badge-emerald' : totalPnl < 0 ? 'badge-coral' : 'badge-neutral';
    dom.kpiEquityDelta.className = `kpi-pill mono ${deltaCls}`;
    dom.kpiEquityDelta.textContent = formatPct(totalPnlPct, { signed: true });
  }
  if (dom.kpiEquitySub) {
    dom.kpiEquitySub.textContent = `Старт: ${formatUsd(initialBalance)} · Итог: ${formatUsd(totalPnl, { signed: true })}`;
  }

  // 2. Cash Balance
  const cashShare = totalEquity > 0 ? (cashBalance / totalEquity) * 100 : 100;
  if (dom.kpiCashValue) dom.kpiCashValue.textContent = formatUsd(cashBalance);
  if (dom.kpiCashShare) dom.kpiCashShare.textContent = `${cashShare.toFixed(1)}%`;
  if (dom.kpiCashSub) {
    const reservePct = ((Number(cfg.minCashReservePct) || 0.15) * 100).toFixed(0);
    dom.kpiCashSub.textContent = `Неснижаемый резерв: ${reservePct}%`;
  }

  // 3. Realized Profit (strictly >= 0)
  if (dom.kpiRealizedValue) {
    dom.kpiRealizedValue.textContent = formatUsd(realizedPnl, { signed: realizedPnl > 0 });
  }
  if (dom.kpiWinrateBadge) {
    dom.kpiWinrateBadge.textContent = sellCount > 0 ? `${winRate.toFixed(0)}% Win Rate` : '0 убыточных';
  }
  if (dom.kpiRealizedSub) {
    dom.kpiRealizedSub.textContent = `Закрытых продаж в плюс: ${sellCount}`;
  }

  // 4. Unrealized PnL
  if (dom.kpiUnrealizedValue) {
    const cls = unrealizedPnl > 0.005 ? 'text-emerald' : unrealizedPnl < -0.005 ? 'text-coral' : '';
    dom.kpiUnrealizedValue.className = `kpi-value mono ${cls}`;
    dom.kpiUnrealizedValue.textContent = formatUsd(unrealizedPnl, { signed: Math.abs(unrealizedPnl) >= 0.005 });
  }
  if (dom.kpiPositionsCount) {
    dom.kpiPositionsCount.className = `kpi-pill mono ${positions.length > 0 ? 'badge-amber' : 'badge-neutral'}`;
    dom.kpiPositionsCount.textContent = `${positions.length} поз.`;
  }
  if (dom.kpiUnrealizedSub) {
    dom.kpiUnrealizedSub.textContent = `В открытых позициях: ${formatUsd(holdingsValue)}`;
  }
}

/**
 * Render No-Loss Guardrail Telemetry stats & chart meta header.
 */
export function renderGuardrailStats(dom, state) {
  const s = state?.summary || {};
  const cfg = state?.config || {};

  if (dom.chartMeta) {
    const ticks = Number(state?.tickCount) || 0;
    dom.chartMeta.textContent = `Тик #${ticks} · Обновлено: ${formatTime(state?.lastUpdated)}`;
  }

  if (dom.statBlockedSells) {
    dom.statBlockedSells.textContent = String(Number(s.blockedLossSells) || 0);
  }
  if (dom.statClosedWins) {
    const sells = Number(s.sellCount) || 0;
    const wr = sells > 0 ? ` (${(Number(s.winRate) || 100).toFixed(0)}%)` : '';
    dom.statClosedWins.textContent = `${sells}${wr}`;
  }
  if (dom.statFeesPaid) {
    dom.statFeesPaid.textContent = formatUsd(s.totalFeesPaid || 0);
  }
  if (dom.statProfitConfig) {
    const minP = ((Number(cfg.minProfitPct) || 0.012) * 100).toFixed(1);
    const trailP = ((Number(cfg.trailingStopPct) || 0.004) * 100).toFixed(2);
    dom.statProfitConfig.textContent = `${minP}% / ${trailP}%`;
  }
  if (dom.guardrailRuleLabel) {
    const minP = ((Number(cfg.minProfitPct) || 0.012) * 100).toFixed(2);
    dom.guardrailRuleLabel.textContent = `Порог ≥ +${minP}%`;
  }
}

/**
 * Render Open Positions table with breakeven, target sell, trailing peak & progress bar.
 */
export function renderPositions(dom, state) {
  const positions = Array.isArray(state?.positions) ? state.positions : [];
  const holdingsValue = Number(state?.summary?.holdingsValue) || 0;

  if (dom.positionsHeaderBadge) {
    dom.positionsHeaderBadge.textContent = `${positions.length} ${pluralize(positions.length, 'актив', 'актива', 'активов')}`;
    dom.positionsHeaderBadge.className = `badge mono ${positions.length > 0 ? 'badge-sky' : 'badge-neutral'}`;
  }
  if (dom.positionsTotalValue) {
    dom.positionsTotalValue.textContent = `Оценка позиций: ${formatUsd(holdingsValue)}`;
  }

  if (!dom.positionsContainer) return;

  if (positions.length === 0) {
    dom.positionsContainer.innerHTML = `
      <div class="empty-state">
        Нет открытых позиций — агент удерживает свободный USDT и ожидает точку входа по просадке SMA / RSI.
      </div>
    `;
    return;
  }

  const rowsHtml = positions
    .map((pos) => {
      const sym = escapeHtml(pos.symbol);
      const name = escapeHtml(pos.name || pos.symbol);
      const pnl = Number(pos.unrealizedPnl) || 0;
      const pnlPct = Number(pos.unrealizedPnlPct) || 0;
      const pnlCls = pnl > 0 ? 'text-emerald' : pnl < 0 ? 'text-coral' : 'text-secondary';
      const rawProgress = Number(pos.progressToTargetPct);
      const progress = Number.isFinite(rawProgress) ? rawProgress : 0;
      const barWidth = Math.max(4, Math.min(100, progress));

      let fillCls = 'is-building';
      if (pos.trailingActive) fillCls = 'is-trailing';
      else if (progress >= 100) fillCls = 'is-ready';
      else if (pnl < 0) fillCls = 'is-dip';

      const dcaBadge =
        Number(pos.dcaCount) > 0
          ? `<span class="badge badge-sky mono">DCA ×${Number(pos.dcaCount)}</span>`
          : '';
      const trailingBadge = pos.trailingActive
        ? `<span class="badge badge-amber mono" title="Трейлинг-стоп активирован от пика">Трейлинг · Пик ${escapeHtml(formatPrice(pos.peakPrice))}</span>`
        : '';

      return `
        <tr>
          <td>
            <div class="asset-cell">
              <span class="asset-symbol-badge">${sym}</span>
              <div class="asset-meta">
                <span class="asset-sym">${sym} ${dcaBadge} ${trailingBadge}</span>
                <span class="asset-name">${name} · Вход ${escapeHtml(formatTime(pos.openedAt))}</span>
              </div>
            </div>
          </td>
          <td class="num-col mono">
            ${escapeHtml(formatQty(pos.quantity))}
            <span class="price-sub-line">${escapeHtml(formatUsd(pos.marketValue))}</span>
          </td>
          <td class="num-col mono">
            ${escapeHtml(formatPrice(pos.avgEntryPrice))}
            <span class="price-sub-line">Б/У: ${escapeHtml(formatPrice(pos.breakevenPrice))}</span>
          </td>
          <td class="num-col mono text-emerald">
            ${escapeHtml(formatPrice(pos.targetSellPrice))}
          </td>
          <td class="num-col mono">
            ${escapeHtml(formatPrice(pos.currentPrice))}
          </td>
          <td class="num-col mono ${pnlCls}">
            ${escapeHtml(formatUsd(pnl, { signed: true }))}
            <span class="price-sub-line ${pnlCls}">${escapeHtml(formatPct(pnlPct, { signed: true }))}</span>
          </td>
          <td class="target-progress-cell">
            <div class="progress-top">
              <span class="text-muted">${pos.trailingActive ? 'Трейлинг-профит' : progress >= 100 ? 'Цель достигнута' : 'К цели продажи'}</span>
              <span class="mono ${progress >= 100 ? 'text-emerald' : pos.trailingActive ? 'text-amber' : 'text-secondary'}">${progress.toFixed(0)}%</span>
            </div>
            <div class="progress-track">
              <div class="progress-fill ${fillCls}" style="width:${barWidth.toFixed(1)}%"></div>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  dom.positionsContainer.innerHTML = `
    <table class="data-table positions-table" id="positions-table">
      <thead>
        <tr>
          <th>Актив / Статус</th>
          <th class="num-col">Объём / Стоимость</th>
          <th class="num-col">Ср. вход / Безубыток</th>
          <th class="num-col">Цель продажи (+)</th>
          <th class="num-col">Текущая цена</th>
          <th class="num-col">Плавающий PnL</th>
          <th>Прогресс к профиту</th>
        </tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>
  `;
}

/**
 * Render Live Crypto Market Watchlist table with sparklines & price flash feedback.
 */
export function renderMarkets(dom, state, prevPriceMap) {
  const markets = Array.isArray(state?.markets) ? state.markets : [];
  const rsiBuyThreshold = Number(state?.config?.rsiBuyThreshold) || 44;

  if (dom.marketCountBadge) {
    dom.marketCountBadge.textContent = `${markets.length} ${pluralize(markets.length, 'пара', 'пары', 'пар')}`;
  }
  if (dom.marketFeedMeta) {
    const src = FEED_SOURCE_LABELS[state?.feedSource] || 'Поток';
    dom.marketFeedMeta.textContent = `${src} · RSI ≤ ${rsiBuyThreshold} · Порог входа −${((Number(state?.config?.dipThresholdPct) || 0.008) * 100).toFixed(1)}% от SMA`;
  }

  if (!dom.marketTableBody) return;
  if (!markets.length) {
    dom.marketTableBody.innerHTML = `<tr><td colspan="7" class="empty-cell">Нет рыночных данных.</td></tr>`;
    return;
  }

  dom.marketTableBody.innerHTML = markets
    .map((m) => {
      const sym = escapeHtml(m.symbol);
      const name = escapeHtml(m.name || m.symbol);
      const price = Number(m.price) || 0;
      const lastRendered = prevPriceMap.get(m.symbol);
      let flashCls = '';
      if (Number.isFinite(lastRendered) && lastRendered > 0 && price !== lastRendered) {
        flashCls = price > lastRendered ? 'price-flash-up' : 'price-flash-down';
      }
      prevPriceMap.set(m.symbol, price);

      const change24h = Number(m.change24hPct) || 0;
      const changeCls = change24h > 0 ? 'text-emerald' : change24h < 0 ? 'text-coral' : 'text-secondary';

      const rsi = Number(m.rsi);
      const rsiVal = Number.isFinite(rsi) ? rsi : 50;
      const rsiCls =
        rsiVal <= rsiBuyThreshold
          ? 'badge-emerald'
          : rsiVal >= 70
            ? 'badge-coral'
            : 'badge-neutral';

      const dev = Number(m.deviationPct) || 0;
      const devCls = dev <= -0.5 ? 'text-emerald' : dev >= 0.8 ? 'text-amber' : 'text-secondary';

      const sig = SIGNAL_META[m.signal] || SIGNAL_META.WATCH;
      const reason = escapeHtml(m.signalReason || '');

      return `
        <tr data-symbol="${sym}">
          <td>
            <div class="asset-cell">
              <span class="asset-symbol-badge">${sym}</span>
              <div class="asset-meta">
                <span class="asset-sym">${sym}</span>
                <span class="asset-name">${name}</span>
              </div>
            </div>
          </td>
          <td class="num-col mono">
            <span class="price-pill ${flashCls}">${escapeHtml(formatPrice(price))}</span>
          </td>
          <td class="num-col mono ${changeCls}">
            ${escapeHtml(formatPct(change24h, { signed: true }))}
          </td>
          <td class="spark-col">
            <canvas class="sparkline-canvas" data-sparkline="${sym}" width="96" height="28" aria-label="Тренд ${sym}"></canvas>
          </td>
          <td class="num-col">
            <span class="rsi-pill mono ${rsiCls}">${rsiVal.toFixed(1)}</span>
          </td>
          <td class="num-col mono ${devCls}">
            ${escapeHtml(formatPct(dev, { signed: true }))}
          </td>
          <td>
            <div class="signal-cell" title="${reason}">
              <span class="badge ${sig.cls}">${sig.label}</span>
              <span class="signal-reason">${reason}</span>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  // Draw crisp HiDPI sparklines on mounted canvases
  for (const m of markets) {
    const canvas = dom.marketTableBody.querySelector(`canvas[data-sparkline="${CSS.escape(m.symbol)}"]`);
    if (canvas) {
      drawSparkline(canvas, m.history, (Number(m.change24hPct) || 0) >= 0);
    }
  }
}

/**
 * Render Trade History table filtered by side (ALL | BUY | DCA | SELL).
 */
export function renderTrades(dom, state, activeFilter = 'ALL') {
  const allTrades = Array.isArray(state?.trades) ? state.trades : [];
  const filtered =
    activeFilter === 'ALL'
      ? allTrades
      : allTrades.filter((t) => t.side === activeFilter);

  if (dom.tradesCountBadge) {
    dom.tradesCountBadge.textContent = String(filtered.length);
  }

  if (!dom.tradesTableBody) return;

  if (!filtered.length) {
    const emptyMsg =
      activeFilter === 'ALL'
        ? 'Сделок пока нет. Агент отслеживает сигналы для входа.'
        : 'Нет сделок в выбранной категории.';
    dom.tradesTableBody.innerHTML = `<tr><td colspan="7" class="empty-cell">${emptyMsg}</td></tr>`;
    return;
  }

  dom.tradesTableBody.innerHTML = filtered
    .slice(0, 80)
    .map((t) => {
      const sideMeta = SIDE_META[t.side] || { label: t.side, cls: 'badge-neutral' };
      const isSell = t.side === 'SELL';
      const pnlCell = isSell && t.realizedPnl !== null && t.realizedPnl !== undefined
        ? `<span class="text-emerald">${escapeHtml(formatUsd(t.realizedPnl, { signed: true }))}</span>
           <span class="price-sub-line text-emerald">${escapeHtml(formatPct(t.realizedPnlPct || 0, { signed: true }))}</span>`
        : `<span class="text-muted">—</span>`;

      return `
        <tr title="${escapeHtml(t.reason || '')}">
          <td class="mono text-muted">${escapeHtml(formatTime(t.timestamp))}</td>
          <td class="mono"><strong>${escapeHtml(t.symbol)}</strong></td>
          <td><span class="badge ${sideMeta.cls}">${sideMeta.label}</span></td>
          <td class="num-col mono">${escapeHtml(formatPrice(t.price))}</td>
          <td class="num-col mono">
            ${escapeHtml(formatQty(t.quantity))}
            <span class="price-sub-line">${escapeHtml(formatUsd(t.notional))}</span>
          </td>
          <td class="num-col mono text-muted">${escapeHtml(formatUsd(t.fee))}</td>
          <td class="num-col mono">${pnlCell}</td>
        </tr>
      `;
    })
    .join('');
}

/**
 * Render Live Agent Decision Log feed.
 */
export function renderLogs(dom, state) {
  const logs = Array.isArray(state?.logs) ? state.logs : [];
  if (dom.logsCountBadge) {
    dom.logsCountBadge.textContent = String(logs.length);
  }
  if (!dom.agentLogFeed) return;

  if (!logs.length) {
    dom.agentLogFeed.innerHTML = `<div class="empty-state">Журнал решений пуст. Ожидание цикла анализа…</div>`;
    return;
  }

  const dotByLevel = {
    buy: 'dot-sky',
    sell: 'dot-emerald',
    guard: 'dot-amber',
    warn: 'dot-coral',
    info: 'dot-muted'
  };

  dom.agentLogFeed.innerHTML = logs
    .slice(0, 80)
    .map((entry) => {
      const lvl = escapeHtml(entry.level || 'info');
      const dotCls = dotByLevel[entry.level] || 'dot-muted';
      const symTag = entry.symbol ? `<span class="log-symbol">${escapeHtml(entry.symbol)}</span>` : '';
      return `
        <div class="log-item level-${lvl}">
          <span class="log-time mono">${escapeHtml(formatTime(entry.timestamp))}</span>
          <span class="log-dot-wrap"><span class="status-dot ${dotCls}"></span></span>
          <div class="log-body">${symTag}${escapeHtml(entry.message)}</div>
        </div>
      `;
    })
    .join('');
}

function pluralize(n, one, few, many) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}
