// Teste seguro da IA — zero envios.  Uso: node teste-ia.js
require('dotenv').config({ quiet: true });
const { PrismaClient } = require('@prisma/client');
const { gerarAlvoBusca, gerarMensagemInicial, gerarFollowUp, classificarResposta, MODELO, resumoUso } = require('./ia');
const { normalizarTelefone } = require('./utils');

const prisma = new PrismaClient();

const LEADS_EXEMPLO = [
    { name: "Joe's Plumbing", location: 'Tulsa', country: 'USA', niche: 'plumbers', rating: 4.8, reviews: 67 },
    { name: 'Fontanería Hermanos García', location: 'Murcia', country: 'Spain', niche: 'plumbers', rating: 4.6, reviews: 31 },
    { name: 'Canalizações Silva', location: 'Braga', country: 'Portugal', niche: 'plumbers' },
];

async function main() {
    console.log(`🧪 Teste da IA (Gemini: ${MODELO}) — modo seguro, zero envios\n`);

    console.log('📞 Normalização de telefone:');
    for (const [tel, pais] of [['(214) 555-0182', 'USA'], ['020 7946 0018', 'UK'], ['912 345 678', 'Portugal'], ['612 34 56 78', 'Spain']]) {
        console.log(`   ${tel} (${pais}) ->`, normalizarTelefone(tel, pais));
    }

    try {
        console.log('\n🗺  Alvo de busca:', await gerarAlvoBusca('Spain', 'roofers'));
    } catch (e) { console.error('❌ gerarAlvoBusca:', e.message); }

    let leads = [];
    try { leads = await prisma.lead.findMany({ where: { status: 'NOVO' }, take: 3 }); }
    catch (e) { console.warn('⚠️ Banco indisponível, usando leads de exemplo.'); }
    if (leads.length === 0) leads = LEADS_EXEMPLO;

    for (const lead of leads) {
        console.log(`\n🏢 ${lead.name} | ${lead.location}, ${lead.country}`);
        try {
            lead.firstMessage = await gerarMensagemInicial(lead);
            console.log(`   1ª msg: "${lead.firstMessage}" (${lead.firstMessage.length} chars)`);
            const fu = await gerarFollowUp(lead);
            console.log(`   Follow-up: "${fu}"`);
        } catch (e) { console.error('   ❌', e.message); }
    }

    try {
        const lead = { ...LEADS_EXEMPLO[0], firstMessage: 'Hi Joe! Noticed you don\'t have a website. Taking new clients?' };
        console.log('\n🏷  Classificação:', await classificarResposta(lead, 'yeah maybe, how much would that cost?'));
    } catch (e) { console.error('❌ classificarResposta:', e.message); }

    await prisma.$disconnect().catch(() => {});
    console.log('\n📈 Uso da IA nesta execução:', resumoUso());
    console.log('✅ Teste concluído.');
}

main();
