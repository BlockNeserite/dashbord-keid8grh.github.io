/**
 * HiDPI Canvas visualizations for the Crypto No-Loss Trading Dashboard:
 * - EquityChart (interactive crosshair + tooltip + ResizeObserver)
 * - drawSparkline (compact trend sparkline for market watchlist rows)
 * - renderAllocationBar (horizontal capital allocation bar + legend)
 */

const COIN_COLORS = {
  USDT: '#334155',
  BTC: '#F59E0B',
  ETH: '#38BDF8',
  SOL: '#10B981',
  BNB: '#EAB308',
  XRP: '#60A5FA',
  ADA: '#2DD4BF',
  DOGE: '#FB923C',
  AVAX: '#F87171'
};

const FALLBACK_PALETTE = ['#38BDF8', '#10B981', '#F59E0B', '#2DD4BF', '#FB923C', '#60A5FA'];

function fmtUsdShort(value) {
  const num = Number(value) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1000000) {
    return `${sign}$${(abs / 1000000).toFixed(2)}M`;
  }
  return `${sign}$${abs.toLocaleString('ru-RU', {
    minimumFractionDigits: abs >= 1000 ? 0 : 2,
    maximumFractionDigits: abs >= 1000 ? 0 : 2
  })}`;
}

function fmtUsdExact(value, signed = false) {
  const num = Number(value) || 0;
  const sign = num < 0 ? '-' : signed && num > 0 ? '+' : '';
  const abs = Math.abs(num);
  return `${sign}$${abs.toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })}`;
}

function fmtTimeShort(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit'
  });
}

function escapeAttr(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export class EquityChart {
  constructor(canvas, tooltipEl) {
    this.canvas = canvas;
    this.tooltipEl = tooltipEl;
    this.ctx = canvas ? canvas.getContext('2d') : null;
    this.history = [];
    this.initialBalance = 10000;
    this.hoverIndex = -1;
    this.points = [];
    this.plotRect = { left: 64, right: 16, top: 18, bottom: 28, width: 100, height: 100 };

    this._onMouseMove = this._handleMouseMove.bind(this);
    this._onMouseLeave = this._handleMouseLeave.bind(this);

    if (this.canvas) {
      this.canvas.addEventListener('mousemove', this._onMouseMove);
      this.canvas.addEventListener('mouseleave', this._onMouseLeave);

      if (typeof ResizeObserver !== 'undefined' && this.canvas.parentElement) {
        this._resizeObserver = new ResizeObserver(() => {
          this.render();
        });
        this._resizeObserver.observe(this.canvas.parentElement);
      }
    }
  }

  update(equityHistory, initialBalance) {
    this.history = Array.isArray(equityHistory) ? equityHistory : [];
    this.initialBalance = Number(initialBalance) > 0 ? Number(initialBalance) : 10000;
    if (this.hoverIndex >= this.history.length) {
      this.hoverIndex = -1;
      this._hideTooltip();
    }
    this.render();
  }

  render() {
    if (!this.canvas || !this.ctx) return;

    const parent = this.canvas.parentElement;
    const cssWidth = Math.max(240, (parent ? parent.clientWidth - 28 : this.canvas.clientWidth) || 600);
    const cssHeight = Math.max(240, (parent ? parent.clientHeight - 22 : this.canvas.clientHeight) || 268);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    const targetW = Math.round(cssWidth * dpr);
    const targetH = Math.round(cssHeight * dpr);
    if (this.canvas.width !== targetW || this.canvas.height !== targetH) {
      this.canvas.width = targetW;
      this.canvas.height = targetH;
      this.canvas.style.width = `${cssWidth}px`;
      this.canvas.style.height = `${cssHeight}px`;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, cssWidth, cssHeight);

    const padLeft = 68;
    const padRight = 18;
    const padTop = 18;
    const padBottom = 30;
    const plotW = Math.max(40, cssWidth - padLeft - padRight);
    const plotH = Math.max(40, cssHeight - padTop - padBottom);
    this.plotRect = { left: padLeft, right: padRight, top: padTop, bottom: padBottom, width: plotW, height: plotH };

    const data = this.history;
    if (!data.length) {
      this._drawEmpty(ctx, cssWidth, cssHeight);
      ctx.restore();
      return;
    }

    // Compute Y domain including initialBalance
    let minVal = this.initialBalance;
    let maxVal = this.initialBalance;
    for (let i = 0; i < data.length; i++) {
      const eq = Number(data[i].totalEquity);
      if (Number.isFinite(eq)) {
        if (eq < minVal) minVal = eq;
        if (eq > maxVal) maxVal = eq;
      }
    }

    const spread = maxVal - minVal;
    const minPadding = Math.max(this.initialBalance * 0.004, 15);
    const padY = spread > 0 ? Math.max(spread * 0.18, minPadding * 0.35) : minPadding;
    const yMin = minVal - padY;
    const yMax = maxVal + padY;
    const yRange = Math.max(yMax - yMin, 1);

    const xForIndex = (idx) => {
      if (data.length === 1) return padLeft + plotW * 0.5;
      return padLeft + (idx / (data.length - 1)) * plotW;
    };

    const yForValue = (val) => {
      const ratio = (val - yMin) / yRange;
      return padTop + plotH - ratio * plotH;
    };

    // Horizontal grid lines + Y labels
    const yTicks = 4;
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';

    for (let i = 0; i <= yTicks; i++) {
      const val = yMin + (yRange * i) / yTicks;
      const y = Math.round(yForValue(val)) + 0.5;

      ctx.beginPath();
      ctx.strokeStyle = '#1A2330';
      ctx.lineWidth = 1;
      ctx.moveTo(padLeft, y);
      ctx.lineTo(padLeft + plotW, y);
      ctx.stroke();

      ctx.fillStyle = '#64748B';
      ctx.fillText(fmtUsdShort(val), padLeft - 10, y);
    }

    // Initial Balance dashed baseline
    const baseY = Math.round(yForValue(this.initialBalance)) + 0.5;
    if (baseY >= padTop && baseY <= padTop + plotH) {
      ctx.save();
      ctx.beginPath();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = '#475569';
      ctx.lineWidth = 1;
      ctx.moveTo(padLeft, baseY);
      ctx.lineTo(padLeft + plotW, baseY);
      ctx.stroke();
      ctx.restore();
    }

    // Compute plotted points
    this.points = data.map((item, idx) => ({
      x: xForIndex(idx),
      y: yForValue(Number(item.totalEquity) || this.initialBalance),
      item
    }));

    const latestEq = Number(data[data.length - 1].totalEquity) || this.initialBalance;
    const isAbove = latestEq >= this.initialBalance;
    const lineColor = isAbove ? '#10B981' : '#EF4444';
    const fillTop = isAbove ? 'rgba(16, 185, 129, 0.18)' : 'rgba(239, 68, 68, 0.16)';
    const fillBottom = isAbove ? 'rgba(16, 185, 129, 0.0)' : 'rgba(239, 68, 68, 0.0)';

    if (this.points.length >= 2) {
      // Subtle gradient area under equity curve
      ctx.beginPath();
      ctx.moveTo(this.points[0].x, this.points[0].y);
      for (let i = 1; i < this.points.length; i++) {
        ctx.lineTo(this.points[i].x, this.points[i].y);
      }
      ctx.lineTo(this.points[this.points.length - 1].x, padTop + plotH);
      ctx.lineTo(this.points[0].x, padTop + plotH);
      ctx.closePath();

      const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
      grad.addColorStop(0, fillTop);
      grad.addColorStop(1, fillBottom);
      ctx.fillStyle = grad;
      ctx.fill();

      // Crisp main equity line
      ctx.beginPath();
      ctx.moveTo(this.points[0].x, this.points[0].y);
      for (let i = 1; i < this.points.length; i++) {
        ctx.lineTo(this.points[i].x, this.points[i].y);
      }
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 2;
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      ctx.stroke();
    } else if (this.points.length === 1) {
      // Single point horizontal reference segment
      const pt = this.points[0];
      ctx.beginPath();
      ctx.strokeStyle = lineColor;
      ctx.lineWidth = 2;
      ctx.moveTo(padLeft, pt.y);
      ctx.lineTo(pt.x, pt.y);
      ctx.stroke();
    }

    // Latest point dot
    const lastPt = this.points[this.points.length - 1];
    ctx.beginPath();
    ctx.arc(lastPt.x, lastPt.y, 4, 0, Math.PI * 2);
    ctx.fillStyle = lineColor;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(lastPt.x, lastPt.y, 6.5, 0, Math.PI * 2);
    ctx.strokeStyle = isAbove ? 'rgba(16, 185, 129, 0.35)' : 'rgba(239, 68, 68, 0.35)';
    ctx.lineWidth = 1.5;
    ctx.stroke();

    // X-axis timestamps
    ctx.fillStyle = '#64748B';
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.textBaseline = 'top';
    const labelCount = Math.min(data.length, plotW < 420 ? 3 : 5);
    if (labelCount === 1) {
      ctx.textAlign = 'center';
      ctx.fillText(fmtTimeShort(data[0].timestamp), this.points[0].x, padTop + plotH + 9);
    } else {
      for (let i = 0; i < labelCount; i++) {
        const idx = Math.round((i * (data.length - 1)) / (labelCount - 1));
        const pt = this.points[idx];
        ctx.textAlign = i === 0 ? 'left' : i === labelCount - 1 ? 'right' : 'center';
        ctx.fillText(fmtTimeShort(pt.item.timestamp), pt.x, padTop + plotH + 9);
      }
    }

    // Hover crosshair & highlighted point
    if (this.hoverIndex >= 0 && this.hoverIndex < this.points.length) {
      const hp = this.points[this.hoverIndex];
      const hx = Math.round(hp.x) + 0.5;

      ctx.beginPath();
      ctx.strokeStyle = '#334155';
      ctx.lineWidth = 1;
      ctx.moveTo(hx, padTop);
      ctx.lineTo(hx, padTop + plotH);
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(hp.x, hp.y, 5, 0, Math.PI * 2);
      ctx.fillStyle = '#0B0F14';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = lineColor;
      ctx.stroke();
    }

    ctx.restore();
  }

  _drawEmpty(ctx, w, h) {
    ctx.fillStyle = '#64748B';
    ctx.font = '13px "Inter", sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('Ожидание данных кривой капитала…', w / 2, h / 2);
  }

  _handleMouseMove(evt) {
    if (!this.points.length || !this.canvas) return;
    const rect = this.canvas.getBoundingClientRect();
    const mx = evt.clientX - rect.left;

    // Find closest point by X
    let bestIdx = 0;
    let bestDist = Infinity;
    for (let i = 0; i < this.points.length; i++) {
      const d = Math.abs(this.points[i].x - mx);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = i;
      }
    }

    this.hoverIndex = bestIdx;
    this.render();
    this._showTooltip(this.points[bestIdx], rect.width);
  }

  _handleMouseLeave() {
    this.hoverIndex = -1;
    this._hideTooltip();
    this.render();
  }

  _showTooltip(pt, stageWidth) {
    if (!this.tooltipEl || !pt) return;
    const item = pt.item;
    const realized = Number(item.realizedPnl) || 0;
    const realizedCls = realized > 0 ? 'text-emerald' : 'text-secondary';

    this.tooltipEl.innerHTML = `
      <div class="chart-tooltip-time mono">${escapeAttr(fmtTimeShort(item.timestamp))}</div>
      <div class="chart-tooltip-row">
        <span class="chart-tooltip-label">Капитал</span>
        <span class="mono">${escapeAttr(fmtUsdExact(item.totalEquity))}</span>
      </div>
      <div class="chart-tooltip-row">
        <span class="chart-tooltip-label">Свободно USDT</span>
        <span class="mono">${escapeAttr(fmtUsdExact(item.cashBalance))}</span>
      </div>
      <div class="chart-tooltip-row">
        <span class="chart-tooltip-label">В позициях</span>
        <span class="mono">${escapeAttr(fmtUsdExact(item.holdingsValue))}</span>
      </div>
      <div class="chart-tooltip-row">
        <span class="chart-tooltip-label">Реал. прибыль</span>
        <span class="mono ${realizedCls}">${escapeAttr(fmtUsdExact(realized, true))}</span>
      </div>
    `;
    this.tooltipEl.hidden = false;

    const tipWidth = this.tooltipEl.offsetWidth || 200;
    let left = pt.x + 18;
    if (left + tipWidth > stageWidth - 6) {
      left = Math.max(10, pt.x - tipWidth - 14);
    }
    const top = Math.max(12, Math.min(pt.y - 24, 150));
    this.tooltipEl.style.left = `${left}px`;
    this.tooltipEl.style.top = `${top}px`;
  }

  _hideTooltip() {
    if (this.tooltipEl) {
      this.tooltipEl.hidden = true;
    }
  }

  destroy() {
    if (this.canvas) {
      this.canvas.removeEventListener('mousemove', this._onMouseMove);
      this.canvas.removeEventListener('mouseleave', this._onMouseLeave);
    }
    if (this._resizeObserver) {
      this._resizeObserver.disconnect();
    }
  }
}

/**
 * Draw crisp HiDPI mini sparkline onto a small canvas element.
 */
export function drawSparkline(canvas, history, isPositive = true) {
  if (!canvas) return;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const cssW = 96;
  const cssH = 28;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
  }

  ctx.save();
  ctx.scale(dpr, dpr);
  ctx.clearRect(0, 0, cssW, cssH);

  const values = Array.isArray(history)
    ? history.map(Number).filter((v) => Number.isFinite(v) && v > 0)
    : [];

  const strokeColor = isPositive ? '#10B981' : '#EF4444';
  const fillColor = isPositive ? 'rgba(16, 185, 129, 0.14)' : 'rgba(239, 68, 68, 0.14)';

  if (values.length < 2) {
    ctx.beginPath();
    ctx.strokeStyle = '#334155';
    ctx.lineWidth = 1.25;
    ctx.moveTo(4, cssH / 2);
    ctx.lineTo(cssW - 4, cssH / 2);
    ctx.stroke();
    ctx.restore();
    return;
  }

  let min = values[0];
  let max = values[0];
  for (let i = 1; i < values.length; i++) {
    if (values[i] < min) min = values[i];
    if (values[i] > max) max = values[i];
  }

  const padX = 3;
  const padY = 4;
  const w = cssW - padX * 2;
  const h = cssH - padY * 2;
  const range = max - min;

  const pts = values.map((v, i) => {
    const x = padX + (i / (values.length - 1)) * w;
    const y = range > 0 ? padY + h - ((v - min) / range) * h : padY + h * 0.5;
    return { x, y };
  });

  // Soft fill under sparkline
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i].x, pts[i].y);
  }
  ctx.lineTo(pts[pts.length - 1].x, cssH - 1);
  ctx.lineTo(pts[0].x, cssH - 1);
  ctx.closePath();
  ctx.fillStyle = fillColor;
  ctx.fill();

  // Line
  ctx.beginPath();
  ctx.moveTo(pts[0].x, pts[0].y);
  for (let i = 1; i < pts.length; i++) {
    ctx.lineTo(pts[i].x, pts[i].y);
  }
  ctx.strokeStyle = strokeColor;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  ctx.stroke();

  // End point indicator
  const last = pts[pts.length - 1];
  ctx.beginPath();
  ctx.arc(last.x, last.y, 2, 0, Math.PI * 2);
  ctx.fillStyle = strokeColor;
  ctx.fill();

  ctx.restore();
}

/**
 * Render horizontal portfolio allocation bar and color-coded legend.
 */
export function renderAllocationBar(barEl, legendEl, summary, positions) {
  if (!barEl || !legendEl) return;

  const totalEquity = Math.max(Number(summary?.totalEquity) || 0, 0.0001);
  const cashBalance = Math.max(Number(summary?.cashBalance) || 0, 0);
  const safePositions = Array.isArray(positions) ? positions : [];

  const segments = [
    {
      symbol: 'USDT',
      label: 'USDT (Свободно)',
      value: cashBalance,
      pct: (cashBalance / totalEquity) * 100,
      color: COIN_COLORS.USDT
    }
  ];

  safePositions
    .slice()
    .sort((a, b) => (Number(b.marketValue) || 0) - (Number(a.marketValue) || 0))
    .forEach((pos, idx) => {
      const val = Math.max(Number(pos.marketValue) || 0, 0);
      if (val <= 0) return;
      segments.push({
        symbol: pos.symbol,
        label: pos.symbol,
        value: val,
        pct: (val / totalEquity) * 100,
        color: COIN_COLORS[pos.symbol] || FALLBACK_PALETTE[idx % FALLBACK_PALETTE.length]
      });
    });

  barEl.innerHTML = segments
    .filter((s) => s.pct > 0.2)
    .map(
      (s) =>
        `<div class="allocation-segment" style="width:${Math.min(100, s.pct).toFixed(2)}%;background-color:${s.color}" title="${escapeAttr(s.label)}: ${s.pct.toFixed(1)}% (${escapeAttr(fmtUsdExact(s.value))})"></div>`
    )
    .join('');

  legendEl.innerHTML = segments
    .map(
      (s) => `
      <span class="alloc-item">
        <span class="alloc-dot" style="background-color:${s.color}"></span>
        <span>${escapeAttr(s.label)}</span>
        <span class="alloc-val mono">${s.pct.toFixed(1)}%</span>
      </span>`
    )
    .join('');
}
