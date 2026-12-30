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

/**
 * Expande telefones/JIDs para busca no banco, cobrindo o 9º dígito do Brasil
 * (WhatsApp costuma usar 55+DDD+8 dígitos fora de SP/RJ, enquanto o banco salva 55+DDD+9+8 dígitos).
 */
function expandirTelefonesBusca(valores) {
    const lista = Array.isArray(valores) ? valores : [valores];
    const digitos = new Set();

    const adicionar = (v) => {
        const d = String(v || '').split('@')[0].replace(/\D/g, '');
        if (d.length < 8 || d.length > 15) return;
        digitos.add(d);

        // Brasil: 55 + DDD (2) + 8 dígitos (6-9) <-> 55 + DDD (2) + 9 + 8 dígitos
        if (d.startsWith('55') && d.length === 12 && /^[6-9]/.test(d[4])) {
            digitos.add(`${d.slice(0, 4)}9${d.slice(4)}`);
        } else if (d.startsWith('55') && d.length === 13 && d[4] === '9') {
            digitos.add(`${d.slice(0, 4)}${d.slice(5)}`);
        }
        // México (521 <-> 52) e Argentina (549 <-> 54)
        if (d.startsWith('521') && d.length === 13) digitos.add(`52${d.slice(3)}`);
        else if (d.startsWith('52') && d.length === 12) digitos.add(`521${d.slice(2)}`);
        if (d.startsWith('549') && d.length === 13) digitos.add(`54${d.slice(3)}`);
        else if (d.startsWith('54') && d.length === 12) digitos.add(`549${d.slice(2)}`);
    };

    for (const v of lista) adicionar(v);
    const arrDigitos = [...digitos];
    return { digitos: arrDigitos, e164: arrDigitos.map((d) => `+${d}`) };
}

module.exports = { normalizarTelefone, extrairTelefone, expandirTelefonesBusca, fusoValido, horaLocal, verificarDominioOffline, sleep, aleatorio };
