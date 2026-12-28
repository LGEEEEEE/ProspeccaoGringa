// Gera prévia HTML (e publica na Netlify se NETLIFY_AUTH_TOKEN estiver no .env)
// Uso: npm run previa               (pega o melhor lead com fotos que ainda não tem prévia)
//      node gerar-previa.js --id=<uuid>
require('dotenv').config({ quiet: true });
const { PrismaClient } = require('@prisma/client');
const { gerarPreviaSite, publicarPrevia } = require('./previa');

const prisma = new PrismaClient();
const idArg = process.argv.find((a) => a.startsWith('--id='))?.split('=')[1];

async function main() {
    const lead = idArg
        ? await prisma.lead.findUnique({ where: { id: idArg } })
        : await prisma.lead.findFirst({
            where: { previewDir: null, photosDir: { not: null } },
            orderBy: [{ reviews: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        });

    if (!lead) {
        console.log('⚠️ Nenhum lead encontrado para gerar prévia.');
        await prisma.$disconnect();
        return;
    }

    console.log(`🎨 Gerando prévia para: ${lead.name} (${lead.location}, ${lead.country})...`);
    const previewDir = await gerarPreviaSite(lead);
    const previewUrl = (await publicarPrevia(previewDir, lead)) || lead.previewUrl;

    await prisma.lead.update({ where: { id: lead.id }, data: { previewDir, previewUrl } });
    console.log(`✅ Prévia salva em: ${previewDir}/index.html`);
    if (previewUrl) console.log(`🚀 Publicada: ${previewUrl}`);
    else console.log('💡 Dica: configure CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID no .env para publicar na Cloudflare Pages.');
    await prisma.$disconnect();
}

main().catch(async (e) => { console.error('❌', e.message); await prisma.$disconnect(); process.exit(1); });
