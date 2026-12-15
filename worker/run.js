/**
 * Trading-Islaritos v3.7.0 - Motor Multi-Activo de Alta Eficiencia (Base 1.000 €)
 * - Opera simultáneamente en Acciones EE.UU. (sesión NYSE/NASDAQ) y Criptomonedas (24/7 continuo)
 * - Filtra entradas de baja calidad (EMA50 ascendente + EMA9>EMA21 + RSI 54-67 + Volumen >= 1.15x)
 * - Gestión dinámica: Stop Loss inicial + Break-Even + Trailing Stop + Take Profit asimétrico
 * - Freno diario de pérdidas (-3.5% sobre capital base) para proteger la cuenta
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
  minNotional: 100,
  maxDailyLossPct: 0.035,

  STOCK: {
    maxPositions: 2,
    riskPerTradePct: 0.015,
    maxPositionCashPct: 0.38,
    stopLossPct: 0.018,
    breakEvenTriggerPct: 0.018,
    trailingTrailPct: 0.015,
    takeProfitPct: 0.055,
    slippagePct: 0.0005
  },
  CRYPTO: {
    maxPositions: 2,
    riskPerTradePct: 0.015,
    maxPositionCashPct: 0.30,
    stopLossPct: 0.025,
    breakEvenTriggerPct: 0.022,
    trailingTrailPct: 0.020,
    takeProfitPct: 0.075,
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
      version: '3.7.0',
      mode24x7: true,
      lastRun: null,
      updatedAt: null,
      initialCapital: CONFIG.initialCapital,
      equity: CONFIG.initialCapital,
      cash: CONFIG.initialCapital,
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
    version: '3.7.0',
    level,
    symbol,
    message,
    detail
  };
  logs.unshift(entry);
  if (logs.length > 300) logs.length = 300;
  console.log(`[${entry.timestamp}] [${level}] ${symbol ? `[${symbol}] ` : ''}${message}${detail ? ' -> ' + JSON.stringify(detail) : ''}`);
}

async function fetchCandlesTwelveData(asset) {
  if (!CONFIG.twelveDataKey) return null;
  const tdSym = asset.assetClass === 'CRYPTO' ? asset.alpacaSymbol : asset.symbol;
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(tdSym)}&interval=15min&outputsize=75&apikey=${encodeURIComponent(CONFIG.twelveDataKey)}`;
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
    return candles.length >= 55 ? { source: 'TWELVE_DATA', candles } : null;
  } catch { return null; }
}

async function fetchCandlesYahoo(asset) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(asset.symbol)}?interval=15m&range=5d`;
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0 (Trading-Islaritos/3.7.0)' } });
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
    return candles.length >= 55 ? { source: 'YAHOO_FINANCE', candles: candles.slice(-75) } : null;
  } catch { return null; }
}

async function getMarketCandles(asset, state, logs) {
  const td = await fetchCandlesTwelveData(asset);
  if (td) { state.historyCache[asset.symbol] = td.candles; return td; }

  const yf = await fetchCandlesYahoo(asset);
  if (yf) { state.historyCache[asset.symbol] = yf.candles; return yf; }

  const cached = state.historyCache?.[asset.symbol];
  if (Array.isArray(cached) && cached.length >= 55) {
    addLog(logs, 'WARN', asset.symbol, 'Historial local activo (sin apertura de nuevas órdenes)');
    return { source: 'LOCAL_CACHE', candles: cached };
  }

  addLog(logs, 'ERROR', asset.symbol, 'Sin histórico suficiente (mín. 55 velas)');
  return null;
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

function evaluateStrategy(asset, candles, source) {
  const closes = candles.map(c => c.close);
  const volumes = candles.map(c => c.volume || 0);
  const lastPrice = closes[closes.length - 1];
  const prevPrice = closes[closes.length - 2] ?? lastPrice;
  const changePct = prevPrice ? ((lastPrice - prevPrice) / prevPrice) * 100 : 0;
  const decimals = lastPrice < 10 ? 4 : 2;

  const ema9 = computeEMA(closes.slice(-25), 9);
  const ema21 = computeEMA(closes.slice(-40), 21);
  const ema50Now = computeEMA(closes.slice(-65), 50);
  const ema50Prev = computeEMA(closes.slice(-68, -3), 50);
  const ema50Rising = ema50Now >= ema50Prev;
  const rsi = computeRSI(closes, 14);

  const recentVols = volumes.slice(-21, -1).filter(v => v > 0);
  const avgVol = recentVols.length ? recentVols.reduce((a, b) => a + b, 0) / recentVols.length : 0;
  const lastVol = volumes[volumes.length - 1] || 0;
  const relVolume = avgVol > 0 ? lastVol / avgVol : 1;
  const hasVol = avgVol > 0;
  const volOk = !hasVol || relVolume >= 1.15;

  let qualityScore = 0;
  if (lastPrice > ema50Now && ema50Rising) qualityScore += 35;
  if (ema9 > ema21) qualityScore += 30;
  if (rsi >= 54 && rsi <= 67) qualityScore += 20;
  if (volOk) qualityScore += 15;

  let action = 'HOLD';
  let reason = `Filtro en espera · EMA9 ${ema9.toFixed(decimals)} / EMA21 ${ema21.toFixed(decimals)} / EMA50 ${ema50Now.toFixed(decimals)} · RSI ${rsi.toFixed(1)}`;

  if (lastPrice > ema50Now && ema50Rising && ema9 > ema21 && rsi >= 54 && rsi <= 67 && volOk) {
    action = 'BUY';
    reason = `Alta calidad (${qualityScore}/100): EMA50 alcista, EMA9 > EMA21, RSI ${rsi.toFixed(1)}${hasVol ? `, Vol ${relVolume.toFixed(2)}x` : ''}`;
  } else if ((ema9 < ema21 && rsi < 45) || lastPrice < ema50Now * 0.992) {
    action = 'SELL';
    reason = `Salida técnica: EMA9 < EMA21 o pérdida de EMA50 (${ema50Now.toFixed(decimals)}) · RSI ${rsi.toFixed(1)}`;
  }

  return {
    symbol: asset.symbol,
    alpacaSymbol: asset.alpacaSymbol,
    assetClass: asset.assetClass,
    source,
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

function calculatePositionSize(equity, cash, price, assetClass, qualityScore) {
  const rules = CONFIG[assetClass];
  const decimals = price < 10 ? 4 : 2;
  const execPrice = Number((price * (1 + rules.slippagePct)).toFixed(decimals));

  const scoreFactor = Math.max(0.75, Math.min(1, qualityScore / 100));
  const maxByCash = cash * rules.maxPositionCashPct * scoreFactor;
  const riskBudget = equity * rules.riskPerTradePct;
  const stopDistance = Math.max(0.0001, execPrice * rules.stopLossPct);
  const notionalByRisk = (riskBudget / stopDistance) * execPrice;

  const targetNotional = Math.min(maxByCash, notionalByRisk);
  if (cash < CONFIG.minNotional || targetNotional < CONFIG.minNotional) return null;

  const finalNotional = Number(Math.min(cash, targetNotional).toFixed(2));
  const qty = Number((finalNotional / execPrice).toFixed(6));
  if (qty <= 0) return null;

  return {
    execPrice,
    qty,
    notional: finalNotional,
    stopLossPrice: Number((execPrice * (1 - rules.stopLossPct)).toFixed(decimals)),
    takeProfitPrice: Number((execPrice * (1 + rules.takeProfitPct)).toFixed(decimals))
  };
}

async function submitAlpacaOrder(signal, sizing, logs) {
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
      addLog(logs, 'WARN', signal.symbol, 'Alpaca Paper no ejecutó orden; se registra en simulación 1.000 €', { status: res.status });
      return null;
    }
    return { orderId: data.id };
  } catch (err) {
    addLog(logs, 'WARN', signal.symbol, 'Error red Alpaca; se mantiene simulación local', { error: err.message });
    return null;
  }
}

async function closeAlpacaPosition(alpacaSymbol, qty, logs) {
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
    addLog(logs, 'WARN', alpacaSymbol, 'Error cerrando posición remota en Alpaca', { error: err.message });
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

  const state = {
    ...prevState,
    version: '3.7.0',
    mode24x7: true,
    lastRun: nowIso,
    updatedAt: nowIso,
    marketStatus: market,
    initialCapital,
    cash: baseCash,
    equity: baseEquity,
    dailyDateKey: todayKey,
    dailyStartEquity,
    realizedPnl: Number(prevState.realizedPnl ?? 0),
    positions: Array.isArray(prevState.positions) ? prevState.positions : [],
    closedTrades: Array.isArray(prevState.closedTrades) ? prevState.closedTrades : [],
    historyCache: prevState.historyCache || {},
    signals: [],
    quotes: prevState.quotes || {}
  };

  const dailyLossPct = dailyStartEquity > 0 ? (dailyStartEquity - state.equity) / dailyStartEquity : 0;
  const dailyDrawdownLocked = dailyLossPct >= CONFIG.maxDailyLossPct;

  addLog(logs, 'INFO', 'SYSTEM', `Ciclo v3.7.0 (${market.etTime}) · Freno diario: ${dailyDrawdownLocked ? 'BLOQUEADO (-3.5% alcanzado)' : 'OK'}`);

  const evaluatedSignals = [];
  for (const asset of CONFIG.assets) {
    const marketData = await getMarketCandles(asset, state, logs);
    if (!marketData) continue;

    const sig = evaluateStrategy(asset, marketData.candles, marketData.source);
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

      pos.highWaterMark = Math.max(Number(pos.highWaterMark || pos.entryPrice), sig.price);
      const unrealizedPct = (sig.price - pos.entryPrice) / pos.entryPrice;

      if (!pos.breakEvenActive && unrealizedPct >= rules.breakEvenTriggerPct) {
        pos.stopLossPrice = Number((pos.entryPrice * 1.0015).toFixed(decimals));
        pos.breakEvenActive = true;
        addLog(logs, 'INFO', asset.symbol, `Break-Even asegurado en ${pos.stopLossPrice} $`);
      }

      if (pos.breakEvenActive) {
        const trailingStop = Number((pos.highWaterMark * (1 - rules.trailingTrailPct)).toFixed(decimals));
        if (trailingStop > pos.stopLossPrice) {
          pos.stopLossPrice = trailingStop;
        }
      }

      const canCloseNow = asset.assetClass === 'CRYPTO' ? true : canExecuteStocks;
      const hitTp = sig.price >= pos.takeProfitPrice;
      const hitSl = sig.price <= pos.stopLossPrice;
      const techExit = sig.action === 'SELL' && canCloseNow;

      if (hitTp || hitSl || techExit) {
        const exitPrice = Number((sig.price * (1 - rules.slippagePct)).toFixed(decimals));
        const exitNotional = Number((pos.qty * exitPrice).toFixed(2));
        const tradePnl = Number((exitNotional - pos.notional).toFixed(2));
        const tradePnlPct = Number(((tradePnl / pos.notional) * 100).toFixed(2));

        if (pos.alpacaOrderId) await closeAlpacaPosition(asset.alpacaSymbol, pos.qty, logs);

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
          closeReason: hitTp ? 'TAKE_PROFIT' : hitSl ? (pos.breakEvenActive ? 'TRAILING_STOP' : 'STOP_LOSS') : 'SIGNAL_SELL',
          openedAt: pos.openedAt,
          closedAt: sig.updatedAt
        });
        state.positions.splice(posIdx, 1);
        addLog(logs, 'TRADE', asset.symbol, `Cierre (${hitTp ? 'TP' : hitSl ? 'SL/TRAIL' : 'SELL'}) · PnL: ${tradePnl >= 0 ? '+' : ''}${tradePnl} € (${tradePnlPct}%)`);
      }
    }
  }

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

      const sizing = calculatePositionSize(state.equity, state.cash, sig.price, sig.assetClass, sig.qualityScore);
      if (!sizing) continue;

      const alpacaOrder = await submitAlpacaOrder(sig, sizing, logs);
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
        takeProfitPrice: sizing.takeProfitPrice,
        breakEvenActive: false,
        contextBias: Number((sig.qualityScore / 100).toFixed(2)),
        reason: sig.reason,
        openedAt: sig.updatedAt,
        source: sig.source,
        alpacaOrderId: alpacaOrder?.orderId || null
      });

      addLog(logs, 'TRADE', sig.symbol, `Entrada ${sig.assetClass} BUY (${sizing.notional} € · Score ${sig.qualityScore}/100)`, {
        sl: sizing.stopLossPrice,
        tp: sizing.takeProfitPrice
      });
    }
  }

  const openPositionsValue = state.positions.reduce(
    (acc, p) => acc + Number(p.qty * (state.quotes[p.symbol]?.price ?? p.entryPrice)),
    0
  );
  state.equity = Number((state.cash + openPositionsValue).toFixed(2));
  state.signals = evaluatedSignals;

  saveJSON(STATE_FILE, state);
  saveJSON(LOGS_FILE, logs);
  addLog(logs, 'INFO', 'SYSTEM', `Fin ciclo v3.7.0 · Equity: ${state.equity} € · Caja: ${state.cash} € · Abiertas: ${state.positions.length}`);
}

main().catch((err) => {
  console.error('Error fatal en worker/run.js:', err);
  process.exit(1);
});
