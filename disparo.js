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
const { horaLocal, verificarDominioOffline, sleep, aleatorio } = require('./utils');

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
        args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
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

async function proximaTarefa({ podeBrasil = true, podeGringo = true } = {}) {
    if (!podeBrasil && !podeGringo) return null;
    const filtroPaisPermitido = podeBrasil && podeGringo
        ? {}
        : (podeBrasil ? { country: 'Brazil' } : { NOT: { country: 'Brazil' } });

    // 1) Follow-ups vencidos têm prioridade (somente do mesmo chip que iniciou a conversa)
    const limite = new Date(Date.now() - DISPARO.diasAteFollowUp * 24 * 60 * 60 * 1000);
    const filtroChip = CHIP_ID === 'default' ? { OR: [{ sentByChip: 'default' }, { sentByChip: null }] } : { sentByChip: CHIP_ID };
    const followups = await prisma.lead.findMany({
        where: { ...filtroChip, ...filtroPaisPermitido, status: STATUS.ZAP_ENVIADO, followUpSentAt: null, sentAt: { lte: limite } },
        orderBy: { sentAt: 'asc' },
        take: 200,
    });
    const fu = followups.find(dentroDaJanela);
    if (fu) return { tipo: 'FOLLOWUP', lead: fu };

    // 2) Leads novos — ignora Espanha antiga sem mapsUrl; prioriza verificados, celulares e melhor avaliados
    const ordem = [{ reviews: { sort: 'desc', nulls: 'last' } }, { createdAt: 'asc' }];
    const baseWhere = {
        status: STATUS.NOVO,
        attempts: { lt: DISPARO.maxTentativas },
        NOT: { AND: [{ country: 'Spain' }, { mapsUrl: null }] },
    };
    const pesoTipo = (l) => (l.phoneType === 'MOBILE' ? 0 : l.phoneType === 'FIXED_LINE_OR_MOBILE' ? 1 : 2);

    // Monta ordem de busca respeitando as cotas separadas (Brasil até 40/dia, Gringos até 20/dia)
    const filtros = [];
    if (podeBrasil && podeGringo) {
        const priorizarBrasil = Math.random() < (DISPARO.chanceBrasilDisparo ?? 0.55);
        filtros.push(
            priorizarBrasil ? { ...baseWhere, country: 'Brazil', mapsUrl: { startsWith: 'http' } } : { ...baseWhere, NOT: { country: 'Brazil' }, mapsUrl: { startsWith: 'http' } },
            priorizarBrasil ? { ...baseWhere, NOT: { country: 'Brazil' }, mapsUrl: { startsWith: 'http' } } : { ...baseWhere, country: 'Brazil', mapsUrl: { startsWith: 'http' } }
        );
    } else if (podeBrasil) {
        filtros.push({ ...baseWhere, country: 'Brazil', mapsUrl: { startsWith: 'http' } });
    } else {
        filtros.push({ ...baseWhere, NOT: { country: 'Brazil' }, mapsUrl: { startsWith: 'http' } });
    }

    for (const where of filtros) {
        const verificados = await prisma.lead.findMany({ where, orderBy: ordem, take: 300 });
        verificados.sort((a, b) => pesoTipo(a) - pesoTipo(b));
        const v = verificados.find(dentroDaJanela);
        if (v) return { tipo: 'INICIAL', lead: v };
    }

    const antigos = await prisma.lead.findMany({ where: { ...baseWhere, ...filtroPaisPermitido }, orderBy: ordem, take: 300 });
    antigos.sort((a, b) => pesoTipo(a) - pesoTipo(b));
    const novo = antigos.find(dentroDaJanela);
    if (novo) return { tipo: 'INICIAL', lead: novo };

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

            const tarefa = await proximaTarefa({ podeBrasil, podeGringo });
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
    const padraoForte = /(thank you for contacting|thanks for contacting|thanks for reaching out|thanks for your message|please let us know how we can help|we('|’)re currently (away|unavailable)|out of office|gracias por (ponerte en contacto|comunicarte|escribirnos)|obrigado por (entrar em contacto|entrar em contato|nos contactar)|merci de nous avoir contact|grazie per averci contattat|mensaje autom[aá]tico|mensagem autom[aá]tica)/i.test(t);
    if (!padraoForte) return false;
    // Frases inequívocas de saudação automática do WhatsApp Business (até 10 min após envio ou contendo "how we can help / cómo podemos ayudarte")
    return demoraSeg <= 600 || /(how we can help|c[oó]mo podemos ayudar|como podemos ajudar|comment pouvons-nous vous aider)/i.test(t);
}

const mensagensProcessadas = new Set();

async function encontrarLeadDaMensagem(msg) {
    const candidatos = new Set();
    const add = (v) => {
        const d = String(v || '').split('@')[0].replace(/\D/g, '');
        if (d.length >= 8 && d.length <= 15) candidatos.add(d);
    };

    // Sempre resolve @lid -> número real (em versões novas do WhatsApp, contato.number traz o LID)
    if (msg.from.endsWith('@lid') && typeof client.getContactLidAndPhone === 'function') {
        const [info] = await client.getContactLidAndPhone([msg.from]).catch(() => []);
        if (info?.pn) add(info.pn);
    }
    const contato = await msg.getContact().catch(() => null);
    if (contato?.number) add(contato.number);
    if (contato?.id?.user) add(contato.id.user);
    add(msg.from);

    if (candidatos.size === 0) return null;
    const telefones = [...candidatos].map((d) => `+${d}`);
    const lead = await prisma.lead.findFirst({ where: { phone: { in: telefones } } });
    if (!lead) console.log(`ℹ️ [${CHIP_ID}] Mensagem de ${msg.from} (candidatos: ${telefones.join(', ')}) — não é lead.`);
    return lead;
}

async function processarResposta(lead, msg) {
    const msgId = msg.id?._serialized;
    if (msgId && mensagensProcessadas.has(msgId)) return;
    if (msgId) mensagensProcessadas.add(msgId);

    let texto = msg.body?.trim() || '';
    const ehAudio = msg.type === 'ptt' || msg.type === 'audio';
    if (!texto && ehAudio && msg.hasMedia) {
        try {
            const midia = await msg.downloadMedia();
            if (midia?.data) {
                const transcrito = await transcreverAudio(midia.data, midia.mimetype);
                texto = `[Áudio]: ${transcrito}`;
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

// Varredura retroativa e periódica lendo WAWebCollections diretamente (não quebra como getChats() com 1 chat inválido)
let varrendo = false;
async function verificarRespostasNosChats() {
    if (varrendo) return;
    varrendo = true;
    try {
        const chatsBrutos = await client.pupPage.evaluate(() => {
            const lista = window.require('WAWebCollections').Chat.getModelsArray();
            const saida = [];
            for (const chat of lista) {
                try {
                    const id = chat?.id?._serialized || '';
                    if (!id || id.endsWith('@g.us') || id.endsWith('@newsletter') || id === 'status@broadcast') continue;
                    const msgs = chat.msgs?.getModelsArray ? chat.msgs.getModelsArray() : [];
                    const recebidas = msgs.filter((m) => m && !m.id?.fromMe && (m.body || m.type === 'ptt' || m.type === 'audio'));
                    if (!recebidas.length) continue;
                    const ultima = recebidas[recebidas.length - 1];
                    saida.push({
                        chatId: id,
                        pn: chat.contact?.phoneNumber?._serialized || chat.contact?.id?._serialized || null,
                        msgId: ultima.id?._serialized || null,
                        body: ultima.body || '',
                        type: ultima.type || 'chat',
                        timestamp: ultima.t || 0,
                    });
                } catch { /* pula chat corrompido */ }
            }
            return saida.sort((a, b) => b.timestamp - a.timestamp).slice(0, 50);
        });

        let encontrados = 0;
        for (const item of chatsBrutos) {
            try {
                const candidatos = new Set();
                const add = (v) => {
                    const d = String(v || '').split('@')[0].replace(/\D/g, '');
                    if (d.length >= 8 && d.length <= 15) candidatos.add(d);
                };
                add(item.pn);
                add(item.chatId);
                if (item.chatId.endsWith('@lid') && typeof client.getContactLidAndPhone === 'function') {
                    const [info] = await client.getContactLidAndPhone([item.chatId]).catch(() => []);
                    if (info?.pn) add(info.pn);
                }
                if (candidatos.size === 0) continue;

                const lead = await prisma.lead.findFirst({ where: { phone: { in: [...candidatos].map((d) => `+${d}`) } } });
                if (!lead || !lead.sentAt) continue;

                const corteMs = Math.max(lead.sentAt.getTime(), (lead.repliedAt?.getTime() || 0) + 1000);
                if ((item.timestamp * 1000) <= corteMs) continue;

                encontrados++;
                // Se for áudio, tenta pegar o objeto Message completo para baixar mídia; senão usa direto
                let msgObj = {
                    id: { _serialized: item.msgId },
                    from: item.chatId,
                    body: item.body,
                    type: item.type,
                    timestamp: item.timestamp,
                    hasMedia: false,
                };
                if ((item.type === 'ptt' || item.type === 'audio') && item.msgId && typeof client.getMessageById === 'function') {
                    msgObj = (await client.getMessageById(item.msgId).catch(() => null)) || msgObj;
                }
                await processarResposta(lead, msgObj);
            } catch (e) {
                console.error(`⚠️ [${CHIP_ID}] Erro checando chat ${item.chatId}:`, e.message);
            }
        }
        console.log(`🔎 [${CHIP_ID}] Varredura concluída (${chatsBrutos.length} chats com resposta, ${encontrados} novas de leads).`);
    } catch (err) {
        console.error(`⚠️ [${CHIP_ID}] Erro na varredura de respostas:`, err.message);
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

client.once('ready', async () => {
    whatsappPronto = true;
    const numeroConectado = client.info?.wid?.user || NUMERO_CHIP;
    salvarEstadoChip({ status: 'CONECTADO', numero: numeroConectado, pairingCode: null, qrDataUrl: null });
    if (numeroConectado) {
        await prisma.chip.update({ where: { id: CHIP_ID }, data: { phone: numeroConectado } }).catch(() => {});
    }
    console.log(`✅ [${CHIP_ID} | ${numeroConectado || 'sem-numero'}] WhatsApp conectado e autenticado!`);
    iniciarRotina();
    setTimeout(verificarRespostasNosChats, 15000);
    setInterval(verificarRespostasNosChats, 10 * 60 * 1000);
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
    if (/Execution context was destroyed|Target closed|reading 'Socket'|Session closed/i.test(msg)) {
        encerrarComErroTransitorio('WWebJS', err);
    } else {
        console.error(`❌ [${CHIP_ID}] UnhandledRejection:`, msg);
    }
});

client.initialize().catch((err) => encerrarComErroTransitorio('initialize', err));
