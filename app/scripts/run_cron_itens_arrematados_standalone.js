require('dotenv').config();
const pgPool = require('../db/pgConnection');
const { runItensArrematadosCronLogic } = require('../services/cron_itens_arrematados');

const rawArgs = process.argv.slice(2);
const dryRun = rawArgs.includes('--dry-run');
const force = rawArgs.includes('--force');
const includeContractLinks = !rawArgs.includes('--no-links');

const getArgValue = (prefix) => {
    const entry = rawArgs.find((a) => a.startsWith(prefix));
    return entry ? entry.slice(prefix.length).trim() : null;
};

const testEmail = getArgValue('--test-email=');
const dateArg = getArgValue('--date=');

let referenceDate;
if (dateArg) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateArg)) {
        console.error(`[Heroku Scheduler] Parâmetro --date inválido: "${dateArg}". Use o formato YYYY-MM-DD.`);
        process.exit(1);
    }
    referenceDate = new Date(`${dateArg}T12:00:00Z`);
}

console.log(
    `[Heroku Scheduler] Iniciando verificação diária de vencimento de contratos (Itens Arrematados)${dryRun ? ' [DRY-RUN]' : ''}${force ? ' [FORCE]' : ''}${testEmail ? ' [TEST-EMAIL]' : ''}${dateArg ? ` [DATE=${dateArg}]` : ''}...`
);

// Roda diariamente (Seg-Dom) às 08:00 BRT (11:00 UTC no Heroku Scheduler).
runItensArrematadosCronLogic({ dryRun, force, testEmail, referenceDate, includeContractLinks })
    .then((result) => {
        console.log(
            `[Heroku Scheduler] Concluído: data=${result.dateIso}, contratos=${result.totalContracts}, notificado=${result.notified}, email=${result.emailed}, ignorado=${result.skipped}.`
        );
        return pgPool.end().then(() => process.exit(0));
    })
    .catch((err) => {
        console.error('[Heroku Scheduler] Erro ao executar alerta de Itens Arrematados:', err);
        return pgPool.end().catch(() => {}).finally(() => process.exit(1));
    });
