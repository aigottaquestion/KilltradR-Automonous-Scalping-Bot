import axios, { AxiosInstance } from 'axios';
import crypto from 'node:crypto';
import type { CandlePoint, MarketSnapshot, OrderBookLevel } from '../types';

const DEFAULT_BLOFIN_BASE_URL = 'https://openapi.blofin.com';
export const INST_ID_PATTERN = /^[A-Z0-9]+-[A-Z0-9]+$/;

function resolveSafeBaseUrl(rawUrl: string | undefined): string {
  const candidate = (rawUrl || '').trim() || DEFAULT_BLOFIN_BASE_URL;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:') {
      return DEFAULT_BLOFIN_BASE_URL;
    }
    return parsed.origin;
  } catch {
    return DEFAULT_BLOFIN_BASE_URL;
  }
}

export interface BlofinTicker {
  instId: string;
  last: string;
  open24h: string;
  high24h: string;
  low24h: string;
  volCurrency24h: string;
  vol24h: string;
  ts: string;
  chg24h?: string;
}

export class BlofinService {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly apiSecret: string;
  private readonly passphrase: string;
  private readonly client: AxiosInstance;

  public lastPublicReachable = false;
  public lastLatencyMs: number | null = null;

  constructor() {
    this.baseUrl = resolveSafeBaseUrl(process.env['BLOFIN_BASE_URL']);
    this.apiKey = (process.env['BLOFIN_API_KEY'] || '').trim();
    this.apiSecret = (process.env['BLOFIN_API_SECRET'] || '').trim();
    this.passphrase = (process.env['BLOFIN_PASSPHRASE'] || '').trim();
    this.client = axios.create({
      baseURL: this.baseUrl,
      timeout: 12000,
    });
  }

  getBaseUrl(): string {
    return this.baseUrl;
  }

  isAuthConfigured(): boolean {
    return Boolean(this.apiKey && this.apiSecret && this.passphrase);
  }

  private signHeaders(method: 'GET' | 'POST', pathWithQuery: string, bodyString: string): Record<string, string> {
    const timestamp = Date.now().toString();
    const nonce = crypto.randomUUID();
    const preHash = `${pathWithQuery}${method}${timestamp}${nonce}${bodyString}`;
    const hmacHex = crypto
      .createHmac('sha256', this.apiSecret)
      .update(preHash)
      .digest('hex');
    const signature = Buffer.from(hmacHex).toString('base64');

    return {
      'ACCESS-KEY': this.apiKey,
      'ACCESS-SIGN': signature,
      'ACCESS-TIMESTAMP': timestamp,
      'ACCESS-NONCE': nonce,
      'ACCESS-PASSPHRASE': this.passphrase,
      'Content-Type': 'application/json',
    };
  }

  async request<T = any>(
    method: 'GET' | 'POST',
    path: string,
    params: Record<string, any> = {},
    authenticated = false
  ): Promise<{ code: string; msg: string; data: T }> {
    if (authenticated && !this.isAuthConfigured()) {
      throw new Error('BloFin trading credentials are not configured on the server.');
    }

    let queryString = '';
    if (method === 'GET' && Object.keys(params).length > 0) {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined && value !== null && value !== '') {
          search.set(key, String(value));
        }
      }
      const encoded = search.toString();
      if (encoded) queryString = `?${encoded}`;
    }

    const pathWithQuery = `${path}${queryString}`;
    const bodyString = method === 'POST' ? JSON.stringify(params) : '';
    const headers = authenticated
      ? this.signHeaders(method, pathWithQuery, bodyString)
      : { 'Content-Type': 'application/json' };

    const startedAt = Date.now();
    try {
      const response = await this.client.request({
        method,
        url: pathWithQuery,
        data: method === 'POST' ? bodyString : undefined,
        headers,
      });
      if (!authenticated) {
        this.lastPublicReachable = true;
        this.lastLatencyMs = Date.now() - startedAt;
      }
      return response.data;
    } catch (error: any) {
      if (!authenticated) {
        this.lastPublicReachable = false;
      }
      const message = error?.response?.data?.msg || error?.message || 'BloFin request failed';
      throw new Error(message);
    }
  }

  // --- Public Market Connectors ---

  async getTickers(): Promise<BlofinTicker[]> {
    const res = await this.request<BlofinTicker[]>('GET', '/api/v1/market/tickers');
    if (res.code !== '0' || !Array.isArray(res.data)) {
      throw new Error(res.msg || 'Failed to load BloFin tickers');
    }
    return res.data;
  }

  async getFundingRate(instId: string): Promise<string> {
    if (!INST_ID_PATTERN.test(instId)) {
      throw new Error('Invalid instrument identifier');
    }
    const res = await this.request<Array<{ fundingRate?: string }>>(
      'GET',
      '/api/v1/market/funding-rate',
      { instId }
    );
    if (res.code !== '0' || !Array.isArray(res.data) || !res.data[0]?.fundingRate) {
      return 'N/A';
    }
    const numeric = parseFloat(res.data[0].fundingRate);
    return Number.isFinite(numeric) ? `${(numeric * 100).toFixed(4)}%` : res.data[0].fundingRate;
  }

  async getMarkPrice(instId: string): Promise<number> {
    if (!INST_ID_PATTERN.test(instId)) {
      throw new Error('Invalid instrument identifier');
    }
    const res = await this.request<Array<{ markPrice?: string }>>(
      'GET',
      '/api/v1/market/mark-price',
      { instId }
    );
    const val = parseFloat(res.data?.[0]?.markPrice || '');
    if (res.code !== '0' || !Number.isFinite(val)) {
      throw new Error(res.msg || `Mark price unavailable for ${instId}`);
    }
    return val;
  }

  async getOrderBook(instId: string, size = 5): Promise<{ bids: OrderBookLevel[]; asks: OrderBookLevel[]; spreadPct: number }> {
    if (!INST_ID_PATTERN.test(instId)) {
      throw new Error('Invalid instrument identifier');
    }
    const res = await this.request<Array<{ bids?: string[][]; asks?: string[][] }>>(
      'GET',
      '/api/v1/market/books',
      { instId, size: Math.min(Math.max(1, size), 20) }
    );
    const book = res.data?.[0];
    const bids: OrderBookLevel[] = (book?.bids || []).slice(0, size).map((lvl) => ({
      price: String(lvl[0] ?? '0'),
      size: String(lvl[1] ?? '0'),
    }));
    const asks: OrderBookLevel[] = (book?.asks || []).slice(0, size).map((lvl) => ({
      price: String(lvl[0] ?? '0'),
      size: String(lvl[1] ?? '0'),
    }));

    const bestBid = parseFloat(bids[0]?.price || '0');
    const bestAsk = parseFloat(asks[0]?.price || '0');
    const spreadPct = bestBid > 0 && bestAsk > 0 ? ((bestAsk - bestBid) / bestBid) * 100 : 0;

    return { bids, asks, spreadPct };
  }

  async getCandles(instId: string, bar = '5m', limit = 24): Promise<CandlePoint[]> {
    if (!INST_ID_PATTERN.test(instId)) {
      throw new Error('Invalid instrument identifier');
    }
    const allowedBars = new Set(['1m', '3m', '5m', '15m', '30m', '1H', '4H']);
    const safeBar = allowedBars.has(bar) ? bar : '5m';
    const res = await this.request<string[][]>(
      'GET',
      '/api/v1/market/candles',
      { instId, bar: safeBar, limit: Math.min(Math.max(5, limit), 60) }
    );
    if (res.code !== '0' || !Array.isArray(res.data)) {
      return [];
    }
    return res.data
      .map((row) => ({
        ts: Number(row[0]) || 0,
        open: parseFloat(row[1] || '0'),
        high: parseFloat(row[2] || '0'),
        low: parseFloat(row[3] || '0'),
        close: parseFloat(row[4] || '0'),
        volume: parseFloat(row[5] || '0'),
      }))
      .filter((c) => c.ts > 0 && c.close > 0)
      .sort((a, b) => a.ts - b.ts);
  }

  async getMarketSnapshot(instId: string, bar = '5m'): Promise<MarketSnapshot> {
    if (!INST_ID_PATTERN.test(instId)) {
      throw new Error('Invalid instrument identifier');
    }
    const [tickers, markPrice, fundingRate, orderBook, candles] = await Promise.all([
      this.getTickers(),
      this.getMarkPrice(instId).catch(() => 0),
      this.getFundingRate(instId).catch(() => 'N/A'),
      this.getOrderBook(instId, 5).catch(() => ({ bids: [], asks: [], spreadPct: 0 })),
      this.getCandles(instId, bar, 24).catch(() => []),
    ]);

    const ticker = tickers.find((t) => t.instId === instId);
    if (!ticker) {
      throw new Error(`Instrument ${instId} not found on BloFin`);
    }

    const lastPrice = parseFloat(ticker.last || '0');
    const open24h = parseFloat(ticker.open24h || '0');
    const chg24hPct = computeChange24h(ticker);

    return {
      instId,
      lastPrice,
      markPrice: markPrice || lastPrice,
      chg24hPct,
      vol24h: parseFloat(ticker.volCurrency24h || ticker.vol24h || '0') || 0,
      high24h: parseFloat(ticker.high24h || String(lastPrice || open24h)) || 0,
      low24h: parseFloat(ticker.low24h || String(lastPrice || open24h)) || 0,
      fundingRate,
      bids: orderBook.bids,
      asks: orderBook.asks,
      spreadPct: orderBook.spreadPct,
      candles,
      fetchedAt: Date.now(),
    };
  }

  async pingPublic(): Promise<{ reachable: boolean; latencyMs: number | null }> {
    try {
      const startedAt = Date.now();
      await this.request('GET', '/api/v1/market/tickers');
      this.lastPublicReachable = true;
      this.lastLatencyMs = Date.now() - startedAt;
      return { reachable: true, latencyMs: this.lastLatencyMs };
    } catch {
      this.lastPublicReachable = false;
      return { reachable: false, latencyMs: null };
    }
  }

  // --- Authenticated Trading Connectors ---

  async getFuturesEquity(): Promise<number> {
    const res = await this.request<{ totalEquity?: string; details?: Array<{ equity?: string }> }>(
      'GET',
      '/api/v1/asset/balances',
      { accountType: 'futures' },
      true
    );
    if (res.code !== '0') {
      throw new Error(res.msg || 'Failed to fetch futures balance');
    }
    const rawTotal = res.data?.totalEquity ?? (Array.isArray(res.data) ? (res.data as any)[0]?.equity : undefined);
    const val = parseFloat(String(rawTotal ?? '0'));
    return Number.isFinite(val) ? val : 0;
  }

  async getPositions(): Promise<any[]> {
    const res = await this.request<any[]>('GET', '/api/v1/account/positions', {}, true);
    if (res.code !== '0') {
      throw new Error(res.msg || 'Failed to fetch positions');
    }
    return Array.isArray(res.data) ? res.data : [];
  }

  async setLeverage(instId: string, leverage: number, marginMode: 'cross' | 'isolated' = 'cross'): Promise<void> {
    const res = await this.request(
      'POST',
      '/api/v1/account/set-leverage',
      { instId, leverage: String(Math.round(leverage)), marginMode },
      true
    );
    if (res.code !== '0') {
      throw new Error(res.msg || `Failed to set leverage for ${instId}`);
    }
  }

  async placeMarketOrder(instId: string, side: 'buy' | 'sell', sizeStr: string, marginMode: 'cross' | 'isolated' = 'cross'): Promise<any> {
    const res = await this.request(
      'POST',
      '/api/v1/trade/order',
      {
        instId,
        marginMode,
        positionSide: 'net',
        side,
        orderType: 'market',
        size: sizeStr,
      },
      true
    );
    if (res.code !== '0') {
      throw new Error(res.msg || `Order placement failed for ${instId}`);
    }
    return res.data;
  }

  async closePosition(instId: string, marginMode: 'cross' | 'isolated' = 'cross'): Promise<any> {
    const res = await this.request(
      'POST',
      '/api/v1/trade/close-position',
      { instId, marginMode },
      true
    );
    if (res.code !== '0') {
      throw new Error(res.msg || `Failed to close position for ${instId}`);
    }
    return res.data;
  }
}

export function computeChange24h(ticker: BlofinTicker): number {
  if (ticker.chg24h) {
    const parsed = parseFloat(String(ticker.chg24h).replace('%', ''));
    if (Number.isFinite(parsed)) return parsed;
  }
  const open = parseFloat(ticker.open24h || '0');
  const last = parseFloat(ticker.last || '0');
  if (Number.isFinite(open) && open > 0 && Number.isFinite(last)) {
    return ((last - open) / open) * 100;
  }
  return 0;
}
