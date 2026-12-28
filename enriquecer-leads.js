// Enriquece leads antigos/sem fotos: busca no Google Maps, baixa fotos, captura nota/avaliações e atualiza prévia
// Uso: npm run enriquecer                          (enriquece até 30 leads prioritários)
//      node enriquecer-leads.js --todos            (roda até zerar todos os leads elegíveis sem verificação)
//      node enriquecer-leads.js --id=<uuid> --atualizar-previa
require('dotenv').config({ quiet: true });
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const { PrismaClient } = require('@prisma/client');
const { buscarEDetalharLugar, baixarFotos } = require('./detalhes');
const { gerarPreviaSite, publicarPrevia } = require('./previa');
const { sleep, aleatorio } = require('./utils');

puppeteer.use(StealthPlugin());
const prisma = new PrismaClient();

const args = process.argv.slice(2);
const argVal = (n) => args.find((a) => a.startsWith(`--${n}=`))?.split('=')[1];
const flag = (n) => args.includes(`--${n}`);

const ID_ALVO = argVal('id');
const TODOS = flag('todos');
const LIMITE = TODOS ? 50 : parseInt(argVal('limite') || '30', 10);
const ATUALIZAR_PREVIA = flag('atualizar-previa') || !!ID_ALVO;

const STATUS_ELEGIVEIS = ['APROVADO', 'INTERESSADO', 'RESPONDEU', 'ZAP_ENVIADO', 'FOLLOWUP_ENVIADO', 'NOVO'];

const chromeOpts = {
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}),
};

async function buscarProximoLote() {
    if (ID_ALVO) {
        const l = await prisma.lead.findUnique({ where: { id: ID_ALVO } });
        return l ? [l] : [];
    }
    // Pega leads que ainda não passaram pelo detalhe do Maps (mapsUrl == null) e não estão sem WhatsApp/inválidos
    const base = { mapsUrl: null };
    const quentes = await prisma.lead.findMany({
        where: { ...base, status: { in: ['APROVADO', 'INTERESSADO', 'RESPONDEU'] } },
        take: LIMITE,
    });
    if (quentes.length >= LIMITE) return quentes;

    const contatados = await prisma.lead.findMany({
        where: { ...base, status: { in: ['ZAP_ENVIADO', 'FOLLOWUP_ENVIADO'] } },
        orderBy: { sentAt: 'desc' },
        take: LIMITE - quentes.length,
    });
    const acum = [...quentes, ...contatados];
    if (acum.length >= LIMITE) return acum;

    // Prioriza celulares/países não-Espanha primeiro, mas também limpa os antigos da Espanha (detectando quem já tem site)
    const novos = await prisma.lead.findMany({
        where: { ...base, status: 'NOVO' },
        orderBy: [{ createdAt: 'desc' }],
        take: LIMITE - acum.length,
    });
    return [...acum, ...novos];
}

async function contarPendentes() {
    return prisma.lead.count({ where: { mapsUrl: null, status: { in: STATUS_ELEGIVEIS } } });
}

async function main() {
    const pendentesInicial = ID_ALVO ? 1 : await contarPendentes();
    if (pendentesInicial === 0) {
        console.log('✅ Fila zerada! Nenhum lead pendente de enriquecimento.');
        await prisma.$disconnect();
        return;
    }

    console.log(`🔍 Enriquecedor iniciado (${TODOS ? `modo --todos, ${pendentesInicial} pendentes` : `até ${LIMITE} leads`})...`);
    let browser = await puppeteer.launch(chromeOpts);
    let ok = 0, comSite = 0, naoAchou = 0, processadosDesdeReinicio = 0;

    try {
        while (true) {
            const lote = await buscarProximoLote();
            if (!lote.length) break;

            for (const lead of lote) {
                try {
                    if (!browser.connected || processadosDesdeReinicio >= 80) {
                        await browser.close().catch(() => {});
                        browser = await puppeteer.launch(chromeOpts);
                        processadosDesdeReinicio = 0;
                    }
                    processadosDesdeReinicio++;

                    const det = await buscarEDetalharLugar(browser, lead);
                    if (!det) {
                        await prisma.lead.update({ where: { id: lead.id }, data: { mapsUrl: 'NAO_ENCONTRADO' } });
                        naoAchou++;
                        console.log(`⚠️ [${ok + naoAchou}] ${lead.name} (${lead.country || '—'}): não encontrado no Maps.`);
                        continue;
                    }

                    const pastaFotos = det.fotos.length ? await baixarFotos(lead.id, det.fotos) : lead.photosDir;
                    const dadosUpdate = {
                        mapsUrl: det.mapsUrl || 'VERIFICADO',
                        address: det.endereco || lead.address,
                        category: det.categoria || lead.category,
                        rating: det.rating ?? lead.rating,
                        reviews: det.reviews ?? lead.reviews,
                        photos: det.fotos.length ? det.fotos : lead.photos,
                        photosDir: pastaFotos || lead.photosDir,
                        hasWebsite: det.hasWebsite,
                    };
                    if (det.hasWebsite && lead.status === 'NOVO') {
                        dadosUpdate.status = 'NAO_INTERESSADO';
                        dadosUpdate.lastError = 'Site detectado durante enriquecimento';
                        comSite++;
                    }

                    let atualizado = await prisma.lead.update({ where: { id: lead.id }, data: dadosUpdate });
                    ok++;
                    console.log(`✅ [${ok}] ${lead.name} (${lead.country || '—'}) | ⭐ ${atualizado.rating ?? '—'} (${atualizado.reviews ?? 0}) | 📸 ${det.fotos.length}${det.hasWebsite ? ' | 🌐 JÁ TEM SITE' : ''}`);

                    if (ATUALIZAR_PREVIA && (atualizado.previewDir || ID_ALVO)) {
                        const previewDir = await gerarPreviaSite(atualizado);
                        const previewUrl = (await publicarPrevia(previewDir, atualizado)) || atualizado.previewUrl;
                        atualizado = await prisma.lead.update({ where: { id: lead.id }, data: { previewDir, previewUrl } });
                        console.log(`   🚀 Prévia atualizada: ${previewUrl || previewDir}`);
                    }
                } catch (err) {
                    console.error(`❌ Erro em ${lead.name}: ${err.message}`);
                    await prisma.lead.update({ where: { id: lead.id }, data: { mapsUrl: 'ERRO_BUSCA' } }).catch(() => {});
                }

                if (TODOS || lote.length > 1) await sleep(aleatorio(1200, 2600));
            }

            if (!TODOS || ID_ALVO) break;
            const faltam = await contarPendentes();
            console.log(`\n📊 Parcial: ${ok} enriquecidos | ${comSite} já tinham site | ${naoAchou} não achados | ⏳ Restam ${faltam}\n`);
        }
    } finally {
        await browser.close().catch(() => {});
        await prisma.$disconnect();
    }

    console.log(`\n🏁 Enriquecimento finalizado: ${ok} enriquecidos | ${comSite} já tinham site | ${naoAchou} não encontrados.`);
}

main().catch(async (e) => { console.error('❌', e.message); await prisma.$disconnect(); process.exit(1); });
