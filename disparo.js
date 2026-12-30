// Disparo de WhatsApp: 1ª mensagem, follow-up único e leitura de respostas com IA
require('dotenv').config({ quiet: true });
const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const qrcodeTerminal = require('qrcode-terminal');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const { PrismaClient } = require('@prisma/client');
const { gerarMensagemInicial, gerarFollowUp, classificarResposta, gerarRespostaContextual, transcreverAudio, fraseLinkPrevia, fraseLinkPagamento, MODELO } = require('./ia');
const { gerarPreviaComPistas, publicarPrevia, enriquecerSeFaltar } = require('./previa');
const { gerarContrato } = require('./contrato');
const { PAISES, STATUS, DISPARO, linkPagamentoDe } = require('./config');
const { horaLocal, verificarDominioOffline, expandirTelefonesBusca, sleep, aleatorio } = require('./utils');

const prisma = new PrismaClient();
const CHIP_ID = (process.env.CHIP_ID || 'default').trim();
const chaveNumero = CHIP_ID === 'default' ? 'WHATSAPP_NUMERO' : `WHATSAPP_NUMERO_${CHIP_ID.toUpperCase()}`;
const NUMERO_CHIP = (process.env[chaveNumero] || process.env.WHATSAPP_NUMERO || '').replace(/\D/g, '');
const METODO_PAREAMENTO = (process.env.METODO_PAREAMENTO || 'qr').toLowerCase(); // 'qr' ou 'codigo'
const NOTIFICAR_NUMERO = (process.env.NOTIFICAR_NUMERO || '').replace(/\D/g, '');

if (METODO_PAREAMENTO === 'codigo' && !NUMERO_CHIP) {
    console.error(`❌ Para parear por código, defina ${chaveNumero} (ou WHATSAPP_NUMERO).`);
    process.exit(1);
}

// Remove travas órfãs do Chromium (acontece ao recriar container Docker)
(function limparTravasSessao() {
    const dir = path.join(__dirname, '.wwebjs_auth', CHIP_ID === 'default' ? 'session' : `session-${CHIP_ID}`);
    for (const nome of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        try { fs.rmSync(path.join(dir, nome), { force: true }); } catch {}
    }
})();

const client = new Client({
    authStrategy: CHIP_ID === 'default' ? new LocalAuth() : new LocalAuth({ clientId: CHIP_ID }),
    puppeteer: {
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-gpu',
            '--disable-software-rasterizer',
        ],
        ...(process.env.PUPPETEER_EXECUTABLE_PATH ? { executablePath: process.env.PUPPETEER_EXECUTABLE_PATH } : {}),
    },
});

function salvarEstadoChip(extra) {
    try {
        const dir = path.join(__dirname, 'logs');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, `chip-${CHIP_ID}.json`), JSON.stringify({
            chipId: CHIP_ID,
            numero: NUMERO_CHIP,
            atualizadoEm: new Date().toISOString(),
            ...extra,
        }));
    } catch { /* cosmético */ }
}

// ---------------------------------------------------------------- Autenticação
let pairingCodeRequested = false;
client.on('qr', async (qr) => {
    if (METODO_PAREAMENTO === 'codigo' && NUMERO_CHIP) {
        if (pairingCodeRequested) return;
        pairingCodeRequested = true;
        try {
            const code = await client.requestPairingCode(NUMERO_CHIP);
            salvarEstadoChip({ status: 'PAREANDO', pairingCode: code, qrDataUrl: null });
            console.log(`\n🔑 [${CHIP_ID}] SEU CÓDIGO DE PAREAMENTO: ${code}`);
            console.log("No WhatsApp: Aparelhos conectados > Conectar aparelho > 'Conectar com número de telefone'.");
        } catch (error) {
            salvarEstadoChip({ status: 'ERRO', erro: error.message });
            console.error('Erro ao gerar código de pareamento:', error.message);
        }
        return;
    }

    try {
        const qrDataUrl = await QRCode.toDataURL(qr, { margin: 1, width: 240 });
        salvarEstadoChip({ status: 'QR_CODE', qrDataUrl, pairingCode: null });
        console.log(`\n📷 [${CHIP_ID}] QR Code gerado! Escaneie pelo painel administrativo ou abaixo:`);
        qrcodeTerminal.generate(qr, { small: true });
    } catch (error) {
        salvarEstadoChip({ status: 'ERRO', erro: error.message });
        console.error('Erro ao gerar QR Code:', error.message);
    }
});
client.on('auth_failure', (m) => {
    salvarEstadoChip({ status: 'FALHA_AUTH', erro: `Falha de autenticação (${m}). Clique em Novo QR.` });
    console.error('❌ Falha de autenticação:', m);
    process.exit(2);
});
client.on('disconnected', async (r) => {
    const motivo = String(r || 'desconhecido');
    const ehLogout = /logout/i.test(motivo);
    salvarEstadoChip({
        status: 'DESCONECTADO',
        erro: ehLogout
            ? 'WhatsApp encerrou a sessão (LOGOUT). Confira no celular se o número está normal e clique em Novo QR.'
            : `Desconectado (${motivo}).`,
    });
    console.error('🔌 WhatsApp desconectado:', motivo);
    await client.destroy().catch(() => {});
    process.exit(ehLogout ? 2 : 1);
});

// ---------------------------------------------------------------- Regras de janela
function fusoDoLead(lead) {
    return lead.timezone || PAISES[lead.country]?.fusoPadrao || 'UTC';
}

function dentroDaJanela(lead) {
    const { hora, dia } = horaLocal(fusoDoLead(lead));
    if (DISPARO.diasUteisApenas && (dia === 0 || dia === 6)) return false;
    return hora >= DISPARO.horaInicioLocal && hora < DISPARO.horaFimLocal;
}

async function enviadosHojePorGrupo() {
    const inicio = new Date();
    inicio.setHours(0, 0, 0, 0);
    const filtroChip = CHIP_ID === 'default' ? { OR: [{ sentByChip: 'default' }, { sentByChip: null }] } : { sentByChip: CHIP_ID };
    const [brIni, brFu, grIni, grFu] = await Promise.all([
        prisma.lead.count({ where: { ...filtroChip, country: 'Brazil', sentAt: { gte: inicio } } }),
        prisma.lead.count({ where: { ...filtroChip, country: 'Brazil', followUpSentAt: { gte: inicio } } }),
        prisma.lead.count({ where: { ...filtroChip, NOT: { country: 'Brazil' }, sentAt: { gte: inicio } } }),
        prisma.lead.count({ where: { ...filtroChip, NOT: { country: 'Brazil' }, followUpSentAt: { gte: inicio } } }),
    ]);
    const brasil = brIni + brFu;
    const gringo = grIni + grFu;
    return { brasil, gringo, total: brasil + gringo };
}

async function proximaTarefaDoGrupo(ehBrasil) {
    const filtroPais = ehBrasil ? { country: 'Brazil' } : { NOT: { country: 'Brazil' } };
    const filtroChip = CHIP_ID === 'default' ? { OR: [{ sentByChip: 'default' }, { sentByChip: null }] } : { sentByChip: CHIP_ID };

    // 1) Follow-ups vencidos DENTRO deste grupo (Brasil ou Gringos)
    const limite = new Date(Date.now() - DISPARO.diasAteFollowUp * 24 * 60 * 60 * 1000);
    const followups = await prisma.lead.findMany({
        where: { ...filtroChip, ...filtroPais, status: STATUS.ZAP_ENVIADO, followUpSentAt: null, sentAt: { lte: limite } },
        orderBy: { sentAt: 'asc' },
        take: 200,
    });
    const fu = followups.find(dentroDaJanela);
    if (fu) return { tipo: 'FOLLOWUP', lead: fu };

    // 2) Leads novos verificados deste grupo — prioriza celulares e melhor avaliados
    const ordem = [{ reviews: { sort: 'desc', nulls: 'last' } }, { createdAt: 'asc' }];
    const baseWhere = {
        ...filtroPais,
        status: STATUS.NOVO,
        attempts: { lt: DISPARO.maxTentativas },
        NOT: { AND: [{ country: 'Spain' }, { mapsUrl: null }] },
    };
    const pesoTipo = (l) => (l.phoneType === 'MOBILE' ? 0 : l.phoneType === 'FIXED_LINE_OR_MOBILE' ? 1 : 2);

    const verificados = await prisma.lead.findMany({
        where: { ...baseWhere, mapsUrl: { startsWith: 'http' } },
        orderBy: ordem,
        take: 300,
    });
    verificados.sort((a, b) => pesoTipo(a) - pesoTipo(b));
    const v = verificados.find(dentroDaJanela);
    if (v) return { tipo: 'INICIAL', lead: v };

    const antigos = await prisma.lead.findMany({ where: baseWhere, orderBy: ordem, take: 300 });
    antigos.sort((a, b) => pesoTipo(a) - pesoTipo(b));
    const novo = antigos.find(dentroDaJanela);
    if (novo) return { tipo: 'INICIAL', lead: novo };

    return null;
}

async function proximaTarefa({ podeBrasil = true, podeGringo = true, preferirBrasil = true } = {}) {
    if (!podeBrasil && !podeGringo) return null;
    // Alterna Brasil e Gringos ANTES de escolher follow-up vs novo, para follow-ups gringos nunca travarem o Brasil
    const grupos = [];
    if (podeBrasil && podeGringo) {
        grupos.push(preferirBrasil, !preferirBrasil);
    } else {
        grupos.push(podeBrasil);
    }
    for (const ehBrasil of grupos) {
        const t = await proximaTarefaDoGrupo(ehBrasil);
        if (t) return t;
    }
    return null;
}

// ---------------------------------------------------------------- Envio
async function registrarFalha(lead, erro, restaurarNovo = false) {
    const attempts = lead.attempts + 1;
    await prisma.lead.update({
        where: { id: lead.id },
        data: {
            attempts,
            lastError: String(erro).slice(0, 500),
            ...(attempts >= DISPARO.maxTentativas
                ? { status: STATUS.FALHA_ENVIO }
                : (restaurarNovo ? { status: STATUS.NOVO, sentByChip: null } : {})),
        },
    });
}

const acksRecentes = new Map();
client.on('message_ack', (msg, ack) => {
    const id = msg?.id?._serialized;
    if (id) {
        acksRecentes.set(id, ack);
        if (acksRecentes.size > 200) acksRecentes.delete(acksRecentes.keys().next().value);
    }
});

async function digitarEEnviar(chatId, mensagem) {
    try {
        const chat = await client.getChatById(chatId);
        await chat.sendStateTyping();
        await sleep(Math.min(12000, 2000 + mensagem.length * 60)); // simula digitação humana
    } catch { /* digitação é cosmética */ }
    return client.sendMessage(chatId, mensagem);
}

async function verificarAckEnvio(sentMsg, esperaMs = 5000) {
    const id = sentMsg?.id?._serialized;
    if (!id) return sentMsg?.ack ?? 1;
    const inicio = Date.now();
    while (Date.now() - inicio < esperaMs) {
        const ack = acksRecentes.has(id) ? acksRecentes.get(id) : sentMsg.ack;
        if (ack === -1 || ack >= 1) return ack;
        await sleep(500);
    }
    return acksRecentes.has(id) ? acksRecentes.get(id) : (sentMsg.ack ?? 0);
}

/** @returns {Promise<'ENVIADO'|'SEM_WHATSAPP'|'FALHA'>} */
async function executar({ tipo, lead }) {
    // Reserva atômica para 2 chips não pegarem o mesmo lead
    if (tipo === 'INICIAL') {
        const reserva = await prisma.lead.updateMany({
            where: { id: lead.id, status: STATUS.NOVO },
            data: { status: STATUS.ENVIANDO, sentByChip: CHIP_ID },
        });
        if (reserva.count === 0) return 'SEM_WHATSAPP';
    }

    const ehInicial = tipo === 'INICIAL';
    const numero = lead.phone.replace(/\D/g, '');
    let wid;
    try {
        wid = await client.getNumberId(numero);
    } catch (err) {
        await registrarFalha(lead, `getNumberId: ${err.message}`, ehInicial);
        return 'FALHA';
    }

    if (!wid) {
        console.log(`📵 [${CHIP_ID}] ${lead.name} (${lead.phone}) não tem WhatsApp. Pulando para o próximo...`);
        await prisma.lead.update({ where: { id: lead.id }, data: { status: STATUS.SEM_WHATSAPP } });
        return 'SEM_WHATSAPP';
    }

    let mensagem;
    try {
        mensagem = tipo === 'FOLLOWUP' ? await gerarFollowUp(lead) : await gerarMensagemInicial(lead);
    } catch (err) {
        console.error(`❌ Gemini falhou (${err.message}). Liberando lead e aguardando 5 min.`);
        if (ehInicial) await prisma.lead.update({ where: { id: lead.id }, data: { status: STATUS.NOVO, sentByChip: null } }).catch(() => {});
        await sleep(5 * 60 * 1000);
        return 'FALHA';
    }

    console.log(`📨 [${CHIP_ID} · ${tipo}] ${lead.name} · ${lead.location}, ${lead.country} (${lead.phone})`);
    console.log(`💬 "${mensagem}"`);
    try {
        const sentMsg = await digitarEEnviar(wid._serialized, mensagem);
        const ack = await verificarAckEnvio(sentMsg, 5000);
        if (ack === -1) {
            console.error(`🚫 [${CHIP_ID}] WhatsApp rejeitou o envio (ack = -1, possível restrição temporária no chip). Devolvendo ${lead.name} para NOVO.`);
            if (ehInicial) {
                await prisma.lead.update({
                    where: { id: lead.id },
                    data: { status: STATUS.NOVO, sentByChip: null },
                }).catch(() => {});
            }
            return 'BLOQUEADO';
        }
        await prisma.lead.update({
            where: { id: lead.id },
            data: tipo === 'FOLLOWUP'
                ? { status: STATUS.FOLLOWUP_ENVIADO, followUpSentAt: new Date() }
                : { status: STATUS.ZAP_ENVIADO, sentByChip: CHIP_ID, sentAt: new Date(), firstMessage: mensagem, lastError: null },
        });
        console.log(`✅ Enviada! (ack=${ack})`);
        return 'ENVIADO';
    } catch (err) {
        console.error('❌ Falha no envio:', err.message);
        await registrarFalha(lead, err.message, ehInicial);
        return 'FALHA';
    }
}

let rotinaIniciada = false;
async function iniciarRotina() {
    if (rotinaIniciada) return;
    rotinaIniciada = true;

    // Libera qualquer lead que tenha ficado preso em ENVIANDO se o container reiniciou no meio
    await prisma.lead.updateMany({
        where: { status: STATUS.ENVIANDO, sentByChip: CHIP_ID },
        data: { status: STATUS.NOVO, sentByChip: null },
    }).catch(() => {});

    console.log(`\n🕵️  Disparo [${CHIP_ID} | ${NUMERO_CHIP || 'QR'}] ativo: ${DISPARO.horaInicioLocal}h–${DISPARO.horaFimLocal}h no fuso do lead, máx ${DISPARO.limiteDiarioBrasil}/dia BR + ${DISPARO.limiteDiario}/dia Gringos, IA ${MODELO}.`);

    // Pequena espera inicial (3–6 min) após conectar/parear para não disparar no 1º segundo (parece bot para o WhatsApp)
    const esperaInicialMin = aleatorio(3, 6);
    console.log(`⏳ Aquecimento pós-conexão: 1º disparo automático em ~${esperaInicialMin} min (respostas e painel já estão ativos).`);
    await sleep(esperaInicialMin * 60 * 1000);

    let bloqueiosSeguidos = 0;
    let preferirBrasil = true; // alterna Brasil <-> Gringo para rodar os dois ao mesmo tempo
    while (true) {
        try {
            const hoje = await enviadosHojePorGrupo();
            const podeBrasil = hoje.brasil < DISPARO.limiteDiarioBrasil;
            const podeGringo = hoje.gringo < DISPARO.limiteDiario;
            if (!podeBrasil && !podeGringo) {
                console.log(`✅ Cota diária atingida (🇧🇷 ${hoje.brasil}/${DISPARO.limiteDiarioBrasil} | 🌍 ${hoje.gringo}/${DISPARO.limiteDiario}). Verifico de novo em 1h.`);
                await sleep(60 * 60 * 1000);
                continue;
            }

            const tarefa = await proximaTarefa({ podeBrasil, podeGringo, preferirBrasil });
            if (!tarefa) {
                console.log(`🌙 Nenhum lead elegível em horário comercial agora (🇧🇷 ${hoje.brasil}/${DISPARO.limiteDiarioBrasil} | 🌍 ${hoje.gringo}/${DISPARO.limiteDiario}). Verifico em 15 min.`);
                await sleep(15 * 60 * 1000);
                continue;
            }

            console.log(`\n📊 Hoje: 🇧🇷 ${hoje.brasil}/${DISPARO.limiteDiarioBrasil} | 🌍 ${hoje.gringo}/${DISPARO.limiteDiario}`);
            const resultado = await executar(tarefa);
            if (resultado === 'ENVIADO') {
                bloqueiosSeguidos = 0;
                const ehBr = tarefa.lead.country === 'Brazil';
                // Alterna o próximo turno entre Brasil e Gringo (com leve favorecimento ao Brasil quando cota BR ainda está baixa)
                preferirBrasil = !ehBr;
                const min = ehBr
                    ? aleatorio(DISPARO.intervaloBrMinMin, DISPARO.intervaloBrMaxMin)
                    : aleatorio(DISPARO.intervaloMinMin, DISPARO.intervaloMaxMin);
                console.log(`⏳ Cooldown (${ehBr ? 'BR' : 'Gringo'}): próximo envio em ~${min} min...`);
                await sleep(min * 60 * 1000);
            } else if (resultado === 'BLOQUEADO') {
                bloqueiosSeguidos++;
                if (bloqueiosSeguidos >= 2) {
                    const msgErro = 'WhatsApp bloqueou envios (ack -1). Pausado por 6h para proteger o chip — abra o app no celular e confira.';
                    salvarEstadoChip({ status: 'RESTRITO', erro: msgErro });
                    console.error(`🛑 [${CHIP_ID}] ${msgErro}`);
                    await sleep(6 * 60 * 60 * 1000);
                    bloqueiosSeguidos = 0;
                } else {
                    console.warn(`⚠️ [${CHIP_ID}] 1ª rejeição ack -1. Aguardando 30 min antes de tentar novamente.`);
                    await sleep(30 * 60 * 1000);
                }
            } else if (resultado === 'SEM_WHATSAPP') {
                await sleep(aleatorio(3, 8) * 1000); // vai rápido para o próximo sem cooldown longo
            } else {
                await sleep(aleatorio(15, 30) * 1000);
            }
        } catch (err) {
            console.error('❌ Erro inesperado na rotina:', err.message);
            await sleep(60 * 1000);
        }
    }
}

// ---------------------------------------------------------------- Respostas
const MAPA_INTENCAO = {
    APROVOU: STATUS.APROVADO,
    INTERESSADO: STATUS.INTERESSADO,
    PERGUNTA: STATUS.INTERESSADO,
    NAO_INTERESSADO: STATUS.NAO_INTERESSADO,
    OPT_OUT: STATUS.OPT_OUT,
    OUTRO: STATUS.RESPONDEU,
};

async function notificarDono(briefing, mensagemPronta = null, anexoPath = null) {
    try {
        const destino = NOTIFICAR_NUMERO ? `${NOTIFICAR_NUMERO}@c.us` : client.info.wid._serialized;
        await client.sendMessage(destino, briefing);
        if (mensagemPronta) {
            await sleep(800);
            await client.sendMessage(destino, mensagemPronta);
        }
        if (anexoPath) {
            await sleep(800);
            const media = MessageMedia.fromFilePath(path.isAbsolute(anexoPath) ? anexoPath : path.join(__dirname, anexoPath));
            await client.sendMessage(destino, media, { caption: '📄 Contrato preenchido pronto para encaminhar ao cliente.' });
        }
    } catch (err) {
        console.error('⚠️ Não consegui notificar no WhatsApp:', err.message);
    }
}

const TIPOS_SISTEMA = new Set([
    'e2e_notification', 'notification_template', 'notification', 'broadcast_notification',
    'gp2', 'protocol', 'revoked', 'call_log', 'ciphertext', 'unknown', 'pinned_message', 'reaction',
]);

function ehSaudacaoAutomatica(lead, texto, dataMsg) {
    if (!texto) return false;
    const demoraSeg = lead.sentAt ? Math.abs(dataMsg.getTime() - lead.sentAt.getTime()) / 1000 : Infinity;
    const t = texto.toLowerCase();
    const padraoForte = /(thank you for contacting|thanks for contacting|thanks for reaching out|thanks for your message|please let us know how we can help|we('|’)re currently (away|unavailable)|out of office|gracias por (ponerte en contacto|comunicarte|escribirnos)|nos alegra saber de ti\.?\s*en este momento no podemos responder|en este momento no podemos (responder|atender)|obrigado por (entrar em contacto|entrar em contato|nos contactar)|agradece (seu|o seu) contato|no momento n[aã]o podemos responder|merci de nous avoir contact|grazie per averci contattat|mensaje autom[aá]tico|mensagem autom[aá]tica)/i.test(t);
    const boasVindasRapidas = demoraSeg <= 120 && /(seja (muito )?bem[- ]vind[oa]|bem[- ]vind[oa] ao|como podemos ajudar|c[oó]mo podemos ayudar|em breve (retornaremos|entraremos em contato)|digite a op[çc][aã]o|escolha uma op[çc][aã]o)/i.test(t);
    if (!padraoForte && !boasVindasRapidas) return false;
    // Frases inequívocas de saudação automática do WhatsApp Business (até 10 min após envio ou menu/ausência claro)
    return demoraSeg <= 600 || /(how we can help|c[oó]mo podemos ayudar|como podemos ajudar|comment pouvons-nous vous aider|en este momento no podemos responder)/i.test(t);
}

const mensagensProcessadas = new Set();

async function encontrarLeadDaMensagem(msg) {
    const brutos = [];

    // Sempre resolve @lid -> número real (em versões novas do WhatsApp, contato.number traz o LID)
    if (msg.from.endsWith('@lid') && typeof client.getContactLidAndPhone === 'function') {
        const [info] = await client.getContactLidAndPhone([msg.from]).catch(() => []);
        if (info?.pn) brutos.push(info.pn);
    }
    const contato = await msg.getContact().catch(() => null);
    if (contato?.number) brutos.push(contato.number);
    if (contato?.id?.user) brutos.push(contato.id.user);
    brutos.push(msg.from);

    const { e164: telefones } = expandirTelefonesBusca(brutos);
    if (telefones.length === 0) return null;
    const lead = await prisma.lead.findFirst({ where: { phone: { in: telefones } } });
    if (!lead) console.log(`ℹ️ [${CHIP_ID}] Mensagem de ${msg.from} (candidatos: ${telefones.join(', ')}) — não é lead.`);
    return lead;
}

/** Baixa e descriptografa mídia direto pelo WAWebDownloadManager (evita o bug 'r' de getChatById em chats @lid). */
async function baixarMidiaDireto(msgId) {
    if (!msgId) return null;
    return client.pupPage.evaluate(async (id) => {
        const col = window.require('WAWebCollections');
        let msg = col.Msg.get(id);
        if (!msg) {
            const res = await col.Msg.getMessagesById([id]).catch(() => null);
            msg = res?.messages?.[0] || null;
        }
        if (!msg || !msg.mediaKey) return null;
        if (msg.mediaData && msg.mediaData.mediaStage !== 'RESOLVED' && typeof msg.downloadMedia === 'function') {
            await msg.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1 }).catch(() => {});
        }
        const mockQpl = { addAnnotations() { return this; }, addPoint() { return this; } };
        const decrypted = await window.require('WAWebDownloadManager').downloadManager.downloadAndMaybeDecrypt({
            directPath: msg.directPath,
            encFilehash: msg.encFilehash,
            filehash: msg.filehash,
            mediaKey: msg.mediaKey,
            mediaKeyTimestamp: msg.mediaKeyTimestamp,
            type: msg.type,
            signal: new AbortController().signal,
            downloadQpl: mockQpl,
        });
        const data = await window.WWebJS.arrayBufferToBase64Async(decrypted);
        return { data, mimetype: msg.mimetype || 'audio/ogg' };
    }, msgId).catch(() => null);
}

/** Baixa mídia de áudio/PTT com retry + download direto via WAWebDownloadManager. */
async function baixarAudioMensagem(msg, chatIdFallback = null) {
    const msgId = msg?.id?._serialized || null;
    for (let tent = 1; tent <= 3; tent++) {
        if (msgId) {
            const direto = await baixarMidiaDireto(msgId);
            if (direto?.data) return direto;
        }
        if (msg && typeof msg.downloadMedia === 'function') {
            const midia = await msg.downloadMedia().catch(() => null);
            if (midia?.data) return midia;
        }
        await sleep(1800);
    }
    return null;
}

async function processarResposta(lead, msg) {
    const msgId = msg.id?._serialized;
    if (msgId && mensagensProcessadas.has(msgId)) return;
    if (msgId) mensagensProcessadas.add(msgId);

    let texto = msg.body?.trim() || '';
    const ehAudio = msg.type === 'ptt' || msg.type === 'audio';
    if (!texto && ehAudio) {
        try {
            const midia = await baixarAudioMensagem(msg, msg.from);
            if (midia?.data) {
                const transcrito = await transcreverAudio(midia.data, midia.mimetype, lead.country);
                texto = `[Áudio]: ${transcrito}`;
                console.log(`🎙 [${CHIP_ID}] Áudio de ${lead.name} transcrito: "${transcrito}"`);
            } else {
                console.warn(`⚠️ [${CHIP_ID}] Não foi possível baixar mídia de áudio de ${lead.name}.`);
            }
        } catch (err) {
            console.error('⚠️ Transcrição de áudio falhou:', err.message);
        }
    }
    const textoExibir = texto || `[${msg.type}]`;
    const dataMsg = msg.timestamp ? new Date(msg.timestamp * 1000) : new Date();
    console.log(`\n📥 [${CHIP_ID}] Resposta de ${lead.name} (${lead.country}): "${textoExibir}"`);

    // Ignora saudações automáticas do WhatsApp Business (enviadas segundos após nosso 1º disparo)
    if (ehSaudacaoAutomatica(lead, texto, dataMsg)) {
        if (lead.replyIntent === 'AUTO_SAUDACAO' && lead.lastReply === textoExibir.slice(0, 2000)) return;
        console.log(`🤖 [${CHIP_ID}] Saudação automática detectada (${lead.name}) — mantendo em ZAP_ENVIADO para follow-up.`);
        await prisma.lead.update({
            where: { id: lead.id },
            data: { lastReply: textoExibir.slice(0, 2000), replyIntent: 'AUTO_SAUDACAO' },
        });
        return;
    }

    let analise = { intent: 'OUTRO', resumo_pt: textoExibir, resposta_sugerida: '' };
    if (texto) {
        try { analise = await classificarResposta(lead, texto); }
        catch (err) { console.error('⚠️ Classificação falhou:', err.message); }
    }

    const ehQuente = ['APROVOU', 'INTERESSADO', 'PERGUNTA'].includes(analise.intent);
    let previewDir = lead.previewDir;
    let previewUrl = lead.previewUrl;
    let contractPath = lead.contractPath;

    let pistasVisuais = '';
    let dominioFoto = '';
    let dominioOffline = false;
    if (ehQuente && !previewDir) {
        try {
            lead = await enriquecerSeFaltar(prisma, lead);
            const resPrevia = await gerarPreviaComPistas(lead);
            previewDir = resPrevia.previewDir;
            pistasVisuais = resPrevia.pistasVisuaisPt;
            dominioFoto = resPrevia.dominioNaFoto;
            console.log(`🌐 Prévia gerada em ${previewDir}`);
            const urlPub = await publicarPrevia(previewDir, lead);
            if (urlPub) {
                previewUrl = urlPub;
                console.log(`🚀 Prévia publicada: ${previewUrl}`);
            }
        } catch (err) {
            console.error('⚠️ Falha ao gerar/publicar prévia:', err.message);
        }
    }

    // Checa no DNS se o domínio visto em placa/van está fora do ar (gancho forte de fechamento)
    if (dominioFoto) {
        const dnsInfo = await verificarDominioOffline(dominioFoto);
        if (dnsInfo) {
            dominioFoto = dnsInfo.dominio;
            dominioOffline = dnsInfo.offline;
            console.log(`🔎 DNS ${dominioFoto}: ${dominioOffline ? 'FORA DO AR (NXDOMAIN)' : 'ativo'}`);
        }
    }

    if (analise.intent === 'APROVOU' && !contractPath) {
        try {
            const dominioContrato = dominioFoto || analise.dominio_sugerido;
            const { pdfPath } = await gerarContrato(lead, dominioContrato);
            contractPath = pdfPath;
            console.log(`📄 Contrato PDF gerado em ${contractPath}`);
        } catch (err) {
            console.error('⚠️ Falha ao gerar contrato PDF:', err.message);
        }
    }

    // Refaz a resposta final com TODO o contexto atualizado (fotos, domínio offline, prévia publicada e estágio)
    const linkPag = analise.intent === 'APROVOU' ? linkPagamentoDe(lead.country) : '';
    let respostaFinal = (analise.resposta_sugerida || '').trim();
    if (ehQuente) {
        try {
            respostaFinal = await gerarRespostaContextual(lead, {
                textoCliente: textoExibir,
                intent: analise.intent,
                previewUrl,
                pistasVisuaisPt: pistasVisuais,
                dominioFoto,
                dominioOffline,
                linkPagamento: linkPag,
            });
        } catch (err) {
            console.error('⚠️ Resposta contextual falhou, usando fallback:', err.message);
            if (previewUrl && !respostaFinal.includes(previewUrl)) {
                respostaFinal = [respostaFinal, fraseLinkPrevia(lead.country, previewUrl)].filter(Boolean).join('\n\n');
            }
            if (linkPag && !respostaFinal.includes(linkPag)) {
                respostaFinal = [respostaFinal, fraseLinkPagamento(lead.country, linkPag)].filter(Boolean).join('\n\n');
            }
        }
    }

    // Opt-out é definitivo; nunca rebaixar
    const novoStatus = lead.status === STATUS.OPT_OUT ? STATUS.OPT_OUT : (MAPA_INTENCAO[analise.intent] || STATUS.RESPONDEU);
    await prisma.lead.update({
        where: { id: lead.id },
        data: {
            status: novoStatus,
            lastReply: textoExibir.slice(0, 2000),
            repliedAt: dataMsg,
            replyIntent: analise.intent,
            suggestedReply: respostaFinal || null,
            previewDir,
            previewUrl,
            contractPath,
        },
    });

    console.log(`🏷  ${analise.intent} — ${analise.resumo_pt}`);
    if (ehQuente) {
        const titulo = analise.intent === 'APROVOU' ? '💰 CLIENTE APROVOU' : (analise.intent === 'PERGUNTA' ? '💬 LEAD PERGUNTOU' : '🔥 LEAD QUENTE');
        const infoNota = lead.rating ? `\n⭐ ${lead.rating} (${lead.reviews || 0} avaliações)` : '';
        const infoPrevia = previewUrl ? `\n🔗 Prévia: ${previewUrl}` : (previewDir ? `\n📁 Prévia local: ${previewDir}` : '');
        const infoContrato = contractPath ? `\n📄 Contrato PDF: ${contractPath}` : '';
        const infoPag = linkPag ? `\n💳 Link pagamento: ${linkPag}` : '';
        const tagDom = dominioFoto ? `Domínio na placa: ${dominioFoto}${dominioOffline ? ' (⚠️ FORA DO AR)' : ''}` : '';
        const infoPistas = (pistasVisuais || tagDom)
            ? `\n👀 Pistas nas fotos: ${[tagDom, pistasVisuais].filter(Boolean).join(' — ')}`
            : '';

        const briefing =
            `${titulo} [Chip: ${CHIP_ID}]\n` +
            `🏢 ${lead.name} (${lead.location}, ${lead.country})\n` +
            `📞 ${lead.phone}${infoNota}\n` +
            `🗨 "${textoExibir}"\n` +
            `🇧🇷 ${analise.resumo_pt}${infoPistas}${infoPrevia}${infoContrato}${infoPag}\n\n` +
            `👇 Próxima mensagem pronta para copiar e enviar ao cliente:`;

        await notificarDono(
            briefing,
            respostaFinal || null,
            analise.intent === 'APROVOU' ? contractPath : null
        );
    }
}

// Varredura retroativa e periódica lendo WAWebCollections diretamente (resiliente a quedas/reconexões e 9º dígito BR)
let varrendo = false;
async function verificarRespostasNosChats(motivo = 'periodica') {
    if (varrendo || !whatsappPronto) return { chatsAnalisados: 0, leadsEncontrados: 0, novasRespostas: 0 };
    varrendo = true;
    try {
        const tiposIgnorar = [...TIPOS_SISTEMA];
        // 1) Lista os 150 chats recentes (incluindo chats ainda não hidratados após reconexão, via chat.t / unreadCount)
        const chatsBrutos = await client.pupPage.evaluate((ignorar) => {
            const setIgnorar = new Set(ignorar);
            const lista = window.require('WAWebCollections').Chat.getModelsArray();
            const saida = [];
            for (const chat of lista) {
                try {
                    const id = chat?.id?._serialized || '';
                    if (!id || id.endsWith('@g.us') || id.endsWith('@newsletter') || id === 'status@broadcast' || id === '0@c.us') continue;
                    const msgs = chat.msgs?.getModelsArray ? chat.msgs.getModelsArray() : [];
                    const recebidas = msgs
                        .filter((m) => m && !m.id?.fromMe && !setIgnorar.has(m.type) && (m.body || m.type === 'ptt' || m.type === 'audio' || m.type === 'image' || m.type === 'document'))
                        .map((m) => ({
                            msgId: m.id?._serialized || null,
                            body: m.body || '',
                            type: m.type || 'chat',
                            timestamp: m.t || 0,
                        }))
                        .sort((a, b) => a.timestamp - b.timestamp);
                    const ultimaTs = Math.max(chat.t || 0, recebidas.length ? recebidas[recebidas.length - 1].timestamp : 0);
                    saida.push({
                        chatId: id,
                        pn: chat.contact?.phoneNumber?._serialized || chat.contact?.id?._serialized || null,
                        unreadCount: Number(chat.unreadCount || 0),
                        chatT: Number(chat.t || 0),
                        ultimaTs,
                        recebidas,
                    });
                } catch { /* pula chat corrompido */ }
            }
            return saida
                .sort((a, b) => ((b.unreadCount > 0 ? 1 : 0) - (a.unreadCount > 0 ? 1 : 0)) || (b.ultimaTs - a.ultimaTs))
                .slice(0, 150);
        }, tiposIgnorar);

        // 2) Resolve @lid em lote para todos os chats recentes que ainda não têm pn explícito
        const lidsSemPn = chatsBrutos.filter((c) => c.chatId.endsWith('@lid') && !c.pn).map((c) => c.chatId);
        const mapaLidPn = new Map();
        if (lidsSemPn.length && typeof client.getContactLidAndPhone === 'function') {
            const resolvidos = await client.getContactLidAndPhone(lidsSemPn).catch(() => []);
            if (Array.isArray(resolvidos)) {
                for (let i = 0; i < resolvidos.length; i++) {
                    const info = resolvidos[i];
                    const lid = info?.lid || lidsSemPn[i];
                    if (lid && info?.pn) mapaLidPn.set(lid, info.pn);
                }
            }
        }

        // 3) Expande candidatos (com variante 8<->9 dígitos do Brasil) e faz 1 consulta em lote no Postgres
        const todosTelefones = new Set();
        const telefonesPorChat = new Map();
        for (const item of chatsBrutos) {
            const { e164 } = expandirTelefonesBusca([item.pn, mapaLidPn.get(item.chatId), item.chatId]);
            telefonesPorChat.set(item.chatId, e164);
            for (const t of e164) todosTelefones.add(t);
        }

        const leadsComChat = todosTelefones.size
            ? await prisma.lead.findMany({ where: { phone: { in: [...todosTelefones] }, sentAt: { not: null } } })
            : [];
        const leadPorTelefone = new Map(leadsComChat.map((l) => [l.phone, l]));

        // 4) Identifica chats de leads que tiveram atividade após o envio/última resposta mas ainda estão sem mensagens carregadas
        const chatsParaHidratar = [];
        const paresLeadChat = [];
        for (const item of chatsBrutos) {
            const tels = telefonesPorChat.get(item.chatId) || [];
            const lead = tels.map((t) => leadPorTelefone.get(t)).find(Boolean);
            if (!lead || !lead.sentAt) continue;

            const corteMs = Math.max(lead.sentAt.getTime() - 5000, (lead.repliedAt?.getTime() || 0) + 1000);
            const novasCarregadas = item.recebidas.filter((m) => (m.timestamp * 1000) > corteMs);
            const podeTerNaoCarregadas = !novasCarregadas.length && (item.unreadCount > 0 || (item.chatT * 1000) > corteMs);
            if (podeTerNaoCarregadas && chatsParaHidratar.length < 30) {
                chatsParaHidratar.push(item.chatId);
            }
            paresLeadChat.push({ item, lead, corteMs });
        }

        // Hidrata mensagens diretamente do WhatsApp Web para leads com atividade pós-reconexão
        if (chatsParaHidratar.length) {
            const hidratados = await client.pupPage.evaluate(async (chatIds, ignorar) => {
                const setIgnorar = new Set(ignorar);
                const col = window.require('WAWebCollections');
                const loader = window.require('WAWebChatLoadMessages');
                const res = {};
                for (const cid of chatIds) {
                    try {
                        const chat = col.Chat.get(cid);
                        if (!chat) continue;
                        if (loader?.loadEarlierMsgs) {
                            await loader.loadEarlierMsgs({ chat }).catch(() => null);
                        }
                        const msgs = chat.msgs?.getModelsArray ? chat.msgs.getModelsArray() : [];
                        res[cid] = msgs
                            .filter((m) => m && !m.id?.fromMe && !setIgnorar.has(m.type) && (m.body || m.type === 'ptt' || m.type === 'audio' || m.type === 'image' || m.type === 'document'))
                            .map((m) => ({
                                msgId: m.id?._serialized || null,
                                body: m.body || '',
                                type: m.type || 'chat',
                                timestamp: m.t || 0,
                            }))
                            .sort((a, b) => a.timestamp - b.timestamp);
                    } catch { /* pula chat com erro */ }
                }
                return res;
            }, chatsParaHidratar, tiposIgnorar).catch(() => ({}));

            for (const par of paresLeadChat) {
                if (hidratados[par.item.chatId]?.length) {
                    par.item.recebidas = hidratados[par.item.chatId];
                }
            }
        }

        let encontrados = 0;
        for (const { item, lead, corteMs } of paresLeadChat) {
            try {
                const novas = item.recebidas.filter((m) => (m.timestamp * 1000) > corteMs);
                if (!novas.length) continue;

                // Combina múltiplas mensagens seguidas do mesmo cliente (ex.: 3 balões curtos) para a IA ver o contexto completo
                const textos = novas.map((m) => m.body?.trim()).filter(Boolean);
                const ultimaAudio = [...novas].reverse().find((m) => m.type === 'ptt' || m.type === 'audio');
                const ultima = novas[novas.length - 1];
                const textoCombinado = textos.join('\n');

                // Evita reprocessar saudação automática já registrada quando o cliente ainda não mandou nada novo
                if (lead.replyIntent === 'AUTO_SAUDACAO' && textoCombinado && lead.lastReply === textoCombinado.slice(0, 2000)) {
                    continue;
                }

                encontrados++;
                const usarAudio = !textoCombinado && ultimaAudio;
                const msgRef = usarAudio ? ultimaAudio : ultima;
                const msgObj = {
                    id: { _serialized: msgRef.msgId },
                    from: item.chatId,
                    body: usarAudio ? '' : textoCombinado,
                    type: msgRef.type,
                    timestamp: ultima.timestamp,
                    hasMedia: msgRef.type === 'ptt' || msgRef.type === 'audio',
                };
                await processarResposta(lead, msgObj);
            } catch (e) {
                console.error(`⚠️ [${CHIP_ID}] Erro checando chat ${item.chatId}:`, e.message);
            }
        }
        const comResp = chatsBrutos.filter((c) => c.recebidas.length > 0).length;
        console.log(`🔎 [${CHIP_ID}] Varredura (${motivo}) concluída (${chatsBrutos.length} chats, ${comResp} com resposta, ${paresLeadChat.length} leads, ${chatsParaHidratar.length} hidratados, ${encontrados} novas de leads).`);
        return { chatsAnalisados: chatsBrutos.length, leadsEncontrados: paresLeadChat.length, hidratados: chatsParaHidratar.length, novasRespostas: encontrados };
    } catch (err) {
        console.error(`⚠️ [${CHIP_ID}] Erro na varredura de respostas:`, err.message);
        return { chatsAnalisados: 0, leadsEncontrados: 0, novasRespostas: 0, erro: err.message };
    } finally {
        varrendo = false;
    }
}

client.on('message', async (msg) => {
    try {
        if (msg.fromMe || msg.isStatus || TIPOS_SISTEMA.has(msg.type) || msg.from.endsWith('@g.us') || msg.from === 'status@broadcast') return;
        const lead = await encontrarLeadDaMensagem(msg);
        if (!lead) return;
        await processarResposta(lead, msg);
    } catch (err) {
        console.error('❌ Erro ao processar resposta:', err.message);
    }
});

let whatsappPronto = false;
process.on('message', async (cmd) => {
    if (!cmd) return;
    if (cmd.tipo === 'DIAGNOSTICO') {
        const responder = (payload) => { if (typeof process.send === 'function') process.send({ tipo: 'IPC_RES', reqId: cmd.reqId, chipId: CHIP_ID, ...payload }); };
        if (!whatsappPronto) return responder({ ok: false, erro: `Chip ${CHIP_ID} ainda não está conectado.` });
        try {
            const state = await client.getState().catch((e) => `ERRO:${e.message}`);
            const chats = await client.pupPage.evaluate(() => {
                const lista = window.require('WAWebCollections').Chat.getModelsArray();
                const out = [];
                for (const chat of lista) {
                    try {
                        const id = chat?.id?._serialized || '';
                        if (!id || id.endsWith('@g.us') || id.endsWith('@newsletter') || id === 'status@broadcast') continue;
                        const msgs = chat.msgs?.getModelsArray ? chat.msgs.getModelsArray() : [];
                        const enviadas = msgs.filter((m) => m && m.id?.fromMe && m.body);
                        const recebidas = msgs.filter((m) => m && !m.id?.fromMe && m.body);
                        const ultEnv = enviadas[enviadas.length - 1];
                        const ultRec = recebidas[recebidas.length - 1];
                        if (!ultEnv && !ultRec) continue;
                        out.push({
                            chatId: id,
                            pn: chat.contact?.phoneNumber?._serialized || chat.contact?.id?._serialized || null,
                            nome: chat.name || chat.contact?.pushname || null,
                            enviadas: enviadas.length,
                            recebidas: recebidas.length,
                            ultEnvAck: ultEnv ? ultEnv.ack : null,
                            ultEnvTs: ultEnv ? ultEnv.t : null,
                            ultEnvBody: ultEnv ? String(ultEnv.body).slice(0, 70) : null,
                            ultRecTs: ultRec ? ultRec.t : null,
                            ultRecBody: ultRec ? String(ultRec.body).slice(0, 70) : null,
                        });
                    } catch {}
                }
                return out.sort((a, b) => Math.max(b.ultEnvTs || 0, b.ultRecTs || 0) - Math.max(a.ultEnvTs || 0, a.ultRecTs || 0)).slice(0, 40);
            });
            return responder({
                ok: true,
                state,
                info: {
                    wid: client.info?.wid?._serialized || null,
                    pushname: client.info?.pushname || null,
                    platform: client.info?.platform || null,
                },
                totalChats: chats.length,
                chats,
            });
        } catch (err) {
            return responder({ ok: false, erro: err.message });
        }
    }
    if (cmd.tipo === 'VARRER_RESPOSTAS') {
        const responder = (payload) => { if (typeof process.send === 'function') process.send({ tipo: 'IPC_RES', reqId: cmd.reqId, chipId: CHIP_ID, ...payload }); };
        if (!whatsappPronto) return responder({ ok: false, erro: `Chip ${CHIP_ID} ainda não está conectado.` });
        try {
            const res = await verificarRespostasNosChats('manual');
            return responder({ ok: true, ...res });
        } catch (err) {
            return responder({ ok: false, erro: err.message });
        }
    }
    if (cmd.tipo === 'TRANSCREVER_AUDIO') {
        const responder = (payload) => { if (typeof process.send === 'function') process.send({ tipo: 'IPC_RES', reqId: cmd.reqId, chipId: CHIP_ID, ...payload }); };
        if (!whatsappPronto) return responder({ ok: false, erro: `Chip ${CHIP_ID} não está conectado.` });
        try {
            const { digitos: variantes } = expandirTelefonesBusca(cmd.phone);
            const digitos = variantes[0] || String(cmd.phone || '').replace(/\D/g, '');
            // Localiza chat e último áudio direto em WAWebCollections (cobre 8<->9 dígitos BR sem getChatById)
            const encontrado = await client.pupPage.evaluate(async (alvos) => {
                const col = window.require('WAWebCollections');
                const lista = col.Chat.getModelsArray();
                let chat = null;
                for (const c of lista) {
                    try {
                        const id = c?.id?._serialized || '';
                        const pn = c?.contact?.phoneNumber?._serialized || c?.contact?.id?._serialized || '';
                        if (alvos.some((a) => id.includes(a) || pn.includes(a))) { chat = c; break; }
                    } catch {}
                }
                if (!chat) return null;
                let msgs = chat.msgs?.getModelsArray ? chat.msgs.getModelsArray() : [];
                let audios = msgs.filter((m) => m && !m.id?.fromMe && (m.type === 'ptt' || m.type === 'audio'));
                if (!audios.length) {
                    try {
                        const loader = window.require('WAWebChatLoadMessages');
                        if (loader?.loadEarlierMsgs) {
                            for (let r = 0; r < 3 && !audios.length; r++) {
                                const carregadas = await loader.loadEarlierMsgs({ chat }).catch(() => null);
                                if (!carregadas || !carregadas.length) break;
                                msgs = [...carregadas, ...msgs];
                                audios = msgs.filter((m) => m && !m.id?.fromMe && (m.type === 'ptt' || m.type === 'audio'));
                            }
                        }
                    } catch {}
                }
                const ult = audios[audios.length - 1];
                return {
                    chatId: chat.id?._serialized || null,
                    msgId: ult?.id?._serialized || null,
                    timestamp: ult?.t || null,
                    totalMsgs: msgs.length,
                    totalAudios: audios.length,
                    tipos: msgs.map((m) => `${m.id?.fromMe ? 'me' : 'cli'}:${m.type}`).slice(-10),
                };
            }, variantes.length ? variantes : [digitos]);

            if (!encontrado?.chatId) return responder({ ok: false, erro: `Chat de +${digitos} não encontrado no chip ${CHIP_ID}.` });
            if (!encontrado.msgId) return responder({ ok: false, erro: `Nenhum áudio recebido encontrado no chat de +${digitos} neste chip (${encontrado.totalMsgs} msgs).` });

            const midia = await baixarAudioMensagem({ id: { _serialized: encontrado.msgId }, from: encontrado.chatId }, encontrado.chatId);
            if (!midia?.data) return responder({ ok: false, erro: 'Falha ao baixar/descriptografar o arquivo de áudio do WhatsApp.' });

            const transcrito = await transcreverAudio(midia.data, midia.mimetype, cmd.country || '');
            if (cmd.reprocessarLeadId) {
                const lead = await prisma.lead.findUnique({ where: { id: cmd.reprocessarLeadId } });
                if (lead) {
                    await processarResposta(lead, {
                        id: { _serialized: `reproc-${Date.now()}` },
                        from: encontrado.chatId,
                        body: `[Áudio]: ${transcrito}`,
                        type: 'chat',
                        timestamp: encontrado.timestamp || Math.floor(Date.now() / 1000),
                        hasMedia: false,
                    });
                }
            }
            return responder({ ok: true, transcrito, mimetype: midia.mimetype, timestamp: encontrado.timestamp || null });
        } catch (err) {
            return responder({ ok: false, erro: err.message });
        }
    }
    if (cmd.tipo !== 'ENVIAR_MSG') return;
    const responder = (payload) => { if (typeof process.send === 'function') process.send({ tipo: 'IPC_RES', reqId: cmd.reqId, chipId: CHIP_ID, ...payload }); };
    if (!whatsappPronto) return responder({ ok: false, erro: `Chip ${CHIP_ID} ainda não está conectado ao WhatsApp.` });
    try {
        const numero = String(cmd.phone || '').replace(/\D/g, '');
        if (!numero) return responder({ ok: false, erro: 'Número de telefone inválido.' });
        const wid = await client.getNumberId(numero);
        if (!wid) return responder({ ok: false, erro: 'Número não encontrado no WhatsApp.' });

        const texto = String(cmd.texto || '').trim();
        if (texto) {
            console.log(`📤 [${CHIP_ID} · PAINEL] Enviando resposta manual para +${numero}...`);
            await digitarEEnviar(wid._serialized, texto);
        }
        if (cmd.anexoPath) {
            const abs = path.isAbsolute(cmd.anexoPath) ? cmd.anexoPath : path.join(__dirname, cmd.anexoPath);
            if (fs.existsSync(abs)) {
                await sleep(700);
                const media = MessageMedia.fromFilePath(abs);
                await client.sendMessage(wid._serialized, media);
            }
        }
        console.log(`✅ [${CHIP_ID} · PAINEL] Mensagem enviada para +${numero}!`);
        responder({ ok: true });
    } catch (err) {
        console.error(`❌ [${CHIP_ID} · PAINEL] Falha no envio manual:`, err.message);
        responder({ ok: false, erro: err.message });
    }
});

let ultimoEstadoWa = 'INIT';
client.on('change_state', (state) => {
    console.log(`📡 [${CHIP_ID}] Estado WhatsApp: ${ultimoEstadoWa} -> ${state}`);
    const voltouConectado = state === 'CONNECTED' && ultimoEstadoWa !== 'CONNECTED' && whatsappPronto;
    ultimoEstadoWa = state;
    if (voltouConectado) {
        salvarEstadoChip({ status: 'CONECTADO', numero: client.info?.wid?.user || NUMERO_CHIP, erro: null });
        // Após queda momentânea do celular/rede, aguarda sincronização e varre respostas perdidas
        setTimeout(() => verificarRespostasNosChats('pos-oscilacao-1'), 15000);
        setTimeout(() => verificarRespostasNosChats('pos-oscilacao-2'), 75000);
    } else if (state === 'TIMEOUT' || state === 'OPENING' || state === 'PAIRING') {
        salvarEstadoChip({ status: 'REINICIANDO', numero: client.info?.wid?.user || NUMERO_CHIP, erro: `Celular/rede oscilou (${state}) — aguardando reconexão...` });
    }
});

let falhasSaude = 0;
function iniciarWatchdogConexao() {
    setInterval(async () => {
        if (!whatsappPronto) return;
        try {
            const state = await Promise.race([
                client.getState(),
                new Promise((_, rej) => setTimeout(() => rej(new Error('timeout getState')), 15000)),
            ]);
            if (state === 'CONNECTED') {
                falhasSaude = 0;
                return;
            }
            falhasSaude++;
            console.warn(`⚠️ [${CHIP_ID}] Watchdog: estado=${state} (${falhasSaude}/3).`);
            if (falhasSaude >= 3) {
                await encerrarComErroTransitorio(`watchdog:${state}`, new Error(`Sessão travada em ${state}`));
            }
        } catch (err) {
            falhasSaude++;
            console.warn(`⚠️ [${CHIP_ID}] Watchdog falhou (${falhasSaude}/3): ${err.message}`);
            if (falhasSaude >= 3) {
                await encerrarComErroTransitorio('watchdog', err);
            }
        }
    }, 3 * 60 * 1000);
}

client.once('ready', async () => {
    whatsappPronto = true;
    ultimoEstadoWa = 'CONNECTED';
    const numeroConectado = client.info?.wid?.user || NUMERO_CHIP;
    salvarEstadoChip({ status: 'CONECTADO', numero: numeroConectado, pairingCode: null, qrDataUrl: null, erro: null });
    if (numeroConectado) {
        await prisma.chip.update({ where: { id: CHIP_ID }, data: { phone: numeroConectado } }).catch(() => {});
    }
    console.log(`✅ [${CHIP_ID} | ${numeroConectado || 'sem-numero'}] WhatsApp conectado e autenticado!`);
    iniciarRotina();
    iniciarWatchdogConexao();
    // 3 ondas pós-reconexão (WhatsApp Web sincroniza o histórico do celular ao longo de 1–3 min) + varredura a cada 5 min
    setTimeout(() => verificarRespostasNosChats('pos-conexao-20s'), 20 * 1000);
    setTimeout(() => verificarRespostasNosChats('pos-conexao-90s'), 90 * 1000);
    setTimeout(() => verificarRespostasNosChats('pos-conexao-3min'), 3 * 60 * 1000);
    setInterval(() => verificarRespostasNosChats('periodica'), 5 * 60 * 1000);
});

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
        await client.destroy().catch(() => {});
        await prisma.$disconnect().catch(() => {});
        process.exit(0);
    });
}

async function encerrarComErroTransitorio(origem, err) {
    const msg = err?.message || String(err);
    console.error(`⚠️ [${CHIP_ID}] Erro transitório (${origem}): ${msg}`);
    salvarEstadoChip({ status: 'INICIANDO', erro: 'Recarregando WhatsApp Web...' });
    await client.destroy().catch(() => {});
    await prisma.$disconnect().catch(() => {});
    process.exit(1);
}

process.on('unhandledRejection', (err) => {
    const msg = err?.message || String(err);
    if (/Execution context was destroyed|Target closed|reading 'Socket'|Session closed|detached Frame|Navigating frame was detached/i.test(msg)) {
        encerrarComErroTransitorio('WWebJS', err);
    } else {
        console.error(`❌ [${CHIP_ID}] UnhandledRejection:`, msg);
    }
});

client.initialize().catch((err) => encerrarComErroTransitorio('initialize', err));
