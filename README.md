# PriceWatch CL

WebApp para monitorear precios en tiendas online chilenas usando Playwright.

El precio se busca con varias estrategias, de la más estable a la más frágil:
API interna de la tienda → datos embebidos (`__NEXT_DATA__`, etc.) → JSON-LD →
meta tags → selector CSS configurado → heurística. El selector CSS es solo un
respaldo: en muchas tiendas no hace falta.

## Requisitos

- Node.js 20+
- PostgreSQL (local, Supabase, Railway, etc.)

## Instalación

1. **Servidor**:
   ```bash
   cd server
   npm install
   npx playwright install chromium
   npx prisma generate
   npx prisma db push
   ```

2. **Cliente**:
   ```bash
   cd client
   npm install
   ```

## Ejecución

1. **Servidor**: `cd server && npm run dev` → http://localhost:3001
2. **Cliente**: `cd client && npm run dev` → http://localhost:5173

En desarrollo Vite redirige `/api` al servidor en el puerto 3001. En producción
el servidor sirve el cliente y la API desde el mismo origen (ver `Dockerfile` en
la raíz). Si despliegas el cliente aparte (p. ej. Vercel), define `VITE_API_URL`.

## Uso

1. Abre la app y crea un nuevo Watcher.
2. Pega la URL del producto. "Probar" muestra el precio y con qué método se obtuvo.
3. Opcional: selector CSS de respaldo, precio objetivo y frecuencia.
4. En el detalle puedes **Revisar ahora**, **Pausar/Reanudar** o eliminar.

Si un watcher acumula bloqueos o fallos, su salud baja y se pausa solo.
Al reanudarlo su salud vuelve a 100%.

## Variables de entorno (`server/.env`)

| Variable | Obligatoria | Descripción |
|---|---|---|
| `DATABASE_URL` | sí | Cadena de conexión PostgreSQL |
| `PORT` | no | Puerto (por defecto 3001) |
| `BASIC_AUTH_USER` / `BASIC_AUTH_PASSWORD` | recomendado en producción | Protege toda la app con usuario y contraseña |
| `RESEND_API_KEY` | no | Envío de alertas por email con Resend |
| `NOTIFICATION_EMAIL` | con Resend | Destinatario(s) de las alertas, separados por coma |
| `NOTIFICATION_FROM` | no | Remitente (por defecto `onboarding@resend.dev`) |
| `PRICE_DROP_MIN_PCT` | no | Ignora bajas menores a este % (por defecto 0) |
| `MAX_BROWSERS` | no | Navegadores Chromium simultáneos (por defecto 2) |
| `SCHEDULER_CRON` | no | Frecuencia del planificador (por defecto `*/2 * * * *`) |
| `DISABLE_SCHEDULER` | no | `true` para no ejecutar checks automáticos |
| `PLAYWRIGHT_PROXY_SERVER` / `_USERNAME` / `_PASSWORD` | no | Proxy para el navegador |
| `PLAYWRIGHT_CHROMIUM_PATH` | no | Ruta a un Chromium específico |
| `SKIP_DB_PUSH` | no | `true` para no sincronizar el esquema al arrancar |
| `SEED_DEMO_DATA` | no | `true` crea un watcher de ejemplo si la base está vacía |
| `ALLOW_PRIVATE_URLS` | no | `true` permite URLs locales/privadas (solo para pruebas) |

Ajustes avanzados del planificador: `DOMAIN_MIN_INTERVAL_MS`,
`DOMAIN_BLOCK_COOLDOWN_MS`, `DOMAIN_MAX_COOLDOWN_MS`, `HEALTH_DECAY_FAIL`,
`HEALTH_DECAY_BLOCK`, `HEALTH_RECOVERY`, `HEALTH_DISABLE_THRESHOLD`,
`MAX_CONCURRENT_CHECKS`, `JITTER_MAX_MS` (ver `server/src/scheduler.ts`).

## Despliegue (Railway / Docker)

El `Dockerfile` de la raíz compila el cliente, lo copia a `server/public` y
arranca el servidor. Al iniciar ejecuta `prisma db push` para sincronizar el
esquema. Health check: `GET /api/health`.
