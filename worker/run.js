/**
 * Trading-Islaritos v3.4.0 - Motor Continuo 24/7 (Sin bloqueo horario)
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
  watchlist: ['SPY', 'QQQ', 'NVDA', 'AAPL', 'MSFT', 'TSLA'],
  riskPerTradePct: 0.015,
  stopLossPct: 0.02,
  takeProfitPct: 0.04
};

const ALPACA_BASE_URL = CONFIG.alpacaPaper
  ? 'https://paper-api.alpaca.markets'
  : 'https://api.alpaca.markets';

function ensureDataFiles() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(STATE_FILE)) {
    fs.writeFileSync(STATE_FILE, JSON.stringify({
      version: '3.4.0',
      mode24x7: true,
      lastRun: null,
      equity: 10000,
      cash: 10000,
      positions: [],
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
    version: '3.4.0',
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
      headers: { 'User-Agent': 'Mozilla/5.0 (Trading-Islaritos/3.4.0)' }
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
  let reason = 'Sin cruce confirmado · Monitorización continua 24/7';

  if (ema9 > ema21 && rsi > 52 && rsi < 70) {
    action = 'BUY';
    reason = `Cruce alcista EMA9 (${ema9.toFixed(2)}) > EMA21 (${ema21.toFixed(2)}) con RSI ${rsi.toFixed(1)}`;
  } else if (ema9 < ema21 && rsi < 45) {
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
      state.equity = parseFloat(account.equity || state.equity);
      state.cash = parseFloat(account.cash || state.cash);
      addLog(logs, 'INFO', 'ACCOUNT', `Cuenta Alpaca sincronizada (${CONFIG.alpacaPaper ? 'PAPER' : 'LIVE'})`, {
        equity: state.equity,
        cash: state.cash
      });
    }
  } catch (err) {
    addLog(logs, 'WARN', 'ACCOUNT', 'Error sincronizando cuenta Alpaca', { error: err.message });
  }
}

async function submitBracketOrderAlpaca(signal, equity, logs) {
  if (!CONFIG.alpacaKey || !CONFIG.alpacaSecret) return null;

  const riskAmount = equity * CONFIG.riskPerTradePct;
  const stopDistance = Math.max(0.01, signal.price * CONFIG.stopLossPct);
  const qty = Math.max(1, Math.floor(riskAmount / stopDistance));
  const stopLossPrice = Number((signal.price * (1 - CONFIG.stopLossPct)).toFixed(2));
  const takeProfitPrice = Number((signal.price * (1 + CONFIG.takeProfitPct)).toFixed(2));

  const payload = {
    symbol: signal.symbol,
    qty: String(qty),
    side: 'buy',
    type: 'market',
    time_in_force: 'day',
    order_class: 'bracket',
    take_profit: { limit_price: String(takeProfitPrice) },
    stop_loss: { stop_price: String(stopLossPrice) }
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
      addLog(logs, 'ERROR', signal.symbol, 'Fallo enviando orden Bracket a Alpaca', { status: res.status, detail: data });
      return null;
    }
    addLog(logs, 'TRADE', signal.symbol, `Orden Bracket BUY enviada (${qty} uds)`, {
      orderId: data.id,
      tp: takeProfitPrice,
      sl: stopLossPrice
    });
    return { qty, stopLossPrice, takeProfitPrice, orderId: data.id };
  } catch (err) {
    addLog(logs, 'ERROR', signal.symbol, 'Error de red con Alpaca API', { error: err.message });
    return null;
  }
}

async function main() {
  ensureDataFiles();
  const prevState = loadJSON(STATE_FILE, {});
  const logs = loadJSON(LOGS_FILE, []);

  const state = {
    ...prevState,
    version: '3.4.0',
    mode24x7: true,
    lastRun: new Date().toISOString(),
    equity: Number(prevState.equity ?? 10000),
    cash: Number(prevState.cash ?? 10000),
    positions: Array.isArray(prevState.positions) ? prevState.positions : [],
    historyCache: prevState.historyCache || {},
    signals: [],
    quotes: prevState.quotes || {}
  };

  addLog(logs, 'INFO', 'SYSTEM', 'Ciclo continuo 24/7 iniciado (sin bloqueo por horario)', {
    version: '3.4.0',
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

    const existingIdx = state.positions.findIndex(p => p.symbol === symbol);
    if (sig.action === 'BUY' && existingIdx === -1 && marketData.source !== 'LOCAL_CACHE') {
      const order = await submitBracketOrderAlpaca(sig, state.equity, logs);
      const qty = order?.qty || 1;
      state.positions.push({
        symbol,
        qty,
        entryPrice: sig.price,
        notional: Number((qty * sig.price).toFixed(2)),
        openedAt: sig.updatedAt,
        mode: order ? 'ALPACA_PAPER' : 'MONITOR_24X7'
      });
    } else if (sig.action === 'SELL' && existingIdx !== -1) {
      addLog(logs, 'SIGNAL', symbol, 'Señal SELL detectada; cerrando posición registrada', {
        entry: state.positions[existingIdx].entryPrice,
        exit: sig.price
      });
      state.positions.splice(existingIdx, 1);
    }
  }

  state.signals = currentSignals;
  saveJSON(STATE_FILE, state);
  saveJSON(LOGS_FILE, logs);
  addLog(logs, 'INFO', 'SYSTEM', 'Ciclo 24/7 completado y guardado en ./worker/data/');
}

main().catch((err) => {
  console.error('Error fatal en worker/run.js:', err);
  process.exit(1);
});
