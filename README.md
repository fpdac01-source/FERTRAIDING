# Trading-Islaritos v3.4.0 (Modo Continuo 24/7)

Sistema automatizado de trading algorítmico (NYSE / Alpaca Paper) y visor PWA con ejecución continua 24/7 sin bloqueo por horarios y rutas unificadas en `./worker/data/`.

## Estructura limpia del repositorio
- `.github/workflows/trading-worker.yml`: Workflow único con ejecución continua cada 15 min y disparo manual (`workflow_dispatch`).
- `worker/run.js`: Motor con triple respaldo de datos (**Twelve Data** → **Yahoo Finance** → **caché local**), normalización de variables de entorno y modo 24/7 activo.
- `worker/data/state.json` y `worker/data/logs.json`: Persistencia única leída por el visor web.
- `index.html`, `manifest.json` y `sw.js`: Visor PWA actualizado a `v3.4.0`.
