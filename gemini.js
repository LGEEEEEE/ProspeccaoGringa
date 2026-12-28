// Roteador automático de modelos Gemini (plano gratuito do AI Studio)
// - Descobre os modelos disponíveis na sua chave (models.list)
// - Tenta na ordem de preferência; se um modelo estiver sobrecarregado (503),
//   sem cota (429) ou indisponível no seu plano (403/404), coloca-o "de castigo" e usa o próximo.
// - Respeita um intervalo mínimo entre chamadas para não estourar o RPM do plano gratuito.
require('dotenv').config({ quiet: true });
const { GoogleGenAI } = require('@google/genai');

const TIMEOUT_MS = parseInt(process.env.GEMINI_TIMEOUT_MS || '90000', 10);

// attempts: 1 desativa os 5 retries internos do SDK para o roteador trocar de modelo na hora
const ai = new GoogleGenAI({
    apiKey: process.env.GEMINI_API_KEY,
    httpOptions: { timeout: TIMEOUT_MS, retryOptions: { attempts: 1 } },
});

// Ordem de preferência para tarefas de texto curtas (rápidos e baratos primeiro).
// Sobrescreva com GEMINI_MODELOS=modelo1,modelo2,... no .env, ou GEMINI_MODEL=<nome> para fixar um só.
const PREFERENCIA_PADRAO = [
    'gemini-4-hydrogen',
    'gemini-4-helium',
    'gemini-helium',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-3.1-flash-lite',
    'gemini-flash-lite-latest',
    'gemini-3.7-flash',
    'gemini-3.5-flash',
    'gemini-flash-latest',
];

// Modelos que não servem para texto/JSON
const EXCLUIR = /tts|image|banana|lyria|embedding|live|audio|transcribe|robotics|computer-use|deep-research|antigravity|omni|gemma|customtools/i;

const modeloFixo = process.env.GEMINI_MODEL && process.env.GEMINI_MODEL !== 'auto' ? process.env.GEMINI_MODEL : null;
const preferencia = modeloFixo
    ? [modeloFixo]
    : (process.env.GEMINI_MODELOS ? process.env.GEMINI_MODELOS.split(',').map((s) => s.trim()).filter(Boolean) : PREFERENCIA_PADRAO);

const INTERVALO_MIN_MS = parseInt(process.env.GEMINI_INTERVALO_MS || '4000', 10); // ~15 RPM
const MAX_CHAMADAS_DIA = parseInt(process.env.GEMINI_MAX_CHAMADAS_DIA || '200', 10); // trava contra loop/gasto (0 = sem limite)

const castigo = new Map(); // modelo -> timestamp até quando está bloqueado
const uso = { chamadas: 0, porModelo: {}, tokens: 0, dia: new Date().toDateString() };
let candidatos = null;
let ultimoModeloOk = null;
let ultimaChamada = 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function descobrirModelos() {
    if (candidatos) return candidatos;
    let disponiveis = null;
    try {
        disponiveis = new Set();
        const pager = await ai.models.list({ config: { pageSize: 200 } });
        for await (const m of pager) {
            if ((m.supportedActions || []).includes('generateContent')) disponiveis.add(m.name.replace(/^models\//, ''));
        }
    } catch (err) {
        console.warn(`⚠️ Não consegui listar modelos (${err.message}). Usando a lista de preferência sem filtro.`);
        disponiveis = null;
    }
    candidatos = disponiveis ? preferencia.filter((m) => disponiveis.has(m)) : [...preferencia];
    if (!modeloFixo && disponiveis) {
        // modelos "flash" novos que ainda não estão na lista entram no fim, como reserva
        const extras = [...disponiveis].filter((m) => /flash/i.test(m) && !EXCLUIR.test(m) && !candidatos.includes(m));
        candidatos.push(...extras);
    }
    if (candidatos.length === 0) candidatos = [...preferencia];
    console.log(`🧭 Modelos Gemini (ordem automática): ${candidatos.slice(0, 6).join(' → ')}${candidatos.length > 6 ? ' …' : ''}`);
    return candidatos;
}

function tempoDeCastigo(err) {
    const status = err?.status ?? err?.code;
    const msg = String(err?.message || '');
    if (status === 429) {
        // "limit: 0" = modelo não incluso no plano gratuito -> bloqueia por 6h
        if (/limit:\s*0\b|free_tier.*limit.*\b0\b/i.test(msg)) return 6 * 60 * 60 * 1000;
        if (/per\s*day|PerDay|RPD/i.test(msg)) return 60 * 60 * 1000; // cota diária: 1h e tenta de novo
        const retry = msg.match(/retry in ([\d.]+)s/i) || msg.match(/"retryDelay":\s*"(\d+)s"/i);
        return retry ? Math.ceil(parseFloat(retry[1]) * 1000) + 1000 : 60 * 1000;
    }
    if (status === 503 || status === 500 || status === 502 || status === 504) return 2 * 60 * 1000;
    if (status === 403 || status === 404) return 24 * 60 * 60 * 1000; // sem acesso a esse modelo
    if (/timeout|timed out|abort|ETIMEDOUT|ECONNRESET|fetch failed/i.test(msg + (err?.name || ''))) return 2 * 60 * 1000;
    return 0; // erro não relacionado ao modelo (ex.: prompt inválido)
}

async function respeitarRitmo() {
    const espera = ultimaChamada + INTERVALO_MIN_MS - Date.now();
    if (espera > 0) await sleep(espera);
    ultimaChamada = Date.now();
}

function registrarUso(modelo, response) {
    const hoje = new Date().toDateString();
    if (uso.dia !== hoje) Object.assign(uso, { chamadas: 0, porModelo: {}, tokens: 0, dia: hoje });
    uso.chamadas++;
    uso.porModelo[modelo] = (uso.porModelo[modelo] || 0) + 1;
    uso.tokens += response?.usageMetadata?.totalTokenCount || 0;
}

/**
 * generateContent com escolha automática de modelo.
 * @returns {Promise<{ text: string, modelo: string }>}
 */
function verificarLimiteDiario() {
    const hoje = new Date().toDateString();
    if (uso.dia !== hoje) Object.assign(uso, { chamadas: 0, porModelo: {}, tokens: 0, dia: hoje });
    if (MAX_CHAMADAS_DIA > 0 && uso.chamadas >= MAX_CHAMADAS_DIA) {
        throw new Error(`Limite diário de segurança atingido (${uso.chamadas}/${MAX_CHAMADAS_DIA} chamadas Gemini hoje).`);
    }
}

async function gerar(params, { maxRodadas = 2 } = {}) {
    verificarLimiteDiario();
    const lista = await descobrirModelos();
    let ultimoErro;

    for (let rodada = 0; rodada < maxRodadas; rodada++) {
        // começa pelo último que funcionou ("pegajoso") para ganhar velocidade
        const ordem = ultimoModeloOk ? [ultimoModeloOk, ...lista.filter((m) => m !== ultimoModeloOk)] : lista;
        const livres = ordem.filter((m) => (castigo.get(m) || 0) <= Date.now());

        for (const modelo of livres) {
            await respeitarRitmo();
            try {
                const response = await ai.models.generateContent({ model: modelo, ...params });
                if (modelo !== ultimoModeloOk) console.log(`🤖 Usando modelo: ${modelo}`);
                ultimoModeloOk = modelo;
                registrarUso(modelo, response);
                return { text: response.text, modelo };
            } catch (err) {
                ultimoErro = err;
                const ms = tempoDeCastigo(err);
                if (!ms) throw err; // erro do pedido, trocar de modelo não resolve
                castigo.set(modelo, Date.now() + ms);
                if (ultimoModeloOk === modelo) ultimoModeloOk = null;
                console.warn(`↪️  ${modelo} indisponível (${err.status ?? err.code}). Pausado por ${Math.round(ms / 60000) || '<1'} min, tentando o próximo...`);
            }
        }

        // todos de castigo: espera o primeiro liberar (no máximo 2 min) e tenta mais uma rodada
        const proximaLiberacao = Math.min(...lista.map((m) => castigo.get(m) || 0));
        const espera = Math.min(Math.max(proximaLiberacao - Date.now(), 5000), 2 * 60 * 1000);
        if (rodada < maxRodadas - 1) {
            console.warn(`⏳ Todos os modelos ocupados. Aguardando ${Math.round(espera / 1000)}s...`);
            await sleep(espera);
        }
    }
    throw ultimoErro || new Error('Nenhum modelo Gemini disponível.');
}

function resumoUso() {
    return { ...uso, emCastigo: [...castigo.entries()].filter(([, t]) => t > Date.now()).map(([m, t]) => `${m} (${Math.ceil((t - Date.now()) / 60000)} min)`) };
}

module.exports = { gerar, resumoUso, descobrirModelos, get modeloAtual() { return ultimoModeloOk || (modeloFixo || 'auto'); } };
