// Bateria minuciosa de testes de integridade geográfica, telefone, nome e templates
const assert = require('assert');
const fs = require('fs');
const { validarCorrespondencia } = require('./detalhes');
const { precoDe, PAISES } = require('./config');
const { normalizarTelefone, expandirTelefonesBusca } = require('./utils');
const { TEMPLATES } = require('./previa');

let passou = 0;
let falhou = 0;

function testar(nome, fn) {
    try {
        fn();
        passou++;
        console.log(`✅ ${nome}`);
    } catch (err) {
        falhou++;
        console.error(`❌ ${nome}: ${err.message}`);
    }
}

// 1. Casos reais de bugs encontrados na auditoria (DEVEM SER REJEITADOS)
testar('Rejeita EletroBorn (Portugal) casado com COIMBRA ELETRO no Acre (Brasil)', () => {
    const lead = { name: 'EletroBorn', phone: '+351927359919', country: 'Portugal', location: 'Coimbra' };
    const det = {
        titulo: 'COIMBRA ELETRO',
        telefone: '+55 68 3224-1234',
        endereco: 'Av. Getúlio Vargas, 1178 - Bosque, Rio Branco - AC, 69900-469',
        categoria: 'Appliance store',
        mapsUrl: 'https://www.google.com/maps/place/COIMBRA+ELETRO/@-9.9669444,-67.8127778,17z/',
    };
    const r = validarCorrespondencia(lead, det);
    assert.strictEqual(r.valido, false, `Esperava rejeição, veio: ${JSON.stringify(r)}`);
});

testar('Rejeita EletroBorn mesmo se Maps não retornasse coordenadas (CEP/UF BR em lead de Portugal)', () => {
    const lead = { name: 'EletroBorn', phone: '+351927359919', country: 'Portugal', location: 'Coimbra' };
    const det = {
        titulo: 'COIMBRA ELETRO',
        telefone: null,
        endereco: 'Av. Getúlio Vargas, 1178 - Bosque, Rio Branco - AC, 69900-469',
        categoria: 'Appliance store',
        mapsUrl: 'https://www.google.com/maps/place/COIMBRA+ELETRO/data=!4m6',
    };
    const r = validarCorrespondencia(lead, det);
    assert.strictEqual(r.valido, false);
    assert.strictEqual(r.motivo, 'endereco_brasil_em_gringo');
});

testar('Rejeita Reformas en general (Espanha) puxando Brasília-DF', () => {
    const lead = { name: 'Reformas en general', phone: '+34693582105', country: 'Spain', location: 'Barcelona' };
    const det = {
        titulo: 'E-Business',
        telefone: '+55 61 3333-4444',
        endereco: 'E-Business - Av. Pau Brasil, 06 - Águas Claras, Brasília - DF, 71926-000',
        categoria: 'Business center',
        mapsUrl: 'https://www.google.com/maps/place/E-Business/@-15.83,-48.02,17z/',
    };
    assert.strictEqual(validarCorrespondencia(lead, det).valido, false);
});

testar('Rejeita URL de busca (/maps/search/) que não é página de lugar', () => {
    const lead = { name: 'Duarte Clima', phone: '+351935422464', country: 'Portugal', location: 'Braga' };
    const det = {
        titulo: 'Results',
        telefone: null,
        endereco: 'Braga, Portugal',
        categoria: null,
        mapsUrl: 'https://www.google.com/maps/search/Duarte%20Clima%20Braga?hl=en',
    };
    const r = validarCorrespondencia(lead, det);
    assert.strictEqual(r.valido, false);
    assert.strictEqual(r.motivo, 'nao_e_place');
});

testar('Rejeita página de cidade pura (ex.: "Portimão" sem telefone/endereço/categoria)', () => {
    const lead = { name: 'Friocentral', phone: '+351910000000', country: 'Portugal', location: 'Portimão' };
    const det = {
        titulo: 'Portimão',
        telefone: null,
        endereco: null,
        categoria: null,
        mapsUrl: 'https://www.google.com/maps/place/Portim%C3%A3o/@37.136,-8.537,13z/',
    };
    const r = validarCorrespondencia(lead, det);
    assert.strictEqual(r.valido, false);
    assert.strictEqual(r.motivo, 'pagina_sem_dados_empresa');
});

testar('Rejeita empresa diferente na mesma cidade (Appleby vs Huertoshop Barcelona)', () => {
    const lead = { name: 'Appleby Jardinería y Paisajismo', phone: '+34650821467', country: 'Spain', location: 'Barcelona' };
    const det = {
        titulo: 'Huertoshop - SOLO ONLINE',
        telefone: '+34 932 00 11 22',
        endereco: 'Carrer de Lorenzale, 20, Sant Martí, 08026 Barcelona, Spain',
        categoria: 'Garden center',
        mapsUrl: 'https://www.google.com/maps/place/Huertoshop/@41.41,2.19,17z/',
    };
    assert.strictEqual(validarCorrespondencia(lead, det).valido, false);
});

testar('Rejeita sobreposição apenas de palavra genérica de nicho (Pinturas Muniz vs Pinturas Eurocolor)', () => {
    const lead = { name: 'Pinturas Muniz', phone: '+34611111111', country: 'Spain', location: 'Madrid' };
    const det = {
        titulo: 'Pinturas Eurocolor',
        telefone: null,
        endereco: 'Calle Mayor 10, Madrid, Spain',
        categoria: 'Painter',
        mapsUrl: 'https://www.google.com/maps/place/Pinturas+Eurocolor/@40.41,-3.70,17z/',
    };
    assert.strictEqual(validarCorrespondencia(lead, det).valido, false);
});

testar('Rejeita lead do UK com coordenadas na Alemanha/Áustria', () => {
    const lead = { name: 'Absolute Air & Mechanical LTD', phone: '+447700900123', country: 'UK', location: 'Bristol' };
    const det = {
        titulo: 'Absolute Air',
        telefone: null,
        endereco: 'Salzburg, Austria',
        categoria: 'HVAC',
        mapsUrl: 'https://www.google.com/maps/place/Absolute+Air/@47.74,12.51,17z/',
    };
    assert.strictEqual(validarCorrespondencia(lead, det).valido, false);
});

testar('Rejeita lead do Brasil com coordenadas em Portugal', () => {
    const lead = { name: 'Eletro Silva', phone: '+5544999998888', country: 'Brazil', location: 'Maringá' };
    const det = {
        titulo: 'Eletro Silva',
        telefone: '+351 912 345 678',
        endereco: 'Rua Central 10, Lisboa, Portugal',
        categoria: 'Electrician',
        mapsUrl: 'https://www.google.com/maps/place/Eletro+Silva/@38.72,-9.14,17z/',
    };
    assert.strictEqual(validarCorrespondencia(lead, det).valido, false);
});

// 2. Casos válidos (DEVEM SER ACEITOS)
testar('Aceita empresa portuguesa na "Av. do Brasil" EM PORTUGAL (não confundir nome de rua com país!)', () => {
    const lead = { name: 'Rogério Furtado Lda', phone: '+351282483977', country: 'Portugal', location: 'Portimão' };
    const det = {
        titulo: 'Rogério Furtado Lda',
        telefone: '282 483 977',
        endereco: 'Av. do Brasil 2, 8500-504 Portimão, Portugal',
        categoria: 'Electrician',
        mapsUrl: 'https://www.google.com/maps/place/Rog%C3%A9rio+Furtado+Lda/@37.136,-8.537,17z/',
    };
    const r = validarCorrespondencia(lead, det);
    assert.strictEqual(r.valido, true, `Deveria aceitar: ${JSON.stringify(r)}`);
});

testar('Aceita Pine Peach Painting (USA) com telefone igual', () => {
    const lead = { name: 'Atlanta painting company Pine Peach Painting', phone: '+16786516674', country: 'USA', location: 'Atlanta' };
    const det = {
        titulo: 'Atlanta painting company Pine Peach Painting',
        telefone: '(678) 651-6674',
        endereco: '3700 Buford Highway, Atlanta, GA 30329, United States',
        categoria: 'Painter',
        mapsUrl: 'https://www.google.com/maps/place/Atlanta+painting+company+Pine+Peach+Painting/@33.854,-84.317,17z/',
    };
    const r = validarCorrespondencia(lead, det);
    assert.strictEqual(r.valido, true, JSON.stringify(r));
});

testar('Aceita nome traduzido pelo Google Maps quando o telefone e o país batem (Espaço Casa -> Space House)', () => {
    const lead = { name: 'Espaço Casa Leiria', phone: '+351244800100', country: 'Portugal', location: 'Leiria' };
    const det = {
        titulo: 'Space House',
        telefone: '+351 244 800 100',
        endereco: 'Armazém, R. do Alto Vieiro, 2400-822 Leiria, Portugal',
        categoria: 'Home goods store',
        mapsUrl: 'https://www.google.com/maps/place/Space+House/@39.74,-8.80,17z/',
    };
    assert.strictEqual(validarCorrespondencia(lead, det).valido, true);
});

testar('Aceita lead real no Brasil (Maringá - PR)', () => {
    const lead = { name: 'Telhados Paraná Ltda', phone: '+5544998123456', country: 'Brazil', location: 'Maringá' };
    const det = {
        titulo: 'Telhados Paraná',
        telefone: '(44) 99812-3456',
        endereco: 'Av. Brasil, 2500 - Zona 01, Maringá - PR, 87013-000',
        categoria: 'Roofing contractor',
        mapsUrl: 'https://www.google.com/maps/place/Telhados+Paran%C3%A1/@-23.42,-51.93,17z/',
    };
    assert.strictEqual(validarCorrespondencia(lead, det).valido, true);
});

// 3. Regras de preço e telefones Brasil vs Gringos
testar('Preços corretos: Brasil R$ 500 + R$ 80/mês | Gringos 300 + 50/mês', () => {
    assert.strictEqual(precoDe('Brazil').setupFmt, 'R$ 500');
    assert.strictEqual(precoDe('Brazil').mensalFmt, 'R$ 80');
    assert.strictEqual(precoDe('USA').setupFmt, '$300');
    assert.strictEqual(precoDe('Portugal').setupFmt, '€300');
    assert.strictEqual(precoDe('UK').setupFmt, '£300');
    assert.strictEqual(normalizarTelefone('(44) 99812-3456', 'Brazil').e164, '+5544998123456');
    assert.ok(PAISES.Brazil && PAISES.Portugal && PAISES.Spain);
});

// 4. Templates HTML válidos e bem formados
testar('Todos os 3 templates existem e têm Lightbox + CTA WhatsApp', () => {
    for (const [id, t] of Object.entries(TEMPLATES)) {
        const html = fs.readFileSync(t.arquivo, 'utf8');
        assert.ok(html.includes('https://wa.me/{{WA_NUMBER}}'), `${id} sem link WhatsApp`);
        assert.ok(html.includes('id="lb"'), `${id} sem Lightbox`);
        assert.ok(html.includes('{{FAQ_SECTION}}'), `${id} sem FAQ`);
    }
});

testar('Expansão de telefone cobre 9º dígito do Brasil (WhatsApp 12 dígitos <-> Banco 13 dígitos)', () => {
    const sem9 = expandirTelefonesBusca('554791728790@c.us');
    assert.ok(sem9.e164.includes('+554791728790'));
    assert.ok(sem9.e164.includes('+5547991728790'), `Esperava +5547991728790, veio: ${sem9.e164}`);
    const com9 = expandirTelefonesBusca('+5565992738574');
    assert.ok(com9.e164.includes('+5565992738574'));
    assert.ok(com9.e164.includes('+556592738574'), `Esperava +556592738574, veio: ${com9.e164}`);
    const fixoBr = expandirTelefonesBusca('551132224444@c.us');
    assert.strictEqual(fixoBr.e164.includes('+5511932224444'), false, 'Fixo BR não deve ganhar 9º dígito');
    const pt = expandirTelefonesBusca('351961225195@c.us');
    assert.deepStrictEqual(pt.e164, ['+351961225195']);
});

console.log(`\n📊 Resultado dos testes: ${passou} passaram, ${falhou} falharam.`);
if (falhou > 0) process.exit(1);
