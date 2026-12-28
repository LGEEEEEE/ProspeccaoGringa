// Utilitários: telefone (E.164) e fuso horário
const { parsePhoneNumberFromString, findPhoneNumbersInText } = require('libphonenumber-js/max');
const { PAISES } = require('./config');

/**
 * Normaliza um telefone para E.164 usando o país do lead.
 * Ex.: "(214) 555-0182" + USA -> { e164: "+12145550182", tipo: "FIXED_LINE_OR_MOBILE" }
 */
function normalizarTelefone(bruto, pais) {
    if (!bruto) return null;
    const regiao = PAISES[pais]?.regiao;
    const tel = parsePhoneNumberFromString(String(bruto), regiao);
    if (!tel || !tel.isValid()) return null;
    return { e164: tel.number, tipo: tel.getType() || 'DESCONHECIDO', regiao: tel.country };
}

/** Encontra o primeiro telefone válido dentro de um texto livre (ex.: card do Maps). */
function extrairTelefone(texto, pais) {
    const regiao = PAISES[pais]?.regiao;
    const achados = findPhoneNumbersInText(texto || '', { defaultCountry: regiao, v2: true });
    for (const a of achados) {
        const tel = a.number;
        if (tel && tel.isValid()) return { e164: tel.number, tipo: tel.getType() || 'DESCONHECIDO', regiao: tel.country };
    }
    return null;
}

function fusoValido(tz) {
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: tz });
        return true;
    } catch {
        return false;
    }
}

/** Hora (0-23) e dia da semana (0=dom) no fuso informado. */
function horaLocal(tz, data = new Date()) {
    const partes = new Intl.DateTimeFormat('en-US', {
        timeZone: tz, hour: 'numeric', hourCycle: 'h23', weekday: 'short',
    }).formatToParts(data);
    const hora = parseInt(partes.find((p) => p.type === 'hour').value, 10);
    const dia = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(partes.find((p) => p.type === 'weekday').value);
    return { hora, dia };
}

const dns = require('dns').promises;

/** Consulta DNS (nativo + fallback DoH) para saber se um domínio visto em placa/van está fora do ar. */
async function verificarDominioOffline(dominioBruto) {
    const dominio = String(dominioBruto || '')
        .trim().toLowerCase()
        .replace(/^https?:\/\//, '').replace(/^www\./, '').split(/[/?#\s]/)[0];
    if (!dominio || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(dominio)) return null;
    try {
        const ns = await dns.resolveNs(dominio);
        return { dominio, offline: !ns.length, statusDns: 0 };
    } catch (err) {
        if (err.code === 'ENOTFOUND' || err.code === 'ENODATA' || err.code === 'NXDOMAIN') {
            return { dominio, offline: true, statusDns: 3 };
        }
    }
    try {
        const res = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(dominio)}&type=NS`, {
            headers: { accept: 'application/dns-json' },
            signal: AbortSignal.timeout(6000),
        });
        if (!res.ok) return null;
        const data = await res.json();
        const semNs = data.Status === 3 || !Array.isArray(data.Answer) || data.Answer.length === 0;
        return { dominio, offline: semNs, statusDns: data.Status };
    } catch {
        return null;
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const aleatorio = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

module.exports = { normalizarTelefone, extrairTelefone, fusoValido, horaLocal, verificarDominioOffline, sleep, aleatorio };
