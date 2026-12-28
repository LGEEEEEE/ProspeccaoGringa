// Preenche o contrato-modelo.html com os dados do lead e gera o PDF pronto para envio
require('dotenv').config({ quiet: true });
const fs = require('fs/promises');
const path = require('path');
const puppeteer = require('puppeteer');
const { PAISES, precoDe } = require('./config');

const MODELO_HTML = path.join(__dirname, 'contrato-modelo.html');
const PASTA_CONTRATOS = path.join(__dirname, 'contratos');

const esc = (s) => String(s || '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function dominioPadrao(lead, tld) {
    const slug = String(lead.name || 'business')
        .toLowerCase()
        .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, '')
        .slice(0, 24) || 'business';
    return `${slug}${tld}`;
}

/**
 * Gera contratos/<leadId>/contrato.html e contrato.pdf.
 * @returns {Promise<{ htmlPath: string, pdfPath: string }>}
 */
async function gerarContrato(lead, dominioSugerido) {
    const pCfg = PAISES[lead.country] || PAISES.USA;
    const precoBr = precoDe('Brazil');
    const cfg = { lang: pCfg.lang || 'en', curr: pCfg.simbolo || '$', tld: pCfg.tld || '.com' };
    const dominio = (dominioSugerido || '').trim() || dominioPadrao(lead, cfg.tld);
    const local = [lead.location, lead.country].filter(Boolean).join(', ') || '—';
    const contato = [lead.phone, lead.email].filter(Boolean).join(' · ');
    const ref = `CT-${new Date().getFullYear()}-${lead.id.slice(0, 6).toUpperCase()}`;
    const empresaEmail = process.env.EMPRESA_EMAIL?.trim() || 'contato@cortextechnologia.com';
    const empresaZap = process.env.WHATSAPP_NUMERO?.trim() ? `+${process.env.WHATSAPP_NUMERO.replace(/\D/g, '')}` : '+55 61 98269-9673';

    let html = await fs.readFile(MODELO_HTML, 'utf8');
    const trocas = [
        ['CT-2026-001', esc(ref)],
        ['contato@cortextechnologia.com', esc(empresaEmail)],
        ['+55 61 98269-9673', esc(empresaZap)],
        ['[Client Business Name]', esc(lead.name)],
        ['[Nombre del Negocio]', esc(lead.name)],
        ['[Nome Azienda]', esc(lead.name)],
        ['[Nome da Empresa]', esc(lead.name)],
        ['[Nome da Empresa BR]', esc(lead.name)],
        ["[Nom de l'Entreprise]", esc(lead.name)],
        ['[Client Name]', esc(lead.name)],
        ['[City, Country]', esc(local)],
        ['[Client Phone / Email]', esc(contato)],
        ['[yourdomain.com]', esc(dominio)],
        ['[tudominio.es]', esc(dominio)],
        ['[tuodominio.it]', esc(dominio)],
        ['[asuaempresa.pt]', esc(dominio)],
        ['[suaempresa.com.br]', esc(dominio)],
        ['[votredomaine.fr]', esc(dominio)],
        ['{{BR_SETUP}}', String(precoBr.setup)],
        ['{{BR_MENSAL}}', String(precoBr.mensal)],
    ];
    for (const [de, para] of trocas) html = html.split(de).join(para);

    html = html.replace('</body>', `<script>setLang('${cfg.lang}'); setCurr('${cfg.curr}');</script>\n</body>`);

    const pasta = path.join(PASTA_CONTRATOS, lead.id);
    await fs.mkdir(pasta, { recursive: true });
    const htmlAbs = path.join(pasta, 'contrato.html');
    const pdfAbs = path.join(pasta, 'contrato.pdf');
    await fs.writeFile(htmlAbs, html, 'utf8');

    const browser = await puppeteer.launch({
        headless: 'new',
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
        ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}),
    });
    try {
        const page = await browser.newPage();
        await page.setContent(html, { waitUntil: 'networkidle0' });
        await page.pdf({
            path: pdfAbs,
            format: 'A4',
            printBackground: true,
            margin: { top: '12mm', bottom: '12mm', left: '12mm', right: '12mm' },
        });
    } finally {
        await browser.close().catch(() => {});
    }

    return {
        htmlPath: path.relative(__dirname, htmlAbs),
        pdfPath: path.relative(__dirname, pdfAbs),
    };
}

module.exports = { gerarContrato };
