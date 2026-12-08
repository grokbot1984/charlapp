# Charlapp

Aplicación web de mensajería en tiempo real con **chats de grupo**. Primera versión: entras con un nombre visible (sin contraseña), creas o te unes a un grupo y habláis en vivo.

La interfaz está en español y las horas se muestran en la zona **Europe/Madrid**.

## Requisitos

- Node.js 22 o superior (en local usa el módulo nativo `node:sqlite`).
- npm.
- Para el acceso público temporal: `cloudflared` (en esta máquina está en `/home/box/.local/bin/cloudflared`).

## Cómo arrancarla

En la carpeta del proyecto:

```bash
cd /workspace/mensajes-app
npm install
npm start
```

O, de forma equivalente:

```bash
cd /workspace/mensajes-app
./start-server.sh
```

La app queda en [http://127.0.0.1:3847](http://127.0.0.1:3847).

Puedes cambiar el puerto o la dirección con variables de entorno:

```bash
PORT=3847 HOST=0.0.0.0 npm start
```

## Cómo reiniciar el servidor

1. Detén el proceso actual (`Ctrl+C` en la terminal, o `kill $(cat data/server.pid)`).
2. Vuelve a arrancarlo en segundo plano:

```bash
cd /workspace/mensajes-app
nohup ./start-server.sh > data/server.log 2>&1 & echo $! > data/server.pid
```

Los grupos y los mensajes se guardan en `data/mensajes.db` (SQLite), así que sobreviven a reinicios del servidor.

## Acceso público temporal

El túnel de Cloudflare (`*.trycloudflare.com`) es **temporal**: la URL cambia cada vez que se reinicia el túnel y no debe usarse como dirección permanente.

En esta máquina hay que arrancar el túnel con `./start-tunnel.sh` (no basta con invocar `cloudflared` a secas): el DNS interno no resuelve bien los servidores de Cloudflare, y el script corrige eso.

Con el servidor ya en marcha:

```bash
cd /workspace/mensajes-app
# Si hay un túnel anterior:
kill $(cat data/tunnel.pid) 2>/dev/null
nohup ./start-tunnel.sh > data/tunnel.log 2>&1 & echo $! > data/tunnel.pid
```

La URL aparece en `data/tunnel.log` (busca `trycloudflare.com`). Suele tardar unos segundos en quedar accesible.

## Vigilante automático (watchdog)

`./watchdog.sh` vigila el servidor y el túnel cada 2 minutos, sin usar IA:

1. Si el servidor local no responde en `/api/health`, lo vuelve a arrancar.
2. Si el proceso del túnel no está vivo, si su log dice `Tunnel not found` o si la URL pública no devuelve `{"ok":true,...}` en `/api/health`, reinicia el túnel. La comprobación pública resuelve el nombre por DoH (1.1.1.1) y fuerza esa IP con `curl --resolve`, porque el DNS de esta máquina puede fallar.
3. Escribe siempre la URL pública actual en `data/public-url.txt` (y en `data/tunnel.url`), y deja el resultado de la última comprobación en `data/watchdog-status.txt`.

**Importante:** cuando el vigilante reinicia el túnel, la URL `*.trycloudflare.com` cambia. Consulta la URL vigente con `./watchdog.sh status` o en `data/public-url.txt`.

```bash
cd /workspace/mensajes-app
./watchdog.sh start     # arrancar en segundo plano (pid en data/watchdog.pid, registro en data/watchdog.log)
./watchdog.sh status    # estado y URL pública actual
./watchdog.sh once      # hacer una sola comprobación ahora
./watchdog.sh stop      # parar el vigilante (no para el servidor ni el túnel)
./watchdog.sh restart   # reiniciar el vigilante
```

Intervalo configurable: `WATCHDOG_INTERVAL=60 ./watchdog.sh start`.

## Base de datos: SQLite local o PostgreSQL

`db.js` elige el motor según la variable de entorno `DATABASE_URL`:

- **Sin `DATABASE_URL`** (por defecto): SQLite local en `data/mensajes.db`. Se puede cambiar la ruta con `SQLITE_PATH=/ruta/otro.db`.
- **Con `DATABASE_URL=postgresql://...`**: PostgreSQL (Neon, Supabase, etc.). Las tablas se crean solas al arrancar.

```bash
# Local, como siempre
npm start

# Contra Postgres
DATABASE_URL="postgresql://usuario:clave@host/db?sslmode=require" npm start
```

La prueba `npm test` funciona igual con los dos motores (con `APP_URL` apuntando al servidor que quieras probar).

## Despliegue gratuito y permanente (Render + Neon)

Preparado para alojarlo gratis y sin tarjeta con una URL fija tipo `https://charlapp.onrender.com`:

- **Render** (plan Free) ejecuta la app (Node + Socket.IO con WebSockets). El disco de Render es efímero, por eso los datos van a…
- **Neon** (plan Free) como base de datos PostgreSQL permanente.

Archivos: `render.yaml` (Blueprint de Render), `.node-version`, y la variable `DATABASE_URL`.

Pasos (resumen; el detalle está en el informe de la fase 1):

1. En Neon: crear proyecto (región Frankfurt) y copiar la cadena de conexión (`postgresql://...?sslmode=require`).
2. Subir este código a un repositorio de Git (GitHub/GitLab; puede ser público: no contiene secretos).
3. En Render: *New → Web Service* (o *Blueprint* con `render.yaml`), elegir el repositorio, plan **Free**, y añadir la variable de entorno `DATABASE_URL` con la cadena de Neon.
4. Render construye con `npm ci --omit=dev` y arranca `node server.js` en el puerto que indica `PORT`. La comprobación de salud es `/api/health` (no toca la base de datos, para no mantener Neon despierta).

Limitaciones del plan gratuito de Render: el servicio se duerme tras 15 minutos sin tráfico y tarda alrededor de 1 minuto en despertar; hay 750 horas de instancia al mes y 5 GB de salida al mes. Los datos no se pierden al dormirse (están en Neon). Los chats conectados se reconectan solos al despertar.

## Cómo usarla

1. Abre la dirección en el navegador (en el iPhone, Safari funciona bien).
2. Escribe tu nombre. Se guarda en el navegador (`localStorage`) para la próxima visita.
3. Crea un grupo o entra en uno de la lista.
4. Envía mensajes. Quien esté en el mismo grupo los ve al momento, con el nombre de quien escribe y la hora (Europe/Madrid).
5. En la cabecera del chat aparece quién está en línea en ese grupo.

## Prueba automática

Con el servidor en marcha:

```bash
npm test
```

Simula dos clientes en el mismo grupo intercambiando mensajes. Para probar a través del túnel público:

```bash
APP_URL="https://TU-URL.trycloudflare.com" npm test
```

## Limitaciones de esta versión

- No hay cuentas ni contraseñas: cualquiera que conozca la dirección puede entrar con el nombre que quiera.
- Un solo servidor; no está pensada para escalar a varios procesos o máquinas.
- No hay mensajes privados, adjuntos, ni edición o borrado de mensajes.
- El historial de cada grupo se limita a los 500 mensajes más recientes al entrar (los nuevos siguen llegando en vivo).
- Un túnel público de Cloudflare es provisional, cambia al reiniciarlo y no incluye autenticación extra.

## Estructura

- `server.js` — servidor Express + Socket.IO.
- `db.js` — capa de base de datos (SQLite local o PostgreSQL según `DATABASE_URL`).
- `render.yaml`, `.node-version` — configuración de despliegue en Render.
- `public/` — interfaz (HTML, CSS y JavaScript).
- `data/mensajes.db` — base de datos (se crea al arrancar).
- `test-e2e.js` — prueba de dos clientes.
- `start-server.sh` — arranque del servidor.
- `start-tunnel.sh` — arranque del túnel público temporal.
- `watchdog.sh` — vigilante que reinicia servidor/túnel si se caen y guarda la URL pública en `data/public-url.txt`.
- `public/favicon.svg` — icono de Charlapp.
