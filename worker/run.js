/**
 * FERTRAIDING v5.0.0 - SPY con filtro de tendencia (media de 200 días)
 *
 * Regla (la misma que backtest/rotation.js):
 *   - Si el último CIERRE diario de SPY está por encima de su media de 200 días → 100 % en SPY.
 *   - Si está por debajo → 100 % en BIL (letras del Tesoro a 1-3 meses, equivale a liquidez).
 * Se decide una vez al día con velas diarias ya cerradas y se ejecuta en horario de mercado
 * (09:45–15:50 ET). Interés compuesto: siempre se invierte toda la equidad, incluido lo ganado.
 *
 * Cartera local de 1.000 (state.json) que el visor muestra. Si hay claves de Alpaca, cada
 * cambio se replica en la cuenta (PAPER por defecto) con órdenes del mismo importe.
 * Secrets: ALPACA_API_KEY, ALPACA_SECRET_KEY, ALPACA_PAPER (opcional, por defecto true).
 */

const fs = require('fs');
const path = require('path');

const VERSION = '5.0.0';
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');

const CONFIG = {
  alpacaKey: (process.env.ALPACA_API_KEY || process.env.APCA_API_KEY_ID || '').trim(),
  alpacaSecret: (process.env.ALPACA_SECRET_KEY || process.env.APCA_API_SECRET_KEY || '').trim(),
  alpacaPaper: (process.env.ALPACA_PAPER || 'true').toLowerCase() === 'true',
  forceRun: (process.env.ALLOW_AFTER_HOURS_EXEC || 'false').toLowerCase() === 'true',
  initialCapital: 1000,
  smaPeriod: 200,
  slippagePct: 0.0005,
  riskSymbol: 'SPY',
  safeSymbol: 'BIL'
};

const ALPACA_BASE_URL = CONFIG.alpacaPaper ? 'https://paper-api.alpaca.markets' : 'https://api.alpaca.markets';

function getUSMarketStatus(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
  }).formatToParts(now);
  const m = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const isWeekday = !['Sat', 'Sun'].includes(m.weekday);
  const mins = Number(m.hour) * 60 + Number(m.minute);
  return {
    etTime: `${m.weekday} ${m.hour}:${m.minute} ET`,
    etDate: `${m.year}-${m.month}-${m.day}`,
    isRegularOpen: isWeekday && mins >= 570 && mins < 960,
    isOptimalWindow: isWeekday && mins >= 585 && mins <= 950
  };
}

function loadJSON(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
function saveJSON(file, data) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

function addLog(logs, level, symbol, message, detail = null) {
  const entry = { timestamp: new Date().toISOString(), version: VERSION, level, symbol, message, detail };
  logs.unshift(entry);
  if (logs.length > 350) logs.length = 350;
  console.log(`[${entry.timestamp}] [${level}] ${symbol ? `[${symbol}] ` : ''}${message}${detail ? ' -> ' + JSON.stringify(detail) : ''}`);
}

// Velas diarias de Yahoo; descarta la vela del día en curso (aún no cerrada).
async function fetchDailyCloses(symbol, todayEt) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&range=2y`;
  const res = await fetch(url, { headers: { 'User-Agent': `Mozilla/5.0 (FERTRAIDING/${VERSION})` } });
  if (!res.ok) throw new Error(`Yahoo ${symbol} HTTP ${res.status}`);
  const r = (await res.json())?.chart?.result?.[0];
  const ts = r?.timestamp || [];
  const closes = r?.indicators?.quote?.[0]?.close || [];
  const tz = r?.meta?.exchangeTimezoneName || 'America/New_York';
  const fmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' });
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    if (closes[i] == null) continue;
    bars.push({ date: fmt.format(new Date(ts[i] * 1000)), close: Number(closes[i]) });
  }
  const livePrice = Number(r?.meta?.regularMarketPrice ?? bars[bars.length - 1]?.close);
  const closed = bars.filter(b => b.date < todayEt);
  const prevClose = closed[closed.length - 1]?.close ?? 0; // cierre del día anterior (para el % del día)
  return { closed, livePrice, prevClose };
}

async function alpaca(method, endpoint, body) {
  const res = await fetch(`${ALPACA_BASE_URL}${endpoint}`, {
    method,
    headers: {
      'APCA-API-KEY-ID': CONFIG.alpacaKey,
      'APCA-API-SECRET-KEY': CONFIG.alpacaSecret,
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try { data = await res.json(); } catch {}
  return { ok: res.ok, status: res.status, data };
}

async function mirrorOrderToAlpaca(side, symbol, notional, logs) {
  if (!CONFIG.alpacaKey || !CONFIG.alpacaSecret) return null;
  try {
    const r = await alpaca('POST', '/v2/orders', {
      symbol, side, type: 'market', time_in_force: 'day', notional: notional.toFixed(2)
    });
    if (!r.ok) {
      addLog(logs, 'WARN', symbol, `Alpaca rechazó la orden ${side} (${r.status}): ${r.data?.message || 'sin detalle'}`);
      return null;
    }
    addLog(logs, 'INFO', 'ALPACA', `Orden ${side} ${symbol} ${notional.toFixed(2)} $ enviada (${CONFIG.alpacaPaper ? 'PAPER' : 'LIVE'})`, { orderId: r.data?.id });
    return r.data?.id || null;
  } catch (err) {
    addLog(logs, 'WARN', symbol, 'Error de red con Alpaca', { error: err.message });
    return null;
  }
}

async function main() {
  const prev = loadJSON(STATE_FILE, {});
  const logs = loadJSON(LOGS_FILE, []);
  const market = getUSMarketStatus();
  const nowIso = new Date().toISOString();

  // Migración desde v4.x: si la cartera anterior no tiene posiciones, se parte de su caja.
  const migrating = !String(prev.version || '').startsWith('5.');
  const legacyOpen = Array.isArray(prev.positions) ? prev.positions.filter(p => ![CONFIG.riskSymbol, CONFIG.safeSymbol].includes(p.symbol)) : [];
  if (migrating && legacyOpen.length) {
    addLog(logs, 'ERROR', 'SYSTEM', 'Hay posiciones de la versión anterior abiertas; ciérralas antes de pasar a v5 (no se toca nada).');
    saveJSON(LOGS_FILE, logs);
    return;
  }

  const state = {
    version: VERSION,
    strategy: 'SPY_SMA200',
    lastRun: nowIso,
    updatedAt: nowIso,
    marketStatus: market,
    initialCapital: Number(prev.initialCapital ?? CONFIG.initialCapital),
    cash: Number(prev.cash ?? CONFIG.initialCapital),
    equity: Number(prev.equity ?? CONFIG.initialCapital),
    peakEquity: Number(prev.peakEquity ?? CONFIG.initialCapital),
    maxDrawdownPct: Number(prev.maxDrawdownPct ?? 0),
    realizedPnl: Number(prev.realizedPnl ?? 0),
    riskThrottleFactor: 1,
    brokerReconciled: false,
    lastDecisionDate: migrating ? null : (prev.lastDecisionDate ?? null),
    regime: prev.regime ?? null,
    positions: migrating ? [] : (Array.isArray(prev.positions) ? prev.positions : []),
    closedTrades: Array.isArray(prev.closedTrades) ? prev.closedTrades : [],
    signals: [],
    quotes: {}
  };
  if (migrating) addLog(logs, 'INFO', 'SYSTEM', `Migración a v${VERSION}: nueva estrategia SPY + filtro media 200 días (cartera ${state.cash.toFixed(2)})`);

  // 1) Datos y señal
  let spy, bil;
  try {
    [spy, bil] = await Promise.all([
      fetchDailyCloses(CONFIG.riskSymbol, market.etDate),
      fetchDailyCloses(CONFIG.safeSymbol, market.etDate)
    ]);
  } catch (err) {
    addLog(logs, 'ERROR', 'SYSTEM', 'Sin datos de mercado; no se opera en este ciclo', { error: err.message });
    saveJSON(STATE_FILE, { ...prev, lastRun: nowIso, marketStatus: market });
    saveJSON(LOGS_FILE, logs);
    return;
  }
  if (spy.closed.length < CONFIG.smaPeriod) {
    addLog(logs, 'ERROR', CONFIG.riskSymbol, `Solo ${spy.closed.length} cierres diarios; hacen falta ${CONFIG.smaPeriod}`);
    saveJSON(LOGS_FILE, logs);
    return;
  }
  const last200 = spy.closed.slice(-CONFIG.smaPeriod).map(b => b.close);
  const sma200 = last200.reduce((a, b) => a + b, 0) / CONFIG.smaPeriod;
  const lastClose = spy.closed[spy.closed.length - 1].close;
  const bullish = lastClose > sma200;
  const target = bullish ? CONFIG.riskSymbol : CONFIG.safeSymbol;
  const distPct = (lastClose / sma200 - 1) * 100;

  const prices = { [CONFIG.riskSymbol]: spy.livePrice, [CONFIG.safeSymbol]: bil.livePrice };
  for (const [sym, d] of [[CONFIG.riskSymbol, spy], [CONFIG.safeSymbol, bil]]) {
    state.quotes[sym] = {
      price: Number(d.livePrice.toFixed(2)),
      changePct: d.prevClose ? Number(((d.livePrice / d.prevClose - 1) * 100).toFixed(2)) : 0,
      assetClass: 'STOCK', source: 'YAHOO_FINANCE', updatedAt: nowIso
    };
  }
  const reason = `Cierre ${lastClose.toFixed(2)} ${bullish ? '>' : '<'} media 200d ${sma200.toFixed(2)} (${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}%)`;
  state.signals = [
    { symbol: CONFIG.riskSymbol, assetClass: 'STOCK', action: bullish ? 'BUY' : 'SELL', htfBullish: bullish, price: state.quotes.SPY.price, changePct: state.quotes.SPY.changePct, sma200: Number(sma200.toFixed(2)), lastClose: Number(lastClose.toFixed(2)), distancePct: Number(distPct.toFixed(2)), reason, updatedAt: nowIso },
    { symbol: CONFIG.safeSymbol, assetClass: 'STOCK', action: bullish ? 'HOLD' : 'BUY', htfBullish: !bullish, price: state.quotes.BIL.price, changePct: state.quotes.BIL.changePct, reason: bullish ? 'Liquidez no necesaria (SPY en tendencia)' : 'Refugio en letras del Tesoro', updatedAt: nowIso }
  ];

  // 2) Ejecutar como mucho una vez al día, en horario de mercado
  const current = state.positions[0]?.symbol || null;
  const canTrade = (market.isOptimalWindow || CONFIG.forceRun) && state.lastDecisionDate !== market.etDate;
  if (canTrade) {
    if (current !== target) {
      // Vender lo que haya
      if (current) {
        const p = state.positions[0];
        const exitPrice = prices[current] * (1 - CONFIG.slippagePct);
        const proceeds = p.qty * exitPrice;
        const pnl = proceeds - p.notional;
        await mirrorOrderToAlpaca('sell', current, p.qty * prices[current], logs);
        state.cash += proceeds;
        state.realizedPnl += pnl;
        state.closedTrades.unshift({
          symbol: current, assetClass: 'STOCK', side: 'BUY', qty: p.qty, entryPrice: p.entryPrice,
          exitPrice: Number(exitPrice.toFixed(4)), notional: Number(p.notional.toFixed(2)),
          pnl: Number(pnl.toFixed(2)), pnlPct: Number((pnl / p.notional * 100).toFixed(2)),
          closeReason: bullish ? 'TENDENCIA_ALCISTA' : 'BAJO_MEDIA_200', openedAt: p.openedAt, closedAt: nowIso
        });
        addLog(logs, 'TRADE', current, `Venta por cambio de régimen · PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`);
        state.positions = [];
      }
      // Comprar el objetivo con TODA la caja (interés compuesto)
      const notional = Math.floor(state.cash * 100) / 100;
      if (notional >= 1) {
        const entry = prices[target] * (1 + CONFIG.slippagePct);
        const orderId = await mirrorOrderToAlpaca('buy', target, notional, logs);
        state.positions = [{
          symbol: target, assetClass: 'STOCK', side: 'BUY', qty: Number((notional / entry).toFixed(6)),
          entryPrice: Number(entry.toFixed(4)), notional, openedAt: nowIso, reason, alpacaOrderId: orderId
        }];
        state.cash = Number((state.cash - notional).toFixed(2));
        addLog(logs, 'TRADE', target, `Compra ${notional.toFixed(2)} (${bullish ? 'SPY sobre su media de 200 días' : 'SPY bajo su media: refugio en BIL'})`);
      }
    } else {
      addLog(logs, 'INFO', target, `Sin cambios: se mantiene ${target} · ${reason}`);
    }
    state.lastDecisionDate = market.etDate;
    state.regime = bullish ? 'RIESGO' : 'REFUGIO';
  }

  // 3) Comprobar la cuenta de Alpaca (solo lectura)
  if (CONFIG.alpacaKey && CONFIG.alpacaSecret) {
    try {
      const acc = await alpaca('GET', '/v2/account');
      const pos = await alpaca('GET', '/v2/positions');
      state.brokerReconciled = acc.ok && pos.ok;
      if (pos.ok) {
        state.brokerPositions = (pos.data || []).map(p => ({ symbol: p.symbol, qty: Number(p.qty), marketValue: Number(p.market_value) }));
        const others = state.brokerPositions.filter(p => ![CONFIG.riskSymbol, CONFIG.safeSymbol].includes(p.symbol));
        if (others.length) addLog(logs, 'WARN', 'ALPACA', `La cuenta tiene otras posiciones que este bot no gestiona: ${others.map(p => p.symbol).join(', ')}`);
      }
    } catch {
      state.brokerReconciled = false;
    }
  }

  // 4) Valoración
  const posValue = state.positions.reduce((a, p) => a + p.qty * (prices[p.symbol] ?? p.entryPrice), 0);
  state.cash = Number(state.cash.toFixed(2));
  state.realizedPnl = Number(state.realizedPnl.toFixed(2));
  state.equity = Number((state.cash + posValue).toFixed(2));
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  const dd = state.peakEquity > 0 ? (state.peakEquity - state.equity) / state.peakEquity * 100 : 0;
  state.maxDrawdownPct = Number(Math.max(state.maxDrawdownPct, dd).toFixed(2));
  state.compoundingMultiplier = Number((state.equity / state.initialCapital).toFixed(4));
  state.dailyStartEquity = state.equity;
  state.dailyDateKey = market.etDate;

  addLog(logs, 'INFO', 'SYSTEM', `Fin ciclo v${VERSION} (${market.etTime}) · ${bullish ? 'SPY > media 200d' : 'SPY < media 200d'} · Equidad ${state.equity} (${state.compoundingMultiplier}x)`);
  saveJSON(STATE_FILE, state);
  saveJSON(LOGS_FILE, logs);
}

main().catch((err) => {
  console.error('Error fatal en worker/run.js:', err);
  process.exit(1);
});
