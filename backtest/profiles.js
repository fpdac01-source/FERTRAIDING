/**
 * Perfiles de riesgo para el bot v5 (filtro de media + refugio en liquidez).
 * Candidatos: distinto % invertido y distinto activo (SPY o QQQ), siempre con la media de 200 días,
 * confirmación de 2 cierres y freno de cartera, igual que el bot.
 * Datos Yahoo diarios ajustados desde 1999 (QQQ existe desde marzo 1999); liquidez al tipo de ^IRX.
 * Uso: NODE_USE_ENV_PROXY=1 node backtest/profiles.js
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

// w = parte invertida en el activo cuando hay tendencia; el resto (y todo cuando no la hay) en liquidez.
function simulate(bars, irx, { w = 1, sma = 200, confirm = 2, brake = 0.25, wait = 4, filter = true }, from, to = '9999') {
  const closes = bars.map(b => b.close);
  const smaArr = []; let sum = 0;
  closes.forEach((c, i) => { sum += c; if (i >= sma) sum -= closes[i - sma]; smaArr.push(i >= sma - 1 ? sum / sma : NaN); });
  let cash = 1000, units = 0, pending = null, cooldown = -1, peak = 1000, worst = 0, n = 0, trades = 0;
  let eq = 1000, brakePeak = 1000, worstYear = 0, yearStart = 1000, curYear = null;
  for (let i = sma + confirm; i < bars.length; i++) {
    const b = bars[i];
    if (b.d < from || b.d >= to) continue;
    n++;
    const y = b.d.slice(0, 4);
    if (y !== curYear) { if (curYear) worstYear = Math.min(worstYear, eq / yearStart - 1); curYear = y; yearStart = eq; }
    cash *= 1 + (irx[b.d] ?? 0) / 100 / 252;
    if (pending !== null) {
      const value = cash + units * b.open;
      const targetUnits = (value * pending) / b.open;
      const tradeVal = Math.abs(targetUnits - units) * b.open;
      if (tradeVal > 1) { trades++; cash -= (targetUnits - units) * b.open + tradeVal * SLIP; units = targetUnits; }
      pending = null;
    }
    // freno de cartera (intradía con el mínimo)
    if (brake > 0 && units > 0) {
      const lowVal = cash + units * b.low;
      if (lowVal <= brakePeak * (1 - brake)) {
        const px = Math.min(b.open, (brakePeak * (1 - brake) - cash) / units);
        cash += units * px * (1 - SLIP); units = 0; trades++; cooldown = i + wait; brakePeak = cash;
      }
    }
    eq = cash + units * b.close;
    peak = Math.max(peak, eq); worst = Math.max(worst, (peak - eq) / peak); brakePeak = Math.max(brakePeak, eq);
    if (i <= cooldown) continue;
    let up = true, dn = true;
    for (let k = 0; k < confirm; k++) { const c = closes[i - k], m = smaArr[i - k]; if (!(c > m)) up = false; if (!(c < m)) dn = false; }
    const invested = units > 0;
    if (!filter) { if (!invested) pending = w; }
    else if (up && !invested) pending = w;
    else if (dn && invested) pending = 0;
  }
  worstYear = Math.min(worstYear, eq / yearStart - 1);
  const yrs = n / 252;
  return { anual: +((Math.pow(eq / 1000, 1 / yrs) - 1) * 100).toFixed(1), peorCaida: +(worst * 100).toFixed(1), peorAno: +(worstYear * 100).toFixed(1), final: Math.round(eq), ops: trades };
}

(async () => {
  const data = { SPY: await fetchDaily('SPY'), QQQ: await fetchDaily('QQQ') };
  const irx = Object.fromEntries((await fetchDaily('^IRX')).map(b => [b.d, b.close]));
  const candidates = {
    'SPY 50 % + filtro': ['SPY', { w: 0.5 }],
    'SPY 60 % + filtro': ['SPY', { w: 0.6 }],
    'SPY 100 % + filtro (actual)': ['SPY', { w: 1 }],
    'QQQ 100 % + filtro': ['QQQ', { w: 1 }],
    'QQQ 100 % + filtro, freno 35 %': ['QQQ', { w: 1, brake: 0.35 }],
    'SPY comprar y mantener': ['SPY', { w: 1, filter: false, brake: 0 }],
    'QQQ comprar y mantener': ['QQQ', { w: 1, filter: false, brake: 0 }]
  };
  const periods = { '2000-2026': ['2000-01-01', '9999'], '2000-2012': ['2000-01-01', '2013-01-01'], '2013-2026': ['2013-01-01', '9999'] };
  const rows = [];
  for (const [name, [sym, o]] of Object.entries(candidates)) {
    const r = Object.fromEntries(Object.entries(periods).map(([k, [f, t]]) => [k, simulate(data[sym], irx, o, f, t)]));
    rows.push({ candidato: name, anual: r['2000-2026'].anual, peorCaida: r['2000-2026'].peorCaida, peorAno: r['2000-2026'].peorAno, final1000: r['2000-2026'].final, ops: r['2000-2026'].ops, a00_12: r['2000-2012'].anual, c00_12: r['2000-2012'].peorCaida, a13_26: r['2013-2026'].anual, c13_26: r['2013-2026'].peorCaida });
  }
  console.table(rows);
  fs.mkdirSync(path.join(__dirname, 'results'), { recursive: true });
  fs.writeFileSync(path.join(__dirname, 'results', 'profiles_results.json'), JSON.stringify({ generatedAt: new Date().toISOString(), periods, rows }, null, 2));
})().catch(e => { console.error(e); process.exit(1); });
