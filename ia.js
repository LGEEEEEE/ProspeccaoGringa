// Módulo central de IA — Google AI Studio (Gemini API) com escolha automática de modelo
require('dotenv').config({ quiet: true });
const { Type } = require('@google/genai');
const { PAISES, EMPRESA, precoDe } = require('./config');
const gemini = require('./gemini');

const MODELO = process.env.GEMINI_MODEL && process.env.GEMINI_MODEL !== 'auto' ? process.env.GEMINI_MODEL : 'auto';

if (!process.env.GEMINI_API_KEY) {
    console.warn('⚠️ GEMINI_API_KEY não definida no .env — as chamadas de IA vão falhar.');
}

const idiomaDe = (pais) => PAISES[pais]?.idioma || 'English';

async function chamarGemini(params) {
    const { text } = await gemini.gerar(params);
    return text;
}

const ESTILO_WHATSAPP = `- Sound like a real local person texting on WhatsApp: natural, respectful, zero sales hype, zero emojis.
- NEVER include URLs, links, prices or placeholders like [Name].
- NEVER criticize their business or say "losing customers to competitors".
- Reply ONLY with the final message text, no quotes, no explanations.`;

function limparNomeEmpresa(nome) {
    return String(nome || '')
        .replace(/,?\s*\b(LLC|L\.L\.C\.|Ltd\.?|Limited|Inc\.?|Corp\.?|Co\.?|S\.L\.|S\.L\.U\.|S\.A\.|Lda\.?|Ltda\.?|MEI|EIRELI|EPP|ME)\b\.?/gi, '')
        .replace(/\s{2,}/g, ' ')
        .trim();
}

const TOM_CULTURAL = {
    Brazil: 'Natural, warm, polite Brazilian Portuguese ("Olá, tudo bem?" / "Boa tarde!"). Speak like a real Brazilian developer/agency texting on WhatsApp — direct, friendly, respectful, zero spammy hype or corporate jargon.',
    USA: 'Casual, direct, friendly American tone. Keep it to 1-2 short sentences.',
    UK: 'Polite, understated British tone — never overly enthusiastic or pushy. Use British spelling.',
    Ireland: 'Warm, polite Irish English tone — direct and friendly without hype.',
    Spain: 'Natural conversational Spanish from Spain (e.g. "Hola, buenas"), warm and direct, not translated from English.',
    Italy: 'Natural, polite Italian ("Ciao" or "Buongiorno"), warm and straightforward, using respectful plural ("avete", "state") for a business.',
    France: 'Polite, professional French using "vous" ("Bonjour"), concise and respectful, never pushy.',
    Portugal: 'Polite European Portuguese (Portugal, NEVER Brazilian). Use respectful 3rd-person plural ("os senhores" / "vocês" / verb in 3rd person plural like "têm", "estão"), e.g. "Olá, boa tarde!".',
};

const ANGULOS_ABERTURA = [
    'Ask with simple curiosity: you found them on Google Maps in their city without a website, and ask if that is by choice or if they just have not gotten around to it yet.',
    'Ask about availability softly: you saw them on Google Maps in their city and noticed no website listed; ask if they are taking on extra work at the moment or pretty booked up.',
    'Be direct and low-pressure: mention you build simple websites for local trades and noticed they do not have one on Google Maps; ask if they would be open to seeing a free draft for their business, no strings attached.',
];

function limparMensagem(texto) {
    const mensagem = (texto || '').trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
    if (!mensagem) throw new Error('Gemini retornou mensagem vazia.');
    if (/https?:\/\/|www\.|\[[^\]]+\]/i.test(mensagem)) throw new Error('Mensagem com link/placeholder — descartada.');
    return mensagem;
}

function contextoLead(lead) {
    const nomeLimpo = limparNomeEmpresa(lead.name);
    const partes = [`Business name: "${nomeLimpo}"`, `City: ${lead.location}, ${lead.country}`];
    if (lead.niche || lead.category) partes.push(`Trade: ${lead.category || lead.niche}`);
    if (lead.rating && lead.reviews) partes.push(`Google rating: ${lead.rating} stars from ${lead.reviews} reviews`);
    return partes.join('\n');
}

/**
 * Gera a query de busca do Google Maps + fuso horário IANA da cidade.
 */
async function gerarAlvoBusca(pais, nicho, cidadesRecentes = []) {
    const evitar = cidadesRecentes.length
        ? `Do NOT pick any of these recently used cities: ${cidadesRecentes.join(', ')}.`
        : '';

    const dicaPais = pais === 'Brazil'
        ? 'For Brazil, pick prosperous mid-sized or major cities across different states (e.g. Campinas, Uberlândia, Londrina, Goiânia, Ribeirão Preto, Florianópolis, Joinville, Sorocaba, Curitiba, Maringá, São José dos Campos, Brasília, Belo Horizonte) and use natural Brazilian Portuguese terms (e.g. "encanador", "eletricista", "pintor residencial", "instalação de ar condicionado", "telhadista", "paisagismo"). Include the state abbreviation or Brasil in the query (e.g. "eletricista em Campinas, SP, Brasil").'
        : '';

    const texto = await chamarGemini({
        contents: `Target country: ${pais}. Base profession: ${nicho}.
1. Pick a mid-sized city (roughly 50k-500k inhabitants) in ${pais}. Vary your choices across regions. ${evitar} ${dicaPais}
2. Translate the profession "${nicho}" to the local language of ${pais}, using the term locals would type into Google Maps.
3. Build a Google Maps search query with the translated profession, the exact city and the country. NEVER use "near me".
4. Give the IANA time zone of that city.`,
        config: {
            systemInstruction: 'You are a lead generation assistant that builds precise Google Maps search queries.',
            temperature: 1.0,
            responseMimeType: 'application/json',
            responseSchema: {
                type: Type.OBJECT,
                properties: {
                    query: { type: Type.STRING, description: 'e.g. "fontaneros en Valencia, España"' },
                    location: { type: Type.STRING, description: 'City name only' },
                    timezone: { type: Type.STRING, description: 'IANA time zone, e.g. "America/Denver"' },
                },
                required: ['query', 'location', 'timezone'],
            },
        },
    });

    const dados = JSON.parse(texto);
    return { ...dados, country: pais, niche: nicho };
}

/** Primeira mensagem fria, natural e adaptada à cultura de cada país. */
async function gerarMensagemInicial(lead) {
    const angulo = ANGULOS_ABERTURA[Math.floor(Math.random() * ANGULOS_ABERTURA.length)];
    const tom = TOM_CULTURAL[lead.country] || TOM_CULTURAL.USA;

    const texto = await chamarGemini({
        contents: `${contextoLead(lead)}

Write a VERY SHORT first WhatsApp message (max 190 characters) to this business.
Angle to use: ${angulo}
Guidelines:
- Use the short business name naturally (never legal suffixes like LLC/Ltd/S.L.).
- Do NOT flatter them with clichés like "clearly doing great work" or "your 5-star reviews show...".
- Do NOT mention competitors or tell them they are losing clients.`,
        config: {
            systemInstruction: `You are reaching out 1-on-1 on WhatsApp on behalf of "${EMPRESA.nome}".
Rules:
- Language: ${idiomaDe(lead.country)}.
- Cultural tone: ${tom}
${ESTILO_WHATSAPP}`,
            temperature: 0.85,
        },
    });
    return limparMensagem(texto);
}

/** Follow-up único para quem não respondeu, com oferta e opção clara de opt-out. */
async function gerarFollowUp(lead) {
    const texto = await chamarGemini({
        contents: `${contextoLead(lead)}
Our first message (sent a few days ago, no reply): "${lead.firstMessage || ''}"

Write ONE short, polite follow-up WhatsApp message (max 280 characters):
- Briefly say who you are (${EMPRESA.nome}, web design).
- Offer ${EMPRESA.oferta}.
- Make it easy to say no: end with a short sentence saying they can just reply "no" and you won't message again.`,
        config: {
            systemInstruction: `You are a friendly representative of "${EMPRESA.nome}", a small web design agency.
Rules:
- Write the ENTIRE message exclusively in ${idiomaDe(lead.country)}.
${ESTILO_WHATSAPP}`,
            temperature: 0.7,
        },
    });
    return limparMensagem(texto);
}

/**
 * Classifica a resposta do lead e sugere uma resposta (para VOCÊ revisar e enviar).
 */
async function classificarResposta(lead, textoRecebido) {
    const texto = await chamarGemini({
        contents: `${contextoLead(lead)}
Our message to them: "${lead.firstMessage || ''}"
Their reply: "${textoRecebido}"

Classify the intent of their reply and draft the best next message to move toward selling a website.
If they are interested or asked something, the draft should answer and propose a quick call or ask what services they'd want on the site.
If they declined or asked to stop, the draft should be a short polite goodbye.`,
        config: {
            systemInstruction: `You are a sales assistant for "${EMPRESA.nome}", a web design agency. The draft must be in ${idiomaDe(lead.country)}, casual WhatsApp tone, no links, and keep the entire negotiation on WhatsApp (do NOT ask for their email address).`,
            temperature: 0.3,
            responseMimeType: 'application/json',
            responseSchema: {
                type: Type.OBJECT,
                properties: {
                    intent: {
                        type: Type.STRING,
                        enum: ['APROVOU', 'INTERESSADO', 'PERGUNTA', 'NAO_INTERESSADO', 'OPT_OUT', 'OUTRO'],
                        description: 'APROVOU=explicitly approves the preview/proposal and wants to proceed or pay/sign contract; INTERESSADO=positive/open (IMPORTANT: if our message offered a free draft or asked if they take new clients, short replies like "ok", "yes", "sure", "sim", "vale", "va bene", "oui" ARE INTERESSADO); PERGUNTA=asks price/details/who are you; NAO_INTERESSADO=polite no; OPT_OUT=stop/remove/hostile/report; OUTRO=unclear or automated reply',
                    },
                    resumo_pt: { type: Type.STRING, description: 'One-line summary of their reply in Brazilian Portuguese' },
                    dominio_sugerido: { type: Type.STRING, description: 'Clean domain suggestion for their business (e.g. tapplumbing.com, fontaneriagarcia.es)' },
                    resposta_sugerida: { type: Type.STRING },
                },
                required: ['intent', 'resumo_pt', 'dominio_sugerido', 'resposta_sugerida'],
            },
        },
    });
    return JSON.parse(texto);
}

/** Transcreve um áudio/PTT do WhatsApp usando o Gemini multimodal (entende sotaques fortes como PT-PT, ES, EN, IT, FR). */
async function transcreverAudio(base64, mimeType, country = '') {
    const mimeLimpo = String(mimeType || 'audio/ogg').split(';')[0].trim();
    const dicaIdioma = country ? `The speaker is likely from ${country} (language: ${idiomaDe(country)}). Pay close attention to regional accents (e.g. European/Madeiran Portuguese, British English, Spanish).` : '';
    const texto = await chamarGemini({
        contents: [
            { inlineData: { data: base64, mimeType: mimeLimpo } },
            { text: `Transcribe this WhatsApp voice message accurately word-for-word in its original language. ${dicaIdioma} Reply ONLY with the clean transcription text, no timestamps or commentary.` },
        ],
        config: { temperature: 0.1 },
    });
    const transcricao = (texto || '').trim();
    if (!transcricao) throw new Error('Transcrição vazia.');
    return transcricao;
}

/**
 * Gera o conteúdo estruturado (JSON) no idioma do lead para o template profissional.
 * Quando recebe imagens (base64 + mimeType), usa visão multimodal para extrair pistas reais
 * de placas, vans, cartões e fotos de serviço (serviços exatos, anos de experiência, domínio antigo, etc.).
 */
async function gerarConteudoSite(lead, imagens = []) {
    const instrucaoFotos = imagens.length
        ? `\nIMPORTANT — VISUAL ANALYSIS OF THE ATTACHED ${imagens.length} BUSINESS PHOTO(S):
Inspect every photo carefully for text on yard signs, trucks/vans, uniforms, logos, or cards, as well as the type of work shown:
- Extract the EXACT services listed on any sign/van/card and prioritize them in the 6 "services" items.
- Extract any real credentials or highlights visible (e.g., "20 Years Experience", "Free Estimates", "Licensed & Insured", "Family Owned") and highlight them in "trustItems", "subheadline", or "aboutText".
- If an old/printed website domain is visible on a sign or truck, record it in "dominioNaFoto".
- Summarize any valuable sales clues spotted in the photos in Brazilian Portuguese inside "pistasVisuaisPt" (or "" if none).`
        : '';

    const promptTexto = `Generate high-converting website copy for this local trade business:
${contextoLead(lead)}
${lead.address ? `Address: ${lead.address}` : ''}
${lead.category ? `Category: ${lead.category}` : ''}${instrucaoFotos}

Write ALL website text fields exclusively in ${idiomaDe(lead.country)} — natural, trustworthy, local phrasing, zero placeholders or Lorem Ipsum.`;

    const contents = imagens.length
        ? [...imagens.map((img) => ({ inlineData: { data: img.data, mimeType: img.mimeType } })), { text: promptTexto }]
        : promptTexto;

    const texto = await chamarGemini({
        contents,
        config: {
            systemInstruction: 'You are a senior conversion copywriter and visual analyst for local service businesses.',
            temperature: 0.45,
            responseMimeType: 'application/json',
            responseSchema: {
                type: Type.OBJECT,
                properties: {
                    headline: { type: Type.STRING, description: 'Punchy hero headline (max 9 words)' },
                    subheadline: { type: Type.STRING, description: 'Clear 1-2 sentence value prop mentioning city, trade, and real highlights like years of experience if spotted' },
                    ctaText: { type: Type.STRING, description: 'Short primary CTA, e.g. "Get a Free Estimate"' },
                    servicesTitle: { type: Type.STRING },
                    servicesSubtitle: { type: Type.STRING },
                    services: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                title: { type: Type.STRING },
                                description: { type: Type.STRING, description: '1 concise sentence' },
                            },
                            required: ['title', 'description'],
                        },
                        description: 'Exactly 6 realistic services — prioritize exact services spotted in the photos',
                    },
                    trustItems: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                title: { type: Type.STRING },
                                description: { type: Type.STRING },
                            },
                            required: ['title', 'description'],
                        },
                        description: 'Exactly 3 trust pillars (include real badges/years of experience/free estimates spotted in photos)',
                    },
                    galleryTitle: { type: Type.STRING },
                    gallerySubtitle: { type: Type.STRING },
                    aboutTitle: { type: Type.STRING },
                    aboutText: { type: Type.STRING, description: '2-3 authentic sentences about serving the local area, reflecting real details seen in the photos' },
                    contactTitle: { type: Type.STRING },
                    contactSubtitle: { type: Type.STRING },
                    footerTagline: { type: Type.STRING },
                    highlightTag: { type: Type.STRING, description: 'Short 3-5 word differentiator badge (e.g. "20+ Years Local Experience", "Orçamento Gratuito", "Fast Same-Day Service")' },
                    processSteps: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                title: { type: Type.STRING },
                                description: { type: Type.STRING, description: '1 concise sentence' },
                            },
                            required: ['title', 'description'],
                        },
                        description: 'Exactly 3 simple steps showing how a customer hires this business (e.g. 1. Contact, 2. Free Estimate, 3. Clean Execution)',
                    },
                    faq: {
                        type: Type.ARRAY,
                        items: {
                            type: Type.OBJECT,
                            properties: {
                                question: { type: Type.STRING },
                                answer: { type: Type.STRING, description: 'Clear 1-2 sentence local answer' },
                            },
                            required: ['question', 'answer'],
                        },
                        description: 'Exactly 3 realistic FAQs customers ask this local business (estimates, service area, scheduling/warranty)',
                    },
                    dominioNaFoto: { type: Type.STRING, description: 'Old/printed domain seen in photos (e.g. pinepeachpainting.com), or empty string if none' },
                    pistasVisuaisPt: { type: Type.STRING, description: 'Short summary in Brazilian Portuguese of sales clues spotted in the photos (signs, years of experience, services, domain), or empty string' },
                    labels: {
                        type: Type.OBJECT,
                        properties: {
                            services: { type: Type.STRING },
                            gallery: { type: Type.STRING },
                            about: { type: Type.STRING },
                            contact: { type: Type.STRING },
                            call: { type: Type.STRING },
                            phone: { type: Type.STRING },
                            address: { type: Type.STRING },
                            area: { type: Type.STRING },
                            reviews: { type: Type.STRING },
                            process: { type: Type.STRING, description: 'e.g. "How It Works" / "Como Funciona"' },
                            faq: { type: Type.STRING, description: 'e.g. "FAQ" / "Dúvidas Frequentes"' },
                            quoteFormTitle: { type: Type.STRING, description: 'Short title for quick WhatsApp quote box, e.g. "Quick WhatsApp Quote" / "Orçamento Rápido no WhatsApp"' },
                            quoteButton: { type: Type.STRING, description: 'Short submit CTA, e.g. "Send on WhatsApp" / "Pedir no WhatsApp"' },
                        },
                        required: ['services', 'gallery', 'about', 'contact', 'call', 'phone', 'address', 'area', 'reviews', 'process', 'faq', 'quoteFormTitle', 'quoteButton'],
                    },
                },
                required: [
                    'headline', 'subheadline', 'ctaText', 'servicesTitle', 'servicesSubtitle',
                    'services', 'trustItems', 'galleryTitle', 'gallerySubtitle',
                    'aboutTitle', 'aboutText', 'contactTitle', 'contactSubtitle', 'footerTagline',
                    'highlightTag', 'processSteps', 'faq',
                    'dominioNaFoto', 'pistasVisuaisPt', 'labels',
                ],
            },
        },
    });
    return JSON.parse(texto);
}

const FRASES_PREVIA = {
    'pt-BR': (u) => `Preparei um rascunho rápido pra você ver como o site ficaria: ${u}`,
    es: (u) => `He preparado un borrador rápido para que veáis cómo quedaría: ${u}`,
    it: (u) => `Ho preparato una bozza veloce per farvi vedere come verrebbe: ${u}`,
    pt: (u) => `Preparei um rascunho rápido para verem como ficaria: ${u}`,
    fr: (u) => `J'ai préparé une maquette rapide pour vous montrer le rendu : ${u}`,
    en: (u) => `I put together a quick draft so you can see how it could look: ${u}`,
};

const FRASES_PAGAMENTO = {
    'pt-BR': (u) => `Aqui está o link seguro para o pagamento inicial e já registrarmos o domínio em até 48h: ${u}`,
    es: (u) => `Aquí tienes el enlace seguro para el pago inicial y activar el dominio en hasta 48h: ${u}`,
    it: (u) => `Ecco il link sicuro per il pagamento iniziale e attivare il dominio entro 48 ore: ${u}`,
    pt: (u) => `Aqui está o link seguro para o pagamento inicial e ativar o domínio em até 48h: ${u}`,
    fr: (u) => `Voici le lien sécurisé pour le paiement initial et lancer la mise en ligne sous 48h : ${u}`,
    en: (u) => `Here is the secure link for the initial setup payment so we can get your domain live within 48h: ${u}`,
};

function fraseLinkPrevia(country, url) {
    const lang = PAISES[country]?.lang || 'en';
    return (FRASES_PREVIA[lang] || FRASES_PREVIA.en)(url);
}

function fraseLinkPagamento(country, url) {
    const lang = PAISES[country]?.lang || 'en';
    return (FRASES_PAGAMENTO[lang] || FRASES_PAGAMENTO.en)(url);
}

/**
 * Gera a resposta final pronta para copiar/encaminhar DEPOIS de enriquecer o lead,
 * analisar as fotos, checar o DNS de domínio antigo e publicar a prévia.
 */
async function gerarRespostaContextual(lead, {
    textoCliente,
    intent,
    previewUrl = '',
    pistasVisuaisPt = '',
    dominioFoto = '',
    dominioOffline = false,
    linkPagamento = '',
}) {
    const preco = precoDe(lead.country);
    const precoSetup = preco.setupFmt;
    const precoMes = preco.mensalFmt;
    const ehBrasil = lead.country === 'Brazil';

    let objetivo = '';
    if (intent === 'APROVOU') {
        objetivo = `The client APPROVED and wants to move forward!
- Confirm we will register/connect their domain${dominioFoto ? ` (${dominioFoto})` : ''} and put the site live within 48 hours.
- Mention we are sending the short contract PDF right here on WhatsApp and the initial setup is ${precoSetup} (1st-year domain included), then ${precoMes}/month for hosting & maintenance starting 30 days after launch (no lock-in).
${linkPagamento ? `- Include this exact payment link naturally: ${linkPagamento}` : (ehBrasil ? '- Ask if they prefer paying via Pix or card link right here on WhatsApp.' : '- Ask if they prefer paying via Stripe/card link or PayPal right here on WhatsApp.')}`;
    } else if (intent === 'PERGUNTA') {
        objetivo = `The client asked a question (likely price or details).
- Answer clearly and concisely: ${precoSetup} one-time setup (1st-year domain included) + ${precoMes}/month for hosting, security and small updates starting 30 days after launch, no long-term contract, live within 48 hours.
${previewUrl ? `- Share the ready preview link naturally so they can see the quality right away: ${previewUrl}` : ''}
${dominioFoto && dominioOffline ? `- Mention briefly that you saw ${dominioFoto} on their sign/photo and noticed it is currently offline, so you can put this new site live on it.` : ''}
- End asking what they think or if they'd like any tweaks.`;
    } else {
        objetivo = `The client replied positively (e.g. "Ok" / "Yes" to seeing a draft).
${previewUrl ? `- Share the ready preview link naturally right now: ${previewUrl}` : ''}
- Do NOT ask what services they want before showing the draft — the draft is ALREADY ready!
- Reference 1-2 specific details spotted in their photos (e.g. years of experience or real services) so it feels genuinely custom-made.
${dominioFoto && dominioOffline ? `- Mention that you spotted ${dominioFoto} on their sign/photo and saw it is currently offline — you can get this updated site live on it.` : ''}
- Keep pricing light or wait until they review the preview; simply ask what they think and if they want any changes (and mention we can put it live within 48h if they like it).`;
    }

    const texto = await chamarGemini({
        contents: `${contextoLead(lead)}
Our previous message: "${lead.firstMessage || ''}"
Client's reply: "${textoCliente}"
Classified stage: ${intent}
${pistasVisuaisPt ? `Visual clues spotted in their photos: ${pistasVisuaisPt}` : ''}
${dominioFoto ? `Domain seen on sign/photo: ${dominioFoto} (${dominioOffline ? 'CURRENTLY OFFLINE / NXDOMAIN' : 'DNS active'})` : ''}
${previewUrl ? `Live preview URL (MUST include verbatim): ${previewUrl}` : ''}
${linkPagamento ? `Payment URL (MUST include verbatim): ${linkPagamento}` : ''}

Task:
${objetivo}

Keep it concise (max 450 characters), natural WhatsApp tone, in ${idiomaDe(lead.country)}.`,
        config: {
            systemInstruction: `You are writing a 1-on-1 WhatsApp reply on behalf of "${EMPRESA.nome}".
Rules:
- Write EXCLUSIVELY in ${idiomaDe(lead.country)} with natural local tone (${TOM_CULTURAL[lead.country] || TOM_CULTURAL.USA}).
- Keep the entire deal on WhatsApp (NEVER ask for their email address).
- NEVER use placeholders like [Name] or [Link]. Include ONLY the exact URLs provided in the prompt (if any).
- Reply ONLY with the final ready-to-send message text, no quotes, no headings.`,
            temperature: 0.65,
        },
    });

    let msg = (texto || '').trim().replace(/^["'“”]+|["'“”]+$/g, '').trim();
    if (!msg) throw new Error('Resposta contextual vazia.');
    if (previewUrl && intent !== 'APROVOU' && !msg.includes(previewUrl)) {
        msg = `${msg}\n\n${fraseLinkPrevia(lead.country, previewUrl)}`;
    }
    if (linkPagamento && intent === 'APROVOU' && !msg.includes(linkPagamento)) {
        msg = `${msg}\n\n${fraseLinkPagamento(lead.country, linkPagamento)}`;
    }
    return msg;
}

module.exports = {
    MODELO,
    resumoUso: gemini.resumoUso,
    limparNomeEmpresa,
    gerarAlvoBusca,
    gerarMensagemInicial,
    gerarFollowUp,
    classificarResposta,
    gerarRespostaContextual,
    transcreverAudio,
    gerarConteudoSite,
    fraseLinkPrevia,
    fraseLinkPagamento,
};
