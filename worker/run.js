/**
 * FERTRAIDING v5.2.0 - SPY con filtro de tendencia (media de 200 días) y riesgo configurable en config.json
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

const VERSION = '5.2.0';
const DATA_DIR = path.join(__dirname, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const LOGS_FILE = path.join(DATA_DIR, 'logs.json');

const CONFIG = {
  alpacaKey: (process.env.ALPACA_API_KEY || process.env.APCA_API_KEY_ID || '').trim(),
  alpacaSecret: (process.env.ALPACA_SECRET_KEY || process.env.APCA_API_SECRET_KEY || '').trim(),
  alpacaPaper: (process.env.ALPACA_PAPER || 'true').toLowerCase() === 'true',
  forceRun: (process.env.ALLOW_AFTER_HOURS_EXEC || 'false').toLowerCase() === 'true',
  initialCapital: 1000,
  slippagePct: 0.0005
};

// ---------- Parámetros de riesgo editables (config.json en la raíz del repo) ----------
const USER_CONFIG_FILE = path.join(__dirname, '..', 'config.json');
// Perfiles de riesgo (elegidos con backtest/profiles.js, 2000-2026). "personalizado" usa los valores sueltos de config.json.
const PROFILES = {
  bajo: { activoRiesgo: 'SPY', activoRefugio: 'BIL', porcentajeInvertido: 50, periodoMedia: 200, diasConfirmacion: 2, margenMediaPct: 0, stopLossPct: 0, trailingStopPct: 0, maxCaidaCarteraPct: 25, diasEsperaTrasStop: 5 },
  medio: { activoRiesgo: 'SPY', activoRefugio: 'BIL', porcentajeInvertido: 100, periodoMedia: 200, diasConfirmacion: 2, margenMediaPct: 0, stopLossPct: 0, trailingStopPct: 0, maxCaidaCarteraPct: 25, diasEsperaTrasStop: 5 },
  alto: { activoRiesgo: 'QQQ', activoRefugio: 'BIL', porcentajeInvertido: 100, periodoMedia: 200, diasConfirmacion: 2, margenMediaPct: 0, stopLossPct: 0, trailingStopPct: 0, maxCaidaCarteraPct: 35, diasEsperaTrasStop: 5 }
};

const RULES = {
  botActivo: { def: true, type: 'bool' },
  activoRiesgo: { def: 'SPY', type: 'symbol' },
  activoRefugio: { def: 'BIL', type: 'symbol' },
  porcentajeInvertido: { def: 100, min: 0, max: 100 },
  periodoMedia: { def: 200, min: 20, max: 400, int: true },
  diasConfirmacion: { def: 2, min: 1, max: 10, int: true },
  margenMediaPct: { def: 0, min: 0, max: 5 },
  stopLossPct: { def: 0, min: 0, max: 50 },
  trailingStopPct: { def: 0, min: 0, max: 50 },
  maxCaidaCarteraPct: { def: 25, min: 0, max: 90 },
  diasEsperaTrasStop: { def: 5, min: 0, max: 60, int: true }
};

function loadUserConfig(logs) {
  const raw = loadJSON(USER_CONFIG_FILE, null);
  if (!raw) addLog(logs, 'WARN', 'CONFIG', 'No se pudo leer config.json; se usan los valores por defecto');
  const cfg = {};
  for (const [k, r] of Object.entries(RULES)) {
    const v = raw?.[k];
    let ok = false;
    if (v !== undefined) {
      if (r.type === 'bool') ok = typeof v === 'boolean';
      else if (r.type === 'symbol') ok = typeof v === 'string' && /^[A-Z.]{1,6}$/.test(v);
      else ok = typeof v === 'number' && Number.isFinite(v) && v >= r.min && v <= r.max && (!r.int || Number.isInteger(v));
    }
    cfg[k] = ok ? v : r.def;
    if (v !== undefined && !ok) addLog(logs, 'WARN', 'CONFIG', `Valor no válido en ${k} (${JSON.stringify(v)}); se usa ${JSON.stringify(r.def)}`);
  }
  const perfil = typeof raw?.perfilRiesgo === 'string' ? raw.perfilRiesgo.toLowerCase() : 'medio';
  if (PROFILES[perfil]) {
    Object.assign(cfg, PROFILES[perfil]);
    cfg.perfilRiesgo = perfil;
  } else if (perfil === 'personalizado') {
    cfg.perfilRiesgo = 'personalizado';
  } else {
    addLog(logs, 'WARN', 'CONFIG', `perfilRiesgo no válido (${JSON.stringify(raw?.perfilRiesgo)}); se usa "medio"`);
    Object.assign(cfg, PROFILES.medio);
    cfg.perfilRiesgo = 'medio';
  }
  if (cfg.activoRiesgo === cfg.activoRefugio) {
    addLog(logs, 'WARN', 'CONFIG', 'activoRiesgo y activoRefugio son iguales; se usan SPY y BIL');
    cfg.activoRiesgo = 'SPY'; cfg.activoRefugio = 'BIL';
  }
  return cfg;
}

function addDays(dateStr, n) {
  const d = new Date(dateStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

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
  const cfg = loadUserConfig(logs);
  const RISK = cfg.activoRiesgo, SAFE = cfg.activoRefugio;

  // Migración desde v4.x
  const migrating = !String(prev.version || '').startsWith('5.');
  const legacyOpen = migrating && Array.isArray(prev.positions) ? prev.positions : [];
  if (legacyOpen.length) {
    addLog(logs, 'ERROR', 'SYSTEM', 'Hay posiciones de la versión anterior abiertas; ciérralas antes de pasar a v5 (no se toca nada).');
    saveJSON(LOGS_FILE, logs);
    return;
  }

  const state = {
    version: VERSION,
    strategy: 'TENDENCIA_MEDIA',
    lastRun: nowIso,
    updatedAt: nowIso,
    marketStatus: market,
    config: cfg,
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
    cooldownUntil: prev.cooldownUntil ?? null,
    lastStop: prev.lastStop ?? null,
    positions: migrating ? [] : (Array.isArray(prev.positions) ? prev.positions : []),
    closedTrades: Array.isArray(prev.closedTrades) ? prev.closedTrades : [],
    signals: [],
    quotes: {}
  };
  if (migrating) addLog(logs, 'INFO', 'SYSTEM', `Migración a v${VERSION} (cartera ${state.cash.toFixed(2)})`);

  // 1) Datos
  let risk, safe;
  try {
    [risk, safe] = await Promise.all([fetchDailyCloses(RISK, market.etDate), fetchDailyCloses(SAFE, market.etDate)]);
  } catch (err) {
    addLog(logs, 'ERROR', 'SYSTEM', 'Sin datos de mercado; no se opera en este ciclo', { error: err.message });
    saveJSON(STATE_FILE, { ...prev, lastRun: nowIso, marketStatus: market });
    saveJSON(LOGS_FILE, logs);
    return;
  }
  const N = cfg.periodoMedia;
  if (risk.closed.length < N + cfg.diasConfirmacion) {
    addLog(logs, 'ERROR', RISK, `Solo ${risk.closed.length} cierres diarios; hacen falta ${N + cfg.diasConfirmacion}`);
    saveJSON(LOGS_FILE, logs);
    return;
  }
  const closes = risk.closed.map(b => b.close);
  const smaAt = (end) => closes.slice(end - N, end).reduce((a, b) => a + b, 0) / N; // media de los N cierres hasta end (excl.)
  const sma = smaAt(closes.length);
  const lastClose = closes[closes.length - 1];
  const band = cfg.margenMediaPct / 100;
  // Señal con confirmación: los últimos K cierres por encima (o por debajo) de la media ± margen
  let aboveAll = true, belowAll = true;
  for (let k = 0; k < cfg.diasConfirmacion; k++) {
    const end = closes.length - k;
    const m = smaAt(end), c = closes[end - 1];
    if (!(c > m * (1 + band))) aboveAll = false;
    if (!(c < m * (1 - band))) belowAll = false;
  }
  const prevRegime = state.regime;
  let regime = aboveAll ? 'RIESGO' : belowAll ? 'REFUGIO' : (prevRegime || (lastClose > sma ? 'RIESGO' : 'REFUGIO'));
  const distPct = (lastClose / sma - 1) * 100;
  const prices = { [RISK]: risk.livePrice, [SAFE]: safe.livePrice };
  for (const [sym, d] of [[RISK, risk], [SAFE, safe]]) {
    state.quotes[sym] = {
      price: Number(d.livePrice.toFixed(2)),
      changePct: d.prevClose ? Number(((d.livePrice / d.prevClose - 1) * 100).toFixed(2)) : 0,
      assetClass: 'STOCK', source: 'YAHOO_FINANCE', updatedAt: nowIso
    };
  }

  // 2) Valorar la cartera y actualizar máximos
  const valueNow = () => state.cash + state.positions.reduce((a, p) => a + p.qty * (prices[p.symbol] ?? p.entryPrice), 0);
  for (const p of state.positions) p.highWaterMark = Math.max(Number(p.highWaterMark || p.entryPrice), prices[p.symbol] ?? 0);
  const eqNow = valueNow();
  state.peakEquity = Math.max(state.peakEquity, eqNow);
  const ddNowPct = state.peakEquity > 0 ? (state.peakEquity - eqNow) / state.peakEquity * 100 : 0;

  // 3) Stops (se comprueban en cada ejecución dentro del horario)
  const inWindow = market.isOptimalWindow || CONFIG.forceRun;
  const inCooldown = state.cooldownUntil && market.etDate < state.cooldownUntil;
  let stopReason = null;
  const riskPos = state.positions.find(p => p.symbol === RISK);
  if (inWindow && riskPos) {
    const px = prices[RISK];
    if (cfg.stopLossPct > 0 && px <= riskPos.entryPrice * (1 - cfg.stopLossPct / 100)) stopReason = `STOP_LOSS ${cfg.stopLossPct}%`;
    else if (cfg.trailingStopPct > 0 && px <= riskPos.highWaterMark * (1 - cfg.trailingStopPct / 100)) stopReason = `TRAILING_STOP ${cfg.trailingStopPct}%`;
    else if (cfg.maxCaidaCarteraPct > 0 && ddNowPct >= cfg.maxCaidaCarteraPct) stopReason = `MAX_CAIDA_CARTERA ${cfg.maxCaidaCarteraPct}%`;
  }
  if (stopReason) {
    state.cooldownUntil = addDays(market.etDate, cfg.diasEsperaTrasStop + 1);
    state.lastStop = { reason: stopReason, at: nowIso, until: state.cooldownUntil };
    if (stopReason.startsWith('MAX_CAIDA')) state.peakEquity = eqNow; // tras la pausa se mide la caída desde aquí
    addLog(logs, 'WARN', RISK, `Salta ${stopReason}: se pasa a ${SAFE} y se espera hasta el ${state.cooldownUntil}`);
  }

  // 4) Cartera objetivo
  const pausedNow = stopReason || (state.cooldownUntil && market.etDate < state.cooldownUntil);
  let targetW;
  let why;
  if (!cfg.botActivo) { targetW = { [SAFE]: 1 }; why = 'Bot desactivado en config.json: todo en refugio'; }
  else if (pausedNow) { targetW = { [SAFE]: 1 }; why = `En espera tras ${state.lastStop?.reason || 'stop'} hasta el ${state.cooldownUntil}`; }
  else if (regime === 'RIESGO') {
    const w = cfg.porcentajeInvertido / 100;
    targetW = w >= 1 ? { [RISK]: 1 } : w <= 0 ? { [SAFE]: 1 } : { [RISK]: w, [SAFE]: 1 - w };
    why = `${RISK} sobre su media de ${N} días: ${cfg.porcentajeInvertido}% en ${RISK}`;
  } else { targetW = { [SAFE]: 1 }; why = `${RISK} bajo su media de ${N} días: todo en ${SAFE}`; }
  const targetKey = Object.entries(targetW).sort().map(([s, w]) => `${s}:${w.toFixed(4)}`).join('|');
  // v5.0 no guardaba targetKey: se deduce de la posición única que tuviera
  const currentKey = prev.targetKey || (state.positions.length === 1 ? `${state.positions[0].symbol}:1.0000` : null);
  state.targetKey = currentKey;

  const reason = `Cierre ${lastClose.toFixed(2)} ${lastClose > sma ? '>' : '<'} media ${N}d ${sma.toFixed(2)} (${distPct >= 0 ? '+' : ''}${distPct.toFixed(2)}%)`;
  state.signals = [
    { symbol: RISK, assetClass: 'STOCK', action: targetW[RISK] ? 'BUY' : 'SELL', htfBullish: regime === 'RIESGO', price: state.quotes[RISK].price, changePct: state.quotes[RISK].changePct, sma200: Number(sma.toFixed(2)), smaPeriod: N, lastClose: Number(lastClose.toFixed(2)), distancePct: Number(distPct.toFixed(2)), reason: `${reason} · ${why}`, updatedAt: nowIso },
    { symbol: SAFE, assetClass: 'STOCK', action: targetW[SAFE] ? 'BUY' : 'HOLD', htfBullish: !targetW[RISK], price: state.quotes[SAFE].price, changePct: state.quotes[SAFE].changePct, reason: targetW[SAFE] ? `${Math.round(targetW[SAFE] * 100)}% en refugio` : 'Sin refugio', updatedAt: nowIso }
  ];

  // 5) Ejecutar: una vez al día o al saltar un stop, solo si cambia la cartera objetivo
  const holdsOther = state.positions.some(p => !(p.symbol in targetW));
  const decideToday = inWindow && (state.lastDecisionDate !== market.etDate || stopReason);
  if (decideToday) {
    if (targetKey !== currentKey || holdsOther) {
      for (const p of [...state.positions]) {
        const exitPrice = prices[p.symbol] * (1 - CONFIG.slippagePct);
        const proceeds = p.qty * exitPrice;
        const pnl = proceeds - p.notional;
        await mirrorOrderToAlpaca('sell', p.symbol, p.qty * prices[p.symbol], logs);
        state.cash += proceeds;
        state.realizedPnl += pnl;
        state.closedTrades.unshift({
          symbol: p.symbol, assetClass: 'STOCK', side: 'BUY', qty: p.qty, entryPrice: p.entryPrice,
          exitPrice: Number(exitPrice.toFixed(4)), notional: Number(p.notional.toFixed(2)),
          pnl: Number(pnl.toFixed(2)), pnlPct: Number((pnl / p.notional * 100).toFixed(2)),
          closeReason: stopReason || (cfg.botActivo ? (regime === 'RIESGO' ? 'CAMBIO_A_RIESGO' : 'CAMBIO_A_REFUGIO') : 'BOT_DESACTIVADO'),
          openedAt: p.openedAt, closedAt: nowIso
        });
        addLog(logs, 'TRADE', p.symbol, `Venta · PnL ${pnl >= 0 ? '+' : ''}${pnl.toFixed(2)}`);
      }
      state.positions = [];
      const total = state.cash;
      for (const [sym, w] of Object.entries(targetW)) {
        const notional = Math.floor(total * w * 100) / 100;
        if (notional < 1) continue;
        const entry = prices[sym] * (1 + CONFIG.slippagePct);
        const orderId = await mirrorOrderToAlpaca('buy', sym, notional, logs);
        state.positions.push({
          symbol: sym, assetClass: 'STOCK', side: 'BUY', qty: Number((notional / entry).toFixed(6)),
          entryPrice: Number(entry.toFixed(4)), highWaterMark: Number(entry.toFixed(4)), notional, openedAt: nowIso,
          stopLossPrice: sym === RISK && cfg.stopLossPct > 0 ? Number((entry * (1 - cfg.stopLossPct / 100)).toFixed(2)) : null,
          reason: why, alpacaOrderId: orderId
        });
        state.cash -= notional;
        addLog(logs, 'TRADE', sym, `Compra ${notional.toFixed(2)} · ${why}`);
      }
      state.targetKey = targetKey;
    } else {
      addLog(logs, 'INFO', RISK, `Sin cambios · ${why}`);
    }
    state.lastDecisionDate = market.etDate;
    state.regime = regime;
  }

  // Stop de la posición de riesgo visible en la app (el trailing sube con el máximo)
  for (const p of state.positions) {
    if (p.symbol !== RISK) continue;
    const sl = cfg.stopLossPct > 0 ? p.entryPrice * (1 - cfg.stopLossPct / 100) : 0;
    const tr = cfg.trailingStopPct > 0 ? p.highWaterMark * (1 - cfg.trailingStopPct / 100) : 0;
    p.stopLossPrice = Math.max(sl, tr) > 0 ? Number(Math.max(sl, tr).toFixed(2)) : null;
    p.partialTaken = false;
  }

  // 6) Cuenta de Alpaca (solo lectura)
  if (CONFIG.alpacaKey && CONFIG.alpacaSecret) {
    try {
      const acc = await alpaca('GET', '/v2/account');
      const pos = await alpaca('GET', '/v2/positions');
      state.brokerReconciled = acc.ok && pos.ok;
      if (pos.ok) {
        state.brokerPositions = (pos.data || []).map(p => ({ symbol: p.symbol, qty: Number(p.qty), marketValue: Number(p.market_value) }));
        const others = state.brokerPositions.filter(p => ![RISK, SAFE].includes(p.symbol));
        if (others.length) addLog(logs, 'WARN', 'ALPACA', `La cuenta tiene otras posiciones que este bot no gestiona: ${others.map(p => p.symbol).join(', ')}`);
      }
    } catch {
      state.brokerReconciled = false;
    }
  }

  // 7) Valoración final
  state.cash = Number(state.cash.toFixed(2));
  state.realizedPnl = Number(state.realizedPnl.toFixed(2));
  state.equity = Number(valueNow().toFixed(2));
  state.peakEquity = Math.max(state.peakEquity, state.equity);
  const dd = state.peakEquity > 0 ? (state.peakEquity - state.equity) / state.peakEquity * 100 : 0;
  state.maxDrawdownPct = Number(Math.max(state.maxDrawdownPct, dd).toFixed(2));
  state.currentDrawdownPct = Number(dd.toFixed(2));
  state.compoundingMultiplier = Number((state.equity / state.initialCapital).toFixed(4));
  state.dailyStartEquity = state.equity;
  state.dailyDateKey = market.etDate;

  addLog(logs, 'INFO', 'SYSTEM', `Fin ciclo v${VERSION} (${market.etTime}) · ${why} · Equidad ${state.equity} (${state.compoundingMultiplier}x)`);
  saveJSON(STATE_FILE, state);
  saveJSON(LOGS_FILE, logs);
}

main().catch((err) => {
  console.error('Error fatal en worker/run.js:', err);
  process.exit(1);
});
