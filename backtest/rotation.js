/**
 * Backtest de dos alternativas "con más base" frente a comprar y mantener SPY.
 * 1) Rotación mensual por momentum entre 18 ETFs amplios (lista fija, sin elegir ganadoras a posteriori).
 * 2) SPY con filtro de tendencia: invertido si cierra sobre su SMA200, en liquidez si cierra por debajo.
 * La liquidez se invierte en BIL (letras del Tesoro a 1-3 meses).
 * Señal al cierre, ejecución en la apertura siguiente; interés compuesto; deslizamiento 0,05 % por lado.
 * Periodo común con backtest/daily.js: 2017-10-05 → hoy, mitades separadas en 2022-05-10.
 * Uso: NODE_USE_ENV_PROXY=1 node backtest/rotation.js
 */
const fs = require('fs');
const path = require('path');

const UNIVERSE = ['SPY', 'QQQ', 'IWM', 'EFA', 'EEM', 'TLT', 'IEF', 'GLD', 'VNQ',
  'XLK', 'XLF', 'XLE', 'XLV', 'XLI', 'XLY', 'XLP', 'XLU', 'XLB'];
const START = '2017-10-05', MID = '2022-05-10';
const INITIAL = 1000, SLIP = 0.0005;

async function fetchDaily(symbol) {
  const cache = path.join(require('os').tmpdir(), `fertraiding-r-${symbol}.json`);
  if (process.env.BT_CACHE && fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1d&range=11y&events=div,split`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo ${symbol} ${res.status}`);
  const r = (await res.json()).chart.result[0];
  const q = r.indicators.quote[0], adj = r.indicators.adjclose?.[0]?.adjclose || q.close;
  const bars = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.close[i] == null || q.open[i] == null) continue;
    const f = adj[i] / q.close[i];
    bars.push({ d: new Date(r.timestamp[i] * 1000).toISOString().slice(0, 10), open: q.open[i] * f, close: adj[i] });
  }
  fs.writeFileSync(cache, JSON.stringify(bars));
  return bars;
}

// Motor genérico: targetFn(dayIndex) devuelve {símbolo: peso} o null (sin cambios). Rebalanceo en la apertura siguiente.
function run(data, dates, targetFn, from, to = '9999') {
  let cash = INITIAL, hold = {}, pending = null, peak = INITIAL, dd = 0, trades = 0, costs = 0, eq = INITIAL;
  const days = dates.map((d, i) => [d, i]).filter(([d]) => d >= from && d < to);
  const px = (s, d, k) => data[s].by[d]?.[k];
  for (const [d, i] of days) {
    if (pending) {
      const value = cash + Object.entries(hold).reduce((a, [s, q]) => a + q * (px(s, d, 'open') ?? data[s].last), 0);
      const next = {};
      for (const [s, w] of Object.entries(pending)) { const p = px(s, d, 'open'); if (p) next[s] = (value * w) / p; }
      let dayCost = 0;
      for (const s of new Set([...Object.keys(hold), ...Object.keys(next)])) {
        const p = px(s, d, 'open') ?? data[s].last;
        const tradeVal = Math.abs(((next[s] || 0) - (hold[s] || 0)) * p);
        if (tradeVal > 0.01) { trades++; dayCost += tradeVal * SLIP; }
      }
      const invested = Object.entries(next).reduce((a, [s, q]) => a + q * px(s, d, 'open'), 0);
      costs += dayCost;
      cash = value - invested - dayCost;
      hold = next;
      pending = null;
    }
    for (const s of Object.keys(hold)) if (px(s, d, 'close')) data[s].last = px(s, d, 'close');
    eq = cash + Object.entries(hold).reduce((a, [s, q]) => a + q * data[s].last, 0);
    peak = Math.max(peak, eq); dd = Math.max(dd, (peak - eq) / peak);
    const t = targetFn(i, d); if (t) pending = t;
  }
  const yrs = (Date.parse(days[days.length - 1][0]) - Date.parse(days[0][0])) / 3.156e10;
  return { final: +eq.toFixed(0), anualPct: +((Math.pow(eq / INITIAL, 1 / yrs) - 1) * 100).toFixed(1), maxDDPct: +(dd * 100).toFixed(1), operaciones: trades, costes: +costs.toFixed(2) };
}

(async () => {
  const data = {};
  for (const s of [...UNIVERSE, 'BIL']) {
    const bars = await fetchDaily(s);
    data[s] = { bars, by: Object.fromEntries(bars.map(b => [b.d, b])), idx: Object.fromEntries(bars.map((b, i) => [b.d, i])) };
  }
  const dates = data.SPY.bars.map(b => b.d);
  console.log('Datos', dates[0], '→', dates[dates.length - 1], UNIVERSE.length, 'ETFs');
  const close = (s, d) => data[s].by[d]?.close;
  const isMonthEnd = (i) => i + 1 < dates.length ? dates[i + 1].slice(0, 7) !== dates[i].slice(0, 7) : false;
  const sma = (s, i, n) => { let a = 0; for (let k = i - n + 1; k <= i; k++) a += close(s, dates[k]); return a / n; };

  // Momentum: rentabilidad 12 meses saltando el último mes (12-1), top N con momentum > 0; si no, liquidez.
  const momentum = (topN, lookback = 252, skip = 21) => (i, d) => {
    if (!isMonthEnd(i) || i < lookback) return null;
    const ranks = UNIVERSE.map(s => ({ s, m: close(s, dates[i - skip]) / close(s, dates[i - lookback]) - 1 }))
      .filter(x => Number.isFinite(x.m)).sort((a, b) => b.m - a.m);
    const pick = ranks.slice(0, topN).filter(x => x.m > 0);
    const w = Object.fromEntries(pick.map(x => [x.s, 1 / topN]));
    if (pick.length < topN) w.BIL = (topN - pick.length) / topN; // la liquidez va a letras del Tesoro (BIL)
    return w;
  };
  const buyHold = (s) => (i, d) => (d === START ? { [s]: 1 } : null);
  const smaFilter = (monthly) => (i) => {
    if (i < 200 || (monthly && !isMonthEnd(i))) return null;
    return close('SPY', dates[i]) > sma('SPY', i, 200) ? { SPY: 1 } : { BIL: 1 }; // fuera = letras del Tesoro
  };
  // Para "mitades" el comprar-y-mantener debe comprar el primer día de cada tramo
  const bhFrom = (s, from) => (i, d) => (d === dates.find(x => x >= from) ? { [s]: 1 } : null);

  const strategies = {
    'Comprar y mantener SPY': (from) => bhFrom('SPY', from),
    'SPY con filtro SMA200 (diario)': () => smaFilter(false),
    'SPY con filtro SMA200 (fin de mes)': () => smaFilter(true),
    'Rotación momentum top 3 de 18 ETFs': () => momentum(3),
    'Rotación momentum top 5 de 18 ETFs': () => momentum(5)
  };
  const rows = [];
  for (const [name, mk] of Object.entries(strategies)) {
    const all = run(data, dates, mk(START), START);
    const h1 = run(data, dates, mk(START), START, MID);
    const h2 = run(data, dates, mk(MID), MID);
    rows.push({ estrategia: name, final: all.final, anual: all.anualPct, peorCaida: all.maxDDPct, ops: all.operaciones, m1Anual: h1.anualPct, m1Caida: h1.maxDDPct, m2Anual: h2.anualPct, m2Caida: h2.maxDDPct });
  }
  // Bot diario solo largos (de daily.js, mismo periodo)
  try {
    const dr = require('./results/daily_results.json').detail.actual_diaria;
    rows.push({ estrategia: 'Bot actual en diario, solo largos (daily.js)', final: Math.round(dr.solo_largos.final), anual: dr.solo_largos.anualPct, peorCaida: dr.solo_largos.maxDDPct, ops: dr.solo_largos.trades, m1Anual: dr.largos_mitad1?.anualPct, m1Caida: dr.largos_mitad1?.maxDDPct, m2Anual: dr.largos_mitad2?.anualPct, m2Caida: dr.largos_mitad2?.maxDDPct });
  } catch {}
  console.table(rows);
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'rotation_results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), period: { START, MID, to: dates[dates.length - 1] }, universe: UNIVERSE, slippage: SLIP, rows }, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
