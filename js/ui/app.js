/**
 * Dual-mode controller for the No-Loss Crypto Trading Dashboard.
 * - Server Mode: probes /api/health; polls /api/state and dispatches POST commands.
 * - Browser Mode: dynamically imports TradingAgent from ../engine/tradingAgent.js,
 *   persists state in localStorage, and runs autonomously on static hosting (GitHub Pages).
 */

import { EquityChart, renderAllocationBar } from './charts.js';
import {
  escapeHtml,
  formatPct,
  formatPrice,
  formatUsd,
  renderGuardrailStats,
  renderKpis,
  renderLogs,
  renderMarkets,
  renderPositions,
  renderStatusBadges,
  renderTrades
} from './components.js';

const STORAGE_KEY = 'crypto_noloss_agent_v1';
const HEALTH_TIMEOUT_MS = 1200;
const SERVER_POLL_MS = 1500;
const BROWSER_SYNC_MS = 450;

const FALLBACK_DEFAULT_CONFIG = {
  initialBalance: 10000,
  feeRate: 0.001,
  minProfitPct: 0.012,
  trailingStopPct: 0.004,
  tradeSizePct: 0.12,
  maxAllocationPerCoin: 0.25,
  minCashReservePct: 0.15,
  dipThresholdPct: 0.008,
  rsiBuyThreshold: 44,
  dcaDropPct: 0.025,
  maxDcaOrders: 3,
  pollIntervalMs: 4000,
  feedMode: 'auto'
};

class DashboardApp {
  constructor() {
    this.runtimeMode = 'browser';
    this.agent = null;
    this.defaultConfig = { ...FALLBACK_DEFAULT_CONFIG };
    this.state = null;
    this.activeTradeFilter = 'ALL';
    this.prevPriceMap = new Map();
    this.seenSellIds = new Set();
    this.initialTradesIndexed = false;

    this.pollTimer = null;
    this.pollInFlight = false;
    this.actionInFlight = false;
    this.connectionError = false;
    this.lastRenderSignature = '';

    this.dom = this._queryDom();
    this.equityChart = new EquityChart(this.dom.equityCanvas, this.dom.equityTooltip);
  }

  _queryDom() {
    const byId = (id) => document.getElementById(id);
    return {
      // Status & toolbar
      badgeRuntimeMode: byId('badge-runtime-mode'),
      badgeFeedSource: byId('badge-feed-source'),
      badgeAgentState: byId('badge-agent-state'),
      selectFeedMode: byId('select-feed-mode'),
      selectSpeed: byId('select-speed'),
      btnToggleAgent: byId('btn-toggle-agent'),
      toggleAgentIcon: byId('toggle-agent-icon'),
      toggleAgentLabel: byId('toggle-agent-label'),
      btnTick: byId('btn-tick'),
      btnSettings: byId('btn-settings'),
      btnReset: byId('btn-reset'),

      // KPIs
      kpiEquityValue: byId('kpi-equity-value'),
      kpiEquityDelta: byId('kpi-equity-delta'),
      kpiEquitySub: byId('kpi-equity-sub'),
      kpiCashValue: byId('kpi-cash-value'),
      kpiCashShare: byId('kpi-cash-share'),
      kpiCashSub: byId('kpi-cash-sub'),
      kpiRealizedValue: byId('kpi-realized-value'),
      kpiWinrateBadge: byId('kpi-winrate-badge'),
      kpiRealizedSub: byId('kpi-realized-sub'),
      kpiUnrealizedValue: byId('kpi-unrealized-value'),
      kpiPositionsCount: byId('kpi-positions-count'),
      kpiUnrealizedSub: byId('kpi-unrealized-sub'),

      // Chart & Allocation & Guardrails
      chartMeta: byId('chart-meta'),
      equityCanvas: byId('equity-chart-canvas'),
      equityTooltip: byId('equity-chart-tooltip'),
      allocationBar: byId('allocation-bar'),
      allocationLegend: byId('allocation-legend'),
      guardrailRuleLabel: byId('guardrail-rule-label'),
      statBlockedSells: byId('stat-blocked-sells'),
      statClosedWins: byId('stat-closed-wins'),
      statFeesPaid: byId('stat-fees-paid'),
      statProfitConfig: byId('stat-profit-config'),

      // Tables & logs
      positionsHeaderBadge: byId('positions-header-badge'),
      positionsTotalValue: byId('positions-total-value'),
      positionsContainer: byId('positions-container'),
      marketCountBadge: byId('market-count-badge'),
      marketFeedMeta: byId('market-feed-meta'),
      marketTableBody: byId('market-table-body'),
      tradesCountBadge: byId('trades-count-badge'),
      tradesTableBody: byId('trades-table-body'),
      logsCountBadge: byId('logs-count-badge'),
      agentLogFeed: byId('agent-log-feed'),
      filterTabs: Array.from(document.querySelectorAll('.filter-tab[data-filter]')),

      // Settings modal
      settingsModal: byId('settings-modal'),
      settingsForm: byId('settings-form'),
      btnCloseSettings: byId('btn-close-settings'),
      btnCancelSettings: byId('btn-cancel-settings'),
      btnRestoreDefaults: byId('btn-restore-defaults'),
      inputInitialBalance: byId('input-initial-balance'),
      inputFeeRate: byId('input-fee-rate'),
      inputMinProfit: byId('input-min-profit'),
      inputTrailingStop: byId('input-trailing-stop'),
      inputTradeSize: byId('input-trade-size'),
      inputMaxAllocation: byId('input-max-allocation'),
      inputCashReserve: byId('input-cash-reserve'),
      inputDipThreshold: byId('input-dip-threshold'),
      inputRsiThreshold: byId('input-rsi-threshold'),
      inputDcaDrop: byId('input-dca-drop'),
      inputMaxDca: byId('input-max-dca'),
      inputPollInterval: byId('input-poll-interval'),
      inputFeedMode: byId('input-feed-mode'),

      // Reset modal
      resetModal: byId('reset-modal'),
      resetForm: byId('reset-form'),
      resetBalanceInput: byId('reset-balance-input'),
      btnCloseReset: byId('btn-close-reset'),
      btnCancelReset: byId('btn-cancel-reset'),
      presetChips: Array.from(document.querySelectorAll('.preset-chip[data-balance]')),

      // Misc
      toastContainer: byId('toast-container'),
      footerEngineInfo: byId('footer-engine-info')
    };
  }

  async init() {
    this._bindEvents();

    const serverAvailable = await this._probeServerHealth();
    if (serverAvailable) {
      await this._initServerMode();
    } else {
      await this._initBrowserMode();
    }
  }

  async _probeServerHealth() {
    if (window.location.protocol === 'file:') {
      return false;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
    try {
      const res = await fetch('/api/health', {
        method: 'GET',
        headers: { Accept: 'application/json' },
        cache: 'no-store',
        signal: controller.signal
      });
      if (!res.ok) return false;
      const contentType = res.headers.get('content-type') || '';
      if (!contentType.includes('application/json')) return false;
      const payload = await res.json();
      return Boolean(payload && payload.ok === true);
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  async _initServerMode() {
    this.runtimeMode = 'server';
    if (this.dom.footerEngineInfo) {
      this.dom.footerEngineInfo.textContent = 'Server API Mode · Node.js Backend';
    }
    try {
      const state = await this._apiRequest('GET', '/api/state');
      this._applyState(state, { silentSells: true });
    } catch (err) {
      this.connectionError = true;
      renderStatusBadges(this.dom, this.state, this.runtimeMode, true);
      this.showToast('Ошибка подключения', 'Не удалось загрузить состояние сервера.', 'error');
    }

    this.pollTimer = setInterval(async () => {
      if (this.pollInFlight) return;
      this.pollInFlight = true;
      try {
        const nextState = await this._apiRequest('GET', '/api/state');
        this.connectionError = false;
        this._applyState(nextState);
      } catch {
        this.connectionError = true;
        renderStatusBadges(this.dom, this.state, this.runtimeMode, true);
      } finally {
        this.pollInFlight = false;
      }
    }, SERVER_POLL_MS);
  }

  async _initBrowserMode() {
    this.runtimeMode = 'browser';
    if (this.dom.footerEngineInfo) {
      this.dom.footerEngineInfo.textContent = 'Browser Autonomous Mode · localStorage';
    }

    try {
      const engineMod = await import('../engine/tradingAgent.js');
      const { TradingAgent, DEFAULT_CONFIG } = engineMod;
      if (DEFAULT_CONFIG) {
        this.defaultConfig = { ...FALLBACK_DEFAULT_CONFIG, ...DEFAULT_CONFIG };
      }

      const saved = this._loadLocalState();
      if (saved) {
        try {
          this.agent =
            typeof TradingAgent.fromState === 'function'
              ? TradingAgent.fromState(saved)
              : new TradingAgent(undefined, saved);
        } catch {
          this.agent = new TradingAgent();
        }
      } else {
        this.agent = new TradingAgent();
      }

      // Render restored state silently first so old sells don't replay toasts
      this._applyState(this.agent.getState(), { silentSells: true });

      // Execute immediate tick on startup for live data
      const tickedState = await this.agent.tick();
      this._saveLocalState();
      this._applyState(tickedState);

      // Start autonomous loop unless explicitly saved as paused
      const shouldAutoStart = saved ? saved.running !== false : true;
      if (shouldAutoStart && typeof this.agent.start === 'function') {
        this.agent.start();
        this._saveLocalState();
        this._applyState(this.agent.getState());
      }

      // Watch browser agent state changes triggered by internal timer
      this.pollTimer = setInterval(() => {
        if (!this.agent) return;
        const current = this.agent.getState();
        const sig = this._stateSignature(current);
        if (sig !== this.lastRenderSignature) {
          this._saveLocalState();
          this._applyState(current);
        }
      }, BROWSER_SYNC_MS);
    } catch (err) {
      this.showToast(
        'Ошибка движка',
        'Не удалось загрузить локальный модуль торгового агента.',
        'error'
      );
      console.error('Failed to initialize Browser Mode:', err);
    }
  }

  _loadLocalState() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  _saveLocalState() {
    if (this.runtimeMode !== 'browser' || !this.agent) return;
    try {
      const snapshot =
        typeof this.agent.exportState === 'function'
          ? this.agent.exportState()
          : this.agent.getState();
      localStorage.setItem(STORAGE_KEY, JSON.stringify(snapshot));
    } catch {
      // Ignore quota or privacy-mode storage errors
    }
  }

  async _apiRequest(method, url, body) {
    const options = {
      method,
      headers: { Accept: 'application/json' },
      cache: 'no-store'
    };
    if (body !== undefined) {
      options.headers['Content-Type'] = 'application/json';
      options.body = JSON.stringify(body);
    }
    const res = await fetch(url, options);
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} on ${method} ${url}`);
    }
    return res.json();
  }

  _stateSignature(state) {
    if (!state) return '';
    const tradesLen = Array.isArray(state.trades) ? state.trades.length : 0;
    const logsLen = Array.isArray(state.logs) ? state.logs.length : 0;
    const eq = Number(state.summary?.totalEquity || 0).toFixed(2);
    const feedMode = state.config?.feedMode || '';
    const pollMs = state.config?.pollIntervalMs || 0;
    const minP = state.config?.minProfitPct || 0;
    return `${state.tickCount}|${state.running}|${state.lastUpdated}|${tradesLen}|${logsLen}|${eq}|${feedMode}|${pollMs}|${minP}`;
  }

  _applyState(nextState, { silentSells = false } = {}) {
    if (!nextState || typeof nextState !== 'object') return;
    this.state = nextState;
    this.lastRenderSignature = this._stateSignature(nextState);

    this._checkForProfitableSells(nextState.trades, silentSells);
    this._syncToolbarSelects(nextState.config);

    renderStatusBadges(this.dom, nextState, this.runtimeMode, this.connectionError);
    renderKpis(this.dom, nextState);
    renderGuardrailStats(this.dom, nextState);
    renderAllocationBar(
      this.dom.allocationBar,
      this.dom.allocationLegend,
      nextState.summary,
      nextState.positions
    );
    this.equityChart.update(
      nextState.equityHistory,
      nextState.summary?.initialBalance ?? nextState.config?.initialBalance ?? 10000
    );
    renderPositions(this.dom, nextState);
    renderMarkets(this.dom, nextState, this.prevPriceMap);
    renderTrades(this.dom, nextState, this.activeTradeFilter);
    renderLogs(this.dom, nextState);
  }

  _checkForProfitableSells(trades, silent) {
    const list = Array.isArray(trades) ? trades : [];
    if (!this.initialTradesIndexed || silent) {
      for (const t of list) {
        if (t.side === 'SELL' && t.id) this.seenSellIds.add(t.id);
      }
      this.initialTradesIndexed = true;
      return;
    }

    for (const t of list) {
      if (t.side === 'SELL' && t.id && !this.seenSellIds.has(t.id)) {
        this.seenSellIds.add(t.id);
        const pnl = Number(t.realizedPnl) || 0;
        const pct = Number(t.realizedPnlPct) || 0;
        this.showToast(
          `Продажа ${t.symbol} в плюс`,
          `${formatUsd(pnl, { signed: true })} (${formatPct(pct, { signed: true })}) по ${formatPrice(t.price)}`,
          'success'
        );
      }
    }
  }

  _syncToolbarSelects(cfg) {
    if (!cfg) return;
    if (this.dom.selectFeedMode && document.activeElement !== this.dom.selectFeedMode) {
      const mode = cfg.feedMode || 'auto';
      if (this.dom.selectFeedMode.value !== mode) {
        this.dom.selectFeedMode.value = mode;
      }
    }
    if (this.dom.selectSpeed && document.activeElement !== this.dom.selectSpeed) {
      const speedVal = String(cfg.pollIntervalMs || 4000);
      const hasOption = Array.from(this.dom.selectSpeed.options).some((o) => o.value === speedVal);
      if (hasOption && this.dom.selectSpeed.value !== speedVal) {
        this.dom.selectSpeed.value = speedVal;
      }
    }
  }

  _bindEvents() {
    // Start / Pause
    this.dom.btnToggleAgent?.addEventListener('click', () => this._handleToggleAgent());

    // Manual Tick (+1 Шаг)
    this.dom.btnTick?.addEventListener('click', () => this._handleManualTick());

    // Feed Mode quick select
    this.dom.selectFeedMode?.addEventListener('change', (e) => {
      const mode = e.target.value;
      this._handleUpdateConfig({ feedMode: mode }, `Источник котировок: ${e.target.options[e.target.selectedIndex].text}`);
    });

    // Speed quick select
    this.dom.selectSpeed?.addEventListener('change', (e) => {
      const pollIntervalMs = Number(e.target.value);
      if (Number.isFinite(pollIntervalMs) && pollIntervalMs >= 500) {
        this._handleUpdateConfig({ pollIntervalMs }, `Интервал цикла: ${(pollIntervalMs / 1000).toFixed(0)}с`);
      }
    });

    // Trade filter tabs
    for (const tab of this.dom.filterTabs) {
      tab.addEventListener('click', () => {
        const filter = tab.dataset.filter || 'ALL';
        this.activeTradeFilter = filter;
        for (const btn of this.dom.filterTabs) {
          const active = btn === tab;
          btn.classList.toggle('is-active', active);
          btn.setAttribute('aria-selected', String(active));
        }
        renderTrades(this.dom, this.state, this.activeTradeFilter);
      });
    }

    // Settings modal open/close/submit
    this.dom.btnSettings?.addEventListener('click', () => this._openSettingsModal());
    this.dom.btnCloseSettings?.addEventListener('click', () => this._closeModal(this.dom.settingsModal));
    this.dom.btnCancelSettings?.addEventListener('click', () => this._closeModal(this.dom.settingsModal));
    this.dom.btnRestoreDefaults?.addEventListener('click', () => this._populateSettingsForm(this.defaultConfig));
    this.dom.settingsForm?.addEventListener('submit', (e) => this._handleSettingsSubmit(e));
    this.dom.settingsModal?.addEventListener('click', (e) => {
      if (e.target === this.dom.settingsModal) this._closeModal(this.dom.settingsModal);
    });

    // Reset modal open/close/submit
    this.dom.btnReset?.addEventListener('click', () => this._openResetModal());
    this.dom.btnCloseReset?.addEventListener('click', () => this._closeModal(this.dom.resetModal));
    this.dom.btnCancelReset?.addEventListener('click', () => this._closeModal(this.dom.resetModal));
    this.dom.resetForm?.addEventListener('submit', (e) => this._handleResetSubmit(e));
    this.dom.resetModal?.addEventListener('click', (e) => {
      if (e.target === this.dom.resetModal) this._closeModal(this.dom.resetModal);
    });

    for (const chip of this.dom.presetChips) {
      chip.addEventListener('click', () => {
        if (this.dom.resetBalanceInput) {
          this.dom.resetBalanceInput.value = chip.dataset.balance || '10000';
        }
      });
    }

    // Close modals on Escape
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (this.dom.settingsModal && !this.dom.settingsModal.hidden) {
          this._closeModal(this.dom.settingsModal);
        }
        if (this.dom.resetModal && !this.dom.resetModal.hidden) {
          this._closeModal(this.dom.resetModal);
        }
      }
    });
  }

  async _handleToggleAgent() {
    if (this.actionInFlight) return;
    this.actionInFlight = true;
    const currentlyRunning = Boolean(this.state?.running);

    try {
      if (this.runtimeMode === 'server') {
        const endpoint = currentlyRunning ? '/api/agent/pause' : '/api/agent/start';
        const nextState = await this._apiRequest('POST', endpoint);
        this._applyState(nextState);
      } else if (this.agent) {
        if (currentlyRunning) {
          this.agent.pause();
        } else {
          this.agent.start();
        }
        this._saveLocalState();
        this._applyState(this.agent.getState());
      }
    } catch {
      this.showToast('Ошибка управления', 'Не удалось переключить состояние агента.', 'error');
    } finally {
      this.actionInFlight = false;
    }
  }

  async _handleManualTick() {
    if (this.actionInFlight) return;
    this.actionInFlight = true;
    if (this.dom.btnTick) this.dom.btnTick.disabled = true;

    try {
      if (this.runtimeMode === 'server') {
        const nextState = await this._apiRequest('POST', '/api/agent/tick');
        this._applyState(nextState);
      } else if (this.agent) {
        const nextState = await this.agent.tick();
        this._saveLocalState();
        this._applyState(nextState);
      }
    } catch {
      this.showToast('Ошибка шага', 'Не удалось выполнить ручной тик.', 'error');
    } finally {
      if (this.dom.btnTick) this.dom.btnTick.disabled = false;
      this.actionInFlight = false;
    }
  }

  async _handleUpdateConfig(partialConfig, successMessage) {
    try {
      if (this.runtimeMode === 'server') {
        const nextState = await this._apiRequest('POST', '/api/config', partialConfig);
        this._applyState(nextState);
      } else if (this.agent) {
        if (
          Object.keys(partialConfig).length === 1 &&
          partialConfig.feedMode &&
          typeof this.agent.setFeedMode === 'function'
        ) {
          this.agent.setFeedMode(partialConfig.feedMode);
        }
        const nextState = this.agent.updateConfig(partialConfig);
        this._saveLocalState();
        this._applyState(nextState);
      }
      if (successMessage) {
        this.showToast('Параметры обновлены', successMessage, 'info');
      }
    } catch {
      this.showToast('Ошибка настроек', 'Не удалось применить новые параметры.', 'error');
    }
  }

  _openSettingsModal() {
    const cfg = this.state?.config || this.defaultConfig;
    this._populateSettingsForm(cfg);
    if (this.dom.settingsModal) {
      this.dom.settingsModal.hidden = false;
      this.dom.inputMinProfit?.focus();
    }
  }

  _populateSettingsForm(cfg) {
    const round = (val, digits = 2) => Number((Number(val) || 0).toFixed(digits));
    if (this.dom.inputInitialBalance) this.dom.inputInitialBalance.value = round(cfg.initialBalance ?? 10000, 0);
    if (this.dom.inputFeeRate) this.dom.inputFeeRate.value = round((cfg.feeRate ?? 0.001) * 100, 3);
    if (this.dom.inputMinProfit) this.dom.inputMinProfit.value = round((cfg.minProfitPct ?? 0.012) * 100, 2);
    if (this.dom.inputTrailingStop) this.dom.inputTrailingStop.value = round((cfg.trailingStopPct ?? 0.004) * 100, 2);
    if (this.dom.inputTradeSize) this.dom.inputTradeSize.value = round((cfg.tradeSizePct ?? 0.12) * 100, 1);
    if (this.dom.inputMaxAllocation) this.dom.inputMaxAllocation.value = round((cfg.maxAllocationPerCoin ?? 0.25) * 100, 1);
    if (this.dom.inputCashReserve) this.dom.inputCashReserve.value = round((cfg.minCashReservePct ?? 0.15) * 100, 1);
    if (this.dom.inputDipThreshold) this.dom.inputDipThreshold.value = round((cfg.dipThresholdPct ?? 0.008) * 100, 2);
    if (this.dom.inputRsiThreshold) this.dom.inputRsiThreshold.value = round(cfg.rsiBuyThreshold ?? 44, 0);
    if (this.dom.inputDcaDrop) this.dom.inputDcaDrop.value = round((cfg.dcaDropPct ?? 0.025) * 100, 2);
    if (this.dom.inputMaxDca) this.dom.inputMaxDca.value = round(cfg.maxDcaOrders ?? 3, 0);
    if (this.dom.inputPollInterval) this.dom.inputPollInterval.value = String(cfg.pollIntervalMs ?? 4000);
    if (this.dom.inputFeedMode) this.dom.inputFeedMode.value = cfg.feedMode ?? 'auto';
  }

  async _handleSettingsSubmit(e) {
    e.preventDefault();

    const clamp = (val, min, max, fallback) => {
      const n = Number(val);
      if (!Number.isFinite(n)) return fallback;
      return Math.min(max, Math.max(min, n));
    };

    const partial = {
      initialBalance: clamp(this.dom.inputInitialBalance?.value, 100, 10000000, 10000),
      feeRate: clamp(this.dom.inputFeeRate?.value, 0, 2, 0.1) / 100,
      minProfitPct: clamp(this.dom.inputMinProfit?.value, 0.1, 50, 1.2) / 100,
      trailingStopPct: clamp(this.dom.inputTrailingStop?.value, 0.05, 15, 0.4) / 100,
      tradeSizePct: clamp(this.dom.inputTradeSize?.value, 2, 50, 12) / 100,
      maxAllocationPerCoin: clamp(this.dom.inputMaxAllocation?.value, 5, 100, 25) / 100,
      minCashReservePct: clamp(this.dom.inputCashReserve?.value, 0, 80, 15) / 100,
      dipThresholdPct: clamp(this.dom.inputDipThreshold?.value, 0.1, 15, 0.8) / 100,
      rsiBuyThreshold: Math.round(clamp(this.dom.inputRsiThreshold?.value, 10, 80, 44)),
      dcaDropPct: clamp(this.dom.inputDcaDrop?.value, 0.5, 25, 2.5) / 100,
      maxDcaOrders: Math.round(clamp(this.dom.inputMaxDca?.value, 0, 10, 3)),
      pollIntervalMs: Number(this.dom.inputPollInterval?.value) || 4000,
      feedMode: this.dom.inputFeedMode?.value || 'auto'
    };

    await this._handleUpdateConfig(partial, 'Новые параметры стратегии применены.');
    this._closeModal(this.dom.settingsModal);
  }

  _openResetModal() {
    const currentInitial =
      this.state?.config?.initialBalance ?? this.state?.summary?.initialBalance ?? 10000;
    if (this.dom.resetBalanceInput) {
      this.dom.resetBalanceInput.value = String(Math.round(Number(currentInitial) || 10000));
    }
    if (this.dom.resetModal) {
      this.dom.resetModal.hidden = false;
      this.dom.resetBalanceInput?.focus();
    }
  }

  async _handleResetSubmit(e) {
    e.preventDefault();
    const raw = Number(this.dom.resetBalanceInput?.value);
    const newBalance = Number.isFinite(raw) && raw >= 100 ? Math.min(raw, 10000000) : 10000;

    try {
      this.prevPriceMap.clear();
      this.seenSellIds.clear();
      this.initialTradesIndexed = false;

      if (this.runtimeMode === 'server') {
        const nextState = await this._apiRequest('POST', '/api/reset', { initialBalance: newBalance });
        this._applyState(nextState, { silentSells: true });
      } else if (this.agent) {
        this.agent.reset(newBalance);
        const ticked = await this.agent.tick();
        this._saveLocalState();
        this._applyState(ticked, { silentSells: true });
      }

      this._closeModal(this.dom.resetModal);
      this.showToast('Портфель сброшен', `Новый стартовый капитал: ${formatUsd(newBalance)}`, 'warn');
    } catch {
      this.showToast('Ошибка сброса', 'Не удалось сбросить баланс портфеля.', 'error');
    }
  }

  _closeModal(modalEl) {
    if (modalEl) modalEl.hidden = true;
  }

  showToast(title, body, variant = 'info') {
    if (!this.dom.toastContainer) return;
    const toast = document.createElement('div');
    toast.className = `toast toast-${variant}`;
    toast.innerHTML = `
      <div>
        <div class="toast-title">${escapeHtml(title)}</div>
        <div class="toast-body">${escapeHtml(body)}</div>
      </div>
    `;
    this.dom.toastContainer.appendChild(toast);

    // Keep max 4 visible toasts
    while (this.dom.toastContainer.children.length > 4) {
      this.dom.toastContainer.firstElementChild?.remove();
    }

    setTimeout(() => {
      toast.remove();
    }, 4500);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const app = new DashboardApp();
  app.init();
});
