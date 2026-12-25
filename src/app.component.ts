/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */
import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  OnDestroy,
  PLATFORM_ID,
  signal,
  computed,
  inject,
} from '@angular/core';
import { isPlatformBrowser, CommonModule } from '@angular/common';
import { HttpClient } from '@angular/common/http';
import { FormsModule } from '@angular/forms';
import { MatIconModule } from '@angular/material/icon';
import type {
  AiDecision,
  BotConfig,
  BotState,
  MarketAnalysis,
  MarketSnapshot,
  ScanItem,
} from './types';

type FeedTab = 'logs' | 'history' | 'lessons';

interface ToastMessage {
  kind: 'success' | 'error' | 'info';
  text: string;
}

@Component({
  selector: 'app-root',
  standalone: true,
  imports: [CommonModule, FormsModule, MatIconModule],
  templateUrl: './app.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    class: 'block min-h-screen bg-zinc-950 text-zinc-100 font-sans',
  },
})
export class AppComponent implements OnInit, OnDestroy {
  private http = inject(HttpClient);
  private platformId = inject(PLATFORM_ID);

  state = signal<BotState | null>(null);
  isLoading = signal<boolean>(true);
  error = signal<string | null>(null);
  toast = signal<ToastMessage | null>(null);
  nowTs = signal<number>(Date.now());

  // Navigation & panels
  activeTab = signal<FeedTab>('logs');
  showConfig = signal<boolean>(false);

  // Action busy states
  isToggling = signal<boolean>(false);
  isScanning = signal<boolean>(false);
  isDeciding = signal<boolean>(false);
  isAnalyzing = signal<boolean>(false);
  isTrading = signal<boolean>(false);
  isSavingConfig = signal<boolean>(false);

  // Selected pair inspector
  selectedInstId = signal<string | null>(null);
  selectedBar = signal<'1m' | '5m' | '15m' | '1H'>('5m');
  marketSnapshot = signal<MarketSnapshot | null>(null);
  isLoadingMarket = signal<boolean>(false);
  marketAnalysis = signal<MarketAnalysis | null>(null);
  lastDecision = signal<AiDecision | null>(null);

  // Config draft (safe trading parameters only — never API keys)
  configDraft: BotConfig = {
    notionalPerTrade: 250,
    maxTradeDurationSec: 300,
    leverage: 20,
    trailPctMajor: 0.004,
    trailPctAlt: 0.015,
    minVolumeUsd: 5_000_000,
  };
  trailMajorPctDisplay = 0.4;
  trailAltPctDisplay = 1.5;

  // Lesson composer
  newLessonText = '';

  private pollInterval: ReturnType<typeof setInterval> | null = null;
  private tickInterval: ReturnType<typeof setInterval> | null = null;
  private toastTimeout: ReturnType<typeof setTimeout> | null = null;
  private autoSelectedInitial = false;

  activeTradeDisplay = computed(() => {
    const trade = this.state()?.activeTrade;
    if (!trade) return null;

    const pnlPct = trade.margin > 0 ? (trade.upl / trade.margin) * 100 : 0;
    const maxSec = this.state()?.config.maxTradeDurationSec || 300;
    const age = Math.max(0, Math.floor((this.nowTs() - trade.entryTime) / 1000));
    const progressPct = Math.min(100, (age / maxSec) * 100);

    return {
      ...trade,
      pnlPct: pnlPct.toFixed(2),
      isProfitable: trade.upl >= 0,
      age,
      maxSec,
      progressPct,
    };
  });

  sparklinePath = computed(() => {
    const candles = this.marketSnapshot()?.candles || [];
    if (candles.length < 2) return null;

    const width = 420;
    const height = 110;
    const padX = 6;
    const padY = 10;

    const prices = candles.map((c) => c.close);
    const min = Math.min(...prices);
    const max = Math.max(...prices);
    const range = max - min || min * 0.001 || 1;

    const points = prices.map((price, idx) => {
      const x = padX + (idx / (prices.length - 1)) * (width - padX * 2);
      const y = height - padY - ((price - min) / range) * (height - padY * 2);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    });

    const line = `M ${points.join(' L ')}`;
    const area = `${line} L ${(width - padX).toFixed(1)},${height} L ${padX},${height} Z`;
    const isUp = prices[prices.length - 1] >= prices[0];

    return {
      line,
      area,
      isUp,
      min,
      max,
    };
  });

  orderBookMaxSize = computed(() => {
    const snap = this.marketSnapshot();
    if (!snap) return 1;
    const sizes = [...snap.bids, ...snap.asks].map((l) => parseFloat(l.size) || 0);
    return Math.max(1, ...sizes);
  });

  ngOnInit(): void {
    if (!isPlatformBrowser(this.platformId)) {
      return;
    }
    this.refreshStatus(true);
    this.pollInterval = setInterval(() => this.refreshStatus(false), 5000);
    this.tickInterval = setInterval(() => this.nowTs.set(Date.now()), 1000);
  }

  ngOnDestroy(): void {
    if (this.pollInterval) clearInterval(this.pollInterval);
    if (this.tickInterval) clearInterval(this.tickInterval);
    if (this.toastTimeout) clearTimeout(this.toastTimeout);
  }

  private notify(kind: ToastMessage['kind'], text: string): void {
    this.toast.set({ kind, text });
    if (this.toastTimeout) clearTimeout(this.toastTimeout);
    this.toastTimeout = setTimeout(() => {
      this.toast.set(null);
    }, 4500);
  }

  dismissToast(): void {
    this.toast.set(null);
  }

  refreshStatus(isInitial = false): void {
    this.http.get<BotState>('/api/status').subscribe({
      next: (data) => {
        this.state.set(data);
        this.error.set(null);
        this.isLoading.set(false);
        this.isScanning.set(data.isScanning);
        if (data.lastDecision) {
          this.lastDecision.set(data.lastDecision);
        }

        if (isInitial && data.config) {
          this.syncConfigDraft(data.config);
        }

        if (!this.autoSelectedInitial && !this.selectedInstId()) {
          const first = data.activeTrade?.instId || data.tier1[0]?.instId || data.tier2[0]?.instId;
          if (first) {
            this.autoSelectedInitial = true;
            this.selectPair(first);
          }
        }
      },
      error: () => {
        this.error.set('Unable to reach the KilltradR backend server.');
        this.isLoading.set(false);
      },
    });
  }

  private syncConfigDraft(cfg: BotConfig): void {
    this.configDraft = { ...cfg };
    this.trailMajorPctDisplay = Number((cfg.trailPctMajor * 100).toFixed(2));
    this.trailAltPctDisplay = Number((cfg.trailPctAlt * 100).toFixed(2));
  }

  openConfig(): void {
    const cfg = this.state()?.config;
    if (cfg) {
      this.syncConfigDraft(cfg);
    }
    this.showConfig.set(true);
  }

  closeConfig(): void {
    this.showConfig.set(false);
  }

  saveConfig(): void {
    this.isSavingConfig.set(true);
    const payload: Partial<BotConfig> = {
      notionalPerTrade: Number(this.configDraft.notionalPerTrade),
      leverage: Number(this.configDraft.leverage),
      maxTradeDurationSec: Number(this.configDraft.maxTradeDurationSec),
      minVolumeUsd: Number(this.configDraft.minVolumeUsd),
      trailPctMajor: Number(this.trailMajorPctDisplay) / 100,
      trailPctAlt: Number(this.trailAltPctDisplay) / 100,
    };

    this.http.post<BotConfig>('/api/config', payload).subscribe({
      next: (updated) => {
        this.isSavingConfig.set(false);
        this.state.update((s) => (s ? { ...s, config: updated } : null));
        this.syncConfigDraft(updated);
        this.showConfig.set(false);
        this.notify('success', 'Trading configuration saved.');
      },
      error: (err) => {
        this.isSavingConfig.set(false);
        this.notify('error', err?.error?.error || 'Failed to save configuration.');
      },
    });
  }

  toggleBot(): void {
    this.isToggling.set(true);
    this.http.post<{ running: boolean }>('/api/toggle', {}).subscribe({
      next: (resp) => {
        this.isToggling.set(false);
        this.state.update((s) => (s ? { ...s, running: resp.running } : null));
        this.notify('info', resp.running ? 'Autonomous loop started.' : 'Autonomous loop paused.');
        this.refreshStatus(false);
      },
      error: (err) => {
        this.isToggling.set(false);
        this.notify('error', err?.error?.error || 'Failed to toggle bot state.');
      },
    });
  }

  triggerScan(): void {
    this.isScanning.set(true);
    this.http.post<{ tier1Count: number; tier2Count: number; state: BotState }>('/api/scan', {}).subscribe({
      next: (resp) => {
        this.isScanning.set(false);
        this.state.set(resp.state);
        this.notify('success', `Market scan updated (${resp.tier1Count} Tier 1, ${resp.tier2Count} Tier 2).`);
        if (!this.selectedInstId()) {
          const first = resp.state.tier1[0]?.instId || resp.state.tier2[0]?.instId;
          if (first) this.selectPair(first);
        }
      },
      error: (err) => {
        this.isScanning.set(false);
        this.notify('error', err?.error?.error || 'BloFin market scan failed.');
      },
    });
  }

  selectPair(instId: string): void {
    if (this.selectedInstId() !== instId) {
      this.marketAnalysis.set(null);
    }
    this.selectedInstId.set(instId);
    this.loadMarketSnapshot(instId, this.selectedBar());
  }

  setTimeframe(bar: '1m' | '5m' | '15m' | '1H'): void {
    this.selectedBar.set(bar);
    const id = this.selectedInstId();
    if (id) {
      this.loadMarketSnapshot(id, bar);
    }
  }

  loadMarketSnapshot(instId: string, bar: string): void {
    this.isLoadingMarket.set(true);
    this.http.get<MarketSnapshot>(`/api/market/${encodeURIComponent(instId)}?bar=${bar}`).subscribe({
      next: (snap) => {
        if (this.selectedInstId() === instId) {
          this.marketSnapshot.set(snap);
        }
        this.isLoadingMarket.set(false);
      },
      error: (err) => {
        this.isLoadingMarket.set(false);
        this.notify('error', err?.error?.error || `Failed to load ${instId} market feed.`);
      },
    });
  }

  analyzeSelectedPair(): void {
    const instId = this.selectedInstId();
    if (!instId) return;
    this.isAnalyzing.set(true);
    this.http.post<MarketAnalysis>('/api/analyze', { instId, bar: this.selectedBar() }).subscribe({
      next: (analysis) => {
        this.isAnalyzing.set(false);
        this.marketAnalysis.set(analysis);
        this.notify('success', `AI setup ready for ${instId}.`);
        this.refreshStatus(false);
      },
      error: (err) => {
        this.isAnalyzing.set(false);
        this.notify('error', err?.error?.error || 'Gemini analysis failed.');
      },
    });
  }

  runAiDecision(): void {
    this.isDeciding.set(true);
    this.http.post<AiDecision>('/api/decide', { execute: false }).subscribe({
      next: (decision) => {
        this.isDeciding.set(false);
        this.lastDecision.set(decision);
        this.notify(
          'info',
          decision.action === 'enter'
            ? `AI suggests ${decision.side?.toUpperCase()} ${decision.instId}.`
            : 'AI recommends staying IDLE.'
        );
        if (decision.instId) {
          this.selectPair(decision.instId);
        }
        this.refreshStatus(false);
      },
      error: (err) => {
        this.isDeciding.set(false);
        this.notify('error', err?.error?.error || 'AI decision cycle failed.');
      },
    });
  }

  openManualTrade(side: 'buy' | 'sell'): void {
    const instId = this.selectedInstId();
    if (!instId) return;
    this.isTrading.set(true);
    this.http.post('/api/trade/open', { instId, side }).subscribe({
      next: () => {
        this.isTrading.set(false);
        this.notify('success', `Opened ${side === 'buy' ? 'LONG' : 'SHORT'} on ${instId}.`);
        this.refreshStatus(false);
      },
      error: (err) => {
        this.isTrading.set(false);
        this.notify('error', err?.error?.error || 'Order execution failed.');
      },
    });
  }

  closeActivePosition(): void {
    this.isTrading.set(true);
    this.http.post('/api/trade/close', {}).subscribe({
      next: () => {
        this.isTrading.set(false);
        this.notify('success', 'Active position closed.');
        this.refreshStatus(false);
      },
      error: (err) => {
        this.isTrading.set(false);
        this.notify('error', err?.error?.error || 'Failed to close active position.');
      },
    });
  }

  addLesson(): void {
    const text = this.newLessonText.trim();
    if (!text) return;
    this.http.post<{ lessons: string[] }>('/api/lessons', { lesson: text }).subscribe({
      next: (resp) => {
        this.newLessonText = '';
        this.state.update((s) => (s ? { ...s, lessons: resp.lessons } : null));
        this.notify('success', 'Learning rule saved.');
      },
      error: (err) => {
        this.notify('error', err?.error?.error || 'Failed to add learning rule.');
      },
    });
  }

  deleteLesson(index: number): void {
    this.http.delete<{ lessons: string[] }>(`/api/lessons/${index}`).subscribe({
      next: (resp) => {
        this.state.update((s) => (s ? { ...s, lessons: resp.lessons } : null));
      },
      error: (err) => {
        this.notify('error', err?.error?.error || 'Failed to delete learning rule.');
      },
    });
  }

  clearLogs(): void {
    this.http.post<{ logs: string[] }>('/api/logs/clear', {}).subscribe({
      next: (resp) => {
        this.state.update((s) => (s ? { ...s, logs: resp.logs } : null));
      },
    });
  }

  formatTime(ts: number | undefined): string {
    if (!ts) return 'Never';
    return new Date(ts).toLocaleTimeString();
  }

  formatPrice(value: number | string | undefined): string {
    const num = typeof value === 'string' ? parseFloat(value) : value;
    if (!num || !Number.isFinite(num)) return '0.00';
    if (num >= 1000) return num.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    if (num >= 1) return num.toFixed(4);
    return num.toFixed(6);
  }

  formatCompactUsd(value: number | undefined): string {
    if (!value || !Number.isFinite(value)) return '$0';
    if (value >= 1_000_000_000) return `$${(value / 1_000_000_000).toFixed(2)}B`;
    if (value >= 1_000_000) return `$${(value / 1_000_000).toFixed(2)}M`;
    if (value >= 1_000) return `$${(value / 1_000).toFixed(1)}K`;
    return `$${value.toFixed(0)}`;
  }

  lessonText(raw: string): string {
    const sep = raw.indexOf(': ');
    return sep >= 0 ? raw.slice(sep + 2) : raw;
  }

  levelWidthPct(size: string): number {
    const val = parseFloat(size) || 0;
    return Math.min(100, Math.round((val / this.orderBookMaxSize()) * 100));
  }

  isSelected(item: ScanItem): boolean {
    return this.selectedInstId() === item.instId;
  }
}
