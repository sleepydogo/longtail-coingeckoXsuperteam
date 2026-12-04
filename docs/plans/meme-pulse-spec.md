# Spec — Meme Pulse y modo noche

Reemplazado por `docs/plans/meme-launches-spec.md` el 4 dic 2026 en lo que toca a la vista de Memes. Sigue vigente la sección de modo noche.

Estado: aprobado por Tomás el 4 dic 2026. Esta fase es solo frontend. Reemplaza el mock anterior de Narratives y Migration.

## Qué resuelve

Ver en una pantalla si un memecoin real se mueve en precio y en redes: X, TikTok e Instagram.

## Pantalla

- Chips con memecoins reales de Solana: BONK, WIF, POPCAT, FARTCOIN, PENGU y TRUMP (ids de CoinGecko, logos de `coin-images.coingecko.com`).
- Cuatro gráficos en una grilla de 2×2, todos sobre el mismo eje diario de 30 días:
  1. **Precio**: cierre diario real, de `GET /api/tape?coin={id}&tf=1d`. Fuente: CoinGecko.
  2. **Menciones en X por día.**
  3. **Menciones en TikTok por día.**
  4. **Menciones en Instagram por día.**
- Cada gráfico muestra su último valor y el cambio contra el día anterior. Al pasar el mouse por un día se marcan los cuatro gráficos, y arriba se leen los valores de ese día.

## Datos en esta fase

- El precio es real.
- Las tres series sociales son de muestra (`web/src/lib/pulse.sample.ts`), generadas por token y por red, sin relación con datos reales. Cada uno de esos gráficos lleva la etiqueta **«Sample»**.

## Contrato para el backend (fase siguiente)

```ts
type Point = { t: number; v: number } // t: inicio del día, ms UTC
type SocialPresence = { token: string; x: Point[]; tiktok: Point[]; instagram: Point[] }
```

- X: scraper con una cuenta (decisión de Tomás). Riesgos conocidos: viola los términos de X, la cuenta puede ser suspendida y el scraper se rompe si cambia el sitio. Las credenciales van en `.env`, nunca en el repo ni en logs.
- TikTok e Instagram: sin vía oficial para contar menciones. Queda por definir.

## Modo noche

- Un botón en la cabecera alterna entre día y noche. La elección se guarda en `localStorage` (`macro-theme`). Sin elección, la web sigue el tema del sistema.
- Los colores salen de tokens en `:root`, redefinidos para el modo oscuro. El modo Easy conserva su fondo rojo (`--stage`) en los dos temas.
- Las exportaciones PNG siguen en claro.

## Tests

En `web/src/lib/pulse.test.ts`: el cambio contra un punto anterior (null si ese punto es 0), el formato de precios chicos y que la muestra social sea estable por token y red.
