# FERTRAIDING v5.0.0 · SPY + media de 200 días

Bot de inversión automático (Alpaca **paper** por defecto) y visor PWA.

## Estrategia
- Una vez al día, en horario de mercado de EE. UU., mira el último **cierre diario de SPY**.
- Si está **por encima de su media de 200 días** → 100 % en **SPY**.
- Si está **por debajo** → 100 % en **BIL** (letras del Tesoro, equivale a liquidez).
- Interés compuesto: siempre invierte toda la equidad, incluido lo ganado.

Backtest 2017–2026 (`backtest/rotation.js`): ~+9 % al año con una peor caída del ~20 %,
frente a ~+13 % al año y ~34 % de caída de comprar y mantener SPY. Es una estrategia para
**reducir caídas**, no para ganar más que el índice.

## Estructura
- `.github/workflows/trading-worker.yml`: ejecuta el bot cada hora durante la sesión (lunes a viernes).
- `worker/run.js`: motor. Cartera local de 1.000 en `worker/data/state.json`; si hay claves de Alpaca, replica las órdenes.
- `index.html`, `manifest.json`, `sw.js`: visor PWA.
- `backtest/`: simuladores históricos (no operan).
