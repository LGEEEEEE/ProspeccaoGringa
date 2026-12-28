// Relatório do funil no terminal.  Uso: node relatorio.js
require('dotenv').config({ quiet: true });
const { PrismaClient } = require('@prisma/client');
const { STATUS } = require('./config');

const prisma = new PrismaClient();

const CONTATADOS = [STATUS.ZAP_ENVIADO, STATUS.FOLLOWUP_ENVIADO, STATUS.RESPONDEU, STATUS.INTERESSADO, STATUS.APROVADO, STATUS.NAO_INTERESSADO, STATUS.OPT_OUT];
const RESPONDERAM = [STATUS.RESPONDEU, STATUS.INTERESSADO, STATUS.APROVADO, STATUS.NAO_INTERESSADO, STATUS.OPT_OUT];

function tabelaFunil(grupos, campo) {
    const linhas = {};
    for (const g of grupos) {
        const chave = g[campo] || '—';
        linhas[chave] ??= { leads: 0, contatados: 0, responderam: 0, interessados: 0 };
        const l = linhas[chave];
        l.leads += g._count._all;
        if (CONTATADOS.includes(g.status)) l.contatados += g._count._all;
        if (RESPONDERAM.includes(g.status)) l.responderam += g._count._all;
        if (g.status === STATUS.INTERESSADO || g.status === STATUS.APROVADO) l.interessados += g._count._all;
    }
    for (const l of Object.values(linhas)) {
        l['% resposta'] = l.contatados ? `${((l.responderam / l.contatados) * 100).toFixed(1)}%` : '-';
    }
    return linhas;
}

async function main() {
    const porStatus = await prisma.lead.groupBy({ by: ['status'], _count: { _all: true } });
    console.log('\n📊 Leads por status');
    console.table(Object.fromEntries(porStatus.map((s) => [s.status, s._count._all])));

    const porPais = await prisma.lead.groupBy({ by: ['country', 'status'], _count: { _all: true } });
    console.log('\n🌍 Funil por país');
    console.table(tabelaFunil(porPais, 'country'));

    const porNicho = await prisma.lead.groupBy({ by: ['niche', 'status'], _count: { _all: true } });
    console.log('\n🛠  Funil por nicho');
    console.table(tabelaFunil(porNicho, 'niche'));

    const quentes = await prisma.lead.findMany({
        where: { status: { in: [STATUS.INTERESSADO, STATUS.APROVADO] } },
        orderBy: { repliedAt: 'desc' },
        take: 20,
    });
    console.log(`\n🔥 Leads quentes (${quentes.length}) — responda o quanto antes!`);
    for (const l of quentes) {
        console.log(`\n• [${l.status}] ${l.name} — ${l.location}, ${l.country} — ${l.phone}`);
        console.log(`  🗨  "${l.lastReply}"`);
        if (l.previewUrl) console.log(`  🔗  ${l.previewUrl}`);
        else if (l.previewDir) console.log(`  📁  ${l.previewDir}`);
        if (l.contractPath) console.log(`  📄  ${l.contractPath}`);
        if (l.suggestedReply) console.log(`  ✍️  ${l.suggestedReply}`);
    }

    await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
