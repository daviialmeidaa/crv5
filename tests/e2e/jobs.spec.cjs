const fs = require('fs'),
    path = require('path'),
    { spawnSync } = require('child_process');
const { test, expect, runtime, auth } = require('./support/fixtures.cjs');
function run(job, extraArgs = []) {
    const root = path.resolve(__dirname, '../..'),
        env = { ...process.env };
    if (fs.existsSync(root + '/.env'))
        for (const key of Object.keys(require('dotenv').parse(fs.readFileSync(root + '/.env'))))
            env[key] = '';
    Object.assign(env, {
        HUB_E2E: '1',
        HUB_E2E_RUNTIME_FILE: process.env.HUB_E2E_RUNTIME_FILE,
        NODE_ENV: 'test',
        DATABASE_URL: '',
        PG_HOST: runtime.pg.host,
        PG_PORT: String(runtime.pg.port),
        PG_USER: runtime.pg.user,
        PG_PASSWORD: runtime.password,
        PG_DATABASE: runtime.pg.database
    });
    const child = spawnSync(
        process.execPath,
        [
            '--require',
            path.join(__dirname, 'support/external-services.cjs'),
            path.join(__dirname, 'support/run-job.cjs'),
            job,
            ...extraArgs
        ],
        { env, encoding: 'utf8', timeout: 15000 }
    );
    expect(child.status, child.stdout + '\n' + child.stderr).toBe(0);
}

test('Job Agenda: consulta agendamentos, gera notificacao e email local sem duplicar lembrete', async ({
    db
}) => {
    await db.query(`INSERT INTO agenda_licitacoes."AGENDA_LICITACOES" (empresa,pregao,orgao,data_lances,hora_lances)
        VALUES ('NEXOMED','QA-JOB-AGENDA','Hospital QA',CURRENT_DATE+1,'09:00')`);
    run('agenda');
    run('agenda');
    expect(
        (
            await db.query(
                "SELECT * FROM notifications WHERE module='AGENDA' AND action LIKE 'REMINDER_%' AND message LIKE '%QA-JOB-AGENDA%'"
            )
        ).rowCount
    ).toBe(1);
    const emails = fs
        .readFileSync(runtime.mailbox, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    expect(emails.some((mail) => mail.html?.includes('QA-JOB-AGENDA'))).toBe(true);
});

test('Job Cobranca: busca agendamento com joins e persiste notificacao do usuario', async ({ db }) => {
    await db.query(`INSERT INTO historico_cobranca (codigo_cliente,tipo_contato,descritivo_contato,agendamento_data_contato,
        agendamento_hora_contato,agendamento_nota_contato,has_agendamento,created_by)
        VALUES ('900001','LIGACAO','QA-JOB-COBRANCA',CURRENT_DATE,'09:30','QA-JOB-COBRANCA',true,1)`);
    run('cobranca');
    expect(
        (
            await db.query(
                "SELECT * FROM notifications WHERE module='COBRANCA' AND created_by=1 AND message LIKE '%QA-JOB-COBRANCA%'"
            )
        ).rowCount
    ).toBeGreaterThan(0);
    const emails = fs
        .readFileSync(runtime.mailbox, 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    expect(emails.some((mail) => mail.html?.includes('QA-JOB-COBRANCA'))).toBe(true);
});

test('Job Itens Arrematados: deduplica contratos, agrupa por empresa e prazo (0/1/7/15/30/45/60), respeita RBAC, links condicionais e idempotencia', async ({
    db,
    request,
    page
}) => {
    const bcrypt = require('bcryptjs');
    const { getTodayInSaoPaulo } = require('../../app/services/cron_itens_arrematados');
    const today = getTodayInSaoPaulo();

    const addDays = (delta, fmt = 'br') => {
        const d = new Date(Date.UTC(today.year, today.month - 1, today.day + delta));
        const y = d.getUTCFullYear();
        const m = String(d.getUTCMonth() + 1).padStart(2, '0');
        const day = String(d.getUTCDate()).padStart(2, '0');
        return fmt === 'iso' ? `${y}-${m}-${day}` : `${day}/${m}/${y}`;
    };

    // Limpa registros anteriores caso o teste reexecute
    await db.query(`DELETE FROM notifications WHERE module = 'ITENS_ARREMATADOS_VENCIMENTO'`);
    await db.query(`DELETE FROM itens_arrematados."IA_NEXOMED" WHERE "COD_CONTRATO_CONCAT" LIKE 'QA-VENC-%'`);
    await db.query(`DELETE FROM itens_arrematados."IA_BML" WHERE "COD_CONTRATO_CONCAT" LIKE 'QA-VENC-%'`);

    // Cria perfis e usuarios de teste para validar RBAC estrito
    await db.query(
        `INSERT INTO roles (name, permissions, is_system)
         VALUES
           ('LC3', $1::jsonb, true),
           ('OPME_ALERT', $2::jsonb, false)
         ON CONFLICT (name) DO UPDATE SET permissions = EXCLUDED.permissions`,
        [
            JSON.stringify({ canViewLC: true, alertas_contratos_itens_arrematados: true }),
            JSON.stringify({ canViewOPME: true, alertas_contratos_itens_arrematados: true })
        ]
    );

    const hash = await bcrypt.hash(runtime.password, 4);
    for (const [nome, email, role, active, firstAccess] of [
        ['LC3 Alerta QA', 'lc3.alerta@example.invalid', 'LC3', true, false],
        ['LC3 Inativo QA', 'lc3.inativo@example.invalid', 'LC3', false, false],
        ['LC3 Primeiro Acesso', 'lc3.first@example.invalid', 'LC3', true, true],
        ['LC1 Sem Alerta QA', 'lc1.sem@example.invalid', 'LC1', true, false],
        ['OPME Alerta QA', 'opme.alerta@example.invalid', 'OPME_ALERT', true, false]
    ]) {
        await db.query(
            `INSERT INTO users (nome, email, role, password_hash, first_access, is_active)
             VALUES ($1, $2, $3, $4, $5, $6)
             ON CONFLICT (email) DO UPDATE SET role = EXCLUDED.role, is_active = EXCLUDED.is_active, first_access = EXCLUDED.first_access`,
            [nome, email, role, hash, firstAccess, active]
        );
    }

    // Recarrega cache RBAC do servidor web via salvamento legitimo de perfil como ADMIN
    const adminHeaders = await auth(request, 'admin@example.invalid');
    const saveRoleRes = await request.post('/api/perfis', {
        headers: adminHeaders,
        data: { name: 'LC3', permissions: { canViewLC: true, alertas_contratos_itens_arrematados: true } }
    });
    expect(saveRoleRes.status()).toBe(200);

    // 10 linhas do mesmo contrato BIO857 vencendo HOJE (0 dias) -> deve virar apenas 1 linha no alerta
    for (let i = 1; i <= 10; i++) {
        await db.query(
            `INSERT INTO itens_arrematados."IA_NEXOMED" ("COD_CONTRATO_CONCAT", "ORGAO", "UF", "EDITAL", "TIPO_CONTRATO", "CLASSIFICACAO", "MATERIAL", "DATA_TERMINO")
             VALUES ('QA-VENC-BIO857', 'Hospital Hoje QA', 'SP', 'PE 01/2026', 'ATA', 'OPME', $1, $2)`,
            [`Item ${i}`, addDays(0, 'br')]
        );
    }
    // Nexomed 1 dia (amanhã), 7 dias (ISO) e 45 dias (BR) + fora do marco + invalida
    await db.query(
        `INSERT INTO itens_arrematados."IA_NEXOMED" ("COD_CONTRATO_CONCAT", "ORGAO", "UF", "EDITAL", "TIPO_CONTRATO", "DATA_TERMINO")
         VALUES
           ('QA-VENC-NEXO1', 'Hospital Amanha QA', 'SP', 'PE 01B/2026', 'ATA', $1),
           ('QA-VENC-NEXO7', 'Hospital 7d QA', 'GO', 'PE 07/2026', 'ATA', $2),
           ('QA-VENC-NEXO45', 'Hospital 45d QA', 'MG', 'PE 45/2026', 'CONTRATO', $3),
           ('QA-VENC-FORA', 'Hospital Fora QA', 'RJ', 'PE 99/2026', 'ATA', $4),
           ('QA-VENC-NA', 'Hospital NA QA', 'RJ', 'PE 98/2026', 'ATA', 'N/A')`,
        [addDays(1, 'br'), addDays(7, 'iso'), addDays(45, 'br'), addDays(10, 'br')]
    );
    // BML 15 dias, 30 dias e 60 dias + fora (61 dias) + CANCELADO
    await db.query(
        `INSERT INTO itens_arrematados."IA_BML" ("COD_CONTRATO_CONCAT", "ORGAO", "UF", "EDITAL", "TIPO_CONTRATO", "DATA_TERMINO")
         VALUES
           ('QA-VENC-BML15', 'Hospital BML 15d QA', 'BA', 'PE 15/2026', 'ATA', $1),
           ('QA-VENC-BML30', 'Hospital BML 30d QA', 'PR', 'PE 30/2026', 'ATA', $2),
           ('QA-VENC-BML60', 'Hospital BML 60d QA', 'RS', 'PE 60/2026', 'ATA', $3),
           ('QA-VENC-BML61', 'Hospital BML 61d Fora', 'RS', 'PE 61/2026', 'ATA', $4),
           ('QA-VENC-BML-CANC', 'Hospital Cancelado', 'PR', 'PE 00/2026', 'ATA', 'CANCELADO')`,
        [addDays(15, 'br'), addDays(30, 'br'), addDays(60, 'br'), addDays(61, 'br')]
    );

    const readAlertEmails = () =>
        fs
            .readFileSync(runtime.mailbox, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
            .filter((mail) => mail.subject === 'Alerta de Vencimento de Contratos');

    const beforeEmailsCount = readAlertEmails().length;

    // Executa 2x no mesmo dia para comprovar idempotencia
    run('itens_arrematados');
    run('itens_arrematados');

    const notifsDb = await db.query(
        `SELECT * FROM notifications WHERE module = 'ITENS_ARREMATADOS_VENCIMENTO' AND action = $1`,
        [`VENC_${today.iso}`]
    );
    expect(notifsDb.rowCount).toBe(1);
    const notifMsg = notifsDb.rows[0].message;
    // BIO857 deduplicado para 1 unica ocorrencia
    expect(notifMsg.match(/QA-VENC-BIO857/g)?.length).toBe(1);
    expect(notifMsg).toContain('10 itens');
    expect(notifMsg).toContain('QA-VENC-BML60');
    expect(notifMsg).not.toContain('QA-VENC-BML61');
    expect(notifMsg).not.toContain('QA-VENC-FORA');
    expect(notifMsg).not.toContain('QA-VENC-NA');
    expect(notifMsg).not.toContain('QA-VENC-BML-CANC');

    const alertEmails = readAlertEmails();
    // 2 lotes no primeiro disparo (com links para canViewLC=true; sem links para canViewLC=false) e 0 no segundo (idempotencia)
    expect(alertEmails.length).toBe(beforeEmailsCount + 2);
    const batchEmails = alertEmails.slice(-2);
    const mailWithLinks = batchEmails.find((m) => m.html.includes('<a '));
    const mailWithoutLinks = batchEmails.find((m) => !m.html.includes('<a '));
    expect(mailWithLinks).toBeTruthy();
    expect(mailWithoutLinks).toBeTruthy();

    // Lote COM links: apenas usuarios ativos com canViewLC (ADMIN + LC3)
    expect(mailWithLinks.to).toContain('admin@example.invalid');
    expect(mailWithLinks.to).toContain('lc3.alerta@example.invalid');
    expect(mailWithLinks.to).not.toContain('opme.alerta@example.invalid');
    expect(mailWithLinks.to).not.toContain('lc1.sem@example.invalid');
    expect(mailWithLinks.to).not.toContain('lc3.inativo@example.invalid');
    expect(mailWithLinks.to).not.toContain('lc3.first@example.invalid');
    expect(mailWithLinks.to).not.toContain('reader@example.invalid');
    expect(mailWithLinks.html).toContain('/itens_arrematados?participante=NEXOMED&amp;contrato=QA-VENC-BIO857');
    expect(mailWithLinks.html).toContain('/itens_arrematados?participante=BML&amp;contrato=QA-VENC-BML60');

    // Lote SEM links: usuarios ativos com alerta, mas SEM canViewLC (OPME_ALERT)
    expect(mailWithoutLinks.to).toEqual(['opme.alerta@example.invalid']);
    expect(mailWithoutLinks.html).not.toContain('/itens_arrematados?');
    expect(mailWithoutLinks.html).toContain('QA-VENC-BIO857');

    // Blocos separados por empresa e ordenados por urgencia
    const mail = mailWithLinks;
    expect(mail.html.match(/>QA-VENC-BIO857</g)?.length).toBe(1);
    expect(mail.html).toContain('Nexomed (4)');
    expect(mail.html).toContain('BML (3)');
    expect(mail.html).not.toContain('Unidade Nexomed');
    expect(mail.html).not.toContain('Unidade BML');
    expect(mail.html.indexOf('Vence HOJE')).toBeLessThan(mail.html.indexOf('Vence AMANHÃ (1 dia)'));
    expect(mail.html.indexOf('Vence AMANHÃ (1 dia)')).toBeLessThan(mail.html.indexOf('Vence em 7 dias'));
    expect(mail.html.indexOf('Vence em 7 dias')).toBeLessThan(mail.html.indexOf('Vence em 45 dias'));
    expect(mail.html.indexOf('Vence em 15 dias')).toBeLessThan(mail.html.indexOf('Vence em 30 dias'));
    expect(mail.html.indexOf('Vence em 30 dias')).toBeLessThan(mail.html.indexOf('Vence em 60 dias'));
    expect(mail.html).toContain('Classificação');
    expect(mail.html).toContain('OPME');
    expect(mail.html).not.toContain('QA-VENC-BML61');

    // Fluxo no navegador: sem sessao -> clique no deep-link -> login -> aba BML -> modal do contrato aberto
    await page.goto('/itens_arrematados?participante=BML&contrato=QA-VENC-BML60');
    await expect(page).toHaveURL(/\/\?redirect=/);
    await page.locator('#email').fill('lc3.alerta@example.invalid');
    await page.locator('#password').fill(runtime.password);
    await page.locator('#submitBtn').click();
    await expect(page).toHaveURL(/\/itens_arrematados/);
    await expect(page.locator('#itemModal')).toBeVisible();
    await expect(page.locator('#modalTitle')).toContainText('QA-VENC-BML60');

    // Verifica bloqueio de Open Redirect no login
    await page.evaluate(() => {
        localStorage.removeItem('token');
        localStorage.removeItem('user');
    });
    await page.goto('/?redirect=https://evil.example/phish');
    await page.locator('#email').fill('lc3.alerta@example.invalid');
    await page.locator('#password').fill(runtime.password);
    await page.locator('#submitBtn').click();
    await expect(page).toHaveURL(/\/dashboard$/);

    // Verifica isolamento no sininho via /api/notifications
    const lc3Headers = await auth(request, 'lc3.alerta@example.invalid');
    const lc1Headers = await auth(request, 'lc1.sem@example.invalid');
    const opmeHeaders = await auth(request, 'opme.alerta@example.invalid');

    const lc3Notifs = await (await request.get('/api/notifications', { headers: lc3Headers })).json();
    const lc1Notifs = await (await request.get('/api/notifications', { headers: lc1Headers })).json();
    const opmeNotifs = await (await request.get('/api/notifications', { headers: opmeHeaders })).json();
    const adminNotifsBefore = await (await request.get('/api/notifications', { headers: adminHeaders })).json();

    expect(lc3Notifs.some((n) => n.module === 'ITENS_ARREMATADOS_VENCIMENTO')).toBe(true);
    expect(adminNotifsBefore.some((n) => n.module === 'ITENS_ARREMATADOS_VENCIMENTO')).toBe(true);
    expect(lc1Notifs.some((n) => n.module === 'ITENS_ARREMATADOS_VENCIMENTO')).toBe(false);
    // Perfil fora de LC* com a permissao ve APENAS alertas de vencimento (sem vazar AGENDA)
    expect(opmeNotifs.some((n) => n.module === 'ITENS_ARREMATADOS_VENCIMENTO')).toBe(true);
    expect(opmeNotifs.every((n) => n.module === 'ITENS_ARREMATADOS_VENCIMENTO')).toBe(true);

    // ADMIN pode desativar alertas_contratos_itens_arrematados para si mantendo permissoes vitais
    const disableAdminAlert = await request.post('/api/perfis', {
        headers: adminHeaders,
        data: { name: 'ADMIN', permissions: { alertas_contratos_itens_arrematados: false } }
    });
    expect(disableAdminAlert.status()).toBe(200);

    const adminNotifsAfter = await (await request.get('/api/notifications', { headers: adminHeaders })).json();
    expect(adminNotifsAfter.some((n) => n.module === 'ITENS_ARREMATADOS_VENCIMENTO')).toBe(false);

    run('itens_arrematados', ['--force']);
    const afterForceEmails = readAlertEmails().slice(-2);
    const allAfterForceRecipients = afterForceEmails.flatMap((m) => m.to);
    expect(allAfterForceRecipients).not.toContain('admin@example.invalid');
    expect(allAfterForceRecipients).toContain('lc3.alerta@example.invalid');
    expect(allAfterForceRecipients).toContain('opme.alerta@example.invalid');

    // Reativa ADMIN ao final para nao afetar outros testes
    const reenableAdmin = await request.post('/api/perfis', {
        headers: adminHeaders,
        data: { name: 'ADMIN', permissions: { alertas_contratos_itens_arrematados: true } }
    });
    expect(reenableAdmin.status()).toBe(200);
});
