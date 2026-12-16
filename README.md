# FERTRAIDING v5.2.0 · SPY + media de 200 días

Bot de inversión automático (Alpaca **paper** por defecto) y visor PWA.

## Estrategia
- Una vez al día, en horario de mercado de EE. UU., mira el último **cierre diario de SPY**.
- Si está **por encima de su media de 200 días** → 100 % en **SPY**.
- Si está **por debajo** → 100 % en **BIL** (letras del Tesoro, equivale a liquidez).
- Interés compuesto: siempre invierte toda la equidad, incluido lo ganado.

Backtest 2017–2026 (`backtest/rotation.js`): ~+9 % al año con una peor caída del ~20 %,
frente a ~+13 % al año y ~34 % de caída de comprar y mantener SPY. Es una estrategia para
**reducir caídas**, no para ganar más que el índice.

## Perfiles de riesgo (`perfilRiesgo` en `config.json`)
| Perfil | Qué hace | Al año 2000-2026 | Peor caída | Al año 2013-2026 |
|---|---|---|---|---|
| `bajo` | 50 % SPY con filtro de media 200 días, resto en BIL | +5,0 % | −10 % | +6,2 % |
| `medio` (por defecto) | 100 % SPY con filtro de media 200 días | +7,6 % | −20 % | +10,1 % |
| `alto` | 100 % QQQ con filtro de media 200 días, freno 35 % | +8,5 % | −51 % | +16,3 % |

Comprar y mantener SPY en el mismo periodo: +7,9 % al año con −55 % de caída. Cifras de `backtest/profiles.js`
(interés compuesto, costes, liquidez remunerada). Con `personalizado` se usan los parámetros sueltos de abajo.

## Parámetros de riesgo (`config.json`)
Se editan en GitHub (botón **Editar en GitHub** de la pestaña *Riesgo & Configuración* de la app) y el bot los
aplica en su siguiente ejecución. La app solo los muestra: nadie puede cambiarlos desde la página pública.

| Parámetro | Qué hace | Por defecto |
|---|---|---|
| `botActivo` | Interruptor general (false = todo a refugio) | true |
| `activoRiesgo` / `activoRefugio` | Qué compra en tendencia / dónde se refugia | SPY / BIL |
| `porcentajeInvertido` | % de la cartera en el activo de riesgo en tendencia | 100 |
| `periodoMedia` | Días de la media móvil | 200 |
| `diasConfirmacion` | Cierres seguidos necesarios para cambiar | 2 |
| `margenMediaPct` | Banda alrededor de la media | 0 |
| `stopLossPct` | Venta si cae X % desde la compra (0 = apagado) | 0 |
| `trailingStopPct` | Venta si cae X % desde el máximo (0 = apagado) | 0 |
| `maxCaidaCarteraPct` | Todo a refugio si la cartera cae X % desde su máximo (0 = apagado) | 25 |
| `diasEsperaTrasStop` | Días naturales en refugio tras un stop | 5 |

Valores por defecto elegidos con `backtest/stops.js` (SPY 1995–2026): pedir **2 cierres seguidos** para cambiar
mejora la rentabilidad y reduce la peor caída en las dos mitades del periodo; los stops ajustados (fijos, trailing o por
volatilidad ATR) **empeoran** el resultado porque venden en caídas normales. El freno del 25 % es solo una red de seguridad
para un hundimiento muy rápido (no habría saltado nunca en 30 años).

El modo *paper* / real **no** está aquí a propósito: se controla con el secret `ALPACA_PAPER`.

## Estructura
- `.github/workflows/trading-worker.yml`: ejecuta el bot cada hora durante la sesión (lunes a viernes).
- `worker/run.js`: motor. Cartera local de 1.000 en `worker/data/state.json`; si hay claves de Alpaca, replica las órdenes.
- `index.html`, `manifest.json`, `sw.js`: visor PWA.
- `backtest/`: simuladores históricos (no operan).
