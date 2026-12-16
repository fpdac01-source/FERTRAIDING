/**
 * Backtest con velas DIARIAS solo en acciones (FERTRAIDING).
 * - Datos: Yahoo Finance diario (ajustado por splits y dividendos), ~10 años.
 * - Señal al cierre del día; la orden se ejecuta en la APERTURA del día siguiente (realista).
 * - Interés compuesto: cada posición = equidad actual / máximo de posiciones.
 * - Costes: deslizamiento 0,05 % por lado (acciones sin comisión en Alpaca) + préstamo 0,3 %/año en cortos.
 * - Stop de protección diario: se mira el mínimo/máximo del día (no solo el cierre).
 * Uso: NODE_USE_ENV_PROXY=1 node backtest/daily.js [--years 10]
 */
const fs = require('fs');
const path = require('path');

const args = process.argv.slice(2);
const YEARS = Number(args[args.indexOf('--years') + 1]) || 10;
const SYMBOLS = ['NVDA', 'AAPL', 'MSFT', 'AMZN', 'META', 'TSLA', 'SPY', 'QQQ'];
const INITIAL = 1000;
const MAX_POS = 4;
const SLIP = 0.0005;
const BORROW_YEAR = 0.003;
const STOP_PCT = 0.08; // stop de catástrofe 8 % (las velas diarias se mueven mucho más que las de 15 min)

async function fetchDaily(symbol) {
  const cache = path.join(require('os').tmpdir(), `fertraiding-d-${symbol}-${YEARS}.json`);
  if (process.env.BT_CACHE && fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=${YEARS}y&events=div,split`;
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo ${res.status}`);
  const r = (await res.json()).chart.result[0];
  const q = r.indicators.quote[0], adj = r.indicators.adjclose?.[0]?.adjclose || q.close;
  const bars = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.close[i] == null || q.open[i] == null) continue;
    const f = adj[i] / q.close[i];
    bars.push({ d: new Date(r.timestamp[i] * 1000).toISOString().slice(0, 10), open: q.open[i] * f, high: q.high[i] * f, low: q.low[i] * f, close: adj[i] });
  }
  fs.writeFileSync(cache, JSON.stringify(bars));
  return bars;
}

// ---------- Indicadores (series completas) ----------
function emaS(v, p) { const k = 2 / (p + 1); const o = []; v.forEach((x, i) => o.push(i ? x * k + o[i - 1] * (1 - k) : x)); return o; }
function smaS(v, p) { const o = []; let s = 0; v.forEach((x, i) => { s += x; if (i >= p) s -= v[i - p]; o.push(i >= p - 1 ? s / p : NaN); }); return o; }
function rsiS(v, p) { // Wilder
  const o = new Array(v.length).fill(50); let g = 0, l = 0;
  for (let i = 1; i < v.length; i++) {
    const d = v[i] - v[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= p) { g += up / p; l += dn / p; } else { g = (g * (p - 1) + up) / p; l = (l * (p - 1) + dn) / p; }
    if (i >= p) o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return o;
}
function prep(bars) {
  const c = bars.map(b => b.close);
  return { e9: emaS(c, 9), e21: emaS(c, 21), e50: emaS(c, 50), s5: smaS(c, 5), s50: smaS(c, 50), s200: smaS(c, 200), rsi14: rsiS(c, 14), rsi2: rsiS(c, 2) };
}

// ---------- Estrategias: devuelven {long:'BUY'|'SELL'|'HOLD', short:'SHORT'|'COVER'|'HOLD'} ----------
const STRATS = {
  actual_diaria: {
    label: 'La lógica actual del bot (EMA9/21/50 + RSI 53-68) en velas diarias, con filtro SMA200',
    f(b, I, i) {
      const c = b[i].close, up = c > I.s200[i], dn = c < I.s200[i];
      return {
        long: up && c > I.e50[i] && I.e50[i] >= I.e50[i - 3] && I.e9[i] > I.e21[i] && I.rsi14[i] >= 53 && I.rsi14[i] <= 68 ? 'BUY'
          : (I.e9[i] < I.e21[i] && I.rsi14[i] < 45) || c < I.e50[i] * 0.992 ? 'SELL' : 'HOLD',
        short: dn && c < I.e50[i] && I.e50[i] <= I.e50[i - 3] && I.e9[i] < I.e21[i] && I.rsi14[i] <= 47 && I.rsi14[i] >= 32 ? 'SHORT'
          : (I.e9[i] > I.e21[i] && I.rsi14[i] > 55) || c > I.e50[i] * 1.008 ? 'COVER' : 'HOLD'
      };
    }
  },
  ruptura_20d: {
    label: 'Ruptura del máximo de 20 días (salida en mínimo de 10 días), con filtro SMA200',
    f(b, I, i) {
      const c = b[i].close;
      const hi20 = Math.max(...b.slice(i - 20, i).map(x => x.high)), lo20 = Math.min(...b.slice(i - 20, i).map(x => x.low));
      const lo10 = Math.min(...b.slice(i - 10, i).map(x => x.low)), hi10 = Math.max(...b.slice(i - 10, i).map(x => x.high));
      return {
        long: c > hi20 && c > I.s200[i] ? 'BUY' : c < lo10 ? 'SELL' : 'HOLD',
        short: c < lo20 && c < I.s200[i] ? 'SHORT' : c > hi10 ? 'COVER' : 'HOLD'
      };
    }
  },
  rsi2_reversion: {
    label: 'Reversión a la media RSI(2): compra caídas fuertes en tendencia alcista (SMA200), vende al cerrar sobre SMA5',
    f(b, I, i) {
      const c = b[i].close;
      return {
        long: c > I.s200[i] && I.rsi2[i] < 10 ? 'BUY' : c > I.s5[i] ? 'SELL' : 'HOLD',
        short: c < I.s200[i] && I.rsi2[i] > 90 ? 'SHORT' : c < I.s5[i] ? 'COVER' : 'HOLD'
      };
    }
  },
  tendencia_50_200: {
    label: 'Seguir la tendencia: dentro si SMA50 > SMA200 y precio > SMA50',
    f(b, I, i) {
      const c = b[i].close;
      return {
        long: I.s50[i] > I.s200[i] && c > I.s50[i] ? 'BUY' : I.s50[i] < I.s200[i] || c < I.s50[i] * 0.97 ? 'SELL' : 'HOLD',
        short: I.s50[i] < I.s200[i] && c < I.s50[i] ? 'SHORT' : I.s50[i] > I.s200[i] || c > I.s50[i] * 1.03 ? 'COVER' : 'HOLD'
      };
    }
  }
};

function simulate(data, dates, strat, { shorts, costs = true, from = '', to = '9999' }) {
  const slip = costs ? SLIP : 0;
  let cash = INITIAL, peak = INITIAL, maxDD = 0;
  const pos = {}; const trades = []; let feeSum = 0; const pending = {};
  const ds = dates.filter(d => d >= from && d < to);
  const val = (p, px) => p.side === 'L' ? p.qty * px : p.notional + (p.entry - px) * p.qty;
  const equity = (dIdx) => cash + Object.entries(pos).reduce((s, [sym, p]) => s + val(p, data[sym].byDate[dIdx]?.close ?? p.last), 0);
  const close = (sym, p, px, why, d) => {
    const ex = p.side === 'L' ? px * (1 - slip) : px * (1 + slip);
    const gross = p.side === 'L' ? p.qty * ex - p.notional : (p.entry - ex) * p.qty;
    const borrow = p.side === 'S' && costs ? p.notional * BORROW_YEAR * ((Date.parse(d) - Date.parse(p.opened)) / 3.156e10) : 0;
    feeSum += borrow + Math.abs(p.qty * px * slip);
    cash += p.notional + gross - borrow;
    trades.push({ sym, side: p.side, pnl: gross - borrow, pct: (gross - borrow) / p.notional * 100, why, opened: p.opened, closed: d });
    delete pos[sym];
  };
  for (const d of ds) {
    // 1) Ejecutar en la apertura las órdenes decididas ayer
    for (const [sym, o] of Object.entries(pending)) {
      const bar = data[sym].byDate[d]; if (!bar) continue;
      if (o.type === 'exit' && pos[sym]) close(sym, pos[sym], bar.open, o.why, d);
      if (o.type === 'entry' && !pos[sym] && Object.keys(pos).length < MAX_POS) {
        const eq = equity(d);
        const notional = Math.min(cash, eq / MAX_POS);
        if (notional >= 10) {
          const entry = o.side === 'L' ? bar.open * (1 + slip) : bar.open * (1 - slip);
          feeSum += notional * slip;
          pos[sym] = { side: o.side, entry, qty: notional / entry, notional, opened: d, last: bar.open };
          cash -= notional;
        }
      }
      delete pending[sym];
    }
    // 2) Stop de protección intradía
    for (const [sym, p] of Object.entries(pos)) {
      const bar = data[sym].byDate[d]; if (!bar) continue;
      const stop = p.side === 'L' ? p.entry * (1 - STOP_PCT) : p.entry * (1 + STOP_PCT);
      if (p.side === 'L' && bar.low <= stop) close(sym, p, Math.min(stop, bar.open), 'STOP', d);
      else if (p.side === 'S' && bar.high >= stop) close(sym, p, Math.max(stop, bar.open), 'STOP', d);
      else p.last = bar.close;
    }
    // 3) Señales al cierre -> órdenes para mañana
    const cands = [];
    for (const sym of SYMBOLS) {
      const D = data[sym]; const i = D.idx[d]; if (i == null || i < 200) continue;
      const s = strat.f(D.bars, D.I, i);
      const p = pos[sym];
      if (p) {
        if ((p.side === 'L' && s.long === 'SELL') || (p.side === 'S' && s.short === 'COVER')) pending[sym] = { type: 'exit', why: 'SEÑAL' };
      } else if (s.long === 'BUY') cands.push({ sym, side: 'L', m: D.I.rsi14[i] });
      else if (shorts && s.short === 'SHORT') cands.push({ sym, side: 'S', m: 100 - D.I.rsi14[i] });
    }
    cands.sort((a, b) => b.m - a.m);
    let free = MAX_POS - Object.keys(pos).length + Object.values(pending).filter(o => o.type === 'exit').length;
    for (const c of cands) { if (free-- <= 0) break; pending[c.sym] = { type: 'entry', side: c.side }; }
    const eq = equity(d); peak = Math.max(peak, eq); maxDD = Math.max(maxDD, (peak - eq) / peak);
  }
  const last = ds[ds.length - 1];
  const fin = equity(last);
  const yrs = (Date.parse(last) - Date.parse(ds[0])) / 3.156e10;
  const wins = trades.filter(t => t.pnl > 0), loss = trades.filter(t => t.pnl <= 0);
  const sum = a => a.reduce((s, t) => s + t.pnl, 0);
  return {
    final: +fin.toFixed(2), retPct: +((fin / INITIAL - 1) * 100).toFixed(1),
    anualPct: +((Math.pow(fin / INITIAL, 1 / yrs) - 1) * 100).toFixed(1),
    maxDDPct: +(maxDD * 100).toFixed(1), trades: trades.length,
    winPct: trades.length ? +(wins.length / trades.length * 100).toFixed(1) : 0,
    pf: loss.length ? +(sum(wins) / -sum(loss)).toFixed(2) : null,
    shortsPnl: +sum(trades.filter(t => t.side === 'S')).toFixed(2), costs: +feeSum.toFixed(2)
  };
}

function buyHold(data, dates, syms, from = '', to = '9999') {
  const ds = dates.filter(d => d >= from && d < to); let peak = 0, dd = 0, v;
  const first = ds.find(d => d >= dates[200]) || ds[0];
  const ds2 = ds.filter(d => d >= first);
  for (const d of ds2) {
    v = syms.reduce((s, sym) => s + (INITIAL / syms.length) * (data[sym].byDate[d]?.close ?? 0) / data[sym].byDate[first].close, 0);
    peak = Math.max(peak, v); dd = Math.max(dd, (peak - v) / peak);
  }
  const yrs = (Date.parse(ds2[ds2.length - 1]) - Date.parse(first)) / 3.156e10;
  return { retPct: +((v / INITIAL - 1) * 100).toFixed(1), anualPct: +((Math.pow(v / INITIAL, 1 / yrs) - 1) * 100).toFixed(1), maxDDPct: +(dd * 100).toFixed(1) };
}

(async () => {
  const data = {};
  for (const s of SYMBOLS) {
    const bars = await fetchDaily(s);
    data[s] = { bars, I: prep(bars), idx: Object.fromEntries(bars.map((b, i) => [b.d, i])), byDate: Object.fromEntries(bars.map(b => [b.d, b])) };
    console.log(s, bars.length, bars[0].d, '→', bars[bars.length - 1].d);
  }
  const dates = [...new Set(Object.values(data).flatMap(x => x.bars.map(b => b.d)))].sort();
  const start = dates[200]; // las primeras 200 sesiones calientan la SMA200
  const mid = dates[200 + Math.floor((dates.length - 200) / 2)];
  const rows = [], detail = {};
  for (const [name, st] of Object.entries(STRATS)) {
    const r = {
      largos_y_cortos: simulate(data, dates, st, { shorts: true, from: start }),
      solo_largos: simulate(data, dates, st, { shorts: false, from: start }),
      sin_costes: simulate(data, dates, st, { shorts: true, costs: false, from: start }),
      mitad1: simulate(data, dates, st, { shorts: true, from: start, to: mid }),
      mitad2: simulate(data, dates, st, { shorts: true, from: mid }),
      largos_mitad1: simulate(data, dates, st, { shorts: false, from: start, to: mid }),
      largos_mitad2: simulate(data, dates, st, { shorts: false, from: mid })
    };
    detail[name] = { label: st.label, ...r };
    const m = r.largos_y_cortos;
    rows.push({ estrategia: name, final: m.final, anual: m.anualPct, maxCaida: m.maxDDPct, ops: m.trades, acierto: m.winPct, pf: m.pf, cortosPnl: m.shortsPnl, soloLargosAnual: r.solo_largos.anualPct, soloLargosCaida: r.solo_largos.maxDDPct, mitad1Anual: r.mitad1.anualPct, mitad2Anual: r.mitad2.anualPct, largosM1: r.largos_mitad1.anualPct, largosM2: r.largos_mitad2.anualPct, largosM2Caida: r.largos_mitad2.maxDDPct });
  }
  const bench = {
    SPY: buyHold(data, dates, ['SPY'], start), SPY_mitad1: buyHold(data, dates, ['SPY'], start, mid), SPY_mitad2: buyHold(data, dates, ['SPY'], mid),
    las_8_a_partes_iguales: buyHold(data, dates, SYMBOLS, start)
  };
  console.table(rows);
  console.log('Comprar y mantener:', JSON.stringify(bench));
  const out = { generatedAt: new Date().toISOString(), period: { from: start, mid, to: dates[dates.length - 1] }, assumptions: { INITIAL, MAX_POS, SLIP, BORROW_YEAR, STOP_PCT, execution: 'señal al cierre, orden en la apertura siguiente' }, summary: rows, benchmarks: bench, detail };
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'daily_results.json'), JSON.stringify(out, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
