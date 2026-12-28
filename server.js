// Scraper de leads no Google Maps (empresas SEM site, COM telefone) + fotos e detalhes
// Flags: --uma-vez (uma missão e sai) | --sem-banco (só mostra, não grava) | --pais=Spain | --nicho=plumbers
require('dotenv').config({ quiet: true });
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const { PrismaClient } = require('@prisma/client');
const { gerarAlvoBusca, MODELO, resumoUso } = require('./ia');
const { PAISES, NICHOS, STATUS, DISPARO, SCRAPER, sortearPaisPonderado } = require('./config');
const { extrairTelefone, normalizarTelefone, fusoValido, sleep, aleatorio } = require('./utils');
const { detalharLugar, baixarFotos, validarCorrespondencia, aceitarConsentimentoGoogle } = require('./detalhes');

puppeteer.use(StealthPlugin());
const prisma = new PrismaClient();

const args = process.argv.slice(2);
const flag = (nome) => args.includes(`--${nome}`);
const valor = (nome) => args.find((a) => a.startsWith(`--${nome}=`))?.split('=')[1];
const UMA_VEZ = flag('uma-vez');
const SEM_BANCO = flag('sem-banco');
const HEADLESS = process.env.HEADLESS === 'true';
const BAIXAR_FOTOS = process.env.BAIXAR_FOTOS !== 'false';
const chromeOpts = {
    headless: HEADLESS,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
    ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}),
};
const cidadesRecentes = []; // memória curta para o Gemini não repetir cidades

async function rolarFeed(page, maxRolagens = 15) {
    let anterior = 0;
    for (let i = 0; i < maxRolagens; i++) {
        const { total, fim } = await page.evaluate(() => {
            const feed = document.querySelector('div[role="feed"]');
            if (!feed) return { total: 0, fim: true };
            feed.scrollBy(0, 1500);
            const fim = /reached the end of the list/i.test(feed.innerText);
            return { total: feed.querySelectorAll('a[href*="/maps/place/"]').length, fim };
        });
        if (fim) break;
        if (total === anterior && i > 3) break; // parou de carregar
        anterior = total;
        await sleep(aleatorio(1200, 2200));
    }
}

async function gerarAlvo(paisForcado = null) {
    const pais = (paisForcado && PAISES[paisForcado])
        ? paisForcado
        : (valor('pais') && PAISES[valor('pais')] ? valor('pais') : sortearPaisPonderado());
    const nicho = valor('nicho') || NICHOS[aleatorio(0, NICHOS.length - 1)];
    console.log(`🧠 Gemini (${MODELO}): missão ${nicho} em ${pais}...`);

    try {
        const alvo = await gerarAlvoBusca(pais, nicho, cidadesRecentes);
        if (!alvo.query || !alvo.location) throw new Error('resposta incompleta');
        if (!fusoValido(alvo.timezone)) alvo.timezone = PAISES[pais].fusoPadrao;
        cidadesRecentes.push(alvo.location);
        if (cidadesRecentes.length > 30) cidadesRecentes.shift();
        return alvo;
    } catch (error) {
        console.error(`❌ Falha na IA (${error.message}). Pulando esta rodada.`);
        return null;
    }
}

async function extrairCards(page) {
    return page.evaluate(() => {
        const cards = [];
        document.querySelectorAll('div[role="feed"] > div > div[jsaction]').forEach((card) => {
            const linkPrincipal = card.querySelector('a[href*="/maps/place/"]');
            if (!linkPrincipal) return;

            const name = card.querySelector('.fontHeadlineSmall')?.innerText?.trim()
                || linkPrincipal.getAttribute('aria-label')?.trim();
            if (!name) return;

            // Tem site = existe algum link externo (fora do Google) no card, ex.: botão "Website"
            const hasWebsite = [...card.querySelectorAll('a[href]')].some((a) => {
                try {
                    const host = new URL(a.href).hostname;
                    return !/(^|\.)google\.[a-z.]+$|(^|\.)gstatic\.com$|(^|\.)goo\.gl$/i.test(host);
                } catch { return false; }
            }) || !!card.querySelector('a[data-value="Website"], a[aria-label*="website" i]');

            const notaLabel = card.querySelector('span[role="img"][aria-label]')?.getAttribute('aria-label') || '';
            const m = notaLabel.match(/([\d.,]+)\s*stars?\s*([\d.,]+)?\s*review/i);
            const miniatura = [...card.querySelectorAll('img[src]')].map((i) => i.src)
                .find((s) => /googleusercontent\.com|ggpht\.com/.test(s)) || null;

            cards.push({
                name,
                hasWebsite,
                mapsUrl: linkPrincipal.href,
                miniatura,
                text: card.innerText || '',
                rating: m ? parseFloat(m[1].replace(',', '.')) : null,
                reviews: m && m[2] ? parseInt(m[2].replace(/[.,]/g, ''), 10) : null,
            });
        });
        return cards;
    });
}

async function processarAlvo(browser, alvo) {
    console.log(`\n======================================================`);
    console.log(`🗺  Missão: "${alvo.query}" (${alvo.country} · ${alvo.timezone})`);
    console.log(`======================================================`);

    const page = await browser.newPage();
    try {
        // hl=en: interface em inglês = textos previsíveis para o parser, resultados continuam locais
        const url = `https://www.google.com/maps/search/${encodeURIComponent(alvo.query)}?hl=en`;
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 60000 });
        await aceitarConsentimentoGoogle(page);

        const temFeed = await page.waitForSelector('div[role="feed"]', { timeout: 15000 }).then(() => true).catch(() => false);
        if (!temFeed) {
            console.log('⚠️ Sem lista de resultados (resultado único ou bloqueio). Pulando.');
            return;
        }

        await rolarFeed(page);
        const cards = await extrairCards(page);

        // Detecta redes de spam na mesma busca (mesmo prefixo de telefone repetido 3+ vezes ou nome duplicado)
        const contagemPrefixo = new Map();
        const contagemNome = new Map();
        for (const c of cards) {
            const nKey = c.name.toLowerCase().trim();
            contagemNome.set(nKey, (contagemNome.get(nKey) || 0) + 1);
            const t = extrairTelefone(c.text, alvo.country);
            if (t) {
                const pref = t.e164.slice(0, -3); // mesmo bloco de ~1000 números
                contagemPrefixo.set(pref, (contagemPrefixo.get(pref) || 0) + 1);
            }
        }
        const ehNomeSpam = (nome) => /\b(24\/7|near me|best\s+\w+\s+in|cheap\s+\w+\s+repair)\b/i.test(nome);

        let semSite = 0, novos = 0, repetidos = 0, semTelefone = 0, fechados = 0, siteNoDetalhe = 0, spam = 0, fracos = 0;
        for (const card of cards) {
            if (card.hasWebsite) continue;
            if (/permanently closed|temporarily closed/i.test(card.text)) { fechados++; continue; }

            // Filtro de qualidade: exige mínimo de avaliações e nota (foca em negócios reais com caixa)
            if ((card.reviews ?? 0) < SCRAPER.minAvaliacoes || (card.rating ?? 0) < SCRAPER.minNota) {
                fracos++;
                continue;
            }

            // Filtro anti-spam: nome repetido na mesma cidade ou keyword-stuffing
            const nKey = card.name.toLowerCase().trim();
            if ((contagemNome.get(nKey) || 0) >= 2 || ehNomeSpam(card.name)) {
                spam++;
                continue;
            }

            // Telefone do card (rápido) para checar spam de bloco e duplicado antes de abrir o detalhe
            let tel = extrairTelefone(card.text, alvo.country);
            if (tel && (contagemPrefixo.get(tel.e164.slice(0, -3)) || 0) >= 3) { spam++; continue; }
            if (tel && !SEM_BANCO && await prisma.lead.findUnique({ where: { phone: tel.e164 } })) { repetidos++; continue; }

            // Abre a página do lugar: confirma que não tem site, pega telefone exato, endereço, categoria e fotos
            let det = null;
            try {
                det = await detalharLugar(browser, card.mapsUrl);
            } catch (err) {
                console.warn(`   ⚠️ Detalhe falhou para ${card.name}: ${err.message}`);
            }
            if (det?.hasWebsite) { siteNoDetalhe++; continue; }
            if (det) {
                const check = validarCorrespondencia(
                    { name: card.name, phone: det.telefone || tel?.e164, country: alvo.country, location: alvo.location },
                    det
                );
                if (!check.valido) { spam++; continue; }
            }
            semSite++;

            if (det?.telefone) tel = normalizarTelefone(det.telefone, alvo.country) || tel;
            if (!tel) { semTelefone++; continue; }

            const fotos = det?.fotos?.length ? det.fotos : (card.miniatura ? [card.miniatura] : []);
            const dados = {
                name: card.name,
                phone: tel.e164,
                phoneType: tel.tipo,
                hasWebsite: false,
                location: alvo.location,
                country: alvo.country,
                timezone: alvo.timezone,
                niche: alvo.niche,
                query: alvo.query,
                rating: card.rating,
                reviews: card.reviews,
                address: det?.endereco || null,
                category: det?.categoria || null,
                mapsUrl: card.mapsUrl,
                photos: fotos,
                status: STATUS.NOVO,
            };

            if (SEM_BANCO) {
                console.log(`   🧪 ${dados.name} | ${dados.phone} (${dados.phoneType}) | ⭐ ${dados.rating ?? '-'} (${dados.reviews ?? 0}) | ${dados.category ?? ''} | 📸 ${fotos.length} fotos`);
                if (fotos[0]) console.log(`      ${fotos[0]}`);
                novos++;
                continue;
            }

            if (await prisma.lead.findUnique({ where: { phone: tel.e164 } })) { repetidos++; continue; }
            try {
                const lead = await prisma.lead.create({ data: dados });
                if (BAIXAR_FOTOS && fotos.length) {
                    const pasta = await baixarFotos(lead.id, fotos);
                    if (pasta) await prisma.lead.update({ where: { id: lead.id }, data: { photosDir: pasta } });
                }
                console.log(`   💾 ${dados.name} | ${dados.phone} | 📸 ${fotos.length}`);
                novos++;
            } catch (err) {
                console.error(`❌ Erro ao salvar ${card.name}:`, err.message);
            }
            await sleep(aleatorio(800, 2000)); // ritmo humano entre detalhes
        }

        console.log(`📊 ${cards.length} empresas | ${semSite} sem site | 💾 ${novos} novos | ♻️ ${repetidos} já existiam | 🛡 ${spam} spam | 📉 ${fracos} <${SCRAPER.minAvaliacoes} aval./nota<${SCRAPER.minNota} | 🌐 ${siteNoDetalhe} site no detalhe | 📵 ${semTelefone} sem tel | 🚫 ${fechados} fechadas`);
    } catch (err) {
        console.error(`❌ Erro na missão: ${err.message}`);
    } finally {
        await page.close().catch(() => {});
    }
}

async function runAutopilot() {
    console.log(`🤖 Iniciando o scraper (headless=${HEADLESS}${UMA_VEZ ? ', uma vez' : ''}${SEM_BANCO ? ', SEM gravar no banco' : ''})...`);
    let browser = await puppeteer.launch(chromeOpts);

    while (true) {
        try {
            let paisForcado = null;
            if (!UMA_VEZ && !SEM_BANCO && DISPARO.maxFilaNovos > 0) {
                // Conta apenas leads novos já verificados (com mapsUrl), para leads antigos sem verificação não travarem o scraper
                const [naFila, naFilaBrasil] = await Promise.all([
                    prisma.lead.count({ where: { status: STATUS.NOVO, mapsUrl: { startsWith: 'http' } } }),
                    prisma.lead.count({ where: { status: STATUS.NOVO, country: 'Brazil', mapsUrl: { startsWith: 'http' } } }),
                ]);
                if (naFila >= DISPARO.maxFilaNovos) {
                    if (DISPARO.minFilaBrasil > 0 && naFilaBrasil < DISPARO.minFilaBrasil) {
                        console.log(`🇧🇷 Fila global cheia (${naFila}), mas Brasil tem ${naFilaBrasil}/${DISPARO.minFilaBrasil}. Buscando leads no Brasil...`);
                        paisForcado = 'Brazil';
                    } else {
                        console.log(`⏸️  Fila já tem ${naFila}/${DISPARO.maxFilaNovos} leads NOVO (Brasil: ${naFilaBrasil}). Pausando 30 min para economizar cota da IA.`);
                        await sleep(30 * 60 * 1000);
                        continue;
                    }
                }
            }
            if (!browser.connected) {
                console.log('🔄 Navegador caiu, reabrindo...');
                browser = await puppeteer.launch(chromeOpts);
            }
            const alvo = await gerarAlvo(paisForcado);
            if (alvo) await processarAlvo(browser, alvo);
        } catch (err) {
            console.error('❌ Erro inesperado no loop:', err.message);
        }

        if (UMA_VEZ) {
            console.log('\n📈 Uso da IA:', resumoUso());
            await browser.close().catch(() => {});
            await prisma.$disconnect();
            return;
        }

        const espera = aleatorio(60, 120);
        console.log(`\n⏳ Próxima busca em ${espera}s...`);
        await sleep(espera * 1000);
    }
}

process.on('SIGINT', async () => {
    await prisma.$disconnect();
    process.exit(0);
});

runAutopilot();
