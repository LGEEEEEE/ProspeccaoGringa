// Configuração central de regras de negócio
require('dotenv').config({ quiet: true });

const int = (v, d) => (Number.isFinite(parseInt(v, 10)) ? parseInt(v, 10) : d);
const float = (v, d) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : d);

const PRECO_BR_SETUP = int(process.env.PRECO_BR_SETUP, 500);
const PRECO_BR_MENSAL = int(process.env.PRECO_BR_MENSAL, 80);

// Países-alvo com peso no sorteio (Brasil + Europa/EUA; gringos continuam sendo maioria para maior faturamento)
const PAISES = {
    Brazil:   { regiao: 'BR', idioma: 'Portuguese (Brazil)',                  fusoPadrao: 'America/Sao_Paulo', moeda: 'BRL', simbolo: 'R$', tld: '.com.br', lang: 'pt-BR', peso: 4, precoSetup: PRECO_BR_SETUP, precoMensal: PRECO_BR_MENSAL },
    Spain:    { regiao: 'ES', idioma: 'Spanish (Spain)',                      fusoPadrao: 'Europe/Madrid',     moeda: 'EUR', simbolo: '€',  tld: '.es',     lang: 'es',    peso: 3, precoSetup: 300, precoMensal: 50 },
    Italy:    { regiao: 'IT', idioma: 'Italian',                              fusoPadrao: 'Europe/Rome',       moeda: 'EUR', simbolo: '€',  tld: '.it',     lang: 'it',    peso: 3, precoSetup: 300, precoMensal: 50 },
    Portugal: { regiao: 'PT', idioma: 'Portuguese (Portugal, NOT Brazilian)', fusoPadrao: 'Europe/Lisbon',     moeda: 'EUR', simbolo: '€',  tld: '.pt',     lang: 'pt',    peso: 3, precoSetup: 300, precoMensal: 50 },
    France:   { regiao: 'FR', idioma: 'French',                               fusoPadrao: 'Europe/Paris',      moeda: 'EUR', simbolo: '€',  tld: '.fr',     lang: 'fr',    peso: 2, precoSetup: 300, precoMensal: 50 },
    UK:       { regiao: 'GB', idioma: 'English (UK)',                         fusoPadrao: 'Europe/London',     moeda: 'GBP', simbolo: '£',  tld: '.co.uk',  lang: 'en',    peso: 2, precoSetup: 300, precoMensal: 50 },
    Ireland:  { regiao: 'IE', idioma: 'English (Ireland)',                    fusoPadrao: 'Europe/Dublin',     moeda: 'EUR', simbolo: '€',  tld: '.ie',     lang: 'en',    peso: 1, precoSetup: 300, precoMensal: 50 },
    USA:      { regiao: 'US', idioma: 'English (US)',                         fusoPadrao: 'America/Chicago',   moeda: 'USD', simbolo: '$',  tld: '.com',    lang: 'en',    peso: 1, precoSetup: 300, precoMensal: 50 },
};

const NICHOS = ['plumbers', 'electricians', 'roofers', 'painters', 'HVAC', 'landscapers'];

const STATUS = {
    NOVO: 'NOVO',
    ENVIANDO: 'ENVIANDO', // reserva atômica para evitar que 2 chips peguem o mesmo lead
    SEM_WHATSAPP: 'SEM_WHATSAPP',
    ZAP_ENVIADO: 'ZAP_ENVIADO',
    FOLLOWUP_ENVIADO: 'FOLLOWUP_ENVIADO',
    RESPONDEU: 'RESPONDEU',
    INTERESSADO: 'INTERESSADO',
    APROVADO: 'APROVADO',
    NAO_INTERESSADO: 'NAO_INTERESSADO',
    OPT_OUT: 'OPT_OUT',
    FALHA_ENVIO: 'FALHA_ENVIO',
    TELEFONE_INVALIDO: 'TELEFONE_INVALIDO',
};

const DISPARO = {
    limiteDiario: int(process.env.LIMITE_DIARIO, 20),                 // limite diário por chip para GRINGOS
    limiteDiarioBrasil: int(process.env.LIMITE_DIARIO_BRASIL, 30),    // limite diário por chip para BRASIL
    horaInicioLocal: int(process.env.HORA_INICIO_LOCAL, 9),           // no fuso do LEAD
    horaFimLocal: int(process.env.HORA_FIM_LOCAL, 18),                // exclusivo
    diasUteisApenas: process.env.DIAS_UTEIS_APENAS !== 'false',
    intervaloMinMin: int(process.env.INTERVALO_MIN_MINUTOS, 20),      // cooldown gringos (min)
    intervaloMaxMin: int(process.env.INTERVALO_MAX_MINUTOS, 40),      // cooldown gringos (max)
    intervaloBrMinMin: int(process.env.INTERVALO_BR_MIN_MINUTOS, 10), // cooldown Brasil (min) para caber 30/dia com folga
    intervaloBrMaxMin: int(process.env.INTERVALO_BR_MAX_MINUTOS, 18),
    maxTentativas: 3,
    diasAteFollowUp: int(process.env.DIAS_ATE_FOLLOWUP, 3),
    maxFilaNovos: int(process.env.MAX_FILA_NOVOS, 150),
    minFilaBrasil: int(process.env.MIN_FILA_BRASIL, 150),            // estoque mínimo de leads verificados no Brasil
    chanceBrasilDisparo: float(process.env.CHANCE_BRASIL_DISPARO, 0.55), // prioriza um pouco mais o Brasil enquanto ambos têm cota
};

const SCRAPER = {
    minAvaliacoes: int(process.env.MIN_AVALIACOES, 5), // ignora perfis novos/spam com poucas reviews
    minNota: float(process.env.MIN_NOTA, 4.0),         // foca em empresas bem avaliadas (têm caixa)
};

// Identidade comercial usada nos prompts e links de pagamento por moeda
const EMPRESA = {
    nome: process.env.EMPRESA_NOME || 'Cortex Technologia',
    oferta: process.env.EMPRESA_OFERTA || 'a free homepage mockup for their business, no commitment',
    linksPagamento: {
        BRL: (process.env.LINK_PAGAMENTO_BRL || '').trim(),
        USD: (process.env.LINK_PAGAMENTO_USD || '').trim(),
        EUR: (process.env.LINK_PAGAMENTO_EUR || '').trim(),
        GBP: (process.env.LINK_PAGAMENTO_GBP || '').trim(),
    },
};

function precoDe(pais) {
    const cfg = PAISES[pais] || PAISES.USA;
    const simbolo = cfg.simbolo || '$';
    const setup = cfg.precoSetup ?? 300;
    const mensal = cfg.precoMensal ?? 50;
    const espaco = simbolo === 'R$' ? ' ' : '';
    return {
        setup,
        mensal,
        simbolo,
        moeda: cfg.moeda || 'USD',
        setupFmt: `${simbolo}${espaco}${setup}`,
        mensalFmt: `${simbolo}${espaco}${mensal}`,
    };
}

function sortearPaisPonderado() {
    const entradas = Object.entries(PAISES);
    const total = entradas.reduce((s, [, c]) => s + (c.peso || 1), 0);
    let r = Math.random() * total;
    for (const [nome, cfg] of entradas) {
        r -= (cfg.peso || 1);
        if (r <= 0) return nome;
    }
    return entradas[0][0];
}

function linkPagamentoDe(pais) {
    const moeda = PAISES[pais]?.moeda || 'USD';
    return EMPRESA.linksPagamento[moeda] || '';
}

module.exports = { PAISES, NICHOS, STATUS, DISPARO, SCRAPER, EMPRESA, sortearPaisPonderado, linkPagamentoDe, precoDe };
