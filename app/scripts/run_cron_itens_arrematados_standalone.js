require('dotenv').config();
const pgPool = require('../db/pgConnection');
const { runItensArrematadosCronLogic } = require('../services/cron_itens_arrematados');

const args = new Set(process.argv.slice(2));
const dryRun = args.has('--dry-run');
const force = args.has('--force');

console.log(
    `[Heroku Scheduler] Iniciando verificação diária de vencimento de contratos (Itens Arrematados)${dryRun ? ' [DRY-RUN]' : ''}${force ? ' [FORCE]' : ''}...`
);

// Roda diariamente (Seg-Dom) às 08:00 BRT (11:00 UTC no Heroku Scheduler).
runItensArrematadosCronLogic({ dryRun, force })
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
