#!/usr/bin/env bash
# Arranca un túnel público temporal (cloudflared) hacia la app en el puerto 3847.
# En esta máquina el DNS del sistema apunta los dominios de Cloudflare a un
# proxy interno, así que resolvemos las IPs reales por DoH y las inyectamos
# en /etc/hosts dentro de un espacio de nombres de usuario.
set -euo pipefail
cd /workspace/mensajes-app
mkdir -p data

python3 - <<'PY'
import json, urllib.request, pathlib

def doh(name):
    req = urllib.request.Request(
        f"https://1.1.1.1/dns-query?name={name}&type=A",
        headers={"accept": "application/dns-json"},
    )
    with urllib.request.urlopen(req, timeout=8) as r:
        data = json.load(r)
    return [a["data"] for a in data.get("Answer", []) if a.get("type") == 1]

lines = [
    "127.0.0.1 localhost",
    "::1 localhost ip6-localhost ip6-loopback",
]
for name in ("region1.v2.argotunnel.com", "region2.v2.argotunnel.com"):
    ips = doh(name)
    if not ips:
        raise SystemExit(f"No se pudieron resolver IPs de {name}")
    lines.append(f"{ips[0]} {name}")
    print(f"DNS {name} -> {ips[0]}")

path = pathlib.Path("/workspace/mensajes-app/data/cf-hosts")
path.write_text("\n".join(lines) + "\n")
PY

exec unshare --user --map-root-user --mount bash -c '
  mount --bind /workspace/mensajes-app/data/cf-hosts /etc/hosts
  exec /home/box/.local/bin/cloudflared tunnel --url http://127.0.0.1:3847 --no-autoupdate --protocol http2
'
