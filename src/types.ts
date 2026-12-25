export interface ScanItem {
  instId: string;
  price: string;
  chg24h: string;
  chgNum: number;
  vol: string;
  volNum: number;
  funding: string;
  note: string;
  tier: 1 | 2;
}

export interface ActiveTrade {
  instId: string;
  side: 'buy' | 'sell';
  entryPrice: number;
  markPrice: number;
  margin: number;
  quantity: number;
  leverage: number;
  tpPrice: number;
  slPrice: number;
  entryTime: number;
  highWatermark: number;
  upl: number;
}

export interface TradeHistoryItem {
  instId: string;
  side: 'buy' | 'sell';
  entryPrice: number;
  exitPrice: number;
  quantity: number;
  pnl: number;
  reason: string;
  openedAt: number;
  closedAt: number;
}

export interface BotConfig {
  notionalPerTrade: number;
  maxTradeDurationSec: number;
  leverage: number;
  trailPctMajor: number;
  trailPctAlt: number;
  minVolumeUsd: number;
}

export interface AiDecision {
  action: 'enter' | 'idle';
  instId?: string;
  side?: 'buy' | 'sell';
  confidence?: number;
  rationale: string;
  timestamp: number;
  executed?: boolean;
}

export interface MarketAnalysis {
  instId: string;
  bias: 'long' | 'short' | 'wait';
  confidence: number;
  summary: string;
  entryZone: string;
  invalidation: string;
  riskNote: string;
  timestamp: number;
}

export interface OrderBookLevel {
  price: string;
  size: string;
}

export interface CandlePoint {
  ts: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

export interface MarketSnapshot {
  instId: string;
  lastPrice: number;
  markPrice: number;
  chg24hPct: number;
  vol24h: number;
  high24h: number;
  low24h: number;
  fundingRate: string;
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
  spreadPct: number;
  candles: CandlePoint[];
  fetchedAt: number;
}

export interface ConnectorStatus {
  blofinBaseUrl: string;
  blofinPublicReachable: boolean;
  blofinAuthConfigured: boolean;
  blofinLatencyMs: number | null;
  geminiConfigured: boolean;
}

export interface BotState {
  running: boolean;
  equity: number;
  tier1: ScanItem[];
  tier2: ScanItem[];
  activeTrade: ActiveTrade | null;
  tradeHistory: TradeHistoryItem[];
  logs: string[];
  lessons: string[];
  lastScanTime: number;
  isScanning: boolean;
  lastDecision: AiDecision | null;
  config: BotConfig;
  connectors: ConnectorStatus;
}
