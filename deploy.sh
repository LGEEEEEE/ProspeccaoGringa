#!/usr/bin/env bash
set -euo pipefail

exec 9>/tmp/prospeccao-deploy.lock
flock -n 9 || { echo "Deploy jÃ¡ estÃ¡ em andamento."; exit 1; }

cd "$(dirname "$0")"
git fetch origin main
git reset --hard origin/main
docker compose up -d --build
docker image prune -f

PORTA=$(grep '^PAINEL_PORT=' .env 2>/dev/null | cut -d= -f2- | tr -d '[:space:]' || true)
PORTA="${PORTA:-3010}"
sleep 5
STATUS=$(curl -s -o /dev/null -w "%{http_code}" "http://127.0.0.1:${PORTA}/" || true)
echo "âœ… Deploy concluÃ­do! Painel respondendo na porta ${PORTA} (HTTP ${STATUS})."
