#!/usr/bin/env bash
# Arranca el túnel de ngrok hacia la app en el puerto 3847.
# La cuenta gratuita de ngrok asigna un dominio fijo (*.ngrok-free.app /
# *.ngrok-free.dev), así que la URL pública es siempre la misma.
#
# El authtoken está guardado en la configuración de ngrok
# (~/.config/ngrok/ngrok.yml). Si falta, se toma de la variable de entorno
# NGROK_AUTHTOKEN. Nunca se imprime.
#
# En esta máquina el proxy de salida corta las peticiones HTTP (puerto 80),
# y ngrok descarga por ahí su lista de certificados revocados (CRL). Por eso
# la configuración usa la misma lista por HTTPS:
#   agent:
#     crl_url: https://crl.ngrok-agent.com/ngrok.crl
set -euo pipefail
cd /workspace/mensajes-app
NGROK=/workspace/tools/ngrok
CFG="${HOME}/.config/ngrok/ngrok.yml"

if ! grep -q 'authtoken:' "$CFG" 2>/dev/null; then
  if [ -n "${NGROK_AUTHTOKEN:-}" ]; then
    "$NGROK" config add-authtoken "$NGROK_AUTHTOKEN" >/dev/null
  else
    echo "Falta el authtoken de ngrok" >&2
    exit 1
  fi
fi

exec "$NGROK" http 127.0.0.1:3847 --log stdout --log-format logfmt
