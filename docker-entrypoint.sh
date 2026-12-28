#!/bin/sh
set -e

echo "ðŸ—„ï¸  Sincronizando schema do banco (prisma db push)..."
npx prisma db push --skip-generate

echo "ðŸš€ Iniciando scraper, painel e disparos via pm2-runtime..."
exec npx pm2-runtime start ecosystem.config.js
