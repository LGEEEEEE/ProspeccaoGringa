// Gera contrato HTML + PDF preenchido para um lead
// Uso: npm run contrato                  (usa o último lead aprovado/quente, ou com prévia)
//      node gerar-contrato.js --id=<uuid> --dominio=exemplo.com
require('dotenv').config({ quiet: true });
const { PrismaClient } = require('@prisma/client');
const { gerarContrato } = require('./contrato');

const prisma = new PrismaClient();
const arg = (n) => process.argv.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];

async function main() {
    const id = arg('id');
    const lead = id
        ? await prisma.lead.findUnique({ where: { id } })
        : await prisma.lead.findFirst({
            where: { OR: [{ status: 'APROVADO' }, { status: 'INTERESSADO' }, { previewDir: { not: null } }] },
            orderBy: { updatedAt: 'desc' },
        });

    if (!lead) {
        console.log('⚠️ Nenhum lead encontrado.');
        await prisma.$disconnect();
        return;
    }

    console.log(`📄 Gerando contrato para ${lead.name} (${lead.location}, ${lead.country})...`);
    const { htmlPath, pdfPath } = await gerarContrato(lead, arg('dominio'));
    await prisma.lead.update({ where: { id: lead.id }, data: { contractPath: pdfPath } });
    console.log(`✅ PDF pronto: ${pdfPath}`);
    console.log(`📝 HTML editável: ${htmlPath}`);
    await prisma.$disconnect();
}

main().catch(async (e) => { console.error('❌', e.message); await prisma.$disconnect(); process.exit(1); });
