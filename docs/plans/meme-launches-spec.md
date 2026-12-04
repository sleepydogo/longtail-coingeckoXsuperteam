# Spec — Velas, lanzamientos y rotación de liquidez de memecoins

Estado: aprobado por Tomás el 4 dic 2026. Amplía `meme-pulse-spec.md`. Lo social (posts y menciones) sigue con muestra marcada hasta que exista el scraper.

## 1. Gráfico de velas

- Se dibuja con TradingView Lightweight Charts (`lightweight-charts` 5.3.0, Apache-2.0), con el crédito de TradingView visible.
- Un solo gráfico con cuatro paneles que comparten el eje de tiempo y el zoom:
  1. velas de precio o de market cap;
  2. menciones en X;
  3. menciones en TikTok;
  4. menciones en Instagram.
- Temporalidades: 5m, 15m, 1h, 4h y 1d.
- Switch **Price / MC**. Las velas de MC son las de precio por el supply. Si CoinGecko da `market_cap_usd`, el supply se calcula con él; si no, con `fdv_usd`, y la UI muestra **MC (FDV)**.
- Al hacer clic en una vela se abre un panel con los posts de ese período, por red. Por ahora son de muestra.
- Fuente de las velas: `GET /api/memes/ohlcv?pool=&tf=`, que lee `/onchain/networks/solana/pools/{pool}/ohlcv/{minute|hour|day}`.

## 2. Lanzamientos

- `GET /api/memes/new?hours=1|4|12|24`: pools de Solana creados en esa ventana, solo en launchpads de memecoins (pumpswap, pump-fun, meteora-dbc, raydium-launchlab, meteora-damm-v2), con una reserva de al menos $5.000 y un volumen de 24 h de al menos $1.000, ordenados por volumen de 24 h. Se excluye raydium-clmm porque ahí los pools nuevos suelen ser falsos: un token que imita a otro, con todo su supply como «liquidez» y sin volumen. Un pool por token, el de más volumen; hasta 100 (5 páginas de megafilter). Cache de 60 s.
- La tabla muestra token, edad, MC, liquidez, volumen de 1 h y transacciones de 1 h. Al hacer clic en una fila, ese token se abre en el gráfico.
- **Download CSV** descarga todas las filas de la ventana, con `captured_at`.

## 3. Historial de liquidez propio

- Servicio nuevo, `memes` (binario `memes`), con el mismo endurecimiento que el resto (`x-rust`).
- Cada 5 min (`MEMES_INTERVAL_SEC`), en cada ciclo:
  - descubre con megafilter los pools creados en las últimas 24 h con reserva de $5.000 o más, ordenados por volumen de 24 h (5 páginas);
  - vuelve a muestrear con `/pools/multi` (30 por pedido) los pools ya seguidos que tengan menos de 48 h;
  - guarda una fila por pool: reserva, MC, FDV, precio, volumen de 5 min y 1 h, y compras y ventas de 5 min.
- Base: SQLite en `data/memes.sqlite`. Se borran las muestras de más de 7 días. No se commitea.
- Costo aproximado: unos 10 pedidos por ciclo, es decir ~2.900 por día.

## 4. Heatmap de rotación

- `GET /api/memes/rotation?hours=1|4|12|24`, leído solo de la base:
  - 12 columnas de tiempo iguales;
  - una fila por token: si un token tiene varios pools, se suma la reserva de todos en cada ciclo;
  - los 15 tokens con más reserva en la última columna;
  - cada celda es el cambio porcentual de la reserva contra la columna anterior, tomando la última muestra de cada columna;
  - sin muestra, la celda queda vacía. Nunca se rellena.
- Colores: escala divergente, azul si entra liquidez, rojo si sale y gris si no hay cambio. Al pasar el mouse se ven la reserva y el cambio.
- La pantalla muestra desde cuándo hay historial y cuántas muestras hay.

## Tests

- Rust:
  - el parseo de una fila de megafilter;
  - los buckets del heatmap: última muestra por columna, celda vacía sin muestra, cambio contra la columna anterior;
  - la validación de `hours`, `tf` y `pool`;
  - la base: insertar, consultar y purgar.
- Web: el cálculo de velas de MC y el CSV.
