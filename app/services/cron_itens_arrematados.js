const cron = require('node-cron');
const nodemailer = require('nodemailer');
const pgPool = require('../db/pgConnection');
const eventBus = require('./eventBus');
const { CHANNEL: NOTIFICATION_CHANNEL } = require('./notificationBridge');
const { CONTRACT_EXPIRY_ALERT_PERMISSION } = require('../middleware/rbac');

const MODULE_NAME = 'ITENS_ARREMATADOS_VENCIMENTO';
const TIMEZONE = 'America/Sao_Paulo';
// Ordem do mais urgente (0 = Vence Hoje) para o mais distante (45 dias)
const MILESTONES = Object.freeze([0, 7, 15, 30, 45]);

const COMPANIES = Object.freeze([
    { key: 'NEXOMED', label: 'Nexomed', table: 'itens_arrematados."IA_NEXOMED"' },
    { key: 'BML', label: 'BML', table: 'itens_arrematados."IA_BML"' }
]);

const defaultTransporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST || 'sh-pro76.hostgator.com.br',
    port: Number(process.env.SMTP_PORT) || 465,
    secure: true,
    auth: {
        user: process.env.SMTP_USER || 'hub@nexomed.com.br',
        pass: process.env.SMTP_PASSWORD
    },
    name: 'nexomed.com.br',
    tls: {
        rejectUnauthorized: false
    }
});

function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
    }[ch]));
}

/**
 * Faz parsing seguro de DATA_TERMINO (VARCHAR com formatos mistos).
 * Aceita DD/MM/YYYY, YYYY-MM-DD (com ou sem hora ISO) e instancias Date.
 * Valida data real de calendario e ignora textos livres (N/A, CANCELADO, etc.).
 */
function parseDataTermino(raw) {
    if (raw == null) return null;

    let year, month, day;

    if (raw instanceof Date) {
        if (Number.isNaN(raw.getTime())) return null;
        year = raw.getUTCFullYear();
        month = raw.getUTCMonth() + 1;
        day = raw.getUTCDate();
    } else {
        const text = String(raw).trim();
        if (!text) return null;

        let match = text.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
        if (match) {
            day = Number(match[1]);
            month = Number(match[2]);
            year = Number(match[3]);
        } else if ((match = text.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/))) {
            year = Number(match[1]);
            month = Number(match[2]);
            day = Number(match[3]);
        } else {
            return null;
        }
    }

    if (year < 1900 || year > 2200 || month < 1 || month > 12 || day < 1 || day > 31) {
        return null;
    }

    const check = new Date(Date.UTC(year, month - 1, day));
    if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() + 1 !== month ||
        check.getUTCDate() !== day
    ) {
        return null;
    }

    const mm = String(month).padStart(2, '0');
    const dd = String(day).padStart(2, '0');
    return {
        year,
        month,
        day,
        iso: `${year}-${mm}-${dd}`,
        formatted: `${dd}/${mm}/${year}`
    };
}

/**
 * Retorna a data de hoje no calendario de Brasilia (America/Sao_Paulo),
 * imune ao fuso UTC do servidor Heroku.
 */
function getTodayInSaoPaulo(referenceDate = new Date()) {
    const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: TIMEZONE,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
    }).formatToParts(referenceDate);

    const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const year = Number(map.year);
    const month = Number(map.month);
    const day = Number(map.day);
    return {
        year,
        month,
        day,
        iso: `${map.year}-${map.month}-${map.day}`,
        formatted: `${map.day}/${map.month}/${map.year}`
    };
}

function diffCalendarDays(targetParts, todayParts) {
    const targetUtc = Date.UTC(targetParts.year, targetParts.month - 1, targetParts.day);
    const todayUtc = Date.UTC(todayParts.year, todayParts.month - 1, todayParts.day);
    return Math.round((targetUtc - todayUtc) / 86400000);
}

/**
 * Hook dedicado para futura regra de filtro por status (COD_STATUS / SITUACAO_STATUS).
 * Por enquanto considera todos os registros com DATA_TERMINO valida.
 */
function shouldIncludeItem(_row) {
    return true;
}

function normalizeText(value) {
    return String(value ?? '').trim();
}

function buildContractDedupeKey(row, dataTerminoIso) {
    const codConcat = normalizeText(row.COD_CONTRATO_CONCAT).toUpperCase();
    if (codConcat) {
        return `CONCAT:${codConcat}|${dataTerminoIso}`;
    }
    const codContrato = normalizeText(row.COD_CONTRATO).toUpperCase();
    if (codContrato) {
        return `COD:${codContrato}|${dataTerminoIso}`;
    }
    const edital = normalizeText(row.EDITAL).toUpperCase();
    const orgao = normalizeText(row.ORGAO).toUpperCase();
    if (edital || orgao) {
        return `FALLBACK:${edital}|${orgao}|${dataTerminoIso}`;
    }
    return `CHAVE:${normalizeText(row.CHAVE)}|${dataTerminoIso}`;
}

function createEmptyBuckets(milestones = MILESTONES) {
    const buckets = {};
    for (const days of milestones) {
        buckets[days] = [];
    }
    return buckets;
}

/**
 * Filtra os registros pelos marcos de vencimento e deduplica para 1 entrada por contrato.
 */
function groupExpiringContracts(rows, companyKey, todayParts, options = {}) {
    const milestones = options.milestones || MILESTONES;
    const filterFn = options.filterFn || shouldIncludeItem;
    const milestoneSet = new Set(milestones);
    const seenByBucket = new Map();
    const buckets = createEmptyBuckets(milestones);
    let invalidDates = 0;

    for (const row of rows) {
        if (!filterFn(row)) continue;

        const parsed = parseDataTermino(row.DATA_TERMINO);
        if (!parsed) {
            if (normalizeText(row.DATA_TERMINO) !== '') invalidDates++;
            continue;
        }

        const daysRemaining = diffCalendarDays(parsed, todayParts);
        if (!milestoneSet.has(daysRemaining)) continue;

        const dedupeKey = `${daysRemaining}|${buildContractDedupeKey(row, parsed.iso)}`;
        if (seenByBucket.has(dedupeKey)) {
            const existing = seenByBucket.get(dedupeKey);
            existing.qtdItens += 1;
            continue;
        }

        const contract = {
            empresa: companyKey,
            codContrato: normalizeText(row.COD_CONTRATO_CONCAT) || normalizeText(row.COD_CONTRATO) || '-',
            orgao: normalizeText(row.ORGAO) || 'N/D',
            municipio: normalizeText(row.MUNICIPIO) || '-',
            uf: normalizeText(row.UF) || '-',
            edital: normalizeText(row.EDITAL) || '-',
            tipoContrato: normalizeText(row.TIPO_CONTRATO) || '-',
            classificacao: normalizeText(row.CLASSIFICACAO) || '-',
            dataTerminoIso: parsed.iso,
            dataTerminoFormatted: parsed.formatted,
            daysRemaining,
            qtdItens: 1
        };

        seenByBucket.set(dedupeKey, contract);
        buckets[daysRemaining].push(contract);
    }

    for (const days of milestones) {
        buckets[days].sort((a, b) =>
            a.codContrato.localeCompare(b.codContrato, 'pt-BR', { numeric: true }) ||
            a.orgao.localeCompare(b.orgao, 'pt-BR')
        );
    }

    return { buckets, invalidDates };
}

function getMilestoneLabel(days) {
    if (days === 0) return 'Vence HOJE';
    return `Vence em ${days} dias`;
}

function countCompanyContracts(buckets, milestones = MILESTONES) {
    return milestones.reduce((sum, days) => sum + (buckets[days]?.length || 0), 0);
}

function buildNotificationMessage(groupedByCompany, todayFormatted, milestones = MILESTONES) {
    const total = COMPANIES.reduce(
        (sum, company) => sum + countCompanyContracts(groupedByCompany[company.key], milestones),
        0
    );

    const lines = [
        `⚠️ ALERTA DE VIGÊNCIA (${escapeHtml(todayFormatted)}): ${total} contrato(s) de Itens Arrematados próximo(s) do vencimento:`
    ];

    for (const company of COMPANIES) {
        const buckets = groupedByCompany[company.key];
        const companyTotal = countCompanyContracts(buckets, milestones);
        if (companyTotal === 0) continue;

        lines.push(`\n<b>${escapeHtml(company.label.toUpperCase())} (${companyTotal})</b>`);

        for (const days of milestones) {
            const list = buckets[days] || [];
            if (list.length === 0) continue;

            lines.push(`<b>${escapeHtml(getMilestoneLabel(days))}:</b>`);
            for (const c of list) {
                const ufSuffix = c.uf && c.uf !== '-' ? ` (${escapeHtml(c.uf)})` : '';
                const itensSuffix = c.qtdItens > 1 ? ` • ${c.qtdItens} itens` : '';
                lines.push(
                    `• <b>${escapeHtml(c.codContrato)}</b> - ${escapeHtml(c.orgao)}${ufSuffix} - Edital ${escapeHtml(c.edital)} - Término ${escapeHtml(c.dataTerminoFormatted)}${itensSuffix}`
                );
            }
        }
    }

    return lines.join('\n');
}

/**
 * Esqueleto inicial de HTML para o e-mail de alerta (layout sera refinado em etapa posterior).
 * Mantem blocos por empresa (Nexomed / BML) e sub-blocos por urgencia (Hoje -> 7 -> 15 -> 30 -> 45).
 */
function buildEmailHtml(groupedByCompany, todayFormatted, milestones = MILESTONES) {
    let sectionsHtml = '';

    for (const company of COMPANIES) {
        const buckets = groupedByCompany[company.key];
        const companyTotal = countCompanyContracts(buckets, milestones);
        if (companyTotal === 0) continue;

        let milestoneBlocksHtml = '';
        for (const days of milestones) {
            const list = buckets[days] || [];
            if (list.length === 0) continue;

            const rowsHtml = list.map((c) => `
                <tr style="border-bottom: 1px solid #e5e7eb;">
                    <td style="padding: 8px 12px; font-weight: 600; color: #0097A7; white-space: nowrap;">${escapeHtml(c.codContrato)}</td>
                    <td style="padding: 8px 12px; color: #111827;">${escapeHtml(c.orgao)}</td>
                    <td style="padding: 8px 12px; color: #4b5563; text-align: center;">${escapeHtml(c.uf)}</td>
                    <td style="padding: 8px 12px; color: #4b5563;">${escapeHtml(c.edital)}</td>
                    <td style="padding: 8px 12px; color: #4b5563;">${escapeHtml(c.tipoContrato)}</td>
                    <td style="padding: 8px 12px; color: #111827; font-weight: 600; white-space: nowrap;">${escapeHtml(c.dataTerminoFormatted)}</td>
                    <td style="padding: 8px 12px; color: #4b5563; text-align: center;">${c.qtdItens}</td>
                </tr>
            `).join('');

            milestoneBlocksHtml += `
                <div style="margin: 16px 0 20px 0;">
                    <h4 style="margin: 0 0 8px 0; font-size: 13px; color: ${days === 0 ? '#b91c1c' : days <= 7 ? '#c2410c' : '#374151'}; text-transform: uppercase;">
                        ${escapeHtml(getMilestoneLabel(days))} (${list.length})
                    </h4>
                    <table style="width: 100%; border-collapse: collapse; font-size: 13px; text-align: left; border: 1px solid #e5e7eb;">
                        <thead>
                            <tr style="background-color: #f9fafb; border-bottom: 1px solid #e5e7eb;">
                                <th style="padding: 8px 12px;">Contrato</th>
                                <th style="padding: 8px 12px;">Órgão</th>
                                <th style="padding: 8px 12px; text-align: center;">UF</th>
                                <th style="padding: 8px 12px;">Edital</th>
                                <th style="padding: 8px 12px;">Tipo</th>
                                <th style="padding: 8px 12px;">Término</th>
                                <th style="padding: 8px 12px; text-align: center;">Itens</th>
                            </tr>
                        </thead>
                        <tbody>${rowsHtml}</tbody>
                    </table>
                </div>
            `;
        }

        sectionsHtml += `
            <div style="margin-top: 24px;">
                <h2 style="margin: 0 0 12px 0; font-size: 16px; color: #111827; border-bottom: 2px solid #0097A7; padding-bottom: 6px;">
                    Unidade ${escapeHtml(company.label)} (${companyTotal})
                </h2>
                ${milestoneBlocksHtml}
            </div>
        `;
    }

    return `
        <div style="font-family: Arial, Helvetica, sans-serif; background-color: #f3f4f6; padding: 24px;">
            <div style="max-width: 840px; margin: 0 auto; background-color: #ffffff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 24px;">
                <h1 style="margin: 0 0 8px 0; font-size: 20px; color: #111827;">Alerta de Vencimento de Contratos — Itens Arrematados</h1>
                <p style="margin: 0 0 16px 0; font-size: 14px; color: #4b5563;">
                    Resumo diário gerado em <strong>${escapeHtml(todayFormatted)}</strong> para contratos com vigência próxima do término.
                </p>
                ${sectionsHtml}
                <p style="margin: 24px 0 0 0; font-size: 12px; color: #6b7280;">
                    Mensagem automática do HUB Nexomed. Por favor, não responda.
                </p>
            </div>
        </div>
    `;
}

async function getAuthorizedRecipients(pool = pgPool) {
    const query = `
        SELECT DISTINCT TRIM(u.email) AS email
        FROM users u
        JOIN roles r ON u.role = r.name
        WHERE u.is_active IS TRUE
          AND u.first_access IS NOT TRUE
          AND u.email IS NOT NULL
          AND TRIM(u.email) <> ''
          AND (
              r.permissions->>$1 = 'true'
              OR (
                  UPPER(TRIM(r.name)) = 'ADMIN'
                  AND COALESCE(r.permissions->>$1, 'true') <> 'false'
              )
          )
        ORDER BY 1 ASC
    `;
    const res = await pool.query(query, [CONTRACT_EXPIRY_ALERT_PERMISSION]);
    return res.rows.map((r) => r.email);
}

async function runItensArrematadosCronLogic(options = {}) {
    const pool = options.pool || pgPool;
    const transporter = options.transporter || defaultTransporter;
    const force = Boolean(options.force);
    const dryRun = Boolean(options.dryRun);
    const milestones = options.milestones || MILESTONES;
    const todayParts = getTodayInSaoPaulo(options.referenceDate || new Date());
    // notifications.action tem limite VARCHAR(20): 'VENC_YYYY-MM-DD' = 15 chars
    const actionId = `VENC_${todayParts.iso}`;

    if (!force && !dryRun) {
        const alreadySent = await pool.query(
            `SELECT id FROM notifications WHERE module = $1 AND action = $2 LIMIT 1`,
            [MODULE_NAME, actionId]
        );
        if (alreadySent.rows.length > 0) {
            console.log(`[Itens Arrematados Cron] Alerta de ${todayParts.formatted} (${actionId}) já disparado hoje. Execução ignorada para evitar duplicidade.`);
            return {
                dateIso: todayParts.iso,
                actionId,
                skipped: true,
                reason: 'already_ran_today',
                totalContracts: 0,
                notified: false,
                emailed: false,
                recipients: []
            };
        }
    }

    const groupedByCompany = {};
    let totalContracts = 0;
    let totalInvalidDates = 0;

    for (const company of COMPANIES) {
        const res = await pool.query(`
            SELECT
                "CHAVE",
                "COD_CONTRATO_CONCAT",
                "COD_CONTRATO",
                "ORGAO",
                "MUNICIPIO",
                "UF",
                "EDITAL",
                "TIPO_CONTRATO",
                "CLASSIFICACAO",
                "COD_STATUS",
                "SITUACAO_STATUS",
                "DATA_TERMINO"
            FROM ${company.table}
            WHERE "DATA_TERMINO" IS NOT NULL
              AND TRIM("DATA_TERMINO"::text) <> ''
        `);

        const { buckets, invalidDates } = groupExpiringContracts(res.rows, company.key, todayParts, {
            milestones,
            filterFn: options.filterFn || shouldIncludeItem
        });
        groupedByCompany[company.key] = buckets;
        totalContracts += countCompanyContracts(buckets, milestones);
        totalInvalidDates += invalidDates;
    }

    if (totalInvalidDates > 0) {
        console.log(`[Itens Arrematados Cron] ${totalInvalidDates} registro(s) com DATA_TERMINO fora do padrão ignorado(s) com segurança.`);
    }

    if (totalContracts === 0) {
        console.log(`[Itens Arrematados Cron] Nenhum contrato nos marcos (${milestones.join(', ')} dias) em ${todayParts.formatted}.`);
        return {
            dateIso: todayParts.iso,
            actionId,
            skipped: false,
            totalContracts: 0,
            groupedByCompany,
            notified: false,
            emailed: false,
            recipients: []
        };
    }

    const notificationMsg = buildNotificationMessage(groupedByCompany, todayParts.formatted, milestones);
    const emailHtml = buildEmailHtml(groupedByCompany, todayParts.formatted, milestones);
    const authorizedRecipients = await getAuthorizedRecipients(pool);

    if (dryRun) {
        console.log(`[Itens Arrematados Cron][DRY-RUN] ${totalContracts} contrato(s) encontrado(s) em ${todayParts.formatted}. Destinatários elegíveis: ${authorizedRecipients.length}.`);
        return {
            dateIso: todayParts.iso,
            actionId,
            skipped: false,
            dryRun: true,
            totalContracts,
            groupedByCompany,
            notificationMsg,
            emailHtml,
            notified: false,
            emailed: false,
            recipients: authorizedRecipients
        };
    }

    // Persistencia atomica da notificacao + pg_notify para atualizar o sininho no Web Dyno via SSE
    const client = await pool.connect();
    let inserted = false;
    try {
        await client.query('BEGIN');
        if (force) {
            await client.query(
                `DELETE FROM notifications WHERE module = $1 AND action = $2`,
                [MODULE_NAME, actionId]
            );
        } else {
            const exists = await client.query(
                `SELECT id FROM notifications WHERE module = $1 AND action = $2 LIMIT 1`,
                [MODULE_NAME, actionId]
            );
            if (exists.rows.length > 0) {
                await client.query('ROLLBACK');
                return {
                    dateIso: todayParts.iso,
                    actionId,
                    skipped: true,
                    reason: 'already_ran_today',
                    totalContracts,
                    notified: false,
                    emailed: false,
                    recipients: []
                };
            }
        }

        await client.query(
            `INSERT INTO notifications (module, action, message, created_by) VALUES ($1, $2, $3, NULL)`,
            [MODULE_NAME, actionId, notificationMsg]
        );
        await client.query(`SELECT pg_notify($1, 'refresh')`, [NOTIFICATION_CHANNEL]);
        await client.query('COMMIT');
        inserted = true;
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        client.release();
    }

    if (inserted) {
        eventBus.emit('refresh');
        console.log(`[Itens Arrematados Cron] Notificação interna gravada (${actionId}) para ${totalContracts} contrato(s).`);
    }

    // Resolucao segura de destinatarios de e-mail por ambiente
    const isProductionOrE2E = process.env.NODE_ENV === 'production' || process.env.HUB_E2E === '1';
    let recipientsToSend = [];

    if (isProductionOrE2E) {
        recipientsToSend = authorizedRecipients;
    } else if (process.env.ALERTAS_IA_TEST_EMAIL && process.env.ALERTAS_IA_TEST_EMAIL.trim()) {
        recipientsToSend = process.env.ALERTAS_IA_TEST_EMAIL
            .split(',')
            .map((e) => e.trim())
            .filter(Boolean);
        console.log(`[Itens Arrematados Cron] Ambiente não-produção: redirecionando envio para ALERTAS_IA_TEST_EMAIL (${recipientsToSend.length} destinatário(s)).`);
    } else {
        console.log(`[Itens Arrematados Cron] Ambiente não-produção sem ALERTAS_IA_TEST_EMAIL: envio SMTP pulado com segurança (${authorizedRecipients.length} destinatário(s) elegível(is) no RBAC).`);
    }

    let emailed = false;
    if (recipientsToSend.length > 0) {
        const mailOptions = {
            from: '"HUB - Nexomed" <hub@nexomed.com.br>',
            to: recipientsToSend,
            subject: `Alerta de Vencimento de Contratos - Itens Arrematados (${todayParts.formatted})`,
            html: emailHtml
        };
        await transporter.sendMail(mailOptions);
        emailed = true;
        console.log(`[Itens Arrematados Cron] E-mail enviado com sucesso para ${recipientsToSend.length} destinatário(s).`);
    } else if (isProductionOrE2E) {
        console.log('[Itens Arrematados Cron] Nenhum usuário ativo com permissão alertas_contratos_itens_arrematados para receber e-mail.');
    }

    return {
        dateIso: todayParts.iso,
        actionId,
        skipped: false,
        totalContracts,
        groupedByCompany,
        notified: inserted,
        emailed,
        recipients: recipientsToSend
    };
}

function initItensArrematadosCron() {
    // Todos os dias (Seg-Dom) às 08:00 (Horário de Brasília)
    cron.schedule(
        '0 8 * * *',
        () => {
            runItensArrematadosCronLogic().catch((err) => {
                console.error('[Itens Arrematados Cron] Erro na execução agendada:', err);
            });
        },
        {
            scheduled: true,
            timezone: TIMEZONE
        }
    );
    console.log('Cron Job de Vencimento de Contratos (Itens Arrematados) iniciado (Diário às 08h, Horário de Brasília).');
}

module.exports = {
    MODULE_NAME,
    MILESTONES,
    TIMEZONE,
    escapeHtml,
    parseDataTermino,
    getTodayInSaoPaulo,
    diffCalendarDays,
    shouldIncludeItem,
    buildContractDedupeKey,
    groupExpiringContracts,
    getMilestoneLabel,
    buildNotificationMessage,
    buildEmailHtml,
    getAuthorizedRecipients,
    runItensArrematadosCronLogic,
    initItensArrematadosCron
};
