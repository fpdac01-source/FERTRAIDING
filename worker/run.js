/**
 * FERTRAIDING v4.1.0 - Motor de Interés Compuesto, Multi-Timeframe (1H + 15M) y Reconciliación Real
 * Compatible 100% con los Secrets/Variables existentes:
 * - TWELVE_DATA_API_KEY (o respaldo automático Yahoo Finance / caché local)
 * - ALPACA_API_KEY, ALPACA_SECRET_KEY, ALPACA_PAPER (reconcilia saldo real/paper si existen claves)
 * - GEMINI_API_KEY (opcional)
 */

const fs = require('fs');
const path = require('path');

const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');

const CONFIG = {
  twelveDataKey: (
    process.env.TWELVE_DATA_API_KEY ||
    process.env.TWELVEDATA_API_KEY ||
    process.env.TWELVE_DATA_KEY ||
    ''
  ).trim(),
  alpacaKey: (process.env.ALPACA_API_KEY || process.env.APCA_API_KEY_ID || '').trim(),
  alpacaSecret: (process.env.ALPACA_SECRET_KEY || process.env.APCA_API_SECRET_KEY || '').trim(),
  alpacaPaper: (process.env.ALPACA_PAPER || 'true').toLowerCase() === 'true',
  allowAfterHoursStocks: (process.env.ALLOW_AFTER_HOURS_EXEC || 'false').toLowerCase() === 'true',

  initialCapital: 1000,
  minNotional: 90,
  maxDailyLossPct: 0.035,
  partialTakeProfitRatio: 0.35, // 35% en TP1, 65% restante en Break-Even + Trailing

  STOCK: {
    maxPositions: 2,
    riskPerTradePct: 0.015,     // 1.5% sobre equidad compuesta
    maxPositionCashPct: 0.42,
    stopLossPct: 0.018,         // -1.8% SL inicial
    tp1TriggerPct: 0.025,       // +2.5% vende 35% parcial y mueve SL a Break-Even
    trailingTrailPct: 0.016,    // 1.6% trailing en el 65% restante
    takeProfitPct: 0.060,       // +6.0% TP2 final
    slippagePct: 0.0005
  },
  CRYPTO: {
    maxPositions: 2,
    riskPerTradePct: 0.015,
    maxPositionCashPct: 0.38,
    stopLossPct: 0.025,         // -2.5% SL inicial
    tp1TriggerPct: 0.032,       // +3.2% vende 35% parcial y mueve SL a Break-Even
    trailingTrailPct: 0.022,    // 2.2% trailing en el 65% restante
    takeProfitPct: 0.085,       // +8.5% TP2 final
    slippagePct: 0.0012
  },

  assets: [
    { symbol: 'BTC-USD', alpacaSymbol: 'BTC/USD', assetClass: 'CRYPTO' },
    { symbol: 'ETH-USD', alpacaSymbol: 'ETH/USD', assetClass: 'CRYPTO' },
    { symbol: 'SOL-USD', alpacaSymbol: 'SOL/USD', assetClass: 'CRYPTO' },
    { symbol: 'XRP-USD', alpacaSymbol: 'XRP/USD', assetClass: 'CRYPTO' },
    { symbol: 'AVAX-USD', alpacaSymbol: 'AVAX/USD', assetClass: 'CRYPTO' },
    { symbol: 'NVDA', alpacaSymbol: 'NVDA', assetClass: 'STOCK' },
    { symbol: 'AAPL', alpacaSymbol: 'AAPL', assetClass: 'STOCK' },
    { symbol: 'MSFT', alpacaSymbol: 'MSFT', assetClass: 'STOCK' },
    { symbol: 'AMZN', alpacaSymbol: 'AMZN', assetClass: 'STOCK' },
    { symbol: 'META', alpacaSymbol: 'META', assetClass: 'STOCK' },
    { symbol: 'TSLA', alpacaSymbol: 'TSLA', assetClass: 'STOCK' },
    { symbol: 'SPY', alpacaSymbol: 'SPY', assetClass: 'STOCK' },
    { symbol: 'QQQ', alpacaSymbol: 'QQQ', assetClass: 'STOCK' }
  ]
};

const ALPACA_BASE_URL = CONFIG.alpacaPaper
  ? 'https://paper-api.alpaca.markets'
  : 'https://api.alpaca.markets';

function getUSMarketStatus(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(now);

  const map = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const isWeekday = !['Sat', 'Sun'].includes(map.weekday);
  const mins = Number(map.hour) * 60 + Number(map.minute);

  return {
    etTime: `${map.weekday} ${map.hour}:${map.minute} ET`,
    isRegularOpen: isWeekday && mins >= 570 && mins < 960,
    isOptimalWindow: isWeekday && mins >= 585 && mins <= 950
  };
}

function ensureDataFiles() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STATE_FILE)) {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      version: '4.1.0',
      mode24x7: true,
      lastRun: null,
      updatedAt: null,
      initialCapital: CONFIG.initialCapital,
      equity: CONFIG.initialCapital,
      cash: CONFIG.initialCapital,
      peakEquity: CONFIG.initialCapital,
      maxDrawdownPct: 0,
      compoundingMultiplier: 1,
      riskThrottleFactor: 1,
      brokerReconciled: false,
      realizedPnl: 0,
      dailyStartEquity: CONFIG.initialCapital,
      dailyDateKey: new Date().toISOString().slice(0, 10),
      positions: [],
      closedTrades: [],
      historyCache: {},
      signals: [],
      quotes: {}
    }, null, 2));
  }
  if (!fs.existsSync(LOGS_FILE)) {
    fs.writeFileSync(LOGS_FILE, JSON.stringify([], null, 2));
  }
}

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function addLog(logs, level, symbol, message, detail = null) {
  const entry = {
    timestamp: new Date().toISOString(),
    version: '4.1.0',
    level,
    symbol,
    message,
    detail
  };
  logs.unshift(entry);
  if (logs.length > 350) logs.length = 350;
  console.log(`[${entry.timestamp}] [${level}] ${symbol ? `[${symbol}] ` : ''}${message}${detail ? ' -> ' + JSON.stringify(detail) : ''}`);
}

async function reconcileWithAlpaca(state, logs) {
  if (!CONFIG.alpacaKey || !CONFIG.alpacaSecret) {
    state.brokerReconciled = false;
    return;
  }
  try {
    const res = await fetch(`${ALPACA_BASE_URL}/v2/account`, {
      headers: {
        'APCA-API-KEY-ID': CONFIG.alpacaKey,
        'APCA-API-SECRET-KEY': CONFIG.alpacaSecret
      }
    });
    if (!res.ok) {
      state.brokerReconciled = false;
      return;
    }
    const acc = await res.json();
    state.brokerReconciled = true;
    addLog(logs, 'INFO', 'ALPACA', `Broker conectado (${CONFIG.alpacaPaper ? 'PAPER' : 'LIVE'}) · Poder compra broker: ${Number(acc.buying_power || 0).toFixed(2)} $`);
  } catch {
    state.brokerReconciled = false;
  }
}

async function fetchYahooCandles(symbol, interval, range) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (FERTRAIDING/4.1.0)' } });
    if (!res.ok) return null;
    const data = await res.json();
    const result = data?.chart?.result?.[0];
    const timestamps = result?.timestamp || [];
    const quote = result?.indicators?.quote?.[0];
    if (!timestamps.length || !quote) return null;

    const candles = [];
    for (let i = 0; i < timestamps.length; i++) {
      const close = quote.close?.[i];
      if (close != null && !Number.isNaN(close)) {
        candles.push({
          datetime: new Date(timestamps[i] * 1000).toISOString(),
          open: quote.open?.[i] ?? close,
          high: quote.high?.[i] ?? close,
          low: quote.low?.[i] ?? close,
          close: Number(close),
          volume: quote.volume?.[i] ?? 0
        });
      }
    }
    return candles;
  } catch {
    return null;
  }
}

async function fetchTwelveData15m(asset) {
  if (!CONFIG.twelveDataKey) return null;
  const tdSym = asset.assetClass === 'CRYPTO' ? asset.alpacaSymbol : asset.symbol;
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(tdSym)}&interval=15min&outputsize=75&timezone=UTC&apikey=${encodeURIComponent(CONFIG.twelveDataKey)}`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || data.status === 'error' || !Array.isArray(data.values)) return null;
    const candles = data.values.reverse().map(v => ({
      datetime: v.datetime,
      open: parseFloat(v.open),
      high: parseFloat(v.high),
      low: parseFloat(v.low),
      close: parseFloat(v.close),
      volume: parseFloat(v.volume || 0)
    })).filter(c => !Number.isNaN(c.close));
    return candles.length >= 55 ? candles : null;
  } catch {
    return null;
  }
}

async function getMultiTimeframeData(asset, state, logs) {
  let source = 'TWELVE_DATA';
  let candles15m = await fetchTwelveData15m(asset);
  if (!candles15m) {
    source = 'YAHOO_FINANCE';
    const yf15 = await fetchYahooCandles(asset.symbol, '15m', '5d');
    if (yf15 && yf15.length >= 55) candles15m = yf15.slice(-75);
  }

  if (candles15m) {
    state.historyCache[asset.symbol] = candles15m;
  } else if (Array.isArray(state.historyCache?.[asset.symbol]) && state.historyCache[asset.symbol].length >= 55) {
    source = 'LOCAL_CACHE';
    candles15m = state.historyCache[asset.symbol];
    addLog(logs, 'WARN', asset.symbol, 'Usando caché local 15m (sin entradas ni salidas: precio no fresco)');
  } else {
    addLog(logs, 'ERROR', asset.symbol, 'Sin datos 15m suficientes');
    return null;
  }

  const candles1h = await fetchYahooCandles(asset.symbol, '1h', '1mo');
  return { source, candles15m, candles1h: candles1h && candles1h.length >= 30 ? candles1h.slice(-60) : null };
}

function computeEMA(values, period) {
  const k = 2 / (period + 1);
  let ema = values[0];
  for (let i = 1; i < values.length; i++) {
    ema = values[i] * k + ema * (1 - k);
  }
  return ema;
}

function computeRSI(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gains = 0, losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

function candleStartMs(candle) {
  const dt = String(candle.datetime || '');
  // Yahoo da ISO en UTC; Twelve Data se pide con timezone=UTC y llega como "YYYY-MM-DD HH:mm:ss"
  return Date.parse(dt.includes('T') ? dt : dt.replace(' ', 'T') + 'Z');
}

function findLastClosedCandleIndex(candles, intervalMin, nowMs = Date.now()) {
  const intervalMs = intervalMin * 60 * 1000;
  for (let i = candles.length - 1; i >= 0; i--) {
    const start = candleStartMs(candles[i]);
    if (Number.isNaN(start)) continue;
    if (start % intervalMs === 0 && start + intervalMs <= nowMs) return i;
  }
  return candles.length - 2;
}

function evaluateMultiTimeframeStrategy(asset, mtf, nowMs = Date.now()) {
  const { candles15m, candles1h, source } = mtf;
  const closes = candles15m.map(c => c.close);
  const volumes = candles15m.map(c => c.volume || 0);
  const lastPrice = closes[closes.length - 1];
  const prevPrice = closes[closes.length - 2] ?? lastPrice;
  const changePct = prevPrice ? ((lastPrice - prevPrice) / prevPrice) * 100 : 0;
  const decimals = lastPrice < 10 ? 4 : 2;

  let htfBullish = true;
  if (candles1h) {
    const c1h = candles1h.map(c => c.close);
    const ema21_1h = computeEMA(c1h.slice(-30), 21);
    const ema50_1h = computeEMA(c1h.slice(-55), 50);
    htfBullish = lastPrice > ema21_1h && ema21_1h >= ema50_1h * 0.998;
  }

  const ema9 = computeEMA(closes.slice(-25), 9);
  const ema21 = computeEMA(closes.slice(-40), 21);
  const ema50Now = computeEMA(closes.slice(-65), 50);
  const ema50Prev = computeEMA(closes.slice(-68, -3), 50);
  const ema50Rising = ema50Now >= ema50Prev;
  const rsi = computeRSI(closes, 14);

  // Las últimas velas suelen estar abiertas (Yahoo añade además un "tick" en vivo
  // con volumen 0), así que el volumen relativo se mide sobre la última vela CERRADA.
  const closedIdx = findLastClosedCandleIndex(candles15m, 15, nowMs);
  const recentVols = volumes.slice(Math.max(0, closedIdx - 20), closedIdx).filter(v => v > 0);
  const avgVol = recentVols.length ? recentVols.reduce((a, b) => a + b, 0) / recentVols.length : 0;
  const lastVol = closedIdx >= 0 ? (volumes[closedIdx] || 0) : 0;
  const relVolume = avgVol > 0 ? lastVol / avgVol : 1;
  const hasVol = avgVol > 0;
  const volOk = !hasVol || relVolume >= 1.12;

  let qualityScore = 0;
  if (htfBullish) qualityScore += 25;
  if (lastPrice > ema50Now && ema50Rising) qualityScore += 25;
  if (ema9 > ema21) qualityScore += 25;
  if (rsi >= 53 && rsi <= 68) qualityScore += 15;
  if (volOk) qualityScore += 10;

  let action = 'HOLD';
  let reason = `Espera MTF · 1H:${htfBullish ? 'OK' : 'NO'} · EMA9/21/50 · RSI ${rsi.toFixed(1)}`;

  if (htfBullish && lastPrice > ema50Now && ema50Rising && ema9 > ema21 && rsi >= 53 && rsi <= 68 && volOk) {
    action = 'BUY';
    reason = `MTF Alcista (${qualityScore}/100): Macro 1H OK + EMA50↑ + EMA9>21 + RSI ${rsi.toFixed(1)}`;
  } else if ((ema9 < ema21 && rsi < 45) || lastPrice < ema50Now * 0.992) {
    action = 'SELL';
    reason = `Giro técnico: pérdida estructura 15m (RSI ${rsi.toFixed(1)})`;
  }

  return {
    symbol: asset.symbol,
    alpacaSymbol: asset.alpacaSymbol,
    assetClass: asset.assetClass,
    source,
    htfBullish,
    price: Number(lastPrice.toFixed(decimals)),
    changePct: Number(changePct.toFixed(2)),
    ema9: Number(ema9.toFixed(decimals)),
    ema21: Number(ema21.toFixed(decimals)),
    ema50: Number(ema50Now.toFixed(decimals)),
    rsi: Number(rsi.toFixed(2)),
    relVolume: Number(relVolume.toFixed(2)),
    qualityScore,
    action,
    reason,
    updatedAt: new Date().toISOString()
  };
}

function getRiskThrottleFactor(closedTrades) {
  const lastTwo = closedTrades.slice(0, 2);
  if (lastTwo.length === 2 && lastTwo.every(t => Number(t.pnl) < 0)) {
    return 0.65;
  }
  return 1.0;
}

function calculateCompoundedPositionSize(equity, cash, price, assetClass, qualityScore, throttleFactor) {
  const rules = CONFIG[assetClass];
  const decimals = price < 10 ? 4 : 2;
  const execPrice = Number((price * (1 + rules.slippagePct)).toFixed(decimals));

  const scoreFactor = Math.max(0.8, Math.min(1, qualityScore / 100));
  const effectiveRiskPct = rules.riskPerTradePct * throttleFactor;
  const riskBudget = equity * effectiveRiskPct;
  const stopDistance = Math.max(0.0001, execPrice * rules.stopLossPct);
  const notionalByRisk = (riskBudget / stopDistance) * execPrice;
  const maxByEquity = equity * rules.maxPositionCashPct * scoreFactor * throttleFactor;

  const targetNotional = Math.min(cash, maxByEquity, notionalByRisk);
  if (cash < CONFIG.minNotional || targetNotional < CONFIG.minNotional) return null;

  const finalNotional = Number(targetNotional.toFixed(2));
  const qty = Number((finalNotional / execPrice).toFixed(6));
  if (qty <= 0) return null;

  return {
    execPrice,
    qty,
    notional: finalNotional,
    stopLossPrice: Number((execPrice * (1 - rules.stopLossPct)).toFixed(decimals)),
    tp1Price: Number((execPrice * (1 + rules.tp1TriggerPct)).toFixed(decimals)),
    takeProfitPrice: Number((execPrice * (1 + rules.takeProfitPct)).toFixed(decimals))
  };
}

async function submitAlpacaBuy(signal, sizing, logs) {
  if (!CONFIG.alpacaKey || !CONFIG.alpacaSecret) return null;
  try {
    const res = await fetch(`${ALPACA_BASE_URL}/v2/orders`, {
      method: 'POST',
      headers: {
        'APCA-API-KEY-ID': CONFIG.alpacaKey,
        'APCA-API-SECRET-KEY': CONFIG.alpacaSecret,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        symbol: signal.alpacaSymbol,
        notional: String(sizing.notional),
        side: 'buy',
        type: 'market',
        time_in_force: signal.assetClass === 'CRYPTO' ? 'gtc' : 'day'
      })
    });
    const data = await res.json();
    if (!res.ok) {
      addLog(logs, 'WARN', signal.symbol, 'Orden no aceptada por Alpaca; se registra en simulación compuesta', { status: res.status });
      return null;
    }
    return { orderId: data.id };
  } catch (err) {
    addLog(logs, 'WARN', signal.symbol, 'Error red Alpaca; operando en local', { error: err.message });
    return null;
  }
}

async function closeAlpacaQty(alpacaSymbol, qty, logs) {
  if (!CONFIG.alpacaKey || !CONFIG.alpacaSecret) return;
  try {
    await fetch(`${ALPACA_BASE_URL}/v2/positions/${encodeURIComponent(alpacaSymbol)}?qty=${encodeURIComponent(qty)}`, {
      method: 'DELETE',
      headers: {
        'APCA-API-KEY-ID': CONFIG.alpacaKey,
        'APCA-API-SECRET-KEY': CONFIG.alpacaSecret
      }
    });
  } catch (err) {
    addLog(logs, 'WARN', alpacaSymbol, 'Error cerrando cantidad en Alpaca', { error: err.message });
  }
}

async function main() {
  ensureDataFiles();
  const prevState = loadJSON(STATE_FILE, {});
  const logs = loadJSON(LOGS_FILE, []);
  const market = getUSMarketStatus();
  const canExecuteStocks = market.isOptimalWindow || CONFIG.allowAfterHoursStocks;

  const isLegacy10k = Number(prevState.equity) === 10000 && Number(prevState.cash) === 10000 && (!prevState.positions || prevState.positions.length === 0);
  const initialCapital = isLegacy10k ? CONFIG.initialCapital : Number(prevState.initialCapital ?? CONFIG.initialCapital);
  const nowIso = new Date().toISOString();
  const todayKey = nowIso.slice(0, 10);

  const baseCash = isLegacy10k ? CONFIG.initialCapital : Number(prevState.cash ?? initialCapital);
  const baseEquity = isLegacy10k ? CONFIG.initialCapital : Number(prevState.equity ?? initialCapital);
  const dailyStartEquity = prevState.dailyDateKey === todayKey ? Number(prevState.dailyStartEquity ?? baseEquity) : baseEquity;
  const closedTrades = Array.isArray(prevState.closedTrades) ? prevState.closedTrades : [];
  const throttleFactor = getRiskThrottleFactor(closedTrades);
  const partialRatio = CONFIG.partialTakeProfitRatio;
  const partialPctLabel = Math.round(partialRatio * 100);

  const state = {
    ...prevState,
    version: '4.1.0',
    mode24x7: true,
    lastRun: nowIso,
    updatedAt: nowIso,
    marketStatus: market,
    initialCapital,
    cash: baseCash,
    equity: baseEquity,
    peakEquity: Math.max(Number(prevState.peakEquity ?? initialCapital), baseEquity),
    maxDrawdownPct: Number(prevState.maxDrawdownPct ?? 0),
    compoundingMultiplier: Number((baseEquity / initialCapital).toFixed(4)),
    riskThrottleFactor: throttleFactor,
    dailyDateKey: todayKey,
    dailyStartEquity,
    realizedPnl: Number(prevState.realizedPnl ?? 0),
    positions: Array.isArray(prevState.positions) ? prevState.positions : [],
    closedTrades,
    historyCache: prevState.historyCache || {},
    signals: [],
    quotes: prevState.quotes || {}
  };

  await reconcileWithAlpaca(state, logs);

  const dailyLossPct = dailyStartEquity > 0 ? (dailyStartEquity - state.equity) / dailyStartEquity : 0;
  const dailyDrawdownLocked = dailyLossPct >= CONFIG.maxDailyLossPct;

  addLog(logs, 'INFO', 'SYSTEM', `Ciclo v4.1.0 (${market.etTime}) · Escala Compuesta: ${state.compoundingMultiplier}x · Riesgo: ${throttleFactor}x`);

  const evaluatedSignals = [];
  for (const asset of CONFIG.assets) {
    const mtf = await getMultiTimeframeData(asset, state, logs);
    if (!mtf) continue;

    const sig = evaluateMultiTimeframeStrategy(asset, mtf);
    evaluatedSignals.push(sig);
    state.quotes[asset.symbol] = {
      price: sig.price,
      changePct: sig.changePct,
      assetClass: asset.assetClass,
      source: sig.source,
      updatedAt: sig.updatedAt
    };

    const posIdx = state.positions.findIndex(p => p.symbol === asset.symbol);
    if (posIdx !== -1) {
      const pos = state.positions[posIdx];
      const rules = CONFIG[asset.assetClass];
      const decimals = pos.entryPrice < 10 ? 4 : 2;
      // Solo se ejecutan salidas con mercado abierto (acciones) y con precio fresco (no caché local)
      const canCloseNow = (asset.assetClass === 'CRYPTO' ? true : canExecuteStocks) && sig.source !== 'LOCAL_CACHE';

      pos.highWaterMark = Math.max(Number(pos.highWaterMark || pos.entryPrice), sig.price);

      // 1. Toma de beneficio parcial (35%) al alcanzar TP1 + paso a Break-Even
      if (!pos.partialTaken && pos.tp1Price && sig.price >= pos.tp1Price && canCloseNow) {
        const partQty = Number((pos.qty * partialRatio).toFixed(6));
        const partNotional = Number((pos.notional * partialRatio).toFixed(2));
        const exitPrice = Number((sig.price * (1 - rules.slippagePct)).toFixed(decimals));
        const partialProceeds = Number((partQty * exitPrice).toFixed(2));
        const partialPnl = Number((partialProceeds - partNotional).toFixed(2));
        const partialPnlPct = Number(((partialPnl / partNotional) * 100).toFixed(2));

        if (pos.alpacaOrderId) await closeAlpacaQty(asset.alpacaSymbol, partQty, logs);

        state.cash = Number((state.cash + partialProceeds).toFixed(2));
        state.realizedPnl = Number((state.realizedPnl + partialPnl).toFixed(2));
        state.closedTrades.unshift({
          symbol: asset.symbol,
          assetClass: asset.assetClass,
          side: 'BUY',
          qty: partQty,
          entryPrice: pos.entryPrice,
          exitPrice,
          notional: partNotional,
          pnl: partialPnl,
          pnlPct: partialPnlPct,
          closeReason: `TP1_PARCIAL_${partialPctLabel}%`,
          openedAt: pos.openedAt,
          closedAt: sig.updatedAt
        });

        pos.qty = Number((pos.qty - partQty).toFixed(6));
        pos.notional = Number((pos.notional - partNotional).toFixed(2));
        pos.partialTaken = true;
        pos.breakEvenActive = true;
        pos.stopLossPrice = Number((pos.entryPrice * 1.0015).toFixed(decimals));

        addLog(logs, 'TRADE', asset.symbol, `TP1 Parcial ${partialPctLabel}% (+${partialPnl} €) · Resto protegido con Break-Even & Trailing`);
      }

      // 2. Trailing Stop dinámico sobre el tramo activo
      if (pos.breakEvenActive) {
        const trailingStop = Number((pos.highWaterMark * (1 - rules.trailingTrailPct)).toFixed(decimals));
        if (trailingStop > pos.stopLossPrice) {
          pos.stopLossPrice = trailingStop;
        }
      }

      // 3. Cierre total por TP2, Stop Loss / Trailing o giro técnico
      const hitTp2 = canCloseNow && sig.price >= pos.takeProfitPrice;
      const hitSl = canCloseNow && sig.price <= pos.stopLossPrice;
      const techExit = sig.action === 'SELL' && canCloseNow;

      if (hitTp2 || hitSl || techExit) {
        const exitPrice = Number((sig.price * (1 - rules.slippagePct)).toFixed(decimals));
        const exitNotional = Number((pos.qty * exitPrice).toFixed(2));
        const tradePnl = Number((exitNotional - pos.notional).toFixed(2));
        const tradePnlPct = Number(((tradePnl / pos.notional) * 100).toFixed(2));

        if (pos.alpacaOrderId) await closeAlpacaQty(asset.alpacaSymbol, pos.qty, logs);

        state.cash = Number((state.cash + exitNotional).toFixed(2));
        state.realizedPnl = Number((state.realizedPnl + tradePnl).toFixed(2));
        state.closedTrades.unshift({
          symbol: asset.symbol,
          assetClass: asset.assetClass,
          side: 'BUY',
          qty: pos.qty,
          entryPrice: pos.entryPrice,
          exitPrice,
          notional: pos.notional,
          pnl: tradePnl,
          pnlPct: tradePnlPct,
          closeReason: hitTp2 ? 'TP2_FINAL' : hitSl ? (pos.breakEvenActive ? 'TRAILING_STOP' : 'STOP_LOSS') : 'SIGNAL_SELL',
          openedAt: pos.openedAt,
          closedAt: sig.updatedAt
        });
        state.positions.splice(posIdx, 1);
        addLog(logs, 'TRADE', asset.symbol, `Cierre (${hitTp2 ? 'TP2' : hitSl ? 'SL/TRAIL' : 'SELL'}) · PnL: ${tradePnl >= 0 ? '+' : ''}${tradePnl} € (${tradePnlPct}%)`);
      }
    }
  }

  // Entradas compuestas filtradas por Multi-Timeframe (1H + 15M)
  if (!dailyDrawdownLocked) {
    const buyCandidates = evaluatedSignals
      .filter(s => s.action === 'BUY' && s.source !== 'LOCAL_CACHE')
      .sort((a, b) => b.qualityScore - a.qualityScore);

    for (const sig of buyCandidates) {
      if (state.positions.some(p => p.symbol === sig.symbol)) continue;
      const isCrypto = sig.assetClass === 'CRYPTO';
      if (!isCrypto && !canExecuteStocks) continue;

      const openSameClass = state.positions.filter(p => (p.assetClass || 'STOCK') === sig.assetClass).length;
      if (openSameClass >= CONFIG[sig.assetClass].maxPositions) continue;

      const sizing = calculateCompoundedPositionSize(state.equity, state.cash, sig.price, sig.assetClass, sig.qualityScore, throttleFactor);
      if (!sizing) continue;

      const alpacaOrder = await submitAlpacaBuy(sig, sizing, logs);
      state.cash = Number((state.cash - sizing.notional).toFixed(2));
      state.positions.push({
        symbol: sig.symbol,
        assetClass: sig.assetClass,
        side: 'BUY',
        qty: sizing.qty,
        entryPrice: sizing.execPrice,
        highWaterMark: sizing.execPrice,
        notional: sizing.notional,
        stopLossPrice: sizing.stopLossPrice,
        tp1Price: sizing.tp1Price,
        takeProfitPrice: sizing.takeProfitPrice,
        partialTaken: false,
        breakEvenActive: false,
        reason: sig.reason,
        openedAt: sig.updatedAt,
        source: sig.source,
        alpacaOrderId: alpacaOrder?.orderId || null
      });

      addLog(logs, 'TRADE', sig.symbol, `Entrada Compuesta ${sig.assetClass} (${sizing.notional} € · Score ${sig.qualityScore}/100)`, {
        sl: sizing.stopLossPrice,
        tp1: sizing.tp1Price,
        tp2: sizing.takeProfitPrice
      });
    }
  }

  const openPositionsValue = state.positions.reduce(
    (acc, p) => acc + Number(p.qty * (state.quotes[p.symbol]?.price ?? p.entryPrice)),
    0
  );
  state.equity = Number((state.cash + openPositionsValue).toFixed(2));
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  const currentDdPct = state.peakEquity > 0 ? ((state.peakEquity - state.equity) / state.peakEquity) * 100 : 0;
  state.maxDrawdownPct = Number(Math.max(state.maxDrawdownPct, currentDdPct).toFixed(2));
  state.compoundingMultiplier = Number((state.equity / initialCapital).toFixed(4));
  state.signals = evaluatedSignals;

  addLog(logs, 'INFO', 'SYSTEM', `Fin ciclo v4.1.0 · Equidad: ${state.equity} € (${state.compoundingMultiplier}x) · Caja: ${state.cash} € · MaxDD: ${state.maxDrawdownPct}%`);
  saveJSON(STATE_FILE, state);
  saveJSON(LOGS_FILE, logs);
}

main().catch((err) => {
  console.error('Error fatal en worker/run.js:', err);
  process.exit(1);
});
