// Gerenciador de instâncias WhatsApp (disparo.js) controlado pelo painel
const { spawn } = require('child_process');
const fs = require('fs');
const fsPromises = require('fs/promises');
const path = require('path');

const workers = new Map(); // chipId -> { proc, stopping, timer, logStream }
const pendentesIpc = new Map(); // reqId -> { resolve, reject, timer }
let seqIpc = 0;
let encerrando = false;

const LOG_DIR = path.join(__dirname, 'logs');
const AUTH_DIR = path.join(__dirname, '.wwebjs_auth');

function arquivoEstado(chipId) {
    return path.join(LOG_DIR, `chip-${chipId}.json`);
}

function lerEstado(chipId) {
    try {
        return JSON.parse(fs.readFileSync(arquivoEstado(chipId), 'utf8'));
    } catch {
        return null;
    }
}

function escreverEstado(chipId, numero, extra) {
    try {
        fs.mkdirSync(LOG_DIR, { recursive: true });
        fs.writeFileSync(arquivoEstado(chipId), JSON.stringify({
            chipId,
            numero,
            atualizadoEm: new Date().toISOString(),
            ...extra,
        }));
    } catch { /* cosmético */ }
}

function pastaSessao(chipId) {
    return path.join(AUTH_DIR, chipId === 'default' ? 'session' : `session-${chipId}`);
}

function limparTravasChromium(chipId) {
    const dir = pastaSessao(chipId);
    for (const nome of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
        try { fs.rmSync(path.join(dir, nome), { force: true }); } catch {}
    }
}

function iniciarWorker(prisma, chip, metodoPareamento = 'qr') {
    if (encerrando || !chip.active || workers.has(chip.id)) return;

    fs.mkdirSync(LOG_DIR, { recursive: true });
    limparTravasChromium(chip.id);
    escreverEstado(chip.id, chip.phone, { status: 'INICIANDO', pairingCode: null, qrDataUrl: null });

    const logStream = fs.createWriteStream(path.join(LOG_DIR, `disparo-${chip.id}.log`), { flags: 'a' });
    const proc = spawn(process.execPath, [path.join(__dirname, 'disparo.js')], {
        cwd: __dirname,
        env: {
            ...process.env,
            CHIP_ID: chip.id,
            WHATSAPP_NUMERO: /^\d+$/.test(chip.phone) ? chip.phone : '',
            METODO_PAREAMENTO: metodoPareamento,
        },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });

    const entry = { proc, stopping: false, timer: null, logStream };
    workers.set(chip.id, entry);

    proc.on('message', (msg) => {
        if ((msg?.tipo === 'IPC_RES' || msg?.tipo === 'ENVIAR_MSG_RES') && msg.reqId && pendentesIpc.has(msg.reqId)) {
            const p = pendentesIpc.get(msg.reqId);
            clearTimeout(p.timer);
            pendentesIpc.delete(msg.reqId);
            if (msg.ok) p.resolve(msg);
            else p.reject(new Error(msg.erro || 'Falha no comando do WhatsApp.'));
        }
    });

    const encaminhar = (chunk, dest) => {
        logStream.write(chunk);
        const linhas = chunk.toString().split(/\r?\n/).filter(Boolean);
        for (const l of linhas) dest.write(`[${chip.id}] ${l}\n`);
    };
    proc.stdout.on('data', (c) => encaminhar(c, process.stdout));
    proc.stderr.on('data', (c) => encaminhar(c, process.stderr));

    proc.on('exit', async (code) => {
        logStream.end();
        workers.delete(chip.id);
        if (entry.stopping || encerrando) return;

        // Código 2 = LOGOUT ou FALHA_AUTH: mantém o motivo real no painel e não entra em loop de restart
        if (code === 2) return;

        escreverEstado(chip.id, chip.phone, { status: 'REINICIANDO', erro: `Recarregando sessão (código ${code})...` });
        entry.timer = setTimeout(async () => {
            try {
                const atual = await prisma.chip.findUnique({ where: { id: chip.id } });
                if (atual?.active) iniciarWorker(prisma, atual);
            } catch { /* ignora se encerrando */ }
        }, 8000);
    });
}

async function pararWorker(chipId, limparSessao = false) {
    const entry = workers.get(chipId);
    if (entry) {
        entry.stopping = true;
        if (entry.timer) clearTimeout(entry.timer);
        await new Promise((resolve) => {
            let resolvido = false;
            const fim = () => { if (!resolvido) { resolvido = true; resolve(); } };
            entry.proc.once('exit', fim);
            entry.proc.kill('SIGTERM');
            setTimeout(() => { try { entry.proc.kill('SIGKILL'); } catch {} fim(); }, 3500);
        });
        workers.delete(chipId);
    }
    if (limparSessao) {
        await fsPromises.rm(pastaSessao(chipId), { recursive: true, force: true }).catch(() => {});
        await fsPromises.rm(arquivoEstado(chipId), { force: true }).catch(() => {});
    }
}

async function inicializarChips(prisma) {
    const total = await prisma.chip.count();
    if (total === 0) {
        const n1 = (process.env.WHATSAPP_NUMERO || '').replace(/\D/g, '');
        const n2 = (process.env.WHATSAPP_NUMERO_CHIP2 || '').replace(/\D/g, '');
        if (n1) await prisma.chip.create({ data: { id: 'default', label: 'Chip 1 (Principal)', phone: n1, active: true } });
        if (n2) await prisma.chip.create({ data: { id: 'chip2', label: 'Chip 2', phone: n2, active: true } });
    }
    const ativos = await prisma.chip.findMany({ where: { active: true }, orderBy: { createdAt: 'asc' } });
    for (const c of ativos) iniciarWorker(prisma, c);
}

async function listarChips(prisma, chipsHoje = {}, chipsHojeDetalhes = {}) {
    const lista = await prisma.chip.findMany({ orderBy: { createdAt: 'asc' } });
    return lista.map((c, idx) => {
        const est = lerEstado(c.id);
        const rodando = workers.has(c.id);
        const det = chipsHojeDetalhes[c.id] || { brasil: 0, gringo: 0 };
        return {
            ...c,
            ordem: idx + 1,
            rodando,
            status: !c.active ? 'PAUSADO' : (est?.status || (rodando ? 'INICIANDO' : 'PARADO')),
            pairingCode: c.active ? (est?.pairingCode || null) : null,
            qrDataUrl: c.active ? (est?.qrDataUrl || null) : null,
            erro: est?.erro || null,
            atualizadoEm: est?.atualizadoEm || c.updatedAt,
            enviadosHoje: chipsHoje[c.id] || 0,
            enviadosHojeBrasil: det.brasil,
            enviadosHojeGringo: det.gringo,
        };
    });
}

async function adicionarChip(prisma, { label, phone, metodo }) {
    const numero = String(phone || '').replace(/\D/g, '');
    const metodoFinal = metodo === 'codigo' ? 'codigo' : 'qr';
    if (metodoFinal === 'codigo' && numero.length < 10) {
        throw new Error('Para parear por código, informe o número com DDI e DDD (ex.: 5561999999999).');
    }

    const existentes = await prisma.chip.findMany({ select: { id: true } });
    const ids = new Set(existentes.map((e) => e.id));
    let id = 'default';
    if (ids.has(id)) {
        let n = 2;
        while (ids.has(`chip${n}`)) n++;
        id = `chip${n}`;
    }
    const nome = String(label || '').trim() || (id === 'default' ? 'Chip 1' : `Chip ${id.replace('chip', '')}`);
    const chip = await prisma.chip.create({ data: { id, label: nome, phone: numero || 'Aguardando QR', active: true } });
    iniciarWorker(prisma, chip, metodoFinal);
    return chip;
}

async function enviarMensagem(chipIdPreferido, { phone, texto, anexoPath = null }) {
    const conectado = (id) => id && workers.has(id) && lerEstado(id)?.status === 'CONECTADO';
    let chipId = conectado(chipIdPreferido) ? chipIdPreferido : null;
    if (!chipId) {
        for (const id of workers.keys()) {
            if (conectado(id)) { chipId = id; break; }
        }
    }
    if (!chipId) {
        throw new Error('Nenhum chip WhatsApp conectado no momento.');
    }

    const entry = workers.get(chipId);
    const reqId = `ipc-${++seqIpc}-${Date.now()}`;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendentesIpc.delete(reqId);
            reject(new Error(`Tempo esgotado aguardando resposta do chip ${chipId}.`));
        }, 45000);
        pendentesIpc.set(reqId, { resolve, reject, timer });
        try {
            entry.proc.send({ tipo: 'ENVIAR_MSG', reqId, phone, texto, anexoPath });
        } catch (err) {
            clearTimeout(timer);
            pendentesIpc.delete(reqId);
            reject(new Error(`Falha ao comunicar com o chip ${chipId}: ${err.message}`));
        }
    });
}

async function diagnosticarChip(chipId) {
    const entry = workers.get(chipId);
    if (!entry) throw new Error(`Chip ${chipId} não está rodando.`);
    const reqId = `ipc-${++seqIpc}-${Date.now()}`;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendentesIpc.delete(reqId);
            reject(new Error(`Tempo esgotado no diagnóstico do chip ${chipId}.`));
        }, 20000);
        pendentesIpc.set(reqId, { resolve, reject, timer });
        entry.proc.send({ tipo: 'DIAGNOSTICO', reqId });
    });
}

async function varrerRespostasChip(chipId) {
    const entry = workers.get(chipId);
    if (!entry) throw new Error(`Chip ${chipId} não está rodando.`);
    const reqId = `ipc-${++seqIpc}-${Date.now()}`;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            pendentesIpc.delete(reqId);
            reject(new Error(`Tempo esgotado na varredura do chip ${chipId}.`));
        }, 90000);
        pendentesIpc.set(reqId, { resolve, reject, timer });
        entry.proc.send({ tipo: 'VARRER_RESPOSTAS', reqId });
    });
}

async function transcreverAudioLead(chipIdPreferido, { phone, country, reprocessarLeadId = null }) {
    const conectado = (id) => id && workers.has(id) && lerEstado(id)?.status === 'CONECTADO';
    const ordem = [];
    if (conectado(chipIdPreferido)) ordem.push(chipIdPreferido);
    for (const id of workers.keys()) {
        if (conectado(id) && !ordem.includes(id)) ordem.push(id);
    }
    if (!ordem.length) throw new Error('Nenhum chip WhatsApp conectado no momento.');

    let ultimoErro = 'Áudio não encontrado em nenhum chip.';
    for (const chipId of ordem) {
        try {
            const entry = workers.get(chipId);
            const reqId = `ipc-${++seqIpc}-${Date.now()}`;
            return await new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pendentesIpc.delete(reqId);
                    reject(new Error(`Tempo esgotado transcrevendo áudio no chip ${chipId}.`));
                }, 90000);
                pendentesIpc.set(reqId, { resolve, reject, timer });
                entry.proc.send({ tipo: 'TRANSCREVER_AUDIO', reqId, phone, country, reprocessarLeadId });
            });
        } catch (err) {
            ultimoErro = err.message;
        }
    }
    throw new Error(ultimoErro);
}

async function encerrarTodos() {
    encerrando = true;
    await Promise.all([...workers.keys()].map((id) => pararWorker(id, false)));
}

module.exports = { inicializarChips, listarChips, adicionarChip, iniciarWorker, pararWorker, enviarMensagem, diagnosticarChip, varrerRespostasChip, transcreverAudioLead, encerrarTodos };
