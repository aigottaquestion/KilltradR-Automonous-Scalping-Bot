import { GoogleGenAI } from '@google/genai';
import type { AiDecision, MarketAnalysis, MarketSnapshot, ScanItem } from '../types';

const MODEL_NAME = 'gemini-helium';

export class GeminiTradingService {
  private client: GoogleGenAI | null = null;

  isConfigured(): boolean {
    return Boolean((process.env['GEMINI_API_KEY'] || '').trim());
  }

  private getClient(): GoogleGenAI {
    const apiKey = (process.env['GEMINI_API_KEY'] || '').trim();
    if (!apiKey) {
      throw new Error('GEMINI_API_KEY is not configured on the server.');
    }
    if (!this.client) {
      this.client = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
    }
    return this.client;
  }

  async decideEntry(snapshot: {
    tier1: ScanItem[];
    tier2: ScanItem[];
    lessons: string[];
  }): Promise<AiDecision> {
    const ai = this.getClient();

    const compactSnapshot = {
      tier1: snapshot.tier1.slice(0, 6).map((i) => ({
        instId: i.instId,
        price: i.price,
        chg24h: i.chg24h,
        vol: i.vol,
        funding: i.funding,
      })),
      tier2: snapshot.tier2.slice(0, 6).map((i) => ({
        instId: i.instId,
        price: i.price,
        chg24h: i.chg24h,
        vol: i.vol,
      })),
      lessons: snapshot.lessons.slice(0, 5),
    };

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      system_instruction:
        'You are KilltradR, a disciplined autonomous perpetual-futures scalping strategist. Bias toward mean reversion on sharp volatility flushes and stop-hunts while avoiding low-liquidity traps. Only enter if a candidate stands out clearly; otherwise return idle.',
      input: `Evaluate this live BloFin market snapshot and decide whether to ENTER one trade or stay IDLE:\n${JSON.stringify(compactSnapshot)}`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['enter', 'idle'] },
            instId: { type: 'string', description: 'Exact instId from the snapshot when action is enter.' },
            side: { type: 'string', enum: ['buy', 'sell'] },
            confidence: { type: 'number', description: 'Confidence score from 0 to 100.' },
            rationale: { type: 'string', description: 'One or two concise sentences explaining the decision.' },
          },
          required: ['action', 'rationale'],
        },
      },
    });

    const rawText = interaction.output_text?.trim();
    if (!rawText) {
      throw new Error('Gemini returned an empty decision response.');
    }

    const parsed = JSON.parse(rawText);
    const validCandidates = new Set([
      ...snapshot.tier1.map((i) => i.instId),
      ...snapshot.tier2.map((i) => i.instId),
    ]);

    const action: 'enter' | 'idle' =
      parsed.action === 'enter' && parsed.instId && validCandidates.has(parsed.instId) && (parsed.side === 'buy' || parsed.side === 'sell')
        ? 'enter'
        : 'idle';

    return {
      action,
      instId: action === 'enter' ? String(parsed.instId) : undefined,
      side: action === 'enter' ? (parsed.side as 'buy' | 'sell') : undefined,
      confidence: typeof parsed.confidence === 'number' ? Math.max(0, Math.min(100, Math.round(parsed.confidence))) : undefined,
      rationale: String(parsed.rationale || 'No clear asymmetric setup found.'),
      timestamp: Date.now(),
    };
  }

  async analyzeMarket(market: MarketSnapshot, lessons: string[]): Promise<MarketAnalysis> {
    const ai = this.getClient();

    const payload = {
      instId: market.instId,
      lastPrice: market.lastPrice,
      markPrice: market.markPrice,
      chg24hPct: Number(market.chg24hPct.toFixed(2)),
      vol24h: Math.round(market.vol24h),
      high24h: market.high24h,
      low24h: market.low24h,
      fundingRate: market.fundingRate,
      spreadPct: Number(market.spreadPct.toFixed(4)),
      topBids: market.bids.slice(0, 3),
      topAsks: market.asks.slice(0, 3),
      recentCloses: market.candles.slice(-12).map((c) => c.close),
      lessons: lessons.slice(0, 4),
    };

    const interaction = await ai.interactions.create({
      model: MODEL_NAME,
      system_instruction:
        'You are KilltradR, a concise perpetual-futures scalping analyst. Produce grounded, practical setups strictly from the provided live market snapshot. Keep every field brief and numeric where possible.',
      input: `Analyze this live BloFin futures snapshot for short-term scalping:\n${JSON.stringify(payload)}`,
      store: false,
      response_format: {
        type: 'text',
        mime_type: 'application/json',
        schema: {
          type: 'object',
          properties: {
            bias: { type: 'string', enum: ['long', 'short', 'wait'] },
            confidence: { type: 'number', description: 'Confidence score from 0 to 100.' },
            summary: { type: 'string', description: 'Concise 1-2 sentence market thesis.' },
            entryZone: { type: 'string', description: 'Suggested price zone or trigger condition.' },
            invalidation: { type: 'string', description: 'Price level where the setup is invalidated.' },
            riskNote: { type: 'string', description: 'One concise risk consideration.' },
          },
          required: ['bias', 'confidence', 'summary', 'entryZone', 'invalidation', 'riskNote'],
        },
      },
    });

    const rawText = interaction.output_text?.trim();
    if (!rawText) {
      throw new Error('Gemini returned an empty analysis response.');
    }

    const parsed = JSON.parse(rawText);
    const bias: 'long' | 'short' | 'wait' =
      parsed.bias === 'long' || parsed.bias === 'short' ? parsed.bias : 'wait';

    return {
      instId: market.instId,
      bias,
      confidence: typeof parsed.confidence === 'number' ? Math.max(0, Math.min(100, Math.round(parsed.confidence))) : 50,
      summary: String(parsed.summary || 'Market structure is mixed.'),
      entryZone: String(parsed.entryZone || 'Wait for confirmation'),
      invalidation: String(parsed.invalidation || 'N/A'),
      riskNote: String(parsed.riskNote || 'Watch volatility and funding shifts.'),
      timestamp: Date.now(),
    };
  }
}
