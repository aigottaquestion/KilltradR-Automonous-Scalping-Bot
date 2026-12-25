import express from 'express';
import cors from 'cors';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { format } from 'date-fns';
import {
  AngularNodeAppEngine,
  createNodeRequestHandler,
  isMainModule,
  writeResponseToNodeResponse,
} from '@angular/ssr/node';
import { BlofinService, computeChange24h, INST_ID_PATTERN } from './server/blofin.service';
import { GeminiTradingService } from './server/gemini.service';
import type {
  ActiveTrade,
  AiDecision,
  BotConfig,
  BotState,
  ScanItem,
  TradeHistoryItem,
} from './types';

const server = express();
const httpServer = createServer(server);
const port = Number(process.env['PORT']) || 3000;
const host = '0.0.0.0';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const LESSONS_FILE = resolve(process.cwd(), 'lessons.json');

const envAllowedHosts = (process.env['NG_ALLOWED_HOSTS'] || '')
  .split(',')
  .map((h) => h.trim())
  .filter(Boolean);

const appEngine = new AngularNodeAppEngine({
  allowedHosts: ['localhost', '127.0.0.1', '0.0.0.0', '*.run.app', ...envAllowedHosts],
});
const blofin = new BlofinService();
const gemini = new GeminiTradingService();

server.use(cors());
server.use(express.json({ limit: '64kb' }));

// --- Bot Configuration & State ---
const botConfig: BotConfig = {
  notionalPerTrade: clampNumber(Number(process.env['NOTIONAL_PER_TRADE']) || 250, 10, 100000),
  maxTradeDurationSec: clampNumber(Number(process.env['MAX_TRADE_DURATION_SEC']) || 300, 30, 86400),
  leverage: clampNumber(Number(process.env['LEVERAGE']) || 20, 1, 100),
  trailPctMajor: 0.004,
  trailPctAlt: 0.015,
  minVolumeUsd: 5_000_000,
};

let running = false;
let equity = 0;
let tier1: ScanItem[] = [];
let tier2: ScanItem[] = [];
let activeTrade: ActiveTrade | null = null;
const tradeHistory: TradeHistoryItem[] = [];
const logs: string[] = [];
let lessons: string[] = [];
let lastScanTime = 0;
let isScanning = false;
let lastDecision: AiDecision | null = null;

// --- Helpers ---
function clampNumber(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, value));
}

function addLog(msg: string) {
  const entry = `[${format(new Date(), 'HH:mm:ss')}] ${msg}`;
  logs.unshift(entry);
  if (logs.length > 150) logs.pop();
  console.log(entry);
}

function persistLessons() {
  try {
    writeFileSync(LESSONS_FILE, JSON.stringify(lessons, null, 2), 'utf-8');
  } catch (err) {
    console.error('Failed to persist lessons:', err);
  }
}

function saveLesson(lesson: string) {
  const cleaned = lesson.trim().slice(0, 280);
  if (!cleaned) return;
  const entry = `${new Date().toISOString()}: ${cleaned}`;
  lessons.unshift(entry);
  if (lessons.length > 50) lessons.pop();
  persistLessons();
}

function recordClosedTrade(trade: ActiveTrade, exitPrice: number, pnl: number, reason: string) {
  tradeHistory.unshift({
    instId: trade.instId,
    side: trade.side,
    entryPrice: trade.entryPrice,
    exitPrice,
    quantity: trade.quantity,
    pnl,
    reason,
    openedAt: trade.entryTime,
    closedAt: Date.now(),
  });
  if (tradeHistory.length > 100) tradeHistory.pop();
}

function buildState(): BotState {
  return {
    running,
    equity,
    tier1,
    tier2,
    activeTrade,
    tradeHistory,
    logs,
    lessons,
    lastScanTime,
    isScanning,
    lastDecision,
    config: { ...botConfig },
    connectors: {
      blofinBaseUrl: blofin.getBaseUrl(),
      blofinPublicReachable: blofin.lastPublicReachable,
      blofinAuthConfigured: blofin.isAuthConfigured(),
      blofinLatencyMs: blofin.lastLatencyMs,
      geminiConfigured: gemini.isConfigured(),
    },
  };
}

// Load saved lessons on startup
if (existsSync(LESSONS_FILE)) {
  try {
    const parsed = JSON.parse(readFileSync(LESSONS_FILE, 'utf-8'));
    if (Array.isArray(parsed)) {
      lessons = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    lessons = [];
  }
}

// --- Bot Core Tasks ---
async function scanTiers(): Promise<{ tier1Count: number; tier2Count: number }> {
  if (isScanning) {
    return { tier1Count: tier1.length, tier2Count: tier2.length };
  }
  isScanning = true;
  addLog('Scanning BloFin futures markets...');

  try {
    const tickers = await blofin.getTickers();
    const scored = tickers
      .filter((t) => INST_ID_PATTERN.test(t.instId))
      .map((t) => {
        const chgNum = computeChange24h(t);
        const volNum = parseFloat(t.volCurrency24h || t.vol24h || '0') || 0;
        return { ticker: t, chgNum, volNum, score: Math.abs(chgNum) * Math.max(volNum, 1) };
      })
      .sort((a, b) => b.score - a.score);

    const nextTier1: ScanItem[] = [];
    const nextTier2: ScanItem[] = [];

    for (const entry of scored.slice(0, 60)) {
      if (entry.volNum < botConfig.minVolumeUsd) continue;
      const item: ScanItem = {
        instId: entry.ticker.instId,
        price: entry.ticker.last,
        chg24h: `${entry.chgNum >= 0 ? '+' : ''}${entry.chgNum.toFixed(2)}%`,
        chgNum: entry.chgNum,
        vol: Math.round(entry.volNum).toLocaleString('en-US'),
        volNum: entry.volNum,
        funding: 'N/A',
        note: Math.abs(entry.chgNum) >= 15 ? 'High Volatility' : 'Momentum Watch',
        tier: Math.abs(entry.chgNum) >= 15 ? 1 : 2,
      };

      if (Math.abs(entry.chgNum) >= 15 && nextTier1.length < 10) {
        try {
          item.funding = await blofin.getFundingRate(item.instId);
        } catch {
          item.funding = 'N/A';
        }
        nextTier1.push(item);
      } else if (Math.abs(entry.chgNum) >= 4 && nextTier2.length < 16) {
        nextTier2.push(item);
      }
    }

    // Ensure the dashboard always surfaces top liquid pairs even on calm days
    if (nextTier1.length === 0 && nextTier2.length === 0) {
      for (const entry of scored.slice(0, 8)) {
        nextTier2.push({
          instId: entry.ticker.instId,
          price: entry.ticker.last,
          chg24h: `${entry.chgNum >= 0 ? '+' : ''}${entry.chgNum.toFixed(2)}%`,
          chgNum: entry.chgNum,
          vol: Math.round(entry.volNum).toLocaleString('en-US'),
          volNum: entry.volNum,
          funding: 'N/A',
          note: 'Liquid Benchmark',
          tier: 2,
        });
      }
    }

    tier1 = nextTier1;
    tier2 = nextTier2;
    lastScanTime = Date.now();
    addLog(`Scan complete: ${tier1.length} Tier 1, ${tier2.length} Tier 2 candidates.`);
    return { tier1Count: tier1.length, tier2Count: tier2.length };
  } catch (err: any) {
    addLog(`Scan failed: ${err?.message || 'Unable to reach BloFin'}`);
    throw err;
  } finally {
    isScanning = false;
  }
}

async function syncAccountAndPositions(): Promise<void> {
  if (!blofin.isAuthConfigured()) return;

  try {
    equity = await blofin.getFuturesEquity();
  } catch (err: any) {
    addLog(`Balance sync failed: ${err?.message || 'Unknown error'}`);
  }

  try {
    const positions = await blofin.getPositions();
    if (positions.length === 0) {
      if (activeTrade) {
        addLog(`Position ${activeTrade.instId} closed externally.`);
        recordClosedTrade(activeTrade, activeTrade.markPrice, activeTrade.upl, 'External Close');
        activeTrade = null;
      }
      return;
    }

    const pos = positions[0];
    const instId = String(pos.instId);
    const side: 'buy' | 'sell' = pos.positionSide === 'short' ? 'sell' : 'buy';
    const entryPrice = parseFloat(pos.avgPrice || pos.averagePrice || '0') || 0;
    const markPrice = parseFloat(pos.markPrice || '0') || entryPrice;
    const upl = parseFloat(pos.upl || '0') || 0;
    const margin = parseFloat(pos.margin || '0') || 0;

    if (!activeTrade || activeTrade.instId !== instId) {
      activeTrade = {
        instId,
        side,
        entryPrice,
        markPrice,
        margin,
        quantity: Math.abs(parseFloat(pos.positions || '0') || 0),
        leverage: parseFloat(pos.leverage || String(botConfig.leverage)) || botConfig.leverage,
        tpPrice: 0,
        slPrice: 0,
        entryTime: Date.now(),
        highWatermark: markPrice,
        upl,
      };
    } else {
      activeTrade = {
        ...activeTrade,
        markPrice,
        upl,
        margin,
        highWatermark:
          side === 'buy'
            ? Math.max(activeTrade.highWatermark, markPrice)
            : Math.min(activeTrade.highWatermark, markPrice),
      };
    }
  } catch (err: any) {
    addLog(`Position sync failed: ${err?.message || 'Unknown error'}`);
  }
}

async function executeEntry(instId: string, side: 'buy' | 'sell', notionalOverride?: number): Promise<ActiveTrade> {
  if (!INST_ID_PATTERN.test(instId)) {
    throw new Error('Invalid instrument format.');
  }
  if (!blofin.isAuthConfigured()) {
    throw new Error('BloFin trading credentials are not configured on the server.');
  }

  const notional = notionalOverride
    ? clampNumber(notionalOverride, 10, 100000)
    : botConfig.notionalPerTrade;

  await blofin.setLeverage(instId, botConfig.leverage, 'cross');
  const markPrice = await blofin.getMarkPrice(instId);
  if (!markPrice || markPrice <= 0) {
    throw new Error(`Invalid mark price for ${instId}`);
  }

  const size = notional / markPrice;
  const sizeStr = instId.startsWith('BTC-') || instId.startsWith('ETH-') ? size.toFixed(4) : Math.max(1, Math.round(size)).toString();

  await blofin.placeMarketOrder(instId, side, sizeStr, 'cross');

  const trade: ActiveTrade = {
    instId,
    side,
    entryPrice: markPrice,
    markPrice,
    margin: notional / botConfig.leverage,
    quantity: parseFloat(sizeStr),
    leverage: botConfig.leverage,
    tpPrice: 0,
    slPrice: 0,
    entryTime: Date.now(),
    highWatermark: markPrice,
    upl: 0,
  };

  activeTrade = trade;
  addLog(`Opened ${side.toUpperCase()} ${instId} (${sizeStr} @ ${markPrice}).`);
  saveLesson(`Entry executed: ${side.toUpperCase()} ${instId} at ${markPrice}.`);
  return trade;
}

async function closeActiveTrade(reason: string): Promise<TradeHistoryItem> {
  if (!activeTrade) {
    throw new Error('No active trade to close.');
  }
  if (!blofin.isAuthConfigured()) {
    throw new Error('BloFin trading credentials are not configured on the server.');
  }

  const current = activeTrade;
  await blofin.closePosition(current.instId, 'cross');

  const exitPrice = current.markPrice || current.entryPrice;
  const closed: TradeHistoryItem = {
    instId: current.instId,
    side: current.side,
    entryPrice: current.entryPrice,
    exitPrice,
    quantity: current.quantity,
    pnl: current.upl,
    reason,
    openedAt: current.entryTime,
    closedAt: Date.now(),
  };
  tradeHistory.unshift(closed);
  if (tradeHistory.length > 100) tradeHistory.pop();
  activeTrade = null;
  addLog(`Closed ${current.instId} (${reason}). PnL: ${closed.pnl.toFixed(2)}`);
  saveLesson(`${reason}: Closed ${current.instId} with PnL ${closed.pnl.toFixed(2)}.`);
  return closed;
}

async function runDecisionCycle(executeIfEnter: boolean): Promise<AiDecision> {
  if (tier1.length === 0 && tier2.length === 0) {
    await scanTiers();
  }
  const decision = await gemini.decideEntry({ tier1, tier2, lessons });
  lastDecision = decision;

  if (decision.action === 'enter' && decision.instId && decision.side) {
    addLog(`Gemini decision: ENTER ${decision.side.toUpperCase()} ${decision.instId} (${decision.confidence ?? '—'}%) — ${decision.rationale}`);
    if (executeIfEnter && blofin.isAuthConfigured() && !activeTrade) {
      try {
        await executeEntry(decision.instId, decision.side);
        decision.executed = true;
      } catch (err: any) {
        decision.executed = false;
        addLog(`Auto-entry failed for ${decision.instId}: ${err?.message || 'Unknown error'}`);
      }
    }
  } else {
    addLog(`Gemini decision: IDLE — ${decision.rationale}`);
  }
  return decision;
}

async function monitorAndTrade(): Promise<void> {
  if (!running) return;

  if (!blofin.isAuthConfigured()) {
    addLog('Autonomous trading cycle skipped: BloFin trading keys not configured.');
    return;
  }

  try {
    await syncAccountAndPositions();

    if (!activeTrade) {
      if ((tier1.length > 0 || tier2.length > 0) && gemini.isConfigured()) {
        await runDecisionCycle(true);
      }
      return;
    }

    const marginRatio = activeTrade.margin > 0 ? activeTrade.upl / activeTrade.margin : 0;
    const ageSec = (Date.now() - activeTrade.entryTime) / 1000;

    if (marginRatio <= -0.5) {
      await closeActiveTrade('Stop-loss (-50% margin)');
      return;
    }

    if (ageSec >= botConfig.maxTradeDurationSec) {
      await closeActiveTrade(`Time limit (${botConfig.maxTradeDurationSec}s)`);
      return;
    }

    const isMajor = activeTrade.instId.startsWith('BTC-') || activeTrade.instId.startsWith('ETH-');
    const trailPct = isMajor ? botConfig.trailPctMajor : botConfig.trailPctAlt;
    if (activeTrade.side === 'buy' && activeTrade.highWatermark > activeTrade.entryPrice * (1 + trailPct)) {
      const trigger = activeTrade.highWatermark * (1 - trailPct);
      if (activeTrade.markPrice <= trigger) {
        await closeActiveTrade('Trailing stop');
      }
    } else if (activeTrade.side === 'sell' && activeTrade.highWatermark < activeTrade.entryPrice * (1 - trailPct)) {
      const trigger = activeTrade.highWatermark * (1 + trailPct);
      if (activeTrade.markPrice >= trigger) {
        await closeActiveTrade('Trailing stop');
      }
    }
  } catch (err: any) {
    addLog(`Monitor cycle error: ${err?.message || 'Unknown error'}`);
  }
}

// --- API Routes ---
server.get('/api/health', async (_req, res) => {
  const ping = await blofin.pingPublic();
  res.json({
    ok: true,
    blofinPublicReachable: ping.reachable,
    blofinLatencyMs: ping.latencyMs,
    blofinAuthConfigured: blofin.isAuthConfigured(),
    geminiConfigured: gemini.isConfigured(),
  });
});

server.get('/api/status', (_req, res) => {
  res.json(buildState());
});

server.get('/api/config', (_req, res) => {
  res.json({ ...botConfig });
});

server.post('/api/config', (req, res) => {
  const body = req.body || {};
  if (body.notionalPerTrade !== undefined) {
    botConfig.notionalPerTrade = clampNumber(Number(body.notionalPerTrade), 10, 100000);
  }
  if (body.maxTradeDurationSec !== undefined) {
    botConfig.maxTradeDurationSec = clampNumber(Number(body.maxTradeDurationSec), 30, 86400);
  }
  if (body.leverage !== undefined) {
    botConfig.leverage = clampNumber(Math.round(Number(body.leverage)), 1, 100);
  }
  if (body.trailPctMajor !== undefined) {
    botConfig.trailPctMajor = clampNumber(Number(body.trailPctMajor), 0.001, 0.25);
  }
  if (body.trailPctAlt !== undefined) {
    botConfig.trailPctAlt = clampNumber(Number(body.trailPctAlt), 0.001, 0.25);
  }
  if (body.minVolumeUsd !== undefined) {
    botConfig.minVolumeUsd = clampNumber(Number(body.minVolumeUsd), 100000, 1_000_000_000);
  }
  addLog(
    `Config updated: $${botConfig.notionalPerTrade} notional, ${botConfig.leverage}x lev, ${botConfig.maxTradeDurationSec}s max duration.`
  );
  res.json({ ...botConfig });
});

server.post('/api/toggle', async (_req, res) => {
  running = !running;
  addLog(`Bot ${running ? 'STARTED' : 'STOPPED'}`);
  if (running) {
    void monitorAndTrade();
  }
  res.json({ running });
});

server.post('/api/scan', async (_req, res) => {
  try {
    const result = await scanTiers();
    res.json({ ...result, state: buildState() });
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Market scan failed.' });
  }
});

server.get('/api/market/:instId', async (req, res) => {
  const instId = String(req.params.instId || '').toUpperCase().trim();
  const bar = String(req.query['bar'] || '5m');
  if (!INST_ID_PATTERN.test(instId)) {
    res.status(400).json({ error: 'Invalid instrument identifier.' });
    return;
  }
  try {
    const snapshot = await blofin.getMarketSnapshot(instId, bar);
    res.json(snapshot);
  } catch (err: any) {
    res.status(502).json({ error: err?.message || 'Failed to load market snapshot.' });
  }
});

server.post('/api/analyze', async (req, res) => {
  const instId = String(req.body?.instId || '').toUpperCase().trim();
  const bar = String(req.body?.bar || '5m');
  if (!INST_ID_PATTERN.test(instId)) {
    res.status(400).json({ error: 'Invalid instrument identifier.' });
    return;
  }
  if (!gemini.isConfigured()) {
    res.status(503).json({ error: 'Gemini AI key is not configured in the server environment.' });
    return;
  }
  try {
    const snapshot = await blofin.getMarketSnapshot(instId, bar);
    const analysis = await gemini.analyzeMarket(snapshot, lessons);
    addLog(`AI Analysis [${instId}]: ${analysis.bias.toUpperCase()} (${analysis.confidence}%) — ${analysis.summary}`);
    res.json(analysis);
  } catch (err: any) {
    addLog(`AI analysis failed for ${instId}: ${err?.message || 'Unknown error'}`);
    res.status(502).json({ error: err?.message || 'Gemini analysis failed.' });
  }
});

server.post('/api/decide', async (req, res) => {
  if (!gemini.isConfigured()) {
    res.status(503).json({ error: 'Gemini AI key is not configured in the server environment.' });
    return;
  }
  const execute = Boolean(req.body?.execute);
  try {
    const decision = await runDecisionCycle(execute);
    res.json(decision);
  } catch (err: any) {
    addLog(`AI decision failed: ${err?.message || 'Unknown error'}`);
    res.status(502).json({ error: err?.message || 'Gemini decision failed.' });
  }
});

server.post('/api/trade/open', async (req, res) => {
  const instId = String(req.body?.instId || '').toUpperCase().trim();
  const side = req.body?.side === 'buy' || req.body?.side === 'sell' ? req.body.side : null;
  const notional = req.body?.notional !== undefined ? Number(req.body.notional) : undefined;

  if (!INST_ID_PATTERN.test(instId) || !side) {
    res.status(400).json({ error: 'Provide a valid instId and side (buy or sell).' });
    return;
  }
  if (!blofin.isAuthConfigured()) {
    res.status(503).json({ error: 'Configure BloFin trading secrets on the server to execute live orders.' });
    return;
  }
  if (activeTrade) {
    res.status(409).json({ error: `Close the active ${activeTrade.instId} position before opening another.` });
    return;
  }

  try {
    const trade = await executeEntry(instId, side, notional);
    res.json({ trade });
  } catch (err: any) {
    addLog(`Manual entry failed (${instId}): ${err?.message || 'Unknown error'}`);
    res.status(502).json({ error: err?.message || 'Order execution failed.' });
  }
});

server.post('/api/trade/close', async (_req, res) => {
  if (!activeTrade) {
    res.status(404).json({ error: 'No active trade to close.' });
    return;
  }
  if (!blofin.isAuthConfigured()) {
    res.status(503).json({ error: 'Configure BloFin trading secrets on the server to close live orders.' });
    return;
  }
  try {
    const closed = await closeActiveTrade('Manual Close');
    res.json({ closed });
  } catch (err: any) {
    addLog(`Manual close failed: ${err?.message || 'Unknown error'}`);
    res.status(502).json({ error: err?.message || 'Failed to close position.' });
  }
});

server.post('/api/lessons', (req, res) => {
  const text = String(req.body?.lesson || '').trim();
  if (!text) {
    res.status(400).json({ error: 'Lesson text is required.' });
    return;
  }
  saveLesson(text);
  addLog('Added meta-learning rule.');
  res.json({ lessons });
});

server.delete('/api/lessons/:index', (req, res) => {
  const idx = Number(req.params.index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= lessons.length) {
    res.status(400).json({ error: 'Invalid lesson index.' });
    return;
  }
  lessons.splice(idx, 1);
  persistLessons();
  res.json({ lessons });
});

server.post('/api/logs/clear', (_req, res) => {
  logs.length = 0;
  addLog('Logs cleared.');
  res.json({ logs });
});

// Return JSON 404 for unknown API endpoints
server.use('/api', (_req, res) => {
  res.status(404).json({ error: 'API route not found.' });
});

// --- SSR & Static Files ---
const browserDistFolder = resolve(__dirname, '../browser');

server.use(
  express.static(browserDistFolder, {
    maxAge: '1y',
    index: false,
    redirect: false,
  })
);

// Express 5 compatible catch-all middleware for Angular SSR
server.use((req, res, next) => {
  appEngine
    .handle(req)
    .then((response) => (response ? writeResponseToNodeResponse(response, res) : next()))
    .catch(next);
});

// Export handler for Angular CLI dev server & SSR adapters
export const reqHandler = createNodeRequestHandler(server);

// Start background loops & HTTP server only when run directly
if (isMainModule(import.meta.url)) {
  setInterval(() => {
    void monitorAndTrade();
  }, 60_000);
  setInterval(() => {
    void scanTiers().catch(() => {});
  }, 300_000);

  httpServer.listen(port, host, () => {
    console.log(`KilltradR server listening at http://${host}:${port}`);
    void scanTiers().catch(() => {});
    if (blofin.isAuthConfigured()) {
      void syncAccountAndPositions();
    }
  });
}
