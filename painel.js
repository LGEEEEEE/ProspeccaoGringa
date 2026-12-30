// Painel Administrativo Web (http://127.0.0.1:3000) — zero dependências extras
require('dotenv').config({ quiet: true });
const http = require('http');
const fs = require('fs/promises');
const fsSync = require('fs');
const path = require('path');
const crypto = require('crypto');
const { PrismaClient } = require('@prisma/client');
const { STATUS, DISPARO } = require('./config');
const { gerarPreviaSite, publicarPrevia, enriquecerSeFaltar } = require('./previa');
const { gerarContrato } = require('./contrato');
const chipMgr = require('./chip-manager');

const prisma = new PrismaClient();
const PORT = parseInt(process.env.PAINEL_PORT || '3000', 10);
const PAINEL_USUARIO = (process.env.PAINEL_USUARIO || 'admin').trim();
const PAINEL_SENHA = (process.env.PAINEL_SENHA || '').trim();

function checarAuth(req, res) {
    if (!PAINEL_SENHA) return true;
    const hdr = req.headers.authorization || '';
    if (hdr.startsWith('Basic ')) {
        const decoded = Buffer.from(hdr.slice(6), 'base64').toString('utf8');
        const idx = decoded.indexOf(':');
        if (idx !== -1) {
            const u = decoded.slice(0, idx);
            const s = decoded.slice(idx + 1);
            const esperado = Buffer.from(`${PAINEL_USUARIO}:${PAINEL_SENHA}`);
            const recebido = Buffer.from(`${u}:${s}`);
            if (esperado.length === recebido.length && crypto.timingSafeEqual(esperado, recebido)) {
                return true;
            }
        }
    }
    res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="Painel Prospeccao", charset="UTF-8"',
        'Content-Type': 'text/plain; charset=utf-8',
    });
    res.end('Autenticação necessária.');
    return false;
}

const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.pdf': 'application/pdf',
    '.svg': 'image/svg+xml',
};

const json = (res, code, data) => {
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify(data));
};

async function lerBody(req) {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    if (!chunks.length) return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function servirArquivo(res, raiz, relPath) {
    const base = path.resolve(__dirname, raiz);
    const alvo = path.resolve(base, relPath.replace(/^\/+/, ''));
    if (!alvo.startsWith(base + path.sep) && alvo !== base) {
        res.writeHead(403); return res.end('Forbidden');
    }
    try {
        const stat = await fs.stat(alvo);
        const arq = stat.isDirectory() ? path.join(alvo, 'index.html') : alvo;
        const data = await fs.readFile(arq);
        const ext = path.extname(arq).toLowerCase();
        res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
        res.end(data);
    } catch {
        res.writeHead(404); res.end('Not found');
    }
}

function lerEstadosChips() {
    const dir = path.join(__dirname, 'logs');
    if (!fsSync.existsSync(dir)) return [];
    return fsSync.readdirSync(dir)
        .filter((f) => /^chip-.*\.json$/.test(f))
        .map((f) => { try { return JSON.parse(fsSync.readFileSync(path.join(dir, f), 'utf8')); } catch { return null; } })
        .filter(Boolean);
}
const CONTATADOS = [STATUS.ZAP_ENVIADO, STATUS.FOLLOWUP_ENVIADO, STATUS.RESPONDEU, STATUS.INTERESSADO, STATUS.APROVADO, STATUS.NAO_INTERESSADO, STATUS.OPT_OUT];
const RESPONDERAM = [STATUS.RESPONDEU, STATUS.INTERESSADO, STATUS.APROVADO, STATUS.NAO_INTERESSADO, STATUS.OPT_OUT];

function agruparFunil(rows, campo) {
    const mapa = {};
    for (const r of rows) {
        const k = r[campo] || 'Sem info';
        mapa[k] ??= { nome: k, leads: 0, contatados: 0, responderam: 0, interessados: 0, aprovados: 0 };
        const m = mapa[k];
        m.leads += r._count._all;
        if (CONTATADOS.includes(r.status)) m.contatados += r._count._all;
        if (RESPONDERAM.includes(r.status)) m.responderam += r._count._all;
        if (r.status === STATUS.INTERESSADO || r.status === STATUS.APROVADO) m.interessados += r._count._all;
        if (r.status === STATUS.APROVADO) m.aprovados += r._count._all;
    }
    return Object.values(mapa).sort((a, b) => b.leads - a.leads);
}

async function resumo() {
    const inicioDia = new Date();
    inicioDia.setHours(0, 0, 0, 0);

    const [porStatus, porPais, porNicho, verificados, hojePorChipPais] = await Promise.all([
        prisma.lead.groupBy({ by: ['status'], _count: { _all: true } }),
        prisma.lead.groupBy({ by: ['country', 'status'], _count: { _all: true } }),
        prisma.lead.groupBy({ by: ['niche', 'status'], _count: { _all: true } }),
        prisma.lead.count({ where: { mapsUrl: { startsWith: 'http' } } }),
        prisma.lead.groupBy({
            by: ['sentByChip', 'country'],
            where: { OR: [{ sentAt: { gte: inicioDia } }, { followUpSentAt: { gte: inicioDia } }] },
            _count: { _all: true },
        }),
    ]);

    const statusMap = Object.fromEntries(porStatus.map((s) => [s.status, s._count._all]));
    const total = Object.values(statusMap).reduce((a, b) => a + b, 0);
    const chipsHoje = {};
    const chipsHojeDetalhes = {};
    for (const row of hojePorChipPais) {
        const cid = row.sentByChip || 'default';
        const qtd = row._count._all;
        chipsHoje[cid] = (chipsHoje[cid] || 0) + qtd;
        chipsHojeDetalhes[cid] ??= { brasil: 0, gringo: 0 };
        if (row.country === 'Brazil') chipsHojeDetalhes[cid].brasil += qtd;
        else chipsHojeDetalhes[cid].gringo += qtd;
    }
    const enviadosHoje = Object.values(chipsHoje).reduce((a, b) => a + b, 0);

    return {
        total,
        verificados,
        enviadosHoje,
        limiteDiario: DISPARO.limiteDiario,
        limiteDiarioBrasil: DISPARO.limiteDiarioBrasil,
        chipsHoje,
        chipsEstado: await chipMgr.listarChips(prisma, chipsHoje, chipsHojeDetalhes),
        status: statusMap,
        funilPais: agruparFunil(porPais, 'country'),
        funilNicho: agruparFunil(porNicho, 'niche'),
        statuses: Object.values(STATUS),
    };
}

async function listarLeads(urlObj) {
    const status = urlObj.searchParams.get('status') || '';
    const country = urlObj.searchParams.get('country') || '';
    const q = (urlObj.searchParams.get('q') || '').trim();
    const verified = urlObj.searchParams.get('verified') === '1';
    const page = Math.max(1, parseInt(urlObj.searchParams.get('page') || '1', 10));
    const limit = Math.min(100, Math.max(10, parseInt(urlObj.searchParams.get('limit') || '50', 10)));

    const where = {};
    if (status) {
        const lista = status.split(',').map((s) => s.trim()).filter(Boolean);
        where.status = lista.length > 1 ? { in: lista } : lista[0];
    }
    if (country) where.country = country;
    if (verified) where.mapsUrl = { startsWith: 'http' };
    if (q) {
        where.OR = [
            { name: { contains: q, mode: 'insensitive' } },
            { phone: { contains: q } },
            { location: { contains: q, mode: 'insensitive' } },
        ];
    }

    const [total, items] = await Promise.all([
        prisma.lead.count({ where }),
        prisma.lead.findMany({
            where,
            orderBy: [
                { repliedAt: { sort: 'desc', nulls: 'last' } },
                { sentAt: { sort: 'desc', nulls: 'last' } },
                { reviews: { sort: 'desc', nulls: 'last' } },
                { createdAt: 'desc' },
            ],
            skip: (page - 1) * limit,
            take: limit,
        }),
    ]);

    return { total, page, limit, pages: Math.ceil(total / limit) || 1, items };
}

function fotosLocaisDe(lead) {
    if (!lead.photosDir) return [];
    const dir = path.isAbsolute(lead.photosDir) ? lead.photosDir : path.join(__dirname, lead.photosDir);
    if (!fsSync.existsSync(dir)) return [];
    return fsSync.readdirSync(dir)
        .filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f))
        .map((f) => `/fotos/${lead.id}/${f}`);
}

const server = http.createServer(async (req, res) => {
    try {
        if (!checarAuth(req, res)) return;
        const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
        const p = urlObj.pathname;

        if (req.method === 'GET' && p === '/') return servirArquivo(res, 'public', 'index.html');
        if (req.method === 'GET' && p.startsWith('/fotos/')) return servirArquivo(res, 'fotos', p.slice('/fotos/'.length));
        if (req.method === 'GET' && p.startsWith('/previas/')) return servirArquivo(res, 'previas', p.slice('/previas/'.length));
        if (req.method === 'GET' && p.startsWith('/contratos/')) return servirArquivo(res, 'contratos', p.slice('/contratos/'.length));

        if (req.method === 'GET' && p === '/api/resumo') return json(res, 200, await resumo());
        if (req.method === 'GET' && p === '/api/leads') return json(res, 200, await listarLeads(urlObj));

        if (req.method === 'GET' && p === '/api/chips') return json(res, 200, await chipMgr.listarChips(prisma));
        if (req.method === 'POST' && p === '/api/chips') {
            const body = await lerBody(req);
            const chip = await chipMgr.adicionarChip(prisma, body);
            return json(res, 201, chip);
        }

        const mChip = p.match(/^\/api\/chips\/([^/]+)$/);
        if (mChip) {
            const id = decodeURIComponent(mChip[1]);
            if (req.method === 'PATCH') {
                const body = await lerBody(req);
                const chip = await prisma.chip.update({
                    where: { id },
                    data: {
                        ...(typeof body.active === 'boolean' ? { active: body.active } : {}),
                        ...(body.label ? { label: String(body.label).trim() } : {}),
                        ...(body.phone ? { phone: String(body.phone).replace(/\D/g, '') } : {}),
                    },
                });
                if (chip.active) { await chipMgr.pararWorker(id, false); chipMgr.iniciarWorker(prisma, chip); }
                else { await chipMgr.pararWorker(id, false); }
                return json(res, 200, chip);
            }
            if (req.method === 'DELETE') {
                await chipMgr.pararWorker(id, true);
                await prisma.chip.delete({ where: { id } });
                return json(res, 200, { ok: true });
            }
        }

        const mChipDiag = p.match(/^\/api\/chips\/([^/]+)\/diagnostico$/);
        if (req.method === 'GET' && mChipDiag) {
            const id = decodeURIComponent(mChipDiag[1]);
            return json(res, 200, await chipMgr.diagnosticarChip(id));
        }

        const mChipVarrer = p.match(/^\/api\/chips\/([^/]+)\/varrer$/);
        if (req.method === 'POST' && mChipVarrer) {
            const id = decodeURIComponent(mChipVarrer[1]);
            return json(res, 200, await chipMgr.varrerRespostasChip(id));
        }

        const mChipRec = p.match(/^\/api\/chips\/([^/]+)\/reconectar$/);
        if (req.method === 'POST' && mChipRec) {
            const id = decodeURIComponent(mChipRec[1]);
            const body = await lerBody(req);
            const chip = await prisma.chip.update({ where: { id }, data: { active: true } });
            await chipMgr.pararWorker(id, !!body.novaSessao);
            chipMgr.iniciarWorker(prisma, chip, body.metodo === 'codigo' ? 'codigo' : 'qr');
            return json(res, 200, chip);
        }

        const mLead = p.match(/^\/api\/leads\/([^/]+)$/);
        if (mLead) {
            const id = decodeURIComponent(mLead[1]);
            if (req.method === 'GET') {
                const lead = await prisma.lead.findUnique({ where: { id } });
                if (!lead) return json(res, 404, { error: 'Lead não encontrado' });
                return json(res, 200, { ...lead, localPhotos: fotosLocaisDe(lead) });
            }
            if (req.method === 'PATCH') {
                const body = await lerBody(req);
                const data = {};
                if (body.status && STATUS[body.status]) data.status = body.status;
                if (typeof body.email === 'string') data.email = body.email.trim() || null;
                const lead = await prisma.lead.update({ where: { id }, data });
                return json(res, 200, { ...lead, localPhotos: fotosLocaisDe(lead) });
            }
        }

        const mPrevia = p.match(/^\/api\/leads\/([^/]+)\/previa$/);
        if (req.method === 'POST' && mPrevia) {
            const id = decodeURIComponent(mPrevia[1]);
            let lead = await prisma.lead.findUnique({ where: { id } });
            if (!lead) return json(res, 404, { error: 'Lead não encontrado' });
            const body = await lerBody(req).catch(() => ({}));
            const template = typeof body.template === 'string' && body.template !== 'auto' ? body.template : '';
            lead = await enriquecerSeFaltar(prisma, lead);
            const previewDir = await gerarPreviaSite(lead, template);
            const previewUrl = (await publicarPrevia(previewDir, lead)) || lead.previewUrl;
            const updated = await prisma.lead.update({ where: { id }, data: { previewDir, previewUrl } });
            return json(res, 200, { ...updated, localPhotos: fotosLocaisDe(updated) });
        }

        const mContrato = p.match(/^\/api\/leads\/([^/]+)\/contrato$/);
        if (req.method === 'POST' && mContrato) {
            const id = decodeURIComponent(mContrato[1]);
            const lead = await prisma.lead.findUnique({ where: { id } });
            if (!lead) return json(res, 404, { error: 'Lead não encontrado' });
            const body = await lerBody(req);
            const { pdfPath } = await gerarContrato(lead, body.dominio);
            const updated = await prisma.lead.update({ where: { id }, data: { contractPath: pdfPath } });
            return json(res, 200, { ...updated, localPhotos: fotosLocaisDe(updated) });
        }

        const mAudio = p.match(/^\/api\/leads\/([^/]+)\/transcrever-audio$/);
        if (req.method === 'POST' && mAudio) {
            const id = decodeURIComponent(mAudio[1]);
            const lead = await prisma.lead.findUnique({ where: { id } });
            if (!lead) return json(res, 404, { error: 'Lead não encontrado' });
            const resAudio = await chipMgr.transcreverAudioLead(lead.sentByChip, {
                phone: lead.phone,
                country: lead.country,
                reprocessarLeadId: lead.id,
            });
            const updated = await prisma.lead.findUnique({ where: { id } });
            return json(res, 200, { ok: true, chipId: resAudio.chipId, transcrito: resAudio.transcrito, lead: { ...updated, localPhotos: fotosLocaisDe(updated) } });
        }

        const mResponder = p.match(/^\/api\/leads\/([^/]+)\/responder$/);
        if (req.method === 'POST' && mResponder) {
            const id = decodeURIComponent(mResponder[1]);
            const lead = await prisma.lead.findUnique({ where: { id } });
            if (!lead) return json(res, 404, { error: 'Lead não encontrado' });
            const body = await lerBody(req);
            const texto = String(body.texto || '').trim();
            if (!texto) return json(res, 400, { error: 'Digite uma mensagem antes de enviar.' });
            const anexoPath = body.enviarContrato && lead.contractPath ? lead.contractPath : null;
            const resEnvio = await chipMgr.enviarMensagem(body.chipId || lead.sentByChip, {
                phone: lead.phone,
                texto,
                anexoPath,
            });
            const updated = await prisma.lead.update({
                where: { id },
                data: {
                    suggestedReply: texto,
                    sentByChip: lead.sentByChip || resEnvio.chipId,
                    lastError: null,
                },
            });
            return json(res, 200, { ok: true, chipId: resEnvio.chipId, lead: { ...updated, localPhotos: fotosLocaisDe(updated) } });
        }

        res.writeHead(404); res.end('Not found');
    } catch (err) {
        console.error('❌ Erro no painel:', err.message);
        json(res, 500, { error: err.message });
    }
});

const HOST = process.env.PAINEL_HOST || '0.0.0.0';
server.listen(PORT, HOST, () => {
    console.log(`🖥️  Painel administrativo rodando em http://127.0.0.1:${PORT}`);
    chipMgr.inicializarChips(prisma).catch((e) => console.error('⚠️ Falha ao iniciar chips:', e.message));
});

for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
        await chipMgr.encerrarTodos();
        await prisma.$disconnect().catch(() => {});
        process.exit(0);
    });
}
