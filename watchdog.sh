#!/usr/bin/env bash
# Vigilante ligero de Charlapp (sin llamadas a IA).
# Cada INTERVAL segundos (por defecto 120):
#   1. Si el servidor local no responde en /api/health -> lo rearranca.
#   2. Si el túnel (cloudflared) no está vivo, su log dice "Tunnel not found"
#      o la URL pública no devuelve {"ok":true} en /api/health -> rearranca el túnel.
#   3. Escribe la URL pública actual en data/public-url.txt (y data/tunnel.url).
# Las comprobaciones de la URL pública resuelven el nombre por DoH (1.1.1.1) y
# fuerzan esa IP con curl --resolve, por si el DNS de la máquina falla.
# Uso:
#   ./watchdog.sh start | stop | restart | status | once
set -uo pipefail

APP_DIR=/workspace/mensajes-app
DATA="$APP_DIR/data"
PORT=3847
INTERVAL="${WATCHDOG_INTERVAL:-120}"
PIDFILE="$DATA/watchdog.pid"
LOG="$DATA/watchdog.log"
PUBLIC_URL_FILE="$DATA/public-url.txt"
TUNNEL_PATTERN="cloudflared tunnel --url http://127.0.0.1:${PORT}"
cd "$APP_DIR"
mkdir -p "$DATA"

log() { echo "$(date '+%Y-%m-%d %H:%M:%S %Z') $*" >> "$LOG"; }

# --- utilidades -------------------------------------------------------------

doh_ips() { # $1 = hostname -> lista de IPv4 (una por línea)
  python3 - "$1" <<'PY'
import json, sys, urllib.request
name = sys.argv[1]
for url in (f"https://1.1.1.1/dns-query?name={name}&type=A",
            f"https://8.8.8.8/resolve?name={name}&type=A"):
    try:
        req = urllib.request.Request(url, headers={"accept": "application/dns-json"})
        with urllib.request.urlopen(req, timeout=8) as r:
            ips = [a["data"] for a in json.load(r).get("Answer", []) if a.get("type") == 1]
        if ips:
            print("\n".join(ips)); break
    except Exception:
        pass
PY
}

# Parte del log escrita por el cloudflared actual. Si el fichero se truncó/reabrió
# sin vaciarse, queda un hueco de NULs y la cola antigua; usamos la posición de
# escritura del proceso para ignorar esa cola.
current_tunnel_log() {
  local pid="$1" pos=""
  if [ -n "$pid" ] && [ -r "/proc/$pid/fdinfo/1" ]; then
    pos=$(awk '/^pos:/ {print $2}' "/proc/$pid/fdinfo/1" 2>/dev/null)
  fi
  python3 - "$DATA/tunnel.log" "${pos:-}" <<'PY'
import sys
path, pos = sys.argv[1], sys.argv[2]
try:
    data = open(path, "rb").read()
except FileNotFoundError:
    sys.exit(0)
if pos.isdigit():
    data = data[: int(pos)]
else:
    # Sin proceso: cortar en el primer hueco grande de NULs.
    i = data.find(b"\x00" * 64)
    if i != -1:
        data = data[:i]
sys.stdout.write(data.replace(b"\x00", b"").decode("utf-8", "replace"))
PY
}

tunnel_pid() {
  local p
  if [ -f "$DATA/tunnel.pid" ]; then
    p=$(tr -dc '0-9' < "$DATA/tunnel.pid")
    if [ -n "$p" ] && kill -0 "$p" 2>/dev/null && tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q "$TUNNEL_PATTERN"; then
      echo "$p"; return 0
    fi
  fi
  pgrep -f "$TUNNEL_PATTERN" | head -1
}

tunnel_url_from_log() {
  current_tunnel_log "$1" | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -1
}

server_ok() {
  curl -s --max-time 5 "http://127.0.0.1:${PORT}/api/health" | grep -q '"ok":true'
}

# Devuelve 0 si la URL pública responde /api/health con ok:true.
public_ok() {
  local url="$1" host ip body
  host=${url#https://}; host=${host%%/*}
  for ip in $(doh_ips "$host"); do
    body=$(curl -s --max-time 15 --resolve "${host}:443:${ip}" "${url}/api/health" 2>/dev/null)
    if echo "$body" | grep -q '"ok":true'; then return 0; fi
  done
  # Último recurso: resolución normal del sistema.
  body=$(curl -s --max-time 15 "${url}/api/health" 2>/dev/null)
  echo "$body" | grep -q '"ok":true'
}

start_server() {
  log "Arrancando servidor"
  setsid nohup ./start-server.sh >> "$DATA/server.log" 2>&1 < /dev/null &
  echo $! > "$DATA/server.pid"
  for _ in $(seq 1 20); do server_ok && return 0; sleep 1; done
  log "AVISO: el servidor no responde tras arrancarlo"
  return 1
}

stop_tunnel() {
  local p
  for p in $(pgrep -f "$TUNNEL_PATTERN"); do kill "$p" 2>/dev/null; done
  for _ in $(seq 1 10); do pgrep -f "$TUNNEL_PATTERN" >/dev/null || break; sleep 0.5; done
  for p in $(pgrep -f "$TUNNEL_PATTERN"); do kill -9 "$p" 2>/dev/null; done
}

start_tunnel() {
  stop_tunnel
  # Log nuevo y limpio (evita colas antiguas con mensajes de error viejos).
  [ -f "$DATA/tunnel.log" ] && mv -f "$DATA/tunnel.log" "$DATA/tunnel.log.prev"
  log "Arrancando túnel"
  setsid nohup ./start-tunnel.sh > "$DATA/tunnel.log" 2>&1 < /dev/null &
  echo $! > "$DATA/tunnel.pid"
  local url="" pid
  for _ in $(seq 1 45); do
    pid=$(tunnel_pid)
    url=$(tunnel_url_from_log "$pid")
    [ -n "$url" ] && break
    sleep 1
  done
  if [ -z "$url" ]; then log "AVISO: el túnel no publicó URL en 45 s"; return 1; fi
  log "Túnel nuevo: $url"
  # Dar tiempo a que Cloudflare publique la ruta.
  for _ in $(seq 1 12); do
    public_ok "$url" && { log "Túnel accesible: $url"; echo "$url" > "$PUBLIC_URL_FILE"; echo "$url" > "$DATA/tunnel.url"; return 0; }
    sleep 5
  done
  log "AVISO: $url todavía no responde; se revisará en el siguiente ciclo"
  return 1
}

write_public_url() {
  local url="$1"
  [ -n "$url" ] || return 0
  if [ "$(cat "$PUBLIC_URL_FILE" 2>/dev/null)" != "$url" ]; then
    echo "$url" > "$PUBLIC_URL_FILE"
    log "URL pública actualizada: $url"
  fi
  [ "$(cat "$DATA/tunnel.url" 2>/dev/null)" = "$url" ] || echo "$url" > "$DATA/tunnel.url"
}

# --- un ciclo ---------------------------------------------------------------

check_once() {
  # 1. Servidor local
  if ! server_ok; then
    log "Servidor local caído -> rearrancando"
    start_server
  fi

  # 2. Túnel
  local pid url reason=""
  pid=$(tunnel_pid)
  url=$(tunnel_url_from_log "$pid")
  [ -z "$url" ] && url=$(cat "$PUBLIC_URL_FILE" 2>/dev/null)

  if [ -z "$pid" ]; then
    reason="proceso cloudflared no está vivo"
  elif current_tunnel_log "$pid" | grep -qiE 'tunnel not found'; then
    reason="el log dice 'Tunnel not found'"
  elif [ -z "$url" ]; then
    reason="no hay URL pública conocida"
  elif ! public_ok "$url"; then
    # Reintento corto antes de darlo por caído (fallos puntuales de red).
    sleep 10
    public_ok "$url" || reason="$url no responde /api/health"
  fi

  if [ -n "$reason" ]; then
    log "Túnel caído ($reason) -> rearrancando"
    start_tunnel
    pid=$(tunnel_pid)
    url=$(tunnel_url_from_log "$pid")
  fi

  write_public_url "$url"

  # Estado de la última comprobación (para saber que el vigilante sigue vivo).
  {
    echo "ultima_comprobacion: $(date '+%Y-%m-%d %H:%M:%S %Z')"
    echo "url_publica: ${url:-desconocida}"
    if [ -n "$reason" ]; then echo "tunel: reiniciado ($reason)"; else echo "tunel: OK"; fi
    server_ok && echo "servidor: OK" || echo "servidor: CAIDO"
  } > "$DATA/watchdog-status.txt"
}

loop() {
  echo $$ > "$PIDFILE"
  log "Vigilante iniciado (pid $$), intervalo ${INTERVAL}s"
  trap 'log "Vigilante detenido"; rm -f "$PIDFILE"; exit 0' TERM INT
  while true; do
    check_once
    sleep "$INTERVAL" &
    wait $!
  done
}

watchdog_running() {
  local p
  [ -f "$PIDFILE" ] || return 1
  p=$(tr -dc '0-9' < "$PIDFILE")
  [ -n "$p" ] && kill -0 "$p" 2>/dev/null && tr '\0' ' ' < "/proc/$p/cmdline" 2>/dev/null | grep -q 'watchdog.sh loop'
}

case "${1:-loop}" in
  loop) loop ;;
  once) check_once; cat "$PUBLIC_URL_FILE" 2>/dev/null ;;
  start)
    if watchdog_running; then echo "El vigilante ya está en marcha (pid $(cat "$PIDFILE"))"; exit 0; fi
    setsid nohup "$0" loop >> "$LOG" 2>&1 < /dev/null &
    sleep 1
    echo "Vigilante arrancado (pid $(cat "$PIDFILE" 2>/dev/null))"
    ;;
  stop)
    if watchdog_running; then kill "$(cat "$PIDFILE")" && echo "Vigilante detenido"; else echo "El vigilante no estaba en marcha"; fi
    rm -f "$PIDFILE"
    ;;
  restart) "$0" stop; sleep 1; "$0" start ;;
  status)
    if watchdog_running; then echo "Vigilante: en marcha (pid $(cat "$PIDFILE"))"; else echo "Vigilante: parado"; fi
    echo "URL pública: $(cat "$PUBLIC_URL_FILE" 2>/dev/null || echo '(desconocida)')"
    server_ok && echo "Servidor local: OK" || echo "Servidor local: CAÍDO"
    p=$(tunnel_pid); [ -n "$p" ] && echo "Túnel: proceso vivo (pid $p)" || echo "Túnel: proceso parado"
    ;;
  *) echo "Uso: $0 start|stop|restart|status|once"; exit 64 ;;
esac
