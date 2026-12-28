// Captura de detalhes, nota/avaliações e fotos de um lugar no Google Maps com validação rigorosa
const fs = require('fs/promises');
const path = require('path');
const { sleep, normalizarTelefone } = require('./utils');

const PASTA_FOTOS = path.join(__dirname, 'fotos');
const MAX_FOTOS = parseInt(process.env.MAX_FOTOS || '8', 10);

// Caixas geográficas aproximadas (lat/lng) para impedir que o Google Maps devolva um lugar de outro país
const LIMITES_PAIS = {
    Portugal: { lat: [32.0, 42.3], lng: [-31.6, -6.0] }, // inclui Madeira e Açores
    Spain:    { lat: [27.5, 44.0], lng: [-18.5, 4.6] },  // inclui Canárias e Baleares
    Italy:    { lat: [35.3, 47.2], lng: [6.5, 18.8] },
    France:   { lat: [41.2, 51.3], lng: [-5.5, 9.8] },
    UK:       { lat: [49.7, 61.0], lng: [-8.8, 2.2] },
    Ireland:  { lat: [51.3, 55.6], lng: [-10.8, -5.8] },
    USA:      { lat: [18.8, 71.6], lng: [-170.0, -66.5] },
    Brazil:   { lat: [-34.0, 5.5], lng: [-74.5, -34.5] },
};

const PADROES_OUTRO_PAIS = {
    Brazil:   /(brazil|brasil|\b\d{5}-\d{3}\b|,\s*[A-Za-zÀ-ÿ\s]+\s*-\s*(AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)\b)/i,
    Portugal: /,\s*portugal\s*$/i,
    Spain:    /,\s*(spain|españa)\s*$/i,
    Italy:    /,\s*(italy|italia)\s*$/i,
    France:   /,\s*france\s*$/i,
    UK:       /,\s*(united kingdom|uk|england|scotland|wales|northern ireland)\s*$/i,
    Ireland:  /,\s*ireland\s*$/i,
    USA:      /,\s*(united states|usa)\s*$/i,
};

// Palavras genéricas de nicho/tipo societário que sozinhas NÃO provam que é a mesma empresa
const PALAVRAS_GENERICAS = new Set([
    'lda', 'ltda', 'ltd', 'limited', 'llc', 'inc', 'corp', 'slu', 'mei', 'eireli', 'epp', 'unipessoal',
    'the', 'and', 'for', 'com', 'dos', 'das', 'del', 'los', 'las', 'por', 'para',
    'plumbing', 'plumber', 'plumbers', 'electric', 'electrical', 'electrician', 'electricians', 'electricista', 'eletricista', 'eletro', 'electro', 'eletricidade', 'electricidad',
    'painting', 'painter', 'painters', 'pintura', 'pinturas', 'pintor', 'pintores', 'decorating', 'decoracoes',
    'roofing', 'roofer', 'roofers', 'telhados', 'telhadista', 'tejados',
    'heating', 'cooling', 'hvac', 'clima', 'climatizacao', 'climatizacion', 'avac', 'air', 'conditioning', 'refrigeracao',
    'landscaping', 'landscaper', 'garden', 'gardening', 'jardinagem', 'jardineria', 'paisagismo', 'lawn',
    'service', 'services', 'servicos', 'servicios', 'solutions', 'solucoes', 'soluciones', 'reparacoes', 'reformas', 'construcoes', 'manutencao', 'home', 'auto', 'store', 'shop', 'company', 'group',
]);

/** Converte miniatura do Google (=w80-h106-k-no / =s44...) para alta resolução. */
function altaResolucao(url) {
    if (!/googleusercontent\.com|ggpht\.com/.test(url)) return url;
    return url.replace(/=(w\d+-h\d+|s\d+|h\d+-w\d+)[^/?#]*$/i, '=w1200-h900-k-no');
}

function normalizarTexto(s) {
    return String(s || '')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function extrairCoordenadasUrl(url) {
    const m = String(url || '').match(/@(-?\d+\.\d+),(-?\d+\.\d+)/);
    return m ? { lat: parseFloat(m[1]), lng: parseFloat(m[2]) } : null;
}

function extrairTituloUrl(url) {
    const m = String(url || '').match(/\/maps\/place\/([^/@?]+)/);
    if (!m) return '';
    try { return decodeURIComponent(m[1].replace(/\+/g, ' ')).trim(); } catch { return m[1]; }
}

function tokensDistintivos(texto, cidade = '') {
    const cidadeNorm = new Set(normalizarTexto(cidade).split(' ').filter((w) => w.length >= 3));
    return normalizarTexto(texto)
        .split(' ')
        .filter((w) => w.length >= 3 && !PALAVRAS_GENERICAS.has(w) && !cidadeNorm.has(w));
}

function calcularSimilaridadeNome(nomeLead, tituloMaps, cidade = '') {
    const aNorm = normalizarTexto(nomeLead);
    const bNorm = normalizarTexto(tituloMaps);
    if (!aNorm || !bNorm) return { score: 0, distintivosComuns: 0 };
    if (aNorm === bNorm) return { score: 1, distintivosComuns: 2 };

    const tA = tokensDistintivos(nomeLead, cidade);
    const tB = tokensDistintivos(tituloMaps, cidade);
    const baseA = tA.length ? tA : normalizarTexto(nomeLead).split(' ').filter((w) => w.length >= 2);
    const baseB = tB.length ? tB : normalizarTexto(tituloMaps).split(' ').filter((w) => w.length >= 2);
    if (!baseA.length || !baseB.length) return { score: 0, distintivosComuns: 0 };

    const casa = (w, lista) => lista.some((u) => u === w || (w.length >= 4 && u.length >= 4 && (u.includes(w) || w.includes(u))));
    const comunsA = baseA.filter((w) => casa(w, baseB)).length;
    const comunsB = baseB.filter((w) => casa(w, baseA)).length;
    const menor = Math.min(baseA.length, baseB.length);
    const distintivosComuns = tA.filter((w) => casa(w, tB)).length;

    return {
        score: Math.min(1, Math.max(comunsA, comunsB) / menor),
        distintivosComuns,
    };
}

function compararTelefones(telLead, telMaps, pais) {
    if (!telLead || !telMaps) return 'SEM_COMPARACAO';
    const leadLimpo = String(telLead).replace(/\D/g, '');
    const normMaps = normalizarTelefone(telMaps, pais);
    const mapsLimpo = normMaps ? normMaps.e164.replace(/\D/g, '') : String(telMaps).replace(/\D/g, '');
    if (!leadLimpo || !mapsLimpo) return 'SEM_COMPARACAO';
    if (leadLimpo === mapsLimpo) return 'IGUAL';
    // Se ambos têm DDI explícito (ex.: +55 vs +351) e diferem nos 2 primeiros dígitos
    if (String(telMaps).trim().startsWith('+') && leadLimpo.slice(0, 2) !== mapsLimpo.slice(0, 2)) {
        return 'DDI_DIVERGENTE';
    }
    if (leadLimpo.length >= 8 && mapsLimpo.length >= 8 && leadLimpo.slice(-9) === mapsLimpo.slice(-9)) {
        return 'IGUAL';
    }
    return 'DIFERENTE';
}

/**
 * Valida rigorosamente se o resultado do Google Maps realmente corresponde ao lead.
 * Impede que buscas sem país ou homônimos puxem empresas de outro país (ex.: Acre no lugar de Coimbra)
 * ou páginas de cidade/concorrentes.
 * @returns {{ valido: boolean, motivo: string }}
 */
function validarCorrespondencia(lead, det) {
    if (!det) return { valido: false, motivo: 'sem_detalhes' };
    const url = String(det.mapsUrl || '');
    if (!url.includes('/maps/place/')) {
        return { valido: false, motivo: 'nao_e_place' };
    }
    // Página de cidade/região (ex.: "Bilbao", "Braga") não tem telefone, endereço nem categoria comercial
    if (!det.telefone && !det.endereco && !det.categoria) {
        return { valido: false, motivo: 'pagina_sem_dados_empresa' };
    }

    // 1) Validação geográfica por coordenadas do mapsUrl
    const lim = LIMITES_PAIS[lead.country];
    const coords = extrairCoordenadasUrl(url);
    if (lim && coords) {
        const dentroLat = coords.lat >= lim.lat[0] && coords.lat <= lim.lat[1];
        const dentroLng = coords.lng >= lim.lng[0] && coords.lng <= lim.lng[1];
        if (!dentroLat || !dentroLng) {
            return { valido: false, motivo: `fora_do_pais (${coords.lat.toFixed(2)},${coords.lng.toFixed(2)} fora de ${lead.country})` };
        }
    }

    // 2) Validação de país no endereço
    const end = String(det.endereco || '');
    if (end && lead.country) {
        if (lead.country !== 'Brazil' && PADROES_OUTRO_PAIS.Brazil.test(end)) {
            // Exceção: ruas chamadas "Av. do Brasil" / "Rua do Brasil" em Portugal/Espanha que terminam em ", Portugal" ou ", Spain"
            const terminaNoPaisCerto = PADROES_OUTRO_PAIS[lead.country]?.test(end);
            const temCepOuUfBr = /(\b\d{5}-\d{3}\b|,\s*[A-Za-zÀ-ÿ\s]+\s*-\s*(AC|AL|AP|AM|BA|CE|DF|ES|GO|MA|MT|MS|MG|PA|PB|PR|PE|PI|RJ|RN|RS|RO|RR|SC|SP|SE|TO)\b)/.test(end);
            if (temCepOuUfBr || !terminaNoPaisCerto) {
                return { valido: false, motivo: 'endereco_brasil_em_gringo' };
            }
        }
        for (const [outroPais, regex] of Object.entries(PADROES_OUTRO_PAIS)) {
            if (outroPais === lead.country || outroPais === 'Brazil') continue;
            if (regex.test(end)) {
                return { valido: false, motivo: `pais_endereco_divergente (${outroPais} != ${lead.country})` };
            }
        }
    }

    // 3) Validação por telefone e nome
    const compTel = compararTelefones(lead.phone, det.telefone, lead.country);
    if (compTel === 'DDI_DIVERGENTE') {
        return { valido: false, motivo: 'ddi_divergente' };
    }
    if (compTel === 'IGUAL') {
        return { valido: true, motivo: 'telefone_igual' };
    }

    const titulo = det.titulo || extrairTituloUrl(url);
    const sim = calcularSimilaridadeNome(lead.name, titulo, lead.location);

    if (compTel === 'DIFERENTE') {
        // Telefone diferente: só aceita se o nome distintivo for praticamente idêntico E cidade bater no endereço
        const cidadeOk = !lead.location || !end || normalizarTexto(end).includes(normalizarTexto(lead.location));
        if (sim.score >= 0.85 && sim.distintivosComuns >= 1 && cidadeOk) {
            return { valido: true, motivo: 'nome_quase_identico_tel_secundario' };
        }
        return { valido: false, motivo: `telefone_divergente (sim=${sim.score.toFixed(2)}, titulo="${titulo}")` };
    }

    // Sem telefone no Maps: exige boa correspondência de nome distintivo + cidade no endereço (quando houver)
    const cidadeOk = !lead.location || !end || normalizarTexto(end).includes(normalizarTexto(lead.location));
    if (sim.score >= 0.6 && sim.distintivosComuns >= 1 && cidadeOk) {
        return { valido: true, motivo: 'nome_e_cidade_ok' };
    }
    return { valido: false, motivo: `nome_divergente (sim=${sim.score.toFixed(2)}, dist=${sim.distintivosComuns}, titulo="${titulo}")` };
}

async function extrairDaPaginaDoLugar(page) {
    await page.waitForSelector('h1', { timeout: 15000 }).catch(() => {});
    await page.waitForSelector('div[role="main"] img[src*="googleusercontent"], div[role="main"] img[src*="ggpht"]', { timeout: 5000 }).catch(() => {});
    // Rola um pouco o painel lateral para carregar a faixa de fotos
    await page.evaluate(() => {
        const scroller = document.querySelector('div[role="main"] div.m6QErb[aria-label], div[role="main"]');
        if (scroller) scroller.scrollBy(0, 600);
    }).catch(() => {});
    await sleep(1400);

    const dados = await page.evaluate(() => {
        const main = document.querySelector('div[role="main"]') || document.body;
        const attr = (sel, a) => main.querySelector(sel)?.getAttribute(a) || null;

        const titulo = main.querySelector('h1')?.innerText?.trim() || null;
        const site = attr('a[data-item-id="authority"]', 'href')
            || attr('button[data-item-id="authority"]', 'aria-label')
            || attr('a[aria-label^="Website:"]', 'href');
        const telId = attr('button[data-item-id^="phone:tel:"]', 'data-item-id');
        const telLabel = attr('button[data-item-id^="phone:"]', 'aria-label');
        const endereco = attr('button[data-item-id="address"]', 'aria-label');
        const categoria = main.querySelector('button[jsaction*="category"]')?.innerText?.trim() || null;

        // Nota e número de avaliações na página de detalhe
        let rating = null;
        let reviews = null;
        const blocoNota = main.querySelector('div.F7nice') || main;
        const starEl = blocoNota.querySelector('span[role="img"][aria-label*="star" i]');
        if (starEl) {
            const m = (starEl.getAttribute('aria-label') || '').match(/([\d.,]+)/);
            if (m) rating = parseFloat(m[1].replace(',', '.'));
        }
        const revEl = blocoNota.querySelector('span[aria-label*="review" i], button[aria-label*="review" i]');
        if (revEl) {
            const m = (revEl.getAttribute('aria-label') || '').match(/([\d.,]+)/);
            if (m) reviews = parseInt(m[1].replace(/[.,\s]/g, ''), 10);
        }
        if (rating === null || reviews === null) {
            const txt = (blocoNota.innerText || '').replace(/\s+/g, ' ');
            const m = txt.match(/([1-5][.,]\d)\s*\(([\d.,]+)\)/);
            if (m) {
                if (rating === null) rating = parseFloat(m[1].replace(',', '.'));
                if (reviews === null) reviews = parseInt(m[2].replace(/[.,\s]/g, ''), 10);
            }
        }

        const urls = new Set();
        const ehFotoDoLugar = (u) => u && /googleusercontent\.com|ggpht\.com/.test(u)
            && !/googleusercontent\.com\/a[-/]/.test(u); // exclui avatares de quem avaliou
        main.querySelectorAll('img[src]').forEach((img) => {
            const r = img.getBoundingClientRect();
            if (ehFotoDoLugar(img.src) && (r.width >= 60 || img.naturalWidth >= 60)) urls.add(img.src);
        });
        main.querySelectorAll('[style*="background-image"]').forEach((el) => {
            const m = el.getAttribute('style').match(/url\(["']?([^"')]+)["']?\)/);
            if (m && ehFotoDoLugar(m[1])) urls.add(m[1]);
        });

        return {
            titulo,
            site,
            telefone: telId ? telId.replace(/^phone:tel:/, '') : (telLabel ? telLabel.replace(/^[^:]*:\s*/, '') : null),
            endereco: endereco ? endereco.replace(/^[^:]*:\s*/, '').trim() : null,
            categoria,
            rating,
            reviews,
            fotos: [...urls],
        };
    });

    const fotos = [...new Set(dados.fotos.map(altaResolucao))].slice(0, MAX_FOTOS);
    return { ...dados, fotos, mapsUrl: page.url(), hasWebsite: !!dados.site };
}

/** Fecha a tela de consentimento de cookies do Google (consent.google.com) comum em servidores fora do Brasil. */
async function aceitarConsentimentoGoogle(page) {
    if (!/consent\.google\./i.test(page.url())) return false;
    try {
        await Promise.all([
            page.waitForNavigation({ waitUntil: 'networkidle2', timeout: 25000 }).catch(() => {}),
            page.evaluate(() => {
                const btns = [...document.querySelectorAll('button, input[type="submit"]')];
                const alvo = btns.find((b) => /accept all|i agree|aceitar tudo|tout accepter|alle akzeptieren|aceptar todo|accetta tutto/i.test(b.innerText || b.value || b.getAttribute('aria-label') || ''))
                    || btns.find((b) => /reject all|rejeitar tudo/i.test(b.innerText || b.value || ''))
                    || document.querySelector('form button');
                if (alvo) alvo.click();
            }),
        ]);
        await sleep(1000);
        return true;
    } catch {
        return false;
    }
}

/**
 * Abre a página do lugar por URL direta e extrai site, telefone, endereço, categoria, nota, avaliações e fotos.
 */
async function detalharLugar(browser, mapsUrl) {
    const page = await browser.newPage();
    try {
        const url = mapsUrl.includes('hl=') ? mapsUrl : `${mapsUrl}${mapsUrl.includes('?') ? '&' : '?'}hl=en`;
        await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
        await aceitarConsentimentoGoogle(page);
        return await extrairDaPaginaDoLugar(page);
    } finally {
        await page.close().catch(() => {});
    }
}

/**
 * Busca um lead antigo (sem mapsUrl) no Google Maps e valida rigorosamente país, telefone e nome.
 * Retorna null se nenhum resultado for comprovadamente a empresa do lead (nunca grava lixo!).
 */
async function buscarEDetalharLugar(browser, lead) {
    if (lead.mapsUrl && /^https?:\/\/.*\/maps\/place\//i.test(lead.mapsUrl)) {
        const det = await detalharLugar(browser, lead.mapsUrl);
        if (validarCorrespondencia(lead, det).valido) return det;
    }

    const nomeTemCidade = lead.location && normalizarTexto(lead.name).includes(normalizarTexto(lead.location));
    const queries = [
        // 1º: telefone exato (com país) — maior precisão no Maps
        [lead.phone, lead.country].filter(Boolean).join(' '),
        lead.phone,
        // 2º: nome + cidade + país (SEMPRE inclui o país para o IP do Brasil não puxar resultado BR!)
        nomeTemCidade
            ? [lead.name, lead.country].filter(Boolean).join(', ')
            : [lead.name, lead.location, lead.country].filter(Boolean).join(', '),
        // 3º: nome + país
        [lead.name, lead.country].filter(Boolean).join(', '),
    ].filter((q, i, arr) => q && arr.indexOf(q) === i);

    const page = await browser.newPage();
    const visitados = new Set();
    try {
        for (const q of queries) {
            const url = `https://www.google.com/maps/search/${encodeURIComponent(q)}?hl=en`;
            await page.goto(url, { waitUntil: 'networkidle2', timeout: 45000 });
            await aceitarConsentimentoGoogle(page);
            await page.waitForSelector('h1, div[role="feed"]', { timeout: 8000 }).catch(() => {});
            await sleep(1500);

            const estado = await page.evaluate(() => {
                const ehPlace = location.href.includes('/maps/place/');
                const links = [...document.querySelectorAll('div[role="feed"] a[href*="/maps/place/"], a[href*="/maps/place/"]')]
                    .map((a) => ({ href: a.href, label: a.getAttribute('aria-label') || a.innerText || '' }))
                    .filter((x) => x.href);
                return { ehPlace, links };
            });

            if (estado.ehPlace) {
                const det = await extrairDaPaginaDoLugar(page);
                const val = validarCorrespondencia(lead, det);
                if (val.valido) return det;
                console.log(`   🛡️ Descartado resultado inválido para "${lead.name}" (${q}): ${val.motivo}`);
                continue;
            }

            // Ordena candidatos do feed por afinidade de nome e testa até 3 links reais
            const candidatos = estado.links
                .filter((x) => !visitados.has(x.href))
                .map((x) => ({ ...x, sim: calcularSimilaridadeNome(lead.name, x.label, lead.location).score }))
                .sort((a, b) => b.sim - a.sim)
                .slice(0, 3);

            for (const cand of candidatos) {
                visitados.add(cand.href);
                const dest = cand.href.includes('hl=') ? cand.href : `${cand.href}${cand.href.includes('?') ? '&' : '?'}hl=en`;
                await page.goto(dest, { waitUntil: 'networkidle2', timeout: 45000 });
                await aceitarConsentimentoGoogle(page);
                const det = await extrairDaPaginaDoLugar(page);
                const val = validarCorrespondencia(lead, det);
                if (val.valido) return det;
                console.log(`   🛡️ Candidato rejeitado para "${lead.name}": ${val.motivo}`);
            }
        }
        return null;
    } finally {
        await page.close().catch(() => {});
    }
}

/** Baixa as fotos para fotos/<leadId>/N.jpg. Retorna a pasta (ou null se nada foi baixado). */
async function baixarFotos(leadId, urls) {
    if (!urls?.length) return null;
    const pasta = path.join(PASTA_FOTOS, leadId);
    await fs.mkdir(pasta, { recursive: true });
    let baixadas = 0;
    for (const [i, url] of urls.entries()) {
        try {
            const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
            if (!res.ok) continue;
            const tipo = res.headers.get('content-type') || '';
            const ext = tipo.includes('png') ? 'png' : tipo.includes('webp') ? 'webp' : 'jpg';
            await fs.writeFile(path.join(pasta, `${i + 1}.${ext}`), Buffer.from(await res.arrayBuffer()));
            baixadas++;
        } catch { /* ignora foto com erro */ }
    }
    return baixadas ? path.relative(__dirname, pasta) : null;
}

module.exports = {
    detalharLugar,
    buscarEDetalharLugar,
    baixarFotos,
    altaResolucao,
    validarCorrespondencia,
    aceitarConsentimentoGoogle,
    LIMITES_PAIS,
};
