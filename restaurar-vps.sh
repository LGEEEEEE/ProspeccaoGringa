#!/usr/bin/env bash
set -euo pipefail

echo "ðŸš€ Instalando e restaurando ProspecÃ§Ã£o Gringa na VPS..."

# 1. Instala Docker + Compose se ainda nÃ£o existirem
if ! command -v docker >/dev/null 2>&1; then
  echo "ðŸ“¦ Instalando Docker..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

# 2. Garante permissÃµes e pastas de volumes
mkdir -p .wwebjs_auth fotos previas contratos logs

# 3. Configura porta pÃºblica + senha obrigatÃ³ria no .env
if [ ! -f .env ]; then
  echo "âŒ Arquivo .env nÃ£o encontrado nesta pasta!"
  exit 1
fi

# Remove CRLF se veio do Windows
sed -i 's/\r$//' .env

if ! grep -q '^PAINEL_BIND=' .env; then
  echo -e "\nPAINEL_BIND=0.0.0.0" >> .env
else
  sed -i 's/^PAINEL_BIND=.*/PAINEL_BIND=0.0.0.0/' .env
fi

if ! grep -q '^PAINEL_PORT=' .env; then
  echo "PAINEL_PORT=3000" >> .env
fi

if ! grep -q '^PAINEL_USUARIO=' .env; then
  echo "PAINEL_USUARIO=admin" >> .env
fi

SENHA_ATUAL=$(grep '^PAINEL_SENHA=' .env | cut -d= -f2- || true)
if [ -z "$SENHA_ATUAL" ]; then
  NOVA_SENHA=$(openssl rand -base64 12 | tr -dc 'A-Za-z0-9' | head -c 14)
  if grep -q '^PAINEL_SENHA=' .env; then
    sed -i "s/^PAINEL_SENHA=.*/PAINEL_SENHA=${NOVA_SENHA}/" .env
  else
    echo "PAINEL_SENHA=${NOVA_SENHA}" >> .env
  fi
  SENHA_ATUAL="$NOVA_SENHA"
fi

PORTA=$(grep '^PAINEL_PORT=' .env | cut -d= -f2- | tr -d '[:space:]')
PORTA="${PORTA:-3000}"
USUARIO=$(grep '^PAINEL_USUARIO=' .env | cut -d= -f2- | tr -d '[:space:]')
USUARIO="${USUARIO:-admin}"

# 4. Libera a porta no UFW se o firewall estiver ativo
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  echo "ðŸ”¥ Liberando porta ${PORTA}/tcp no UFW..."
  ufw allow "${PORTA}/tcp" >/dev/null
fi

# 5. Sobe o Postgres primeiro e restaura o backup completo dos leads
echo "ðŸ˜ Subindo PostgreSQL..."
docker compose up -d postgres

echo "â³ Aguardando PostgreSQL ficar pronto..."
for i in $(seq 1 30); do
  if docker exec prospeccao_db pg_isready -U admin -d prospeccao >/dev/null 2>&1; then
    break
  fi
  sleep 2
done

if [ -f backup/prospeccao.sql ]; then
  echo "ðŸ“¥ Restaurando backup do banco de dados (backup/prospeccao.sql)..."
  docker exec -i prospeccao_db psql -U admin -d prospeccao < backup/prospeccao.sql >/dev/null
  TOTAL=$(docker exec prospeccao_db psql -U admin -d prospeccao -tAc 'SELECT count(*) FROM "Lead";')
  echo "âœ… Banco restaurado com sucesso! Total de leads: ${TOTAL}"
else
  echo "âš ï¸ backup/prospeccao.sql nÃ£o encontrado â€” subindo banco limpo."
fi

# 6. Build e subida do container principal (scraper + painel + chips)
echo "ðŸ³ Construindo e iniciando aplicaÃ§Ã£o..."
docker compose up -d --build

IP_PUBLICO=$(curl -fsS -4 https://api.ipify.org 2>/dev/null || hostname -I | awk '{print $1}')

echo ""
echo "================================================================"
echo "âœ… TUDO RODANDO NA VPS!"
echo "ðŸŒ Painel:  http://${IP_PUBLICO}:${PORTA}"
echo "ðŸ‘¤ UsuÃ¡rio: ${USUARIO}"
echo "ðŸ”‘ Senha:   ${SENHA_ATUAL}"
echo "================================================================"
echo "ðŸ“± Abra o link acima no PC ou celular e escaneie o QR Code dos chips."
echo ""
