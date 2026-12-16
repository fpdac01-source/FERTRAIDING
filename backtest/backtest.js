/**
 * Backtest de la estrategia de worker/run.js (FERTRAIDING).
 *
 * - Usa EXACTAMENTE la función de señales del bot (evaluateMultiTimeframeStrategy),
 *   cargada desde worker/run.js sin ejecutarlo (el bot en vivo no se toca).
 * - Interés compuesto: el tamaño de cada operación se calcula sobre la equidad actual,
 *   igual que el bot (reinvierte lo ganado).
 * - Costes: deslizamiento del CONFIG del bot + comisión de cripto de Alpaca (taker).
 * - Escenarios: A) estrategia actual (solo largos)  B) largos + cortos en acciones.
 *
 * Datos: Alpaca Market Data (velas 15 min). Se agregan a 1 h para el filtro macro.
 * Uso:   node backtest/backtest.js [--days 365] [--synthetic]
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');

// ---------- Cargar la lógica del bot sin ejecutar main() ----------
const RUN_JS = path.join(__dirname, '..', 'worker', 'run.js');
function loadBot() {
  const src = fs.readFileSync(RUN_JS, 'utf8').replace(/main\(\)\.catch[\s\S]*$/, '');
  const sandbox = { require, process, console: { log() {}, error() {} }, module: {}, __dirname: path.dirname(RUN_JS), Intl, Date, Number, Math, JSON, fetch: undefined };
  vm.createContext(sandbox);
  vm.runInContext(src + '\n;this.__bot = { CONFIG, evaluateMultiTimeframeStrategy, calculateCompoundedPositionSize, getRiskThrottleFactor, computeEMA, computeRSI, getUSMarketStatus };', sandbox);
  return sandbox.__bot;
}
const BOT = loadBot();
const CONFIG = BOT.CONFIG;

// ---------- Parámetros ----------
const args = process.argv.slice(2);
const DAYS = Number(args[args.indexOf('--days') + 1]) || 365;
const SYNTHETIC = args.includes('--synthetic');
const OUT_DIR = path.join(__dirname, 'results');
const CRYPTO_FEE = 0.0025;   // Alpaca crypto taker 0,25 % por lado (nivel de volumen más bajo)
const STOCK_FEE = 0.0;       // Alpaca no cobra comisión en acciones (tasas SEC/FINRA despreciables)
const SHORT_BORROW_YEAR = 0.003; // coste de préstamo anual aprox. en grandes compañías
const M15 = 15 * 60 * 1000;

// ---------- Datos ----------
async function alpacaGet(url) {
  const headers = {};
  const key = (process.env.ALPACA_API_KEY || process.env.APCA_API_KEY_ID || '').trim();
  const sec = (process.env.ALPACA_SECRET_KEY || process.env.APCA_API_SECRET_KEY || '').trim();
  if (key && sec) { headers['APCA-API-KEY-ID'] = key; headers['APCA-API-SECRET-KEY'] = sec; }
  for (let attempt = 0; attempt < 5; attempt++) {
    const res = await fetch(url, { headers });
    if (res.status === 429) { await new Promise(r => setTimeout(r, 3000 * (attempt + 1))); continue; }
    if (!res.ok) throw new Error(`Alpaca ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return res.json();
  }
  throw new Error('Alpaca: demasiados 429');
}

const HAS_ALPACA_KEYS = Boolean((process.env.ALPACA_API_KEY || process.env.APCA_API_KEY_ID) && (process.env.ALPACA_SECRET_KEY || process.env.APCA_API_SECRET_KEY));

// Sin claves de Alpaca, las acciones salen de Yahoo (máximo ~60 días en velas de 15 min)
async function fetchYahoo15m(symbol) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=15m&range=60d`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo ${res.status}`);
  const r = (await res.json())?.chart?.result?.[0];
  const ts = r?.timestamp || [], q = r?.indicators?.quote?.[0] || {};
  const out = [];
  for (let i = 0; i < ts.length; i++) {
    const t = ts[i] * 1000;
    if (q.close?.[i] == null || t % M15 !== 0) continue; // descarta el tick en vivo
    out.push({ t, open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume?.[i] || 0 });
  }
  return out;
}

async function fetchBars(asset, startIso, endIso) {
  const isCrypto = asset.assetClass === 'CRYPTO';
  if (!isCrypto && !HAS_ALPACA_KEYS) return fetchYahoo15m(asset.symbol);
  const base = isCrypto
    ? 'https://data.alpaca.markets/v1beta3/crypto/us/bars'
    : 'https://data.alpaca.markets/v2/stocks/bars';
  const out = [];
  let token = null;
  do {
    const p = new URLSearchParams({ symbols: asset.alpacaSymbol, timeframe: '15Min', start: startIso, end: endIso, limit: '10000' });
    if (!isCrypto) { p.set('feed', 'iex'); p.set('adjustment', 'all'); }
    if (token) p.set('page_token', token);
    const data = await alpacaGet(`${base}?${p}`);
    const bars = data.bars?.[asset.alpacaSymbol] || [];
    for (const b of bars) out.push({ t: Date.parse(b.t), open: b.o, high: b.h, low: b.l, close: b.c, volume: b.v });
    token = data.next_page_token;
  } while (token);
  return out;
}

function syntheticBars(asset, startMs, endMs) {
  // Paseo aleatorio reproducible, solo para probar el código sin red.
  let seed = [...asset.symbol].reduce((a, c) => a + c.charCodeAt(0), 0);
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  let price = 100, out = [];
  for (let t = startMs; t < endMs; t += M15) {
    const o = price; price *= 1 + (rnd() - 0.5) * 0.008;
    out.push({ t, open: o, high: Math.max(o, price) * 1.001, low: Math.min(o, price) * 0.999, close: price, volume: 1000 + rnd() * 2000 });
  }
  return out;
}

function isRegularSession(ms) {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(ms));
  const m = Object.fromEntries(parts.map(p => [p.type, p.value]));
  const mins = Number(m.hour) * 60 + Number(m.minute);
  return !['Sat', 'Sun'].includes(m.weekday) && mins >= 570 && mins < 960;
}

// Ventana operativa del bot para acciones (09:45–15:50 ET), evaluada al CIERRE de la vela
function stockWindowOpen(ms) { return BOT.getUSMarketStatus(new Date(ms)).isOptimalWindow; }

// Agrega velas 15m a 1h. Acciones: horas desde la apertura (09:30); cripto: hora UTC.
function hourKey(bar, isCrypto) {
  if (isCrypto) return Math.floor(bar.t / 3600000);
  const d = new Date(bar.t);
  const etMins = (() => {
    const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(d).map(x => [x.type, x.value]));
    return Number(p.hour) * 60 + Number(p.minute);
  })();
  return `${d.toISOString().slice(0, 10)}-${Math.floor((etMins - 570) / 60)}`;
}

// ---------- Señal corta (espejo de la larga) solo para acciones ----------
function evaluateShort(c15, c1h) {
  const closes = c15.map(c => c.close);
  const vols = c15.map(c => c.volume || 0);
  const last = closes[closes.length - 1];
  let htfBearish = true;
  if (c1h) {
    const h = c1h.map(c => c.close);
    const e21 = BOT.computeEMA(h.slice(-30), 21), e50 = BOT.computeEMA(h.slice(-55), 50);
    htfBearish = last < e21 && e21 <= e50 * 1.002;
  }
  const ema9 = BOT.computeEMA(closes.slice(-25), 9);
  const ema21 = BOT.computeEMA(closes.slice(-40), 21);
  const ema50 = BOT.computeEMA(closes.slice(-65), 50);
  const ema50Prev = BOT.computeEMA(closes.slice(-68, -3), 50);
  const rsi = BOT.computeRSI(closes, 14);
  const rv = vols.slice(-21, -1).filter(v => v > 0);
  const avg = rv.length ? rv.reduce((a, b) => a + b, 0) / rv.length : 0;
  const volOk = !(avg > 0) || (vols[vols.length - 1] / avg) >= 1.12;
  let score = 0;
  if (htfBearish) score += 25;
  if (last < ema50 && ema50 <= ema50Prev) score += 25;
  if (ema9 < ema21) score += 25;
  if (rsi >= 32 && rsi <= 47) score += 15;
  if (volOk) score += 10;
  let action = 'HOLD';
  if (score === 100) action = 'SHORT';
  else if ((ema9 > ema21 && rsi > 55) || last > ema50 * 1.008) action = 'COVER';
  return { action, score };
}

// ---------- Simulador ----------
// ---------- Estrategias ----------
// Cada estrategia devuelve señales para largo (BUY/SELL) y corto (SHORT/COVER) con una puntuación 0-100.
const ema = (arr, p) => BOT.computeEMA(arr, p);
function trend1h(c1h, last) {
  if (!c1h) return 0;
  const h = c1h.map(c => c.close);
  const e50 = ema(h.slice(-55), 50);
  return last > e50 ? 1 : last < e50 ? -1 : 0;
}
const STRATEGIES = {
  actual: {
    label: 'Estrategia actual del bot (EMA9/21/50 + RSI + volumen + filtro 1h)',
    run(ctx) {
      const sig = BOT.evaluateMultiTimeframeStrategy(ctx.asset, { candles15m: ctx.c15, candles1h: ctx.c1h, source: 'BACKTEST' }, ctx.tClose + 1000);
      const sh = ctx.wantShort ? evaluateShort(ctx.c15, ctx.c1h) : null;
      return { long: sig.action, longScore: sig.qualityScore, short: sh?.action, shortScore: sh?.score };
    }
  },
  ruptura: {
    label: 'Ruptura del máximo/mínimo de 20 velas a favor de la tendencia 1h',
    run({ c15, c1h, wantShort }) {
      const n = c15.length, last = c15[n - 1].close;
      const prev = c15.slice(n - 21, n - 1);
      const hi = Math.max(...prev.map(c => c.high)), lo = Math.min(...prev.map(c => c.low));
      const lo10 = Math.min(...c15.slice(n - 11, n - 1).map(c => c.low));
      const hi10 = Math.max(...c15.slice(n - 11, n - 1).map(c => c.high));
      const tr = trend1h(c1h, last);
      return {
        long: last > hi && tr > 0 ? 'BUY' : last < lo10 ? 'SELL' : 'HOLD', longScore: 100,
        short: wantShort ? (last < lo && tr < 0 ? 'SHORT' : last > hi10 ? 'COVER' : 'HOLD') : null, shortScore: 100
      };
    }
  },
  reversion_rsi: {
    label: 'Reversión a la media: RSI(14) < 30 en tendencia alcista 1h (y espejo en corto)',
    run({ c15, c1h, wantShort }) {
      const closes = c15.map(c => c.close), last = closes[closes.length - 1];
      const rsi = BOT.computeRSI(closes, 14);
      const tr = trend1h(c1h, last);
      return {
        long: rsi < 30 && tr > 0 ? 'BUY' : rsi > 55 ? 'SELL' : 'HOLD', longScore: 100,
        short: wantShort ? (rsi > 70 && tr < 0 ? 'SHORT' : rsi < 45 ? 'COVER' : 'HOLD') : null, shortScore: 100
      };
    }
  },
  envolvente: {
    label: 'Vela envolvente alcista/bajista a favor de EMA50 (15m) y tendencia 1h',
    run({ c15, c1h, wantShort }) {
      const n = c15.length, a = c15[n - 2], b = c15[n - 1];
      const closes = c15.map(c => c.close), last = b.close;
      const e50 = ema(closes.slice(-65), 50), e9 = ema(closes.slice(-25), 9), e21 = ema(closes.slice(-40), 21);
      const tr = trend1h(c1h, last);
      const bull = a.close < a.open && b.close > b.open && b.close >= a.open && b.open <= a.close;
      const bear = a.close > a.open && b.close < b.open && b.close <= a.open && b.open >= a.close;
      return {
        long: bull && last > e50 && tr > 0 ? 'BUY' : e9 < e21 && last < e50 ? 'SELL' : 'HOLD', longScore: 100,
        short: wantShort ? (bear && last < e50 && tr < 0 ? 'SHORT' : e9 > e21 && last > e50 ? 'COVER' : 'HOLD') : null, shortScore: 100
      };
    }
  }
};

// ---------- Simulador ----------
function simulate(series, { allowShorts, withCosts, strategy = 'actual', fromMs = -Infinity, toMs = Infinity }) {
  const assets = CONFIG.assets;
  let cash = CONFIG.initialCapital;
  const positions = [];
  const closed = [];
  let peak = cash, maxDD = 0, dayKey = null, dayStartEq = cash;
  const equityCurve = [];
  let feesPaid = 0;

  const allTimes = [...new Set(Object.values(series).flatMap(s => s.bars.map(b => b.t)))].filter(t => t >= fromMs && t < toMs).sort((a, b) => a - b);
  const idx = Object.fromEntries(assets.map(a => [a.symbol, -1]));
  const lastPrice = {};

  const fee = (cls) => (withCosts ? (cls === 'CRYPTO' ? CRYPTO_FEE : STOCK_FEE) : 0);
  const slip = (cls) => (withCosts ? CONFIG[cls].slippagePct : 0);
  const posValue = (p, px) => p.side === 'LONG' ? p.qty * px : p.notional + (p.entryPrice - px) * p.qty;
  const equityAt = () => cash + positions.reduce((s, p) => s + posValue(p, lastPrice[p.symbol] ?? p.entryPrice), 0);

  function closePart(p, qty, px, reason, tClose) {
    const cls = p.assetClass;
    const exitPx = p.side === 'LONG' ? px * (1 - slip(cls)) : px * (1 + slip(cls));
    const notionalPart = p.notional * (qty / p.qty);
    const gross = p.side === 'LONG' ? qty * exitPx - notionalPart : (p.entryPrice - exitPx) * qty;
    const exitFee = qty * exitPx * fee(cls);
    let borrow = 0;
    if (p.side === 'SHORT' && withCosts) borrow = notionalPart * SHORT_BORROW_YEAR * ((tClose - p.openedAt) / (365 * 86400000));
    const pnl = gross - exitFee - borrow - p.entryFee * (qty / p.qty);
    feesPaid += exitFee + borrow;
    cash += notionalPart + gross - exitFee - borrow;
    closed.unshift({ symbol: p.symbol, side: p.side, assetClass: cls, pnl, pnlPct: pnl / notionalPart * 100, reason, openedAt: p.openedAt, closedAt: tClose });
    p.entryFee -= p.entryFee * (qty / p.qty);
    p.qty -= qty; p.notional -= notionalPart;
  }

  for (const t of allTimes) {
    const tClose = t + M15; // la decisión se toma al cierre de la vela
    const today = new Date(tClose).toISOString().slice(0, 10);
    const eqNow = equityAt();
    if (today !== dayKey) { dayKey = today; dayStartEq = eqNow; }
    const dailyLocked = dayStartEq > 0 && (dayStartEq - eqNow) / dayStartEq >= CONFIG.maxDailyLossPct;
    const stockOk = stockWindowOpen(tClose);
    const signals = [];

    for (const a of assets) {
      const s = series[a.symbol];
      if (!s) continue;
      let i = idx[a.symbol];
      while (i + 1 < s.bars.length && s.bars[i + 1].t <= t) i++;
      idx[a.symbol] = i;
      if (i < 0 || s.bars[i].t !== t) continue; // sin vela nueva en este instante
      if (i < 74) continue;
      const isCrypto = a.assetClass === 'CRYPTO';
      if (!isCrypto && !stockOk) { lastPrice[a.symbol] = s.bars[i].close; continue; }

      const win = s.bars.slice(i - 74, i + 1);
      const c15 = win.map(b => ({ datetime: new Date(b.t).toISOString(), open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume }));
      const hEnd = s.hourEnd[i];
      const c1hRaw = s.hours.slice(Math.max(0, hEnd - 59), hEnd + 1);
      const c1h = c1hRaw.length >= 30 ? c1hRaw : null;

      const px = s.bars[i].close;
      lastPrice[a.symbol] = px;
      const out = STRATEGIES[strategy].run({ asset: a, c15, c1h, tClose, wantShort: !isCrypto && allowShorts });
      const sig = { action: out.long, qualityScore: out.longScore };
      const shortSig = out.short ? { action: out.short, score: out.shortScore } : null;

      // Gestión de la posición abierta (misma lógica que run.js)
      const p = positions.find(x => x.symbol === a.symbol);
      if (p) {
        const r = CONFIG[a.assetClass];
        const long = p.side === 'LONG';
        p.hwm = long ? Math.max(p.hwm, px) : Math.min(p.hwm, px);
        const fav = long ? px >= p.tp1 : px <= p.tp1;
        if (!p.partial && fav) {
          closePart(p, p.qty * CONFIG.partialTakeProfitRatio, px, 'TP1_PARCIAL', tClose);
          p.partial = true;
          p.sl = long ? p.entryPrice * 1.0015 : p.entryPrice * 0.9985;
        }
        if (p.partial) {
          const trail = long ? p.hwm * (1 - r.trailingTrailPct) : p.hwm * (1 + r.trailingTrailPct);
          if (long ? trail > p.sl : trail < p.sl) p.sl = trail;
        }
        const hitTp2 = long ? px >= p.tp2 : px <= p.tp2;
        const hitSl = long ? px <= p.sl : px >= p.sl;
        const tech = long ? sig.action === 'SELL' : shortSig?.action === 'COVER';
        if (hitTp2 || hitSl || tech) {
          closePart(p, p.qty, px, hitTp2 ? 'TP2' : hitSl ? (p.partial ? 'TRAILING' : 'STOP_LOSS') : 'SEÑAL', tClose);
          positions.splice(positions.indexOf(p), 1);
        }
      }
      signals.push({ a, sig, shortSig, px });
    }

    // Entradas (ordenadas por puntuación, como el bot)
    if (!dailyLocked) {
      const cands = [];
      for (const s of signals) {
        if (s.sig.action === 'BUY') cands.push({ ...s, side: 'LONG', score: s.sig.qualityScore });
        else if (s.shortSig?.action === 'SHORT') cands.push({ ...s, side: 'SHORT', score: s.shortSig.score });
      }
      cands.sort((x, y) => y.score - x.score);
      for (const c of cands) {
        if (positions.some(p => p.symbol === c.a.symbol)) continue;
        const cls = c.a.assetClass;
        if (positions.filter(p => p.assetClass === cls).length >= CONFIG[cls].maxPositions) continue;
        const eq = equityAt();
        const sz = BOT.calculateCompoundedPositionSize(eq, cash, c.px, cls, c.score, BOT.getRiskThrottleFactor(closed));
        if (!sz) continue;
        const r = CONFIG[cls];
        const long = c.side === 'LONG';
        const entry = long ? c.px * (1 + slip(cls)) : c.px * (1 - slip(cls));
        const qty = sz.notional / entry;
        const entryFee = sz.notional * fee(cls);
        feesPaid += entryFee;
        cash -= sz.notional + entryFee;
        positions.push({
          symbol: c.a.symbol, assetClass: cls, side: c.side, qty, notional: sz.notional, entryPrice: entry, entryFee,
          hwm: entry, partial: false, openedAt: tClose,
          sl: long ? entry * (1 - r.stopLossPct) : entry * (1 + r.stopLossPct),
          tp1: long ? entry * (1 + r.tp1TriggerPct) : entry * (1 - r.tp1TriggerPct),
          tp2: long ? entry * (1 + r.takeProfitPct) : entry * (1 - r.takeProfitPct)
        });
      }
    }

    const eq = equityAt();
    peak = Math.max(peak, eq);
    maxDD = Math.max(maxDD, (peak - eq) / peak);
    if (!equityCurve.length || tClose - equityCurve[equityCurve.length - 1].t >= 86400000) equityCurve.push({ t: tClose, equity: Number(eq.toFixed(2)) });
  }

  const finalEq = equityAt();
  const full = closed.filter(c => c.reason !== 'TP1_PARCIAL');
  const wins = closed.filter(c => c.pnl > 0);
  const losses = closed.filter(c => c.pnl <= 0);
  const sum = arr => arr.reduce((a, c) => a + c.pnl, 0);
  const by = (k) => {
    const o = {};
    for (const c of closed) { o[c[k]] ??= { trades: 0, pnl: 0 }; o[c[k]].trades++; o[c[k]].pnl += c.pnl; }
    for (const v of Object.values(o)) v.pnl = Number(v.pnl.toFixed(2));
    return o;
  };
  return {
    finalEquity: Number(finalEq.toFixed(2)),
    returnPct: Number(((finalEq / CONFIG.initialCapital - 1) * 100).toFixed(2)),
    maxDrawdownPct: Number((maxDD * 100).toFixed(2)),
    tradesClosed: full.length,
    exitsIncludingPartials: closed.length,
    winRatePct: closed.length ? Number((wins.length / closed.length * 100).toFixed(1)) : 0,
    avgWin: wins.length ? Number((sum(wins) / wins.length).toFixed(2)) : 0,
    avgLoss: losses.length ? Number((sum(losses) / losses.length).toFixed(2)) : 0,
    profitFactor: losses.length && sum(losses) !== 0 ? Number((sum(wins) / -sum(losses)).toFixed(2)) : null,
    feesAndBorrowPaid: Number(feesPaid.toFixed(2)),
    bySide: by('side'),
    byClass: by('assetClass'),
    bySymbol: by('symbol'),
    byReason: by('reason'),
    equityCurve
  };
}

function buyHold(series, symbol) {
  const b = series[symbol]?.bars;
  if (!b?.length) return null;
  return Number(((b[b.length - 1].close / b[74].close - 1) * 100).toFixed(2));
}


// ---------- Main ----------
async function main() {
  const endMs = Math.floor((Date.now() - 20 * 60000) / M15) * M15; // 20 min de margen (datos gratis IEX)
  const startMs = endMs - DAYS * 86400000;
  const series = {};
  const dataInfo = {};
  for (const a of CONFIG.assets) {
    let bars;
    try {
      const cacheFile = path.join(require('os').tmpdir(), `fertraiding-bt-${a.symbol}-${DAYS}.json`);
      if (SYNTHETIC) bars = syntheticBars(a, startMs, endMs);
      else if (process.env.BT_CACHE && fs.existsSync(cacheFile)) bars = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      else { bars = await fetchBars(a, new Date(startMs).toISOString(), new Date(endMs).toISOString()); fs.writeFileSync(cacheFile, JSON.stringify(bars)); }
    } catch (e) {
      console.error(`Sin datos para ${a.symbol}: ${e.message}`);
      dataInfo[a.symbol] = { error: e.message };
      continue;
    }
    const isCrypto = a.assetClass === 'CRYPTO';
    if (!isCrypto) bars = bars.filter(b => isRegularSession(b.t));
    bars.sort((x, y) => x.t - y.t);
    // 1h: la vela horaria "en curso" incluye las velas 15m hasta ahora (como Yahoo en vivo)
    const hours = [], hourEnd = [];
    let curKey = null;
    for (const b of bars) {
      const k = hourKey(b, isCrypto);
      if (k !== curKey) { hours.push({ close: b.close }); curKey = k; } else hours[hours.length - 1] = { close: b.close };
      hourEnd.push(hours.length - 1);
    }
    series[a.symbol] = { bars, hours, hourEnd };
    dataInfo[a.symbol] = { bars15m: bars.length, from: bars[0] && new Date(bars[0].t).toISOString(), to: bars.length ? new Date(bars[bars.length - 1].t).toISOString() : null };
    console.log(`${a.symbol}: ${bars.length} velas 15m`);
  }

  const mid = startMs + (endMs - startMs) / 2;
  const stockSeries = Object.fromEntries(Object.entries(series).filter(([k]) => CONFIG.assets.find(a => a.symbol === k)?.assetClass === 'STOCK'));
  const scenarios = {};
  const summary = [];
  for (const name of Object.keys(STRATEGIES)) {
    const runs = {
      solo_largos: simulate(series, { strategy: name, allowShorts: false, withCosts: true }),
      largos_y_cortos: simulate(series, { strategy: name, allowShorts: true, withCosts: true }),
      solo_acciones: simulate(stockSeries, { strategy: name, allowShorts: true, withCosts: true }),
      solo_acciones_sin_cortos: simulate(stockSeries, { strategy: name, allowShorts: false, withCosts: true }),
      sin_costes: simulate(series, { strategy: name, allowShorts: true, withCosts: false }),
      primera_mitad: simulate(series, { strategy: name, allowShorts: true, withCosts: true, toMs: mid }),
      segunda_mitad: simulate(series, { strategy: name, allowShorts: true, withCosts: true, fromMs: mid })
    };
    scenarios[name] = { label: STRATEGIES[name].label, ...runs };
    const r = runs.largos_y_cortos;
    summary.push({
      estrategia: name,
      retorno_neto_pct: r.returnPct, max_caida_pct: r.maxDrawdownPct, operaciones: r.exitsIncludingPartials,
      acierto_pct: r.winRatePct, profit_factor: r.profitFactor, costes: r.feesAndBorrowPaid,
      solo_largos_pct: runs.solo_largos.returnPct, sin_costes_pct: runs.sin_costes.returnPct,
      mitad1_pct: runs.primera_mitad.returnPct, mitad2_pct: runs.segunda_mitad.returnPct,
      cripto_pnl: r.byClass.CRYPTO?.pnl ?? 0, acciones_pnl: r.byClass.STOCK?.pnl ?? 0,
      cortos_pnl: r.bySide.SHORT?.pnl ?? 0,
      solo_acciones_pct: runs.solo_acciones.returnPct, solo_acciones_dd: runs.solo_acciones.maxDrawdownPct,
      solo_acciones_ops: runs.solo_acciones.exitsIncludingPartials, solo_acciones_sin_cortos_pct: runs.solo_acciones_sin_cortos.returnPct
    });
  }
  console.table(summary);
  const result = {
    generatedAt: new Date().toISOString(),
    synthetic: SYNTHETIC,
    period: { from: new Date(startMs).toISOString(), to: new Date(endMs).toISOString(), days: DAYS },
    assumptions: {
      initialCapital: CONFIG.initialCapital,
      compounding: 'tamaño de posición sobre la equidad actual (reinversión de beneficios), igual que el bot',
      evaluation: 'cada 15 min al cierre de vela (mejor caso: el bot real corre cada ~40-50 min)',
      exits: 'con el precio de cierre de cada vela, como el bot (sin mirar máximos/mínimos intermedios)',
      cryptoFeePerSide: CRYPTO_FEE, stockFeePerSide: STOCK_FEE, slippage: { STOCK: CONFIG.STOCK.slippagePct, CRYPTO: CONFIG.CRYPTO.slippagePct },
      shortBorrowPerYear: SHORT_BORROW_YEAR,
      stockData: HAS_ALPACA_KEYS ? 'Alpaca IEX' : 'Yahoo Finance (máx. ~60 días en 15 min)', cryptoData: 'Alpaca crypto (público)'
    },
    benchmarks_buyHoldPct: { SPY: buyHold(series, 'SPY'), QQQ: buyHold(series, 'QQQ'), 'BTC-USD': buyHold(series, 'BTC-USD'), 'ETH-USD': buyHold(series, 'ETH-USD') },
    data: dataInfo,
    summary,
    scenarios
  };
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(path.join(OUT_DIR, SYNTHETIC ? 'synthetic.json' : 'results.json'), JSON.stringify(result, null, 2));
  console.log('Benchmarks', JSON.stringify(result.benchmarks_buyHoldPct));
}

main().catch(e => { console.error(e); process.exit(1); });
