const crypto = require('crypto');
const cron = require('node-cron');
const nodemailer = require('nodemailer');
const pgPool = require('../db/pgConnection');
const eventBus = require('./eventBus');
const { CHANNEL: NOTIFICATION_CHANNEL } = require('./notificationBridge');
const { CONTRACT_EXPIRY_ALERT_PERMISSION } = require('../middleware/rbac');

const MODULE_NAME = 'ITENS_ARREMATADOS_VENCIMENTO';
const TIMEZONE = 'America/Sao_Paulo';
// Ordem do mais urgente (0 = Vence Hoje, 1 = Vence Amanhã) para o mais distante (60 dias)
const MILESTONES = Object.freeze([0, 1, 7, 15, 30, 45, 60]);

const COMPANIES = Object.freeze([
    { key: 'NEXOMED', label: 'Nexomed', table: 'itens_arrematados."IA_NEXOMED"' },
    { key: 'BML', label: 'BML', table: 'itens_arrematados."IA_BML"' }
]);

function createDefaultTransporter() {
    return nodemailer.createTransport({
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
}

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
    if (days === 1) return 'Vence AMANHÃ (1 dia)';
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
                const classifSuffix = c.classificacao && c.classificacao !== '-' ? ` - ${escapeHtml(c.classificacao)}` : '';
                const itensSuffix = c.qtdItens > 1 ? ` • ${c.qtdItens} itens` : '';
                lines.push(
                    `• <b>${escapeHtml(c.codContrato)}</b> - ${escapeHtml(c.orgao)}${ufSuffix} - Edital ${escapeHtml(c.edital)}${classifSuffix} - Término ${escapeHtml(c.dataTerminoFormatted)}${itensSuffix}`
                );
            }
        }
    }

    return lines.join('\n');
}

const MILESTONE_STYLES = Object.freeze({
    0: {
        bg: '#fef2f2',
        border: '#b91c1c',
        text: '#7f1d1d',
        badgeBg: '#b91c1c',
        badgeText: '#ffffff',
        tag: 'CRÍTICO'
    },
    1: {
        bg: '#fef2f2',
        border: '#dc2626',
        text: '#991b1b',
        badgeBg: '#dc2626',
        badgeText: '#ffffff',
        tag: 'CRÍTICO — AMANHÃ'
    },
    7: {
        bg: '#fff7ed',
        border: '#ea580c',
        text: '#9a3412',
        badgeBg: '#ea580c',
        badgeText: '#ffffff',
        tag: 'ALTA PRIORIDADE'
    },
    15: {
        bg: '#fffbeb',
        border: '#d97706',
        text: '#92400e',
        badgeBg: '#d97706',
        badgeText: '#ffffff',
        tag: 'ATENÇÃO'
    },
    30: {
        bg: '#eff6ff',
        border: '#2563eb',
        text: '#1e40af',
        badgeBg: '#2563eb',
        badgeText: '#ffffff',
        tag: 'ACOMPANHAMENTO'
    },
    45: {
        bg: '#ecfeff',
        border: '#0097A7',
        text: '#006064',
        badgeBg: '#0097A7',
        badgeText: '#ffffff',
        tag: 'PLANEJAMENTO'
    },
    60: {
        bg: '#f8fafc',
        border: '#64748b',
        text: '#334155',
        badgeBg: '#475569',
        badgeText: '#ffffff',
        tag: 'AVISO PRÉVIO'
    }
});

const COMPANY_STYLES = Object.freeze({
    NEXOMED: { accent: '#0097A7', headerBg: '#0f172a', badgeBg: '#e0f7fa', badgeText: '#006064' },
    BML: { accent: '#2563eb', headerBg: '#1e293b', badgeBg: '#dbeafe', badgeText: '#1e40af' }
});

function getHubPublicUrl() {
    return (process.env.HUB_PUBLIC_URL || 'https://hub.nexomed.com.br').replace(/\/+$/, '');
}

function buildContractUrl(companyKey, codContrato, hubUrl = getHubPublicUrl()) {
    const code = normalizeText(codContrato);
    if (!code || code === '-') return null;
    const participante = String(companyKey || 'NEXOMED').trim().toUpperCase() === 'BML' ? 'BML' : 'NEXOMED';
    return `${hubUrl}/itens_arrematados?participante=${encodeURIComponent(participante)}&contrato=${encodeURIComponent(code)}`;
}

function buildMailOptions({
    to,
    groupedByCompany,
    todayFormatted,
    milestones = MILESTONES,
    includeContractLinks = false,
    text,
    html
}) {
    return {
        from: '"HUB - Nexomed" <hub@nexomed.com.br>',
        to,
        subject: buildEmailSubject(),
        text: text ?? buildEmailText(groupedByCompany, todayFormatted, milestones, { includeContractLinks }),
        html: html ?? buildEmailHtml(groupedByCompany, todayFormatted, milestones, { includeContractLinks }),
        headers: {
            // Impede o Gmail de agrupar alertas diarios com o mesmo assunto na mesma thread
            // e evita que o Gmail oculte blocos repetidos atras dos tres pontinhos (...)
            'X-Entity-Ref-ID': `hub-ia-venc-${crypto.randomUUID()}`
        }
    };
}

function buildEmailSubject() {
    return 'Alerta de Vencimento de Contratos';
}

function buildEmailText(groupedByCompany, todayFormatted, milestones = MILESTONES, options = {}) {
    const includeContractLinks = options.includeContractLinks === true;
    const hubUrl = getHubPublicUrl();
    const lines = [
        `HUB NEXOMED - Aviso de Vencimento de Contratos (Itens Arrematados)`,
        `Referência: ${todayFormatted}`,
        '',
        'Olá, equipe,',
        'Informamos que os contratos listados abaixo estão próximos da data de término de sua vigência.',
        'Pontos de atenção: renovação ou aditivo contratual, reajuste de preço, cobrança de empenhos/AF, faturamentos pendentes e notas em atraso, recolhimento de materiais em comodato/consignado ou encerramento do vínculo contratual.',
        ''
    ];

    for (const company of COMPANIES) {
        const buckets = groupedByCompany[company.key] || {};
        const companyTotal = countCompanyContracts(buckets, milestones);
        if (companyTotal === 0) continue;

        lines.push(`=== ${company.label.toUpperCase()} (${companyTotal}) ===`);
        for (const days of milestones) {
            const list = buckets[days] || [];
            if (list.length === 0) continue;

            lines.push(`${getMilestoneLabel(days)} (${list.length}):`);
            for (const c of list) {
                const ufSuffix = c.uf && c.uf !== '-' ? ` (${c.uf})` : '';
                const url = includeContractLinks ? buildContractUrl(company.key, c.codContrato, hubUrl) : null;
                const linkSuffix = url ? ` | Link: ${url}` : '';
                lines.push(
                    `  - ${c.codContrato} | ${c.orgao}${ufSuffix} | Edital: ${c.edital} | Tipo: ${c.tipoContrato} | Classificação: ${c.classificacao || '-'} | Término: ${c.dataTerminoFormatted} | Itens: ${c.qtdItens}${linkSuffix}`
                );
            }
        }
        lines.push('');
    }

    lines.push('Este aviso tem como objetivo apoiar o acompanhamento contínuo dos prazos contratuais.');
    lines.push('Atenciosamente,');
    lines.push('Hub Nexomed');
    return lines.join('\n');
}

/**
 * Template HTML corporativo compativel com Microsoft Outlook (Word engine),
 * Outlook Web, Gmail e Apple Mail (tabelas aninhadas, CSS inline, bgcolor e MSO wrappers).
 */
function buildEmailHtml(groupedByCompany, todayFormatted, milestones = MILESTONES, options = {}) {
    const includeContractLinks = options.includeContractLinks === true;
    const nexomedTotal = countCompanyContracts(groupedByCompany.NEXOMED || {}, milestones);
    const bmlTotal = countCompanyContracts(groupedByCompany.BML || {}, milestones);
    const totalContracts = nexomedTotal + bmlTotal;
    const urgentTotal =
        (groupedByCompany.NEXOMED?.[0]?.length || 0) +
        (groupedByCompany.NEXOMED?.[1]?.length || 0) +
        (groupedByCompany.NEXOMED?.[7]?.length || 0) +
        (groupedByCompany.BML?.[0]?.length || 0) +
        (groupedByCompany.BML?.[1]?.length || 0) +
        (groupedByCompany.BML?.[7]?.length || 0);

    const hubUrl = getHubPublicUrl();
    const logoUrl = `${hubUrl}/assets/images/logo.png`;
    const year = new Date().getFullYear();

    const activeCompanyLabels = COMPANIES
        .filter((company) => countCompanyContracts(groupedByCompany[company.key] || {}, milestones) > 0)
        .map((company) => company.label);
    const companiesSummaryText = activeCompanyLabels.join(' e ');

    const kpiCards = [
        {
            label: 'Total no Alerta',
            value: totalContracts,
            bg: '#f9fafb',
            border: '#e5e7eb',
            top: '#111827',
            labelColor: '#6b7280',
            valueColor: '#111827'
        }
    ];
    if (nexomedTotal > 0) {
        kpiCards.push({
            label: 'Nexomed',
            value: nexomedTotal,
            bg: '#f9fafb',
            border: '#e5e7eb',
            top: '#0097A7',
            labelColor: '#6b7280',
            valueColor: '#00838F'
        });
    }
    if (bmlTotal > 0) {
        kpiCards.push({
            label: 'BML',
            value: bmlTotal,
            bg: '#f9fafb',
            border: '#e5e7eb',
            top: '#2563eb',
            labelColor: '#6b7280',
            valueColor: '#1e40af'
        });
    }
    kpiCards.push({
        label: 'Críticos (≤ 7 dias)',
        value: urgentTotal,
        bg: urgentTotal > 0 ? '#fef2f2' : '#f9fafb',
        border: urgentTotal > 0 ? '#fecaca' : '#e5e7eb',
        top: urgentTotal > 0 ? '#dc2626' : '#9ca3af',
        labelColor: urgentTotal > 0 ? '#991b1b' : '#6b7280',
        valueColor: urgentTotal > 0 ? '#b91c1c' : '#374151'
    });

    const kpiColWidth = `${Math.floor(100 / kpiCards.length)}%`;
    const kpiCellsHtml = kpiCards
        .map((card, idx) => {
            const padLeft = idx === 0 ? '0' : '6px';
            const padRight = idx === kpiCards.length - 1 ? '0' : '6px';
            return `
                <td width="${kpiColWidth}" style="padding:0 ${padRight} 0 ${padLeft};">
                    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${card.bg}" style="width:100%;background-color:${card.bg};border:1px solid ${card.border};border-top:3px solid ${card.top};border-collapse:collapse;">
                        <tr>
                            <td style="padding:10px 12px;">
                                <div style="font-family:Arial,Helvetica,sans-serif;font-size:10px;font-weight:700;color:${card.labelColor};text-transform:uppercase;letter-spacing:0.5px;">${escapeHtml(card.label)}</div>
                                <div style="font-family:Arial,Helvetica,sans-serif;font-size:20px;font-weight:700;color:${card.valueColor};padding-top:4px;">${card.value}</div>
                            </td>
                        </tr>
                    </table>
                </td>
            `;
        })
        .join('');

    let sectionsHtml = '';

    for (const company of COMPANIES) {
        const buckets = groupedByCompany[company.key] || {};
        const companyTotal = countCompanyContracts(buckets, milestones);
        if (companyTotal === 0) continue;

        const cStyle = COMPANY_STYLES[company.key] || COMPANY_STYLES.NEXOMED;
        let milestoneBlocksHtml = '';

        for (const days of milestones) {
            const list = buckets[days] || [];
            if (list.length === 0) continue;

            const mStyle = MILESTONE_STYLES[days] || MILESTONE_STYLES[60];
            const rowsHtml = list
                .map((c, idx) => {
                    const rowBg = idx % 2 === 1 ? '#f9fafb' : '#ffffff';
                    const ufText = c.uf && c.uf !== '-' ? ` <span style="color:#6b7280;font-weight:400;">(${escapeHtml(c.uf)})</span>` : '';
                    const contractUrl = includeContractLinks
                        ? buildContractUrl(company.key, c.codContrato, hubUrl)
                        : null;
                    const contractCellHtml = contractUrl
                        ? `<a href="${escapeHtml(contractUrl)}" target="_blank" rel="noopener noreferrer" style="color:${cStyle.accent};font-weight:700;text-decoration:underline;cursor:pointer;">${escapeHtml(c.codContrato)}</a>`
                        : escapeHtml(c.codContrato);
                    return `
                        <tr bgcolor="${rowBg}" style="background-color:${rowBg};">
                            <td style="padding:10px 10px;border-bottom:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:700;color:${cStyle.accent};white-space:nowrap;vertical-align:top;">
                                ${contractCellHtml}
                            </td>
                            <td style="padding:10px 10px;border-bottom:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:600;color:#111827;line-height:1.4;vertical-align:top;">
                                ${escapeHtml(c.orgao)}${ufText}
                            </td>
                            <td style="padding:10px 10px;border-bottom:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#4b5563;line-height:1.4;vertical-align:top;">
                                ${escapeHtml(c.edital)}
                            </td>
                            <td style="padding:10px 10px;border-bottom:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#4b5563;vertical-align:top;">
                                ${escapeHtml(c.tipoContrato)}
                            </td>
                            <td style="padding:10px 10px;border-bottom:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#4b5563;line-height:1.4;vertical-align:top;">
                                ${escapeHtml(c.classificacao || '-')}
                            </td>
                            <td style="padding:10px 10px;border-bottom:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:700;color:${days <= 1 ? '#b91c1c' : '#111827'};white-space:nowrap;text-align:center;vertical-align:top;">
                                ${escapeHtml(c.dataTerminoFormatted)}
                            </td>
                            <td style="padding:10px 10px;border-bottom:1px solid #e5e7eb;font-family:Arial,Helvetica,sans-serif;font-size:12px;color:#4b5563;text-align:center;vertical-align:top;">
                                ${c.qtdItens}
                            </td>
                        </tr>
                    `;
                })
                .join('');

            milestoneBlocksHtml += `
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;margin-bottom:18px;">
                    <tr>
                        <td bgcolor="${mStyle.bg}" style="background-color:${mStyle.bg};border-left:4px solid ${mStyle.border};border-top:1px solid #e5e7eb;border-right:1px solid #e5e7eb;padding:10px 14px;">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">
                                <tr>
                                    <td style="font-family:Arial,Helvetica,sans-serif;font-size:13px;font-weight:700;color:${mStyle.text};letter-spacing:0.2px;">
                                        ${escapeHtml(getMilestoneLabel(days))} &mdash; ${list.length} ${list.length === 1 ? 'contrato' : 'contratos'}
                                    </td>
                                    <td align="right" style="font-family:Arial,Helvetica,sans-serif;font-size:10px;font-weight:700;text-align:right;white-space:nowrap;">
                                        <span style="display:inline-block;background-color:${mStyle.badgeBg};color:${mStyle.badgeText};padding:3px 8px;border-radius:3px;letter-spacing:0.5px;">${mStyle.tag}</span>
                                    </td>
                                </tr>
                            </table>
                        </td>
                    </tr>
                    <tr>
                        <td style="padding:0;">
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;border:1px solid #e5e7eb;">
                                <thead>
                                    <tr bgcolor="#f3f4f6" style="background-color:#f3f4f6;">
                                        <th width="13%" align="left" style="padding:9px 10px;border-bottom:1px solid #d1d5db;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:0.4px;">Contrato</th>
                                        <th width="29%" align="left" style="padding:9px 10px;border-bottom:1px solid #d1d5db;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:0.4px;">Órgão / UF</th>
                                        <th width="14%" align="left" style="padding:9px 10px;border-bottom:1px solid #d1d5db;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:0.4px;">Edital</th>
                                        <th width="12%" align="left" style="padding:9px 10px;border-bottom:1px solid #d1d5db;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:0.4px;">Tipo</th>
                                        <th width="14%" align="left" style="padding:9px 10px;border-bottom:1px solid #d1d5db;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:0.4px;">Classificação</th>
                                        <th width="11%" align="center" style="padding:9px 10px;border-bottom:1px solid #d1d5db;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:0.4px;text-align:center;">Término</th>
                                        <th width="7%" align="center" style="padding:9px 10px;border-bottom:1px solid #d1d5db;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#374151;text-transform:uppercase;letter-spacing:0.4px;text-align:center;">Itens</th>
                                    </tr>
                                </thead>
                                <tbody>
                                    ${rowsHtml}
                                </tbody>
                            </table>
                        </td>
                    </tr>
                </table>
            `;
        }

        sectionsHtml += `
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;margin-top:24px;">
                <tr>
                    <td bgcolor="${cStyle.headerBg}" style="background-color:${cStyle.headerBg};border-left:5px solid ${cStyle.accent};padding:12px 16px;">
                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">
                            <tr>
                                <td style="font-family:Arial,Helvetica,sans-serif;font-size:15px;font-weight:700;color:#ffffff;letter-spacing:0.3px;">
                                    ${escapeHtml(company.label)} (${companyTotal})
                                </td>
                                <td align="right" style="font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:600;color:#cbd5e1;text-align:right;text-transform:uppercase;letter-spacing:0.5px;">
                                    Itens Arrematados
                                </td>
                            </tr>
                        </table>
                    </td>
                </tr>
                <tr>
                    <td style="padding:16px 0 4px 0;">
                        ${milestoneBlocksHtml}
                    </td>
                </tr>
            </table>
        `;
    }

    return `<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-transitional.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" lang="pt-BR">
<head>
    <meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Aviso de Vencimento de Contratos — Hub Nexomed</title>
    <!--[if gte mso 9]>
    <xml>
        <o:OfficeDocumentSettings>
            <o:AllowPNG/>
            <o:PixelsPerInch>96</o:PixelsPerInch>
        </o:OfficeDocumentSettings>
    </xml>
    <![endif]-->
</head>
<body style="margin:0;padding:0;background-color:#f3f4f6;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
    <!-- Preheader invisivel para previa no Outlook e Gmail -->
    <div style="display:none;max-height:0;overflow:hidden;font-size:1px;line-height:1px;color:#f3f4f6;opacity:0;">
        Aviso de vencimento de contratos (${totalContracts} contrato(s))${companiesSummaryText ? ` &mdash; ${escapeHtml(companiesSummaryText)}` : ''} &mdash; Relatório diário de ${escapeHtml(todayFormatted)}.
    </div>

    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f3f4f6" style="width:100%;background-color:#f3f4f6;border-collapse:collapse;">
        <tr>
            <td align="center" style="padding:28px 14px;">
                <!--[if (gte mso 9)|(IE)]>
                <table role="presentation" width="960" align="center" cellpadding="0" cellspacing="0" border="0" style="width:960px;">
                <tr>
                <td>
                <![endif]-->
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="width:100%;max-width:960px;background-color:#ffffff;border:1px solid #e5e7eb;border-collapse:collapse;">

                    <!-- Header Corporativo HUB Nexomed -->
                    <tr>
                        <td bgcolor="#111827" align="center" style="background-color:#111827;padding:24px 32px;border-bottom:4px solid #0097A7;text-align:center;">
                            <img src="${logoUrl}" alt="Nexomed" height="32" style="height:32px;width:auto;display:inline-block;border:0;outline:none;text-decoration:none;" />
                        </td>
                    </tr>

                    <!-- Corpo Principal -->
                    <tr>
                        <td style="padding:32px 32px 24px 32px;font-family:Arial,Helvetica,sans-serif;color:#111827;">

                            <!-- Titulo e Data -->
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">
                                <tr>
                                    <td style="padding-bottom:6px;font-family:Arial,Helvetica,sans-serif;font-size:11px;font-weight:700;color:#0097A7;text-transform:uppercase;letter-spacing:1px;">
                                        Hub Nexomed &bull; Itens Arrematados
                                    </td>
                                </tr>
                                <tr>
                                    <td style="padding-bottom:6px;font-family:Arial,Helvetica,sans-serif;font-size:22px;font-weight:700;color:#111827;line-height:1.3;">
                                        Aviso de Vencimento de Contratos
                                    </td>
                                </tr>
                                <tr>
                                    <td style="padding-bottom:20px;font-family:Arial,Helvetica,sans-serif;font-size:13px;color:#6b7280;">
                                        Monitoramento diário de vigência &bull; Referência: <strong style="color:#374151;">${escapeHtml(todayFormatted)}</strong>
                                    </td>
                                </tr>
                            </table>

                            <!-- Texto Introdutorio -->
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">
                                <tr>
                                    <td style="padding-bottom:14px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#374151;">
                                        Olá, equipe,
                                    </td>
                                </tr>
                                <tr>
                                    <td style="padding-bottom:18px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.6;color:#374151;">
                                        Informamos que os contratos listados abaixo estão próximos da data de término de sua vigência. Pedimos a gentileza de avaliarem as providências necessárias junto às áreas responsáveis:
                                    </td>
                                </tr>
                            </table>

                            <!-- Checklist de Providencias Recomendadas -->
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f8fafc" style="width:100%;background-color:#f8fafc;border:1px solid #e2e8f0;border-left:4px solid #0097A7;border-collapse:collapse;margin-bottom:22px;">
                                <tr>
                                    <td style="padding:14px 16px 6px 16px;font-family:Arial,Helvetica,sans-serif;font-size:12px;font-weight:700;color:#0f172a;text-transform:uppercase;letter-spacing:0.5px;">
                                        Pontos de atenção recomendados
                                    </td>
                                </tr>
                                <tr>
                                    <td style="padding:4px 16px 14px 16px;">
                                        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;">
                                            <tr>
                                                <td width="50%" valign="top" style="padding:3px 10px 3px 0;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#334155;">
                                                    &bull; Renovação ou aditivo contratual<br />
                                                    &bull; Reajuste de preço<br />
                                                    &bull; Cobrança de empenhos / AF
                                                </td>
                                                <td width="50%" valign="top" style="padding:3px 0 3px 10px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.5;color:#334155;">
                                                    &bull; Faturamentos pendentes e notas em atraso<br />
                                                    &bull; Recolhimento de materiais em comodato / consignado<br />
                                                    &bull; Encerramento do vínculo contratual
                                                </td>
                                            </tr>
                                        </table>
                                    </td>
                                </tr>
                            </table>

                            <!-- Faixa de Resumo KPI (Outlook-safe table) -->
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;margin-bottom:8px;">
                                <tr>
                                    ${kpiCellsHtml}
                                </tr>
                            </table>

                            <!-- Blocos por Empresa e Faixas de Vencimento -->
                            ${sectionsHtml}

                            <!-- Observacao Final e Assinatura -->
                            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:collapse;border-top:1px solid #e5e7eb;margin-top:20px;">
                                <tr>
                                    <td style="padding-top:18px;font-family:Arial,Helvetica,sans-serif;font-size:13px;line-height:1.6;color:#4b5563;">
                                        Este aviso tem como objetivo apoiar o acompanhamento contínuo dos prazos contratuais. Mesmo que já exista alguma tratativa em andamento, mantenha o acompanhamento e o status atualizados junto às áreas responsáveis até a conclusão de todas as pendências.
                                    </td>
                                </tr>
                                <tr>
                                    <td style="padding-top:16px;font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.5;color:#111827;">
                                        Atenciosamente,<br />
                                        <strong style="color:#00838F;">Hub Nexomed</strong>
                                    </td>
                                </tr>
                            </table>

                        </td>
                    </tr>

                    <!-- Rodape Corporativo -->
                    <tr>
                        <td bgcolor="#f9fafb" align="center" style="background-color:#f9fafb;padding:20px 32px;border-top:1px solid #e5e7eb;text-align:center;font-family:Arial,Helvetica,sans-serif;font-size:12px;line-height:1.5;color:#6b7280;">
                            &copy; ${year} Nexomed. Todos os direitos reservados.<br />
                            Esta é uma mensagem automática gerada pelo Hub Nexomed. Por favor, não responda a este e-mail.
                        </td>
                    </tr>

                </table>
                <!--[if (gte mso 9)|(IE)]>
                </td>
                </tr>
                </table>
                <![endif]-->
            </td>
        </tr>
    </table>
</body>
</html>`
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join('\n');
}

async function getAuthorizedRecipientGroups(pool = pgPool) {
    const query = `
        SELECT
            TRIM(u.email) AS email,
            BOOL_OR(
                UPPER(TRIM(r.name)) = 'ADMIN'
                OR r.permissions->>'canViewLC' = 'true'
            ) AS can_view_lc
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
        GROUP BY TRIM(u.email)
        ORDER BY 1 ASC
    `;
    const res = await pool.query(query, [CONTRACT_EXPIRY_ALERT_PERMISSION]);
    const withLinks = [];
    const withoutLinks = [];
    for (const row of res.rows) {
        if (row.can_view_lc) withLinks.push(row.email);
        else withoutLinks.push(row.email);
    }
    return { withLinks, withoutLinks };
}

async function getAuthorizedRecipients(pool = pgPool) {
    const { withLinks, withoutLinks } = await getAuthorizedRecipientGroups(pool);
    return [...withLinks, ...withoutLinks].sort();
}

async function runItensArrematadosCronLogic(options = {}) {
    const pool = options.pool || pgPool;
    const transporter = options.transporter || createDefaultTransporter();
    const force = Boolean(options.force);
    const dryRun = Boolean(options.dryRun);
    const testEmail = typeof options.testEmail === 'string' && options.testEmail.trim() ? options.testEmail.trim() : null;
    const milestones = options.milestones || MILESTONES;
    const todayParts = getTodayInSaoPaulo(options.referenceDate || new Date());
    // notifications.action tem limite VARCHAR(20): 'VENC_YYYY-MM-DD' = 15 chars
    const actionId = `VENC_${todayParts.iso}`;

    if (!force && !dryRun && !testEmail) {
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
    const recipientGroups = await getAuthorizedRecipientGroups(pool);
    const authorizedRecipients = [...recipientGroups.withLinks, ...recipientGroups.withoutLinks].sort();

    if (dryRun) {
        const previewHtml = buildEmailHtml(groupedByCompany, todayParts.formatted, milestones, {
            includeContractLinks: options.includeContractLinks !== false
        });
        console.log(
            `[Itens Arrematados Cron][DRY-RUN] ${totalContracts} contrato(s) encontrado(s) em ${todayParts.formatted}. Destinatários elegíveis: ${authorizedRecipients.length} (com links=${recipientGroups.withLinks.length}, sem links=${recipientGroups.withoutLinks.length}).`
        );
        return {
            dateIso: todayParts.iso,
            actionId,
            skipped: false,
            dryRun: true,
            totalContracts,
            groupedByCompany,
            notificationMsg,
            emailHtml: previewHtml,
            notified: false,
            emailed: false,
            recipients: authorizedRecipients,
            recipientsWithLinks: recipientGroups.withLinks,
            recipientsWithoutLinks: recipientGroups.withoutLinks
        };
    }

    // Em modo --test-email nao grava notificacao no banco para nao poluir o sininho de producao
    let inserted = false;
    if (!testEmail) {
        // Persistencia atomica da notificacao + pg_notify para atualizar o sininho no Web Dyno via SSE
        const client = await pool.connect();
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
    }

    // Resolucao segura de destinatarios de e-mail por ambiente e permissao canViewLC
    const isProductionOrE2E = process.env.NODE_ENV === 'production' || process.env.HUB_E2E === '1';
    const dispatchBatches = [];

    if (testEmail) {
        const testList = testEmail
            .split(',')
            .map((e) => e.trim())
            .filter(Boolean);
        const withLinksFlag = options.includeContractLinks !== false;
        if (testList.length > 0) {
            dispatchBatches.push({ recipients: testList, includeContractLinks: withLinksFlag });
        }
        console.log(
            `[Itens Arrematados Cron][TEST-EMAIL] Modo validação: enviando exclusivamente para ${testList.join(', ')} (links=${withLinksFlag}, sininho não alterado).`
        );
    } else if (isProductionOrE2E) {
        if (recipientGroups.withLinks.length > 0) {
            dispatchBatches.push({ recipients: recipientGroups.withLinks, includeContractLinks: true });
        }
        if (recipientGroups.withoutLinks.length > 0) {
            dispatchBatches.push({ recipients: recipientGroups.withoutLinks, includeContractLinks: false });
        }
    } else if (process.env.ALERTAS_IA_TEST_EMAIL && process.env.ALERTAS_IA_TEST_EMAIL.trim()) {
        const envList = process.env.ALERTAS_IA_TEST_EMAIL
            .split(',')
            .map((e) => e.trim())
            .filter(Boolean);
        if (envList.length > 0) {
            dispatchBatches.push({
                recipients: envList,
                includeContractLinks: options.includeContractLinks !== false
            });
        }
        console.log(`[Itens Arrematados Cron] Ambiente não-produção: redirecionando envio para ALERTAS_IA_TEST_EMAIL (${envList.length} destinatário(s)).`);
    } else {
        console.log(`[Itens Arrematados Cron] Ambiente não-produção sem ALERTAS_IA_TEST_EMAIL: envio SMTP pulado com segurança (${authorizedRecipients.length} destinatário(s) elegível(is) no RBAC).`);
    }

    let emailed = false;
    const mailInfos = [];
    const recipientsSent = [];

    for (const batch of dispatchBatches) {
        const mailOptions = buildMailOptions({
            to: batch.recipients,
            groupedByCompany,
            todayFormatted: todayParts.formatted,
            milestones,
            includeContractLinks: batch.includeContractLinks
        });
        const info = await transporter.sendMail(mailOptions);
        mailInfos.push(info);
        const acceptedCount = Array.isArray(info?.accepted) ? info.accepted.length : batch.recipients.length;
        const rejectedCount = Array.isArray(info?.rejected) ? info.rejected.length : 0;
        if (acceptedCount > 0) {
            emailed = true;
            recipientsSent.push(...batch.recipients);
        }
        console.log(
            `[Itens Arrematados Cron] Resposta SMTP (links=${batch.includeContractLinks}): messageId=${info?.messageId || '-'}, aceitos=${acceptedCount}, rejeitados=${rejectedCount}, resposta="${info?.response || '-'}".`
        );
    }

    if (dispatchBatches.length === 0 && isProductionOrE2E) {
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
        mailInfo: mailInfos[0] || null,
        mailInfos,
        recipients: recipientsSent,
        recipientsWithLinks: dispatchBatches.filter((b) => b.includeContractLinks).flatMap((b) => b.recipients),
        recipientsWithoutLinks: dispatchBatches.filter((b) => !b.includeContractLinks).flatMap((b) => b.recipients)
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
    buildContractUrl,
    buildEmailSubject,
    buildEmailText,
    buildEmailHtml,
    buildMailOptions,
    getAuthorizedRecipientGroups,
    getAuthorizedRecipients,
    runItensArrematadosCronLogic,
    initItensArrematadosCron
};
