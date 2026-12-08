const test = require('node:test');
const assert = require('node:assert/strict');
const {
    MILESTONES,
    escapeHtml,
    parseDataTermino,
    getTodayInSaoPaulo,
    diffCalendarDays,
    groupExpiringContracts,
    buildNotificationMessage,
    buildEmailSubject,
    buildEmailHtml
} = require('../../app/services/cron_itens_arrematados');

test('parseDataTermino aceita DD/MM/YYYY, YYYY-MM-DD, ISO e Date; rejeita textos e datas invalidas', () => {
    assert.deepEqual(parseDataTermino('25/12/2026'), {
        year: 2026,
        month: 12,
        day: 25,
        iso: '2026-12-25',
        formatted: '25/12/2026'
    });
    assert.deepEqual(parseDataTermino(' 2026-12-25 '), {
        year: 2026,
        month: 12,
        day: 25,
        iso: '2026-12-25',
        formatted: '25/12/2026'
    });
    assert.deepEqual(parseDataTermino('2026-12-25T18:45:00.000Z'), {
        year: 2026,
        month: 12,
        day: 25,
        iso: '2026-12-25',
        formatted: '25/12/2026'
    });
    assert.deepEqual(parseDataTermino(new Date(Date.UTC(2024, 1, 29))), {
        year: 2024,
        month: 2,
        day: 29,
        iso: '2024-02-29',
        formatted: '29/02/2024'
    });

    for (const invalid of [
        null,
        undefined,
        '',
        '   ',
        'N/A',
        'CANCELADO',
        'NÃO RECEBEMOS',
        '20/12/2022\nCANCELADO 23/01/2023',
        '29/02/2025',
        '31/02/2026',
        '32/01/2026',
        '00/05/2026'
    ]) {
        assert.equal(parseDataTermino(invalid), null, `Esperava null para: ${String(invalid)}`);
    }
});

test('getTodayInSaoPaulo respeita o calendario de Brasilia mesmo quando UTC ja virou o dia', () => {
    // 2026-12-08 01:30 UTC == 2026-12-07 22:30 BRT (-03:00)
    const lateNightBrt = new Date('2026-12-08T01:30:00.000Z');
    assert.equal(getTodayInSaoPaulo(lateNightBrt).iso, '2026-12-07');
    assert.equal(getTodayInSaoPaulo(lateNightBrt).formatted, '07/12/2026');
});

test('groupExpiringContracts filtra marcos 0/7/15/30/45, deduplica por contrato e ignora datas sujas', () => {
    const today = { year: 2026, month: 6, day: 1, iso: '2026-06-01', formatted: '01/06/2026' };
    const rows = [
        // 10 linhas do mesmo contrato BIO857 vencendo HOJE (0 dias)
        ...Array.from({ length: 10 }, (_, idx) => ({
            CHAVE: idx + 1,
            COD_CONTRATO_CONCAT: 'BIO857',
            ORGAO: 'Hospital Municipal',
            UF: 'SP',
            EDITAL: 'PE 10/2026',
            TIPO_CONTRATO: 'ATA',
            DATA_TERMINO: '01/06/2026'
        })),
        // 7 dias (formato YYYY-MM-DD)
        { CHAVE: 20, COD_CONTRATO_CONCAT: 'BIO900', ORGAO: 'HC', UF: 'GO', EDITAL: 'PE 20/2026', DATA_TERMINO: '2026-06-08' },
        // 15 dias
        { CHAVE: 21, COD_CONTRATO_CONCAT: 'BIO901', ORGAO: 'SES', UF: 'MG', EDITAL: 'PE 21/2026', DATA_TERMINO: '16/06/2026' },
        // 30 dias
        { CHAVE: 22, COD_CONTRATO_CONCAT: 'BIO902', ORGAO: 'HGG', UF: 'GO', EDITAL: 'PE 22/2026', DATA_TERMINO: '01/07/2026' },
        // 45 dias
        { CHAVE: 23, COD_CONTRATO_CONCAT: 'BIO903', ORGAO: 'UFG', UF: 'GO', EDITAL: 'PE 23/2026', DATA_TERMINO: '16/07/2026' },
        // Fora dos marcos e datas invalidas
        { CHAVE: 24, COD_CONTRATO_CONCAT: 'BIO904', ORGAO: 'Fora -1', DATA_TERMINO: '31/05/2026' },
        { CHAVE: 25, COD_CONTRATO_CONCAT: 'BIO905', ORGAO: 'Fora 6', DATA_TERMINO: '07/06/2026' },
        { CHAVE: 26, COD_CONTRATO_CONCAT: 'BIO906', ORGAO: 'Fora 46', DATA_TERMINO: '17/07/2026' },
        { CHAVE: 27, COD_CONTRATO_CONCAT: 'BIO907', ORGAO: 'Invalida', DATA_TERMINO: 'N/A' },
        { CHAVE: 28, COD_CONTRATO_CONCAT: 'BIO908', ORGAO: 'Cancelado', DATA_TERMINO: 'CANCELADO' },
        { CHAVE: 29, COD_CONTRATO_CONCAT: 'BIO909', ORGAO: 'Vazia', DATA_TERMINO: '' }
    ];

    const { buckets, invalidDates } = groupExpiringContracts(rows, 'NEXOMED', today);
    assert.deepEqual([...MILESTONES], [0, 7, 15, 30, 45]);
    assert.equal(invalidDates, 2); // N/A e CANCELADO (vazia nao conta como invalida)
    assert.equal(buckets[0].length, 1);
    assert.equal(buckets[0][0].codContrato, 'BIO857');
    assert.equal(buckets[0][0].qtdItens, 10);
    assert.equal(buckets[7].length, 1);
    assert.equal(buckets[15].length, 1);
    assert.equal(buckets[30].length, 1);
    assert.equal(buckets[45].length, 1);
    assert.equal(diffCalendarDays(parseDataTermino('16/07/2026'), today), 45);
});

test('groupExpiringContracts suporta hook filterFn para futura regra de status', () => {
    const today = { year: 2026, month: 6, day: 1, iso: '2026-06-01', formatted: '01/06/2026' };
    const rows = [
        { CHAVE: 1, COD_CONTRATO_CONCAT: 'C1', COD_STATUS: '1', DATA_TERMINO: '08/06/2026' },
        { CHAVE: 2, COD_CONTRATO_CONCAT: 'C2', COD_STATUS: '0', DATA_TERMINO: '08/06/2026' }
    ];
    const { buckets } = groupExpiringContracts(rows, 'BML', today, {
        filterFn: (row) => row.COD_STATUS === '1'
    });
    assert.equal(buckets[7].length, 1);
    assert.equal(buckets[7][0].codContrato, 'C1');
});

test('buildNotificationMessage e buildEmailHtml ordenam por urgencia, separam empresas e escapam HTML', () => {
    const grouped = {
        NEXOMED: {
            0: [{ codContrato: 'BIO<1>', orgao: 'Hospital "A" & B', uf: 'SP', edital: 'PE 1', tipoContrato: 'ATA', dataTerminoFormatted: '01/06/2026', qtdItens: 3 }],
            7: [],
            15: [{ codContrato: 'BIO2', orgao: 'Hospital C', uf: 'GO', edital: 'PE 2', tipoContrato: 'ATA', dataTerminoFormatted: '16/06/2026', qtdItens: 1 }],
            30: [],
            45: []
        },
        BML: {
            0: [],
            7: [{ codContrato: 'BML7', orgao: '<script>xss</script>', uf: 'MG', edital: 'PE 3', tipoContrato: 'CONTRATO', dataTerminoFormatted: '08/06/2026', qtdItens: 1 }],
            15: [],
            30: [],
            45: [{ codContrato: 'BML45', orgao: 'Hospital D', uf: 'RJ', edital: 'PE 4', tipoContrato: 'ATA', dataTerminoFormatted: '16/07/2026', qtdItens: 2 }]
        }
    };

    const msg = buildNotificationMessage(grouped, '01/06/2026');
    assert.ok(msg.includes('NEXOMED (2)'));
    assert.ok(msg.includes('BML (2)'));
    assert.ok(msg.indexOf('Vence HOJE') < msg.indexOf('Vence em 15 dias'));
    assert.ok(msg.indexOf('Vence em 7 dias') < msg.indexOf('Vence em 45 dias'));
    assert.ok(!msg.includes('<script>'));
    assert.ok(msg.includes('&lt;script&gt;xss&lt;/script&gt;'));

    const html = buildEmailHtml(grouped, '01/06/2026');
    assert.equal(buildEmailSubject(grouped, '01/06/2026'), 'Alerta de Vencimento de Contratos');
    assert.ok(html.includes('Nexomed (2)'));
    assert.ok(html.includes('BML (2)'));
    assert.ok(!html.includes('Unidade Nexomed'));
    assert.ok(!html.includes('Unidade BML'));
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes(escapeHtml('Hospital "A" & B')));
    assert.ok(html.indexOf('Vence HOJE') < html.indexOf('Vence em 15 dias'));
    assert.ok(!html.includes('Acessar Itens Arrematados'));
    assert.ok(!html.includes('desconsidere'));
    assert.ok(!html.includes('Equipe HUB Nexomed'));
    assert.ok(html.includes('Hub Nexomed'));
});

test('buildEmailHtml omite completamente empresa sem contratos (tabela, KPI e preheader)', () => {
    const onlyNexomed = {
        NEXOMED: {
            0: [],
            7: [{ codContrato: 'BIO777', orgao: 'Hospital Único', uf: 'SP', edital: 'PE 77', tipoContrato: 'ATA', dataTerminoFormatted: '08/06/2026', qtdItens: 2 }],
            15: [],
            30: [],
            45: []
        },
        BML: { 0: [], 7: [], 15: [], 30: [], 45: [] }
    };

    const html = buildEmailHtml(onlyNexomed, '01/06/2026');
    assert.ok(html.includes('Nexomed (1)'));
    assert.ok(!html.includes('BML ('));
    assert.ok(!html.includes('>BML<'));
    assert.ok(!html.includes('Nexomed e BML'));
});
