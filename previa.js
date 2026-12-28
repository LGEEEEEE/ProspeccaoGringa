// Gera prévia de site de alto nível (template fixo + conteúdo IA + fotos locais) e publica na Netlify
require('dotenv').config({ quiet: true });
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { PAISES } = require('./config');
const { gerarConteudoSite, limparNomeEmpresa } = require('./ia');
const { buscarEDetalharLugar, baixarFotos, validarCorrespondencia } = require('./detalhes');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');

puppeteer.use(StealthPlugin());

const PASTA_PREVIAS = path.join(__dirname, 'previas');
const TEMPLATES = {
    editorial: { nome: 'Editorial Dark', arquivo: path.join(__dirname, 'previa-template.html') },
    modern:    { nome: 'Clean Studio',   arquivo: path.join(__dirname, 'previa-template-modern.html') },
    bold:      { nome: 'Trade Pro',      arquivo: path.join(__dirname, 'previa-template-bold.html') },
};

const PALETAS = {
    plumbers:     { primary: '#0284c7', dark: '#0369a1', accent: '#38bdf8', soft: 'rgba(2,132,199,.16)' },
    electricians: { primary: '#d97706', dark: '#b45309', accent: '#fbbf24', soft: 'rgba(217,119,6,.16)' },
    roofers:      { primary: '#c2410c', dark: '#9a3412', accent: '#fb923c', soft: 'rgba(194,65,12,.16)' },
    painters:     { primary: '#4f46e5', dark: '#3730a3', accent: '#2dd4bf', soft: 'rgba(79,70,229,.16)' },
    HVAC:         { primary: '#0891b2', dark: '#155e75', accent: '#22d3ee', soft: 'rgba(8,145,178,.16)' },
    landscapers:  { primary: '#15803d', dark: '#166534', accent: '#4ade80', soft: 'rgba(21,128,61,.16)' },
};

const SVG_ICONS = [
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/></svg>',
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><polyline points="9 22 9 12 15 12 15 22"/></svg>',
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>',
    '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>',
];

function escolherTemplate(lead, preferido = '') {
    if (preferido && TEMPLATES[preferido]) return preferido;
    const cat = `${lead.niche || ''} ${lead.category || ''}`.toLowerCase();
    if (/paint|pintor|landscap|jard|paisag|store|loja|shop|bar|decor|remodel|interior|design|novelty/.test(cat)) {
        return 'modern';
    }
    // Alterna de forma determinística entre Trade Pro (alta conversão) e Editorial Dark para ofícios técnicos
    const hash = [...String(lead.id || lead.name || '')].reduce((a, c) => a + c.charCodeAt(0), 0);
    return hash % 2 === 0 ? 'bold' : 'editorial';
}

const esc = (s) => String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function slugSeguro(texto) {
    return String(texto || 'site')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 32) || 'site';
}

function iniciais(nome) {
    const p = nome.split(/\s+/).filter(Boolean);
    return ((p[0]?.[0] || '') + (p[1]?.[0] || p[0]?.[1] || '')).toUpperCase() || 'CT';
}

/** Copia fotos baixadas do lead para previas/<id>/img/ (se não estiverem em disco, baixa de lead.photos automaticamente). */
async function prepararFotos(lead, pastaDestino) {
    const caminhos = [];
    let origem = lead.photosDir
        ? (path.isAbsolute(lead.photosDir) ? lead.photosDir : path.join(__dirname, lead.photosDir))
        : path.join(__dirname, 'fotos', lead.id);

    // Na VPS (sem os 1.7 GB de fotos locais), baixa automaticamente sob demanda pelas URLs salvas no banco
    if ((!fsSync.existsSync(origem) || !(await fs.readdir(origem).catch(() => [])).some((f) => /\.(jpg|jpeg|png|webp)$/i.test(f))) && lead.photos?.length) {
        const baixou = await baixarFotos(lead.id, lead.photos.slice(0, 6)).catch(() => null);
        if (baixou) origem = path.join(__dirname, baixou);
    }

    if (origem && fsSync.existsSync(origem)) {
        const arquivos = (await fs.readdir(origem)).filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f)).slice(0, 6);
        if (arquivos.length) {
            const imgDir = path.join(pastaDestino, 'img');
            await fs.mkdir(imgDir, { recursive: true });
            for (const arq of arquivos) {
                await fs.copyFile(path.join(origem, arq), path.join(imgDir, arq));
                caminhos.push(`img/${arq}`);
            }
            return caminhos;
        }
    }
    return (lead.photos || []).slice(0, 6);
}

async function montarHtml(lead, copy, fotos, templateKey = '') {
    const tplId = escolherTemplate(lead, templateKey);
    const tpl = TEMPLATES[tplId] || TEMPLATES.editorial;
    const nome = limparNomeEmpresa(lead.name) || lead.name;
    const paleta = PALETAS[lead.niche] || PALETAS.plumbers;
    const lang = PAISES[lead.country]?.lang || 'en';
    const waNum = String(lead.phone || '').replace(/\D/g, '');
    const localLine = [lead.location, lead.country].filter(Boolean).join(', ');
    const badge = lead.rating
        ? `${lead.rating.toFixed(1)} · ${lead.reviews || ''} ${copy.labels.reviews}`.trim()
        : `${lead.category || lead.niche || nome} · ${lead.location || ''}`;

    const heroPhoto = fotos[0] || null;
    const heroMedia = heroPhoto ? `
      <div class="hero-media">
        <div class="hero-frame">
          <img src="${esc(heroPhoto)}" alt="${esc(nome)}" />
        </div>
        <div class="hero-float">
          <div><strong>${esc(nome)}</strong><span>${esc(localLine)}</span></div>
          <div class="rating-chip">${lead.rating ? `★ ${lead.rating.toFixed(1)}` : '✓ Local'}</div>
        </div>
      </div>` : '';

    const heroBgImg = heroPhoto
        ? `<img class="hero-bg" src="${esc(heroPhoto)}" alt="${esc(nome)}" />`
        : '';

    const quoteThumb = heroPhoto
        ? `<div class="quote-thumb"><img src="${esc(heroPhoto)}" alt="${esc(nome)}" /><span class="qbadge">${esc(nome)} · ${esc(lead.location || '')}</span></div>`
        : '';

    const trustHtml = (copy.trustItems || []).slice(0, 3).map((t, i) => `
      <div class="trust-item">
        <div class="trust-ic">0${i + 1}</div>
        <div><strong>${esc(t.title)}</strong><p>${esc(t.description)}</p></div>
      </div>`).join('');

    const servicesHtml = (copy.services || []).slice(0, 6).map((s, i) => {
        if (tplId === 'bold') {
            return `
      <article class="srv-card">
        <div class="srv-head">
          <span class="srv-check">✓</span>
          <h3>${esc(s.title)}</h3>
        </div>
        <p>${esc(s.description)}</p>
      </article>`;
        }
        if (tplId === 'modern') {
            return `
      <article class="srv-card">
        <span class="srv-num">0${i + 1}</span>
        <div>
          <h3>${esc(s.title)}</h3>
          <p>${esc(s.description)}</p>
        </div>
      </article>`;
        }
        return `
      <article class="srv-card">
        <div class="srv-top">
          <div class="srv-ic">${SVG_ICONS[i % SVG_ICONS.length]}</div>
          <span class="srv-num">0${i + 1}</span>
        </div>
        <h3>${esc(s.title)}</h3>
        <p>${esc(s.description)}</p>
      </article>`;
    }).join('');

    const serviceOptions = (copy.services || []).slice(0, 6)
        .map((s) => `<option value="${esc(s.title)}">${esc(s.title)}</option>`).join('');

    const galeriaFotos = fotos.length > 1 ? fotos : (tplId === 'bold' && fotos.length ? fotos : []);
    const gallerySection = galeriaFotos.length ? `
      <section class="sec ${tplId === 'modern' ? '' : 'alt'}" id="gallery">
        <div class="container">
          <div class="sec-head">
            <div class="sec-head-left">
              <span class="eyebrow">${esc(copy.labels.gallery)}</span>
              <h2>${esc(copy.galleryTitle)}</h2>
              <p>${esc(copy.gallerySubtitle)}</p>
            </div>
          </div>
          <div class="gal-grid">
            ${galeriaFotos.map((u, i) => `<div class="gal-item${i === 0 && galeriaFotos.length >= 3 && tplId !== 'bold' ? ' featured' : ''}"><img src="${esc(u)}" alt="${esc(nome)} ${i + 1}" loading="lazy" />${tplId === 'editorial' ? '<span class="gal-zoom">⤢</span>' : ''}</div>`).join('')}
          </div>
        </div>
      </section>` : '';

    const steps = (copy.processSteps || []).slice(0, 3);
    const processStepsHtml = steps.map((st, i) => tplId === 'modern'
        ? `<div class="proc-row"><div class="proc-badge">0${i + 1}</div><div><h3>${esc(st.title)}</h3><p>${esc(st.description)}</p></div></div>`
        : `<div class="proc-card"><div class="proc-step">0${i + 1}</div><h3>${esc(st.title)}</h3><p>${esc(st.description)}</p></div>`
    ).join('');

    const faqs = (copy.faq || []).slice(0, 4);
    const faqSection = faqs.length ? `
      <section class="sec" id="faq">
        <div class="container">
          <div class="sec-head">
            <div class="sec-head-left">
              <span class="eyebrow">${esc(copy.labels.faq || 'FAQ')}</span>
              <h2>${esc(copy.labels.faq || 'FAQ')}</h2>
            </div>
          </div>
          <div class="faq-list">
            ${faqs.map((f, i) => `<details class="faq-item"${i === 0 ? ' open' : ''}><summary>${esc(f.question)}</summary><p>${esc(f.answer)}</p></details>`).join('')}
          </div>
        </div>
      </section>` : '';

    const mapsLinkBtn = lead.mapsUrl && /^https?:\/\//i.test(lead.mapsUrl)
        ? `<a class="btn btn-outline" href="${esc(lead.mapsUrl)}" target="_blank" rel="noopener">Google Maps ↗</a>`
        : '';

    const addressRow = lead.address
        ? `<div class="contact-row"><small>${esc(copy.labels.address)}</small><strong>${esc(lead.address)}</strong></div>`
        : '';

    let html = await fs.readFile(tpl.arquivo, 'utf8');
    const vars = {
        LANG: esc(lang),
        TITLE: esc(`${nome} | ${lead.location || ''}`.trim()),
        PRIMARY: paleta.primary,
        PRIMARY_DARK: paleta.dark,
        ACCENT: paleta.accent,
        PRIMARY_SOFT: paleta.soft,
        INITIALS: esc(iniciais(nome)),
        BUSINESS_NAME: esc(nome),
        PHONE_RAW: esc(lead.phone || ''),
        PHONE_DISPLAY: esc(lead.phone || ''),
        WA_NUMBER: esc(waNum),
        CITY: esc(lead.location || lead.country || ''),
        LOCATION_LINE: esc(localLine),
        BADGE_TEXT: esc(badge),
        HIGHLIGHT_TAG: esc(copy.highlightTag || (lead.category || lead.niche || localLine)),
        RATING_BIG: lead.rating ? `${lead.rating.toFixed(1)} ★` : '100%',
        REVIEWS_LABEL: esc(lead.reviews ? `${lead.reviews} ${copy.labels.reviews}` : copy.labels.reviews),
        HERO_CLASS: heroPhoto ? '' : 'no-photo',
        HERO_MEDIA: heroMedia,
        HERO_BG_IMG: heroBgImg,
        QUOTE_THUMB: quoteThumb,
        NAV_GALLERY: galeriaFotos.length ? `<a href="#gallery">${esc(copy.labels.gallery)}</a>` : '',
        HEADLINE: esc(copy.headline),
        SUBHEADLINE: esc(copy.subheadline),
        CTA_TEXT: esc(copy.ctaText),
        TRUST_ITEMS: trustHtml,
        SERVICES_TITLE: esc(copy.servicesTitle),
        SERVICES_SUBTITLE: esc(copy.servicesSubtitle),
        SERVICE_CARDS: servicesHtml,
        SERVICE_OPTIONS: serviceOptions,
        GALLERY_SECTION: gallerySection,
        PROCESS_STEPS: processStepsHtml,
        FAQ_SECTION: faqSection,
        MAPS_LINK_BTN: mapsLinkBtn,
        ABOUT_TITLE: esc(copy.aboutTitle),
        ABOUT_TEXT: esc(copy.aboutText),
        CONTACT_TITLE: esc(copy.contactTitle),
        CONTACT_SUBTITLE: esc(copy.contactSubtitle),
        ADDRESS_ROW: addressRow,
        FOOTER_TAGLINE: esc(copy.footerTagline),
        LBL_SERVICES: esc(copy.labels.services),
        LBL_GALLERY: esc(copy.labels.gallery),
        LBL_ABOUT: esc(copy.labels.about),
        LBL_CONTACT: esc(copy.labels.contact),
        LBL_CALL: esc(copy.labels.call),
        LBL_PHONE: esc(copy.labels.phone),
        LBL_AREA: esc(copy.labels.area),
        LBL_PROCESS: esc(copy.labels.process || copy.labels.about),
        LBL_FAQ: esc(copy.labels.faq || 'FAQ'),
        LBL_QUOTE_TITLE: esc(copy.labels.quoteFormTitle || copy.contactTitle),
        LBL_QUOTE_BTN: esc(copy.labels.quoteButton || 'WhatsApp'),
    };
    for (const [k, v] of Object.entries(vars)) html = html.split(`{{${k}}}`).join(v);
    return { html, template: tplId };
}

/** Carrega até 4 fotos locais em base64 (prioriza menores, máx ~1.2 MB total para upload rápido na API). */
async function carregarImagensParaIA(pastaPrevia, caminhos) {
    const candidatas = [];
    for (const rel of caminhos) {
        if (/^https?:\/\//i.test(rel)) continue;
        try {
            const abs = path.join(pastaPrevia, rel);
            const buf = await fs.readFile(abs);
            const ext = path.extname(abs).toLowerCase();
            const mimeType = ext === '.png' ? 'image/png' : (ext === '.webp' ? 'image/webp' : 'image/jpeg');
            candidatas.push({ buf, mimeType });
        } catch { /* ignora foto ilegível */ }
    }
    candidatas.sort((a, b) => a.buf.length - b.buf.length);
    const imgs = [];
    let totalBytes = 0;
    for (const c of candidatas) {
        if (imgs.length >= 4) break;
        if (c.buf.length > 900 * 1024) continue;
        if (totalBytes + c.buf.length > 1300 * 1024 && imgs.length > 0) continue;
        imgs.push({ data: c.buf.toString('base64'), mimeType: c.mimeType });
        totalBytes += c.buf.length;
    }
    return imgs;
}

/**
 * Gera previas/<leadId>/index.html + fotos usando o template de alto nível + visão multimodal da IA.
 * Mantém retorno compatível como string (ou acesse pistas via gerarPreviaComPistas).
 */
async function gerarPreviaComPistas(lead, templateKey = '') {
    const pasta = path.join(PASTA_PREVIAS, lead.id);
    await fs.mkdir(pasta, { recursive: true });

    const fotos = await prepararFotos(lead, pasta);
    const imagensIA = await carregarImagensParaIA(pasta, fotos);
    const copy = await gerarConteudoSite(lead, imagensIA);
    const { html, template } = await montarHtml(lead, copy, fotos, templateKey);

    await fs.writeFile(path.join(pasta, 'index.html'), html, 'utf8');
    const previewDir = path.relative(__dirname, pasta);
    console.log(`🎨 Template aplicado (${lead.name}): ${template}`);
    if (copy.pistasVisuaisPt) console.log(`👀 Pistas nas fotos (${lead.name}): ${copy.pistasVisuaisPt}`);
    if (copy.dominioNaFoto) console.log(`🌐 Domínio visto na foto (${lead.name}): ${copy.dominioNaFoto}`);

    return {
        previewDir,
        template,
        pistasVisuaisPt: copy.pistasVisuaisPt || '',
        dominioNaFoto: copy.dominioNaFoto || '',
    };
}

async function gerarPreviaSite(lead, templateKey = '') {
    const { previewDir } = await gerarPreviaComPistas(lead, templateKey);
    return previewDir;
}

async function listarArquivos(dir, base = dir) {
    const itens = await fs.readdir(dir, { withFileTypes: true });
    const lista = [];
    for (const item of itens) {
        const completo = path.join(dir, item.name);
        if (item.isDirectory()) lista.push(...await listarArquivos(completo, base));
        else lista.push({ rel: '/' + path.relative(base, completo).replace(/\\/g, '/'), completo });
    }
    return lista;
}

/** Publica uma pasta estática na Netlify via API (file-digest deploy, sem dependências extras). */
async function publicarNetlify(pastaRelativa, lead) {
    const token = process.env.NETLIFY_AUTH_TOKEN?.trim();
    if (!token) return null;

    const pasta = path.isAbsolute(pastaRelativa) ? pastaRelativa : path.join(__dirname, pastaRelativa);
    const arquivos = await listarArquivos(pasta);
    const hashes = {};
    const porHash = new Map();

    for (const a of arquivos) {
        const buf = await fs.readFile(a.completo);
        const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
        hashes[a.rel] = sha1;
        porHash.set(sha1, { ...a, buf });
    }

    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const nomeSite = `preview-${slugSeguro(lead.name)}-${lead.id.slice(0, 6)}`;

    const siteRes = await fetch('https://api.netlify.com/api/v1/sites', {
        method: 'POST',
        headers,
        body: JSON.stringify({ name: nomeSite }),
    });
    let site;
    if (siteRes.ok) {
        site = await siteRes.json();
    } else if (siteRes.status === 422) {
        // Site já existe (redeploy/atualização): busca pelo domínio para atualizar no mesmo link
        const getRes = await fetch(`https://api.netlify.com/api/v1/sites/${nomeSite}.netlify.app`, { headers });
        if (!getRes.ok) throw new Error(`Netlify site existente: ${getRes.status} ${await getRes.text()}`);
        site = await getRes.json();
    } else {
        throw new Error(`Netlify criar site: ${siteRes.status} ${await siteRes.text()}`);
    }

    const depRes = await fetch(`https://api.netlify.com/api/v1/sites/${site.id}/deploys`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ files: hashes }),
    });
    if (!depRes.ok) throw new Error(`Netlify deploy: ${depRes.status} ${await depRes.text()}`);
    const deploy = await depRes.json();

    const faltando = new Set(deploy.required || []);
    for (const [sha1, arq] of porHash.entries()) {
        if (faltando.size && !faltando.has(sha1)) continue;
        const up = await fetch(`https://api.netlify.com/api/v1/deploys/${deploy.id}/files${arq.rel}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
            body: arq.buf,
        });
        if (!up.ok) throw new Error(`Netlify upload ${arq.rel}: ${up.status}`);
    }

    return site.ssl_url || site.url || `https://${site.subdomain}.netlify.app`;
}

/** Se o lead for antigo (sem fotos/avaliação) ou tiver endereço/URL incompatível com o país, busca validado no Maps. */
async function enriquecerSeFaltar(prisma, lead) {
    const dadosAtuaisValidos = !lead.mapsUrl || !lead.mapsUrl.startsWith('http')
        ? true
        : validarCorrespondencia(lead, {
            mapsUrl: lead.mapsUrl,
            endereco: lead.address,
            categoria: lead.category,
            telefone: lead.phone,
            titulo: null,
        }).valido;

    if (dadosAtuaisValidos && lead.photosDir && lead.rating !== null) return lead;

    // Se os dados gravados eram de outro país/empresa, limpa fotos antigas antes de rebuscar
    if (!dadosAtuaisValidos) {
        console.warn(`🧹 Dados inconsistentes detectados em ${lead.name} (${lead.country}) — limpando endereço/fotos antigos.`);
        if (lead.photosDir) {
            const absFotos = path.isAbsolute(lead.photosDir) ? lead.photosDir : path.join(__dirname, lead.photosDir);
            await fs.rm(absFotos, { recursive: true, force: true }).catch(() => {});
        }
        lead = await prisma.lead.update({
            where: { id: lead.id },
            data: { mapsUrl: null, address: null, rating: null, reviews: null, photos: [], photosDir: null },
        });
    }

    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}),
    });
    try {
        const det = await buscarEDetalharLugar(browser, lead);
        if (!det) return lead;
        const pastaFotos = det.fotos.length ? await baixarFotos(lead.id, det.fotos) : lead.photosDir;
        return await prisma.lead.update({
            where: { id: lead.id },
            data: {
                mapsUrl: det.mapsUrl || lead.mapsUrl,
                address: det.endereco || lead.address,
                category: det.categoria || lead.category,
                rating: det.rating ?? lead.rating,
                reviews: det.reviews ?? lead.reviews,
                photos: det.fotos.length ? det.fotos : lead.photos,
                photosDir: pastaFotos || lead.photosDir,
            },
        });
    } catch (err) {
        console.warn(`⚠️ Enriquecimento automático falhou para ${lead.name}: ${err.message}`);
        return lead;
    } finally {
        await browser.close().catch(() => {});
    }
}

let projetoCfCriado = false;

function binWrangler() {
    const nome = process.platform === 'win32' ? 'wrangler.cmd' : 'wrangler';
    return path.join(__dirname, 'node_modules', '.bin', nome);
}

/** Publica toda a pasta previas/ em um único projeto na Cloudflare Pages (grátis, ilimitado, sem selo). */
async function publicarCloudflarePages(pastaRelativa, lead) {
    const token = process.env.CLOUDFLARE_API_TOKEN?.trim();
    const accountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
    if (!token || !accountId) return null;

    const projeto = slugSeguro(process.env.CLOUDFLARE_PAGES_PROJECT || 'cortex-previews');
    const dominioCustom = (process.env.CLOUDFLARE_PAGES_DOMAIN || '').trim().replace(/^https?:\/\//, '').replace(/\/+$/, '');
    const env = { ...process.env, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: accountId, CI: 'true' };
    const wrangler = binWrangler();
    const shellOpt = process.platform === 'win32';

    await fs.mkdir(PASTA_PREVIAS, { recursive: true });
    const rootIndex = path.join(PASTA_PREVIAS, 'index.html');
    if (!fsSync.existsSync(rootIndex)) {
        await fs.writeFile(rootIndex, '<!DOCTYPE html><html><head><meta charset="utf-8"><title>Cortex Technologia</title></head><body style="font-family:sans-serif;text-align:center;padding:60px"><h1>Cortex Technologia</h1><p>Website Previews</p></body></html>', 'utf8');
    }

    if (!projetoCfCriado) {
        try {
            await execFileAsync(wrangler, ['pages', 'project', 'create', projeto, '--production-branch=main'], { cwd: __dirname, env, shell: shellOpt, timeout: 60000 });
        } catch (err) {
            const out = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`;
            if (!/already exists|8000002/i.test(out)) throw new Error(`Cloudflare criar projeto: ${out.trim().slice(0, 300)}`);
        }
        projetoCfCriado = true;
    }

    try {
        await execFileAsync(
            wrangler,
            ['pages', 'deploy', PASTA_PREVIAS, `--project-name=${projeto}`, '--branch=main', '--commit-dirty=true'],
            { cwd: __dirname, env, shell: shellOpt, timeout: 120000 }
        );
    } catch (err) {
        const out = `${err.stdout || ''}\n${err.stderr || ''}\n${err.message || ''}`;
        throw new Error(`Cloudflare deploy: ${out.trim().slice(0, 350)}`);
    }

    const subpasta = path.basename(pastaRelativa || lead.id);
    const base = dominioCustom ? `https://${dominioCustom}` : `https://${projeto}.pages.dev`;
    return `${base}/${subpasta}/`;
}

/** Publica na Cloudflare Pages (preferencial, sem marca d'água) ou cai para Netlify se só Netlify estiver configurado. */
async function publicarPrevia(pastaRelativa, lead) {
    if (process.env.CLOUDFLARE_API_TOKEN?.trim() && process.env.CLOUDFLARE_ACCOUNT_ID?.trim()) {
        return publicarCloudflarePages(pastaRelativa, lead);
    }
    if (process.env.NETLIFY_AUTH_TOKEN?.trim()) {
        return publicarNetlify(pastaRelativa, lead);
    }
    return null;
}

module.exports = { TEMPLATES, escolherTemplate, gerarPreviaSite, gerarPreviaComPistas, publicarPrevia, publicarCloudflarePages, publicarNetlify, enriquecerSeFaltar };
