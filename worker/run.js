/**
 * Trading-Islaritos v3.4.1 - Motor Continuo 24/7 (Prueba Realista · Capital 1.000 €)
 * Persistencia unificada en ./worker/data/state.json y ./worker/data/logs.json
 * Triple respaldo: Twelve Data -> Yahoo Finance -> Historial local persistido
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
  geminiKey: (process.env.GEMINI_API_KEY || '').trim(),
  alwaysRun: (process.env.ALWAYS_RUN || 'true').toLowerCase() !== 'false',
  forceRun: (process.env.FORCE_RUN || 'true').toLowerCase() !== 'false',

  // Capital y gestión de riesgo calibrados para prueba realista de 1.000 €
  initialCapital: 1000,
  maxConcurrentPositions: 3,
  riskPerTradePct: 0.015,     // 1.5% riesgo teórico por operación (~15 € sobre 1.000 €)
  maxPositionCashPct: 0.35,   // Máximo 35% de la caja disponible por posición (~350 €)
  minNotional: 100,           // Importe mínimo por entrada (100 €)
  stopLossPct: 0.02,          // 2.0% Stop Loss
  takeProfitPct: 0.04,        // 4.0% Take Profit (Ratio 1:2)

  watchlist: ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'TSLA', 'AMD', 'AMZN']
};

const ALPACA_BASE_URL = CONFIG.alpacaPaper
  ? 'https://paper-api.alpaca.markets'
  : 'https://api.alpaca.markets';

function ensureDataFiles() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STATE_FILE)) {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      version: '3.4.1',
      mode24x7: true,
      lastRun: null,
      initialCapital: CONFIG.initialCapital,
      equity: CONFIG.initialCapital,
      cash: CONFIG.initialCapital,
      realizedPnl: 0,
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
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJSON(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function addLog(logs, level, symbol, message, detail = null) {
  const entry = {
    timestamp: new Date().toISOString(),
    version: '3.4.1',
    level,
    symbol,
    message,
    detail
  };
  logs.unshift(entry);
  if (logs.length > 250) logs.length = 250;
  console.log(`[${entry.timestamp}] [${level}] ${symbol ? `[${symbol}] ` : ''}${message}${detail ? ' -> ' + JSON.stringify(detail) : ''}`);
}

async function fetchCandlesTwelveData(symbol, logs) {
  if (!CONFIG.twelveDataKey) {
    addLog(logs, 'WARN', symbol, 'TWELVE_DATA_API_KEY no definida; usando respaldo Yahoo Finance');
    return null;
  }
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(symbol)}&interval=15min&outputsize=50&apikey=${encodeURIComponent(CONFIG.twelveDataKey)}`;
  try {
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok || data.status === 'error' || !Array.isArray(data.values)) {
      addLog(logs, 'WARN', symbol, 'Twelve Data no devolvió velas; conmutando a Yahoo Finance', {
        httpStatus: res.status,
        code: data.code || null,
        apiMessage: data.message || null
      });
      return null;
    }
    const candles = data.values.reverse().map(v => ({
      datetime: v.datetime,
      open: parseFloat(v.open),
      high: parseFloat(v.high),
      low: parseFloat(v.low),
      close: parseFloat(v.close),
      volume: parseFloat(v.volume || 0)
    })).filter(c => !Number.isNaN(c.close));
    return { source: 'TWELVE_DATA', candles };
  } catch (err) {
    addLog(logs, 'WARN', symbol, 'Error de red en Twelve Data; conmutando a Yahoo Finance', { error: err.message });
    return null;
  }
}

async function fetchCandlesYahoo(symbol, logs) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=15m&range=5d`;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Trading-Islaritos/3.4.1)' }
    });
    if (!res.ok) {
      addLog(logs, 'WARN', symbol, 'Error HTTP en respaldo Yahoo Finance', { httpStatus: res.status });
      return null;
    }
    const data = await res.json();
    const result = data?.chart?.result?.[0];
    const timestamps = result?.timestamp || [];
    const quote = result?.indicators?.quote?.[0];
    if (!timestamps.length || !quote) {
      addLog(logs, 'WARN', symbol, 'Sin datos en respuesta de Yahoo Finance');
      return null;
    }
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
    return candles.length >= 20 ? { source: 'YAHOO_FINANCE', candles: candles.slice(-50) } : null;
  } catch (err) {
    addLog(logs, 'WARN', symbol, 'Error en respaldo Yahoo Finance', { error: err.message });
    return null;
  }
}

async function getMarketCandles(symbol, state, logs) {
  const td = await fetchCandlesTwelveData(symbol, logs);
  if (td && td.candles.length >= 20) {
    state.historyCache[symbol] = td.candles;
    return td;
  }

  const yf = await fetchCandlesYahoo(symbol, logs);
  if (yf && yf.candles.length >= 20) {
    state.historyCache[symbol] = yf.candles;
    addLog(logs, 'INFO', symbol, 'Velas obtenidas mediante respaldo Yahoo Finance', { count: yf.candles.length });
    return yf;
  }

  const cached = state.historyCache?.[symbol];
  if (Array.isArray(cached) && cached.length >= 20) {
    addLog(logs, 'WARN', symbol, 'Usando historial local persistido como tercer respaldo', { count: cached.length });
    return { source: 'LOCAL_CACHE', candles: cached };
  }

  addLog(logs, 'ERROR', symbol, 'Sin velas disponibles en ninguna de las 3 fuentes');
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
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff;
    else losses -= diff;
  }
  if (losses === 0) return 100;
  const rs = (gains / period) / (losses / period);
  return 100 - 100 / (1 + rs);
}

function evaluateStrategy(symbol, candles, source) {
  const closes = candles.map(c => c.close);
  const lastPrice = closes[closes.length - 1];
  const prevPrice = closes[closes.length - 2] ?? lastPrice;
  const changePct = prevPrice ? ((lastPrice - prevPrice) / prevPrice) * 100 : 0;
  const ema9 = computeEMA(closes.slice(-20), 9);
  const ema21 = computeEMA(closes.slice(-30), 21);
  const rsi = computeRSI(closes, 14);

  let action = 'HOLD';
  let reason = `Sin cruce confirmado · EMA9 ${ema9.toFixed(2)} / EMA21 ${ema21.toFixed(2)} · RSI ${rsi.toFixed(1)}`;

  if (ema9 > ema21 && rsi > 50 && rsi <= 72) {
    action = 'BUY';
    reason = `Cruce alcista EMA9 (${ema9.toFixed(2)}) > EMA21 (${ema21.toFixed(2)}) con RSI ${rsi.toFixed(1)}`;
  } else if (ema9 < ema21 && rsi < 48) {
    action = 'SELL';
    reason = `Debilidad EMA9 (${ema9.toFixed(2)}) < EMA21 (${ema21.toFixed(2)}) con RSI ${rsi.toFixed(1)}`;
  }

  return {
    symbol,
    source,
    price: Number(lastPrice.toFixed(2)),
    changePct: Number(changePct.toFixed(2)),
    ema9: Number(ema9.toFixed(2)),
    ema21: Number(ema21.toFixed(2)),
    rsi: Number(rsi.toFixed(2)),
    action,
    reason,
    updatedAt: new Date().toISOString()
  };
}

function calculatePositionSize(equity, cash, price) {
  const maxByCash = cash * CONFIG.maxPositionCashPct;
  const riskBudget = equity * CONFIG.riskPerTradePct;
  const stopDistance = Math.max(0.01, price * CONFIG.stopLossPct);
  const notionalByRisk = (riskBudget / stopDistance) * price;

  const targetNotional = Math.min(maxByCash, notionalByRisk > 0 ? notionalByRisk : CONFIG.minNotional);
  if (cash < CONFIG.minNotional || targetNotional < CONFIG.minNotional) {
    return null;
  }

  const finalNotional = Number(Math.min(cash, targetNotional).toFixed(2));
  const qty = Number((finalNotional / price).toFixed(4));
  if (qty <= 0) return null;

  return {
    qty,
    notional: finalNotional,
    stopLossPrice: Number((price * (1 - CONFIG.stopLossPct)).toFixed(2)),
    takeProfitPrice: Number((price * (1 + CONFIG.takeProfitPct)).toFixed(2))
  };
}

async function syncAlpacaAccount(state, logs) {
  if (!CONFIG.alpacaKey || !CONFIG.alpacaSecret) return;
  try {
    const res = await fetch(`${ALPACA_BASE_URL}/v2/account`, {
      headers: {
        'APCA-API-KEY-ID': CONFIG.alpacaKey,
        'APCA-API-SECRET-KEY': CONFIG.alpacaSecret
      }
    });
    if (res.ok) {
      const account = await res.json();
      addLog(logs, 'INFO', 'ACCOUNT', `Conexión Alpaca Paper verificada (simulación base ${CONFIG.initialCapital} €)`, {
        alpacaPaperEquity: parseFloat(account.equity || 0),
        simCash: state.cash
      });
    }
  } catch (err) {
    addLog(logs, 'WARN', 'ACCOUNT', 'Error verificando cuenta Alpaca Paper', { error: err.message });
  }
}

async function submitBracketOrderAlpaca(signal, sizing, logs) {
  if (!CONFIG.alpacaKey || !CONFIG.alpacaSecret) return null;
  const wholeQty = Math.max(1, Math.floor(sizing.qty));
  const payload = {
    symbol: signal.symbol,
    qty: String(wholeQty),
    side: 'buy',
    type: 'market',
    time_in_force: 'day',
    order_class: 'bracket',
    take_profit: { limit_price: String(sizing.takeProfitPrice) },
    stop_loss: { stop_price: String(sizing.stopLossPrice) }
  };

  try {
    const res = await fetch(`${ALPACA_BASE_URL}/v2/orders`, {
      method: 'POST',
      headers: {
        'APCA-API-KEY-ID': CONFIG.alpacaKey,
        'APCA-API-SECRET-KEY': CONFIG.alpacaSecret,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    });
    const data = await res.json();
    if (!res.ok) {
      addLog(logs, 'WARN', signal.symbol, 'Alpaca Paper no ejecutó orden; se mantiene posición simulada sobre 1.000 €', {
        status: res.status,
        detail: data
      });
      return null;
    }
    addLog(logs, 'TRADE', signal.symbol, `Orden Bracket Paper enviada (${wholeQty} acc.)`, {
      orderId: data.id,
      tp: sizing.takeProfitPrice,
      sl: sizing.stopLossPrice
    });
    return { orderId: data.id };
  } catch (err) {
    addLog(logs, 'WARN', signal.symbol, 'Error de red en Alpaca Paper; se mantiene simulación local', { error: err.message });
    return null;
  }
}

async function main() {
  ensureDataFiles();
  const prevState = loadJSON(STATE_FILE, {});
  const logs = loadJSON(LOGS_FILE, []);

  const initialCapital = Number(prevState.initialCapital ?? CONFIG.initialCapital);
  const state = {
    ...prevState,
    version: '3.4.1',
    mode24x7: true,
    lastRun: new Date().toISOString(),
    initialCapital,
    cash: Number(prevState.cash ?? initialCapital),
    equity: Number(prevState.equity ?? initialCapital),
    realizedPnl: Number(prevState.realizedPnl ?? 0),
    positions: Array.isArray(prevState.positions) ? prevState.positions : [],
    closedTrades: Array.isArray(prevState.closedTrades) ? prevState.closedTrades : [],
    historyCache: prevState.historyCache || {},
    signals: [],
    quotes: prevState.quotes || {}
  };

  addLog(logs, 'INFO', 'SYSTEM', `Ciclo continuo 24/7 iniciado · Prueba realista con base ${initialCapital} €`, {
    version: '3.4.1',
    paperMode: CONFIG.alpacaPaper,
    hasTwelveData: Boolean(CONFIG.twelveDataKey),
    hasAlpaca: Boolean(CONFIG.alpacaKey && CONFIG.alpacaSecret)
  });

  await syncAlpacaAccount(state, logs);

  const currentSignals = [];
  for (const symbol of CONFIG.watchlist) {
    const marketData = await getMarketCandles(symbol, state, logs);
    if (!marketData) continue;

    const sig = evaluateStrategy(symbol, marketData.candles, marketData.source);
    currentSignals.push(sig);
    state.quotes[symbol] = {
      price: sig.price,
      changePct: sig.changePct,
      source: sig.source,
      updatedAt: sig.updatedAt
    };

    const posIdx = state.positions.findIndex(p => p.symbol === symbol);

    if (posIdx !== -1) {
      const pos = state.positions[posIdx];
      const pnlPct = ((sig.price - pos.entryPrice) / pos.entryPrice) * 100;
      const hitTp = sig.price >= pos.takeProfitPrice;
      const hitSl = sig.price <= pos.stopLossPrice;

      if (hitTp || hitSl || sig.action === 'SELL') {
        const exitNotional = Number((pos.qty * sig.price).toFixed(2));
        const tradePnl = Number((exitNotional - pos.notional).toFixed(2));
        state.cash = Number((state.cash + exitNotional).toFixed(2));
        state.realizedPnl = Number((state.realizedPnl + tradePnl).toFixed(2));
        state.closedTrades.unshift({
          symbol,
          qty: pos.qty,
          entryPrice: pos.entryPrice,
          exitPrice: sig.price,
          notional: pos.notional,
          pnl: tradePnl,
          pnlPct: Number(pnlPct.toFixed(2)),
          closeReason: hitTp ? 'TAKE_PROFIT' : hitSl ? 'STOP_LOSS' : 'SIGNAL_SELL',
          closedAt: sig.updatedAt
        });
        state.positions.splice(posIdx, 1);
        addLog(logs, 'TRADE', symbol, `Posición cerrada (${hitTp ? 'TP' : hitSl ? 'SL' : 'SELL'})`, {
          pnlEur: tradePnl,
          pnlPct: Number(pnlPct.toFixed(2))
        });
      }
      continue;
    }

    if (
      sig.action === 'BUY' &&
      marketData.source !== 'LOCAL_CACHE' &&
      state.positions.length < CONFIG.maxConcurrentPositions
    ) {
      const sizing = calculatePositionSize(state.equity, state.cash, sig.price);
      if (!sizing) {
        addLog(logs, 'INFO', symbol, `Señal BUY omitida por caja insuficiente (mínimo ${CONFIG.minNotional} €)`, {
          cash: state.cash
        });
        continue;
      }

      const alpacaOrder = await submitBracketOrderAlpaca(sig, sizing, logs);
      state.cash = Number((state.cash - sizing.notional).toFixed(2));
      state.positions.push({
        symbol,
        qty: sizing.qty,
        entryPrice: sig.price,
        notional: sizing.notional,
        stopLossPrice: sizing.stopLossPrice,
        takeProfitPrice: sizing.takeProfitPrice,
        openedAt: sig.updatedAt,
        source: marketData.source,
        alpacaOrderId: alpacaOrder?.orderId || null
      });

      addLog(logs, 'TRADE', symbol, `Posición BUY abierta (${sizing.notional} € · ${sizing.qty} acc.)`, {
        entry: sig.price,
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
  state.signals = currentSignals;

  saveJSON(STATE_FILE, state);
  saveJSON(LOGS_FILE, logs);
  addLog(logs, 'INFO', 'SYSTEM', `Ciclo 24/7 completado · Equity: ${state.equity} € · Caja: ${state.cash} € · Abiertas: ${state.positions.length}`);
}

main().catch((err) => {
  console.error('Error fatal en worker/run.js:', err);
  process.exit(1);
});
