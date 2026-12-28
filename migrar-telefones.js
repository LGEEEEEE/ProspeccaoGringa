// Migração única: normaliza telefones antigos para E.164, preenche país/fuso/tipo e remove duplicados.
// Uso: npm run migrar-telefones
require('dotenv').config({ quiet: true });
const { PrismaClient } = require('@prisma/client');
const { normalizarTelefone } = require('./utils');
const { PAISES, STATUS } = require('./config');

const prisma = new PrismaClient();

const ALIAS_PAIS = {
    'España': 'Spain',
    Espanha: 'Spain',
    Wales: 'UK',
    England: 'UK',
    Scotland: 'UK',
};

const REGIAO_PARA_PAIS = { US: 'USA', GB: 'UK', ES: 'Spain', PT: 'Portugal' };

async function main() {
    const leads = await prisma.lead.findMany();
    console.log(`🔧 Analisando ${leads.length} leads...`);

    let corrigidos = 0, invalidos = 0, duplicados = 0, reabertos = 0, okAntes = 0;

    for (const lead of leads) {
        const paisNormalizado = ALIAS_PAIS[lead.country] || lead.country;
        const jaE164 = /^\+\d+$/.test(lead.phone);
        const tel = normalizarTelefone(lead.phone, paisNormalizado);

        if (!tel) {
            if (lead.status !== STATUS.TELEFONE_INVALIDO) {
                await prisma.lead.update({
                    where: { id: lead.id },
                    data: { status: STATUS.TELEFONE_INVALIDO, country: paisNormalizado },
                });
                invalidos++;
            }
            continue;
        }

        const paisFinal = PAISES[paisNormalizado] ? paisNormalizado : (REGIAO_PARA_PAIS[tel.regiao] || paisNormalizado);
        const fusoFinal = lead.timezone || PAISES[paisFinal]?.fusoPadrao || null;

        if (jaE164 && lead.phoneType === tel.tipo && lead.country === paisFinal && lead.timezone === fusoFinal) {
            okAntes++;
            continue;
        }

        const existente = tel.e164 !== lead.phone
            ? await prisma.lead.findUnique({ where: { phone: tel.e164 } })
            : null;
        if (existente && existente.id !== lead.id) {
            if (lead.status === STATUS.NOVO || lead.status === STATUS.SEM_WHATSAPP) {
                await prisma.lead.delete({ where: { id: lead.id } });
            }
            duplicados++;
            continue;
        }

        // Só reabre SEM_WHATSAPP se o número antigo não tinha '+' (provável erro de código do país)
        const reabrir = lead.status === STATUS.SEM_WHATSAPP && !lead.phone.startsWith('+');
        await prisma.lead.update({
            where: { id: lead.id },
            data: {
                phone: tel.e164,
                phoneType: tel.tipo,
                country: paisFinal,
                timezone: fusoFinal,
                ...(reabrir ? { status: STATUS.NOVO, attempts: 0 } : {}),
            },
        });
        corrigidos++;
        if (reabrir) reabertos++;
    }

    console.log(`✅ ${corrigidos} corrigidos (${reabertos} reabertos) | ✔️ ${okAntes} já estavam ok | ❌ ${invalidos} inválidos | ♻️ ${duplicados} duplicados removidos`);
    await prisma.$disconnect();
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
