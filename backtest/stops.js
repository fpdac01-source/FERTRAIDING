/**
 * ¿Qué stop conviene a la estrategia v5 (SPY + media de 200 días)?
 * Compara: sin stop, stop fijo, trailing fijo, trailing por volatilidad (ATR) y freno por caída de cartera.
 * - Datos: SPY diario de Yahoo desde 1994 (ajustado), liquidez remunerada al tipo de las letras a 3 meses (^IRX).
 * - Señal de media al cierre, orden en la apertura siguiente. Los stops se miran con el mínimo del día
 *   (el bot los revisa cada hora), y se vende al precio del stop o a la apertura si abre por debajo.
 * - Tras un stop, espera N días en liquidez antes de volver a seguir la media.
 * - Deslizamiento 0,05 % por operación. Interés compuesto.
 * Uso: NODE_USE_ENV_PROXY=1 node backtest/stops.js
 */
const fs = require('fs');
const path = require('path');

async function fetchDaily(symbol) {
  const cache = path.join(require('os').tmpdir(), `fertraiding-s-${symbol}.json`);
  if (process.env.BT_CACHE && fs.existsSync(cache)) return JSON.parse(fs.readFileSync(cache, 'utf8'));
  const res = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=1d&period1=725846400&period2=${Math.floor(Date.now() / 1000)}&events=div,split`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`Yahoo ${symbol} ${res.status}`);
  const r = (await res.json()).chart.result[0];
  const q = r.indicators.quote[0], adj = r.indicators.adjclose?.[0]?.adjclose || q.close;
  const out = [];
  for (let i = 0; i < r.timestamp.length; i++) {
    if (q.close[i] == null || q.open[i] == null) continue;
    const f = adj[i] / q.close[i];
    out.push({ d: new Date(r.timestamp[i] * 1000).toISOString().slice(0, 10), open: q.open[i] * f, high: q.high[i] * f, low: q.low[i] * f, close: adj[i] });
  }
  fs.writeFileSync(cache, JSON.stringify(out));
  return out;
}

const SLIP = 0.0005;

function simulate(bars, irx, opt, from, to = '9999') {
  const { sl = 0, trail = 0, atrK = 0, maxDD = 0, wait = 5, sma = 200, confirm = 1, band = 0 } = opt;
  // indicadores
  const closes = bars.map(b => b.close);
  const smaArr = closes.map((_, i) => i >= sma - 1 ? closes.slice(i - sma + 1, i + 1).reduce((a, b) => a + b, 0) / sma : NaN);
  const atr = []; let a = 0;
  bars.forEach((b, i) => {
    const tr = i ? Math.max(b.high - b.low, Math.abs(b.high - bars[i - 1].close), Math.abs(b.low - bars[i - 1].close)) : b.high - b.low;
    a = i < 14 ? (a * i + tr) / (i + 1) : (a * 13 + tr) / 14; atr.push(a);
  });
  let eq = 1000, units = 0, cash = 1000, inMkt = false, entry = 0, hwm = 0, stopPx = 0, cooldown = -1, pending = null;
  let peak = 1000, worst = 0, trades = 0, stops = 0, peakForBrake = 1000, daysIn = 0, n = 0;
  for (let i = sma; i < bars.length; i++) {
    const b = bars[i];
    if (b.d < from || b.d >= to) continue;
    n++;
    // liquidez remunerada
    if (!inMkt) cash *= 1 + (irx[b.d] ?? irx.last ?? 0) / 100 / 252;
    // ejecutar orden pendiente en la apertura
    if (pending === 'buy' && !inMkt) { const px = b.open * (1 + SLIP); units = cash / px; cash = 0; inMkt = true; entry = px; hwm = b.open; trades++; stopPx = 0; }
    if (pending === 'sell' && inMkt) { cash = units * b.open * (1 - SLIP); units = 0; inMkt = false; trades++; }
    pending = null;
    // stops intradía
    if (inMkt) {
      const lv = [];
      if (sl > 0) lv.push(entry * (1 - sl));
      if (trail > 0) lv.push(hwm * (1 - trail));
      if (atrK > 0) lv.push(hwm - atrK * atr[i - 1]);
      if (maxDD > 0) lv.push(entry * ((peakForBrake * (1 - maxDD)) / (units * entry))); // precio al que la cartera cae maxDD desde su máximo
      stopPx = lv.length ? Math.max(...lv) : 0;
      if (stopPx > 0 && b.low <= stopPx) {
        const px = Math.min(b.open, stopPx) * (1 - SLIP);
        cash = units * px; units = 0; inMkt = false; trades++; stops++;
        cooldown = i + wait; peakForBrake = cash;
      } else hwm = Math.max(hwm, b.close);
    }
    if (inMkt) daysIn++;
    eq = inMkt ? units * b.close : cash;
    peak = Math.max(peak, eq); worst = Math.max(worst, (peak - eq) / peak);
    peakForBrake = Math.max(peakForBrake, eq);
    // señal de media al cierre (si no estamos en espera)
    let up = true, dn = true;
    for (let k = 0; k < confirm; k++) { const c = bars[i - k].close, m = smaArr[i - k]; if (!(c > m * (1 + band))) up = false; if (!(c < m * (1 - band))) dn = false; }
    if (i > cooldown) {
      if (up && !inMkt) pending = 'buy';
      if (dn && inMkt) pending = 'sell';
    }
  }
  const yrs = n / 252;
  return { anual: +((Math.pow(eq / 1000, 1 / yrs) - 1) * 100).toFixed(2), peorCaida: +(worst * 100).toFixed(1), operaciones: trades, stopsSaltados: stops, final: Math.round(eq), pctTiempoInvertido: +(daysIn / n * 100).toFixed(0) };
}

function buyHold(bars, from, to = '9999') {
  const s = bars.filter(b => b.d >= from && b.d < to);
  let peak = 0, dd = 0;
  for (const b of s) { peak = Math.max(peak, b.close); dd = Math.max(dd, (peak - b.close) / peak); }
  const yrs = s.length / 252;
  return { anual: +((Math.pow(s[s.length - 1].close / s[0].open, 1 / yrs) - 1) * 100).toFixed(2), peorCaida: +(dd * 100).toFixed(1) };
}

(async () => {
  const spy = await fetchDaily('SPY');
  const irxBars = await fetchDaily('^IRX');
  const irx = Object.fromEntries(irxBars.map(b => [b.d, b.close]));
  console.log('SPY', spy[0].d, '→', spy[spy.length - 1].d);
  const variants = {
    'Sin stop (actual)': {},
    'Stop fijo 5 %': { sl: 0.05 }, 'Stop fijo 8 %': { sl: 0.08 }, 'Stop fijo 12 %': { sl: 0.12 },
    'Trailing 5 %': { trail: 0.05 }, 'Trailing 8 %': { trail: 0.08 }, 'Trailing 12 %': { trail: 0.12 },
    'Trailing ATR x2': { atrK: 2 }, 'Trailing ATR x3': { atrK: 3 }, 'Trailing ATR x4': { atrK: 4 }, 'Trailing ATR x5': { atrK: 5 },
    'Freno cartera 10 %': { maxDD: 0.10 }, 'Freno cartera 15 %': { maxDD: 0.15 }, 'Freno cartera 20 %': { maxDD: 0.20 }, 'Freno cartera 25 %': { maxDD: 0.25 }, 'Freno cartera 30 %': { maxDD: 0.30 },
    'Confirmación 2 días': { confirm: 2 }, 'Confirmación 3 días': { confirm: 3 },
    'Margen 1 %': { band: 0.01 }, 'Margen 2 %': { band: 0.02 }, 'Margen 1 % + confirm. 2': { band: 0.01, confirm: 2 }
  };
  const periods = {
    total: ['1995-01-01', '9999'],
    '1995-2010': ['1995-01-01', '2011-01-01'],
    '2011-2026': ['2011-01-01', '9999'],
    '2017-2026': ['2017-10-05', '9999']
  };
  const rows = [];
  const bh = Object.fromEntries(Object.entries(periods).map(([k, [f, t]]) => [k, buyHold(spy, f, t)]));
  rows.push({ variante: 'Comprar y mantener SPY', anual: bh.total.anual, caida: bh.total.peorCaida, ops: 1, stops: 0, a95_10: bh['1995-2010'].anual, c95_10: bh['1995-2010'].peorCaida, a11_26: bh['2011-2026'].anual, c11_26: bh['2011-2026'].peorCaida, a17_26: bh['2017-2026'].anual, c17_26: bh['2017-2026'].peorCaida });
  const full = {};
  for (const [name, o] of Object.entries(variants)) {
    const r = Object.fromEntries(Object.entries(periods).map(([k, [f, t]]) => [k, simulate(spy, irx, o, f, t)]));
    full[name] = r;
    rows.push({ variante: name, anual: r.total.anual, caida: r.total.peorCaida, ops: r.total.operaciones, stops: r.total.stopsSaltados, a95_10: r['1995-2010'].anual, c95_10: r['1995-2010'].peorCaida, a11_26: r['2011-2026'].anual, c11_26: r['2011-2026'].peorCaida, a17_26: r['2017-2026'].anual, c17_26: r['2017-2026'].peorCaida });
  }
  console.table(rows);
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'stops_results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), periods, rows, full }, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
