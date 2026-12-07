const express = require('express');
const router = express.Router();
const pgPool = require('../db/pgConnection');
const { authMiddleware } = require('../middleware/authMiddleware');
const { getPermissionsForRole, hasContractExpiryAlertPermission } = require('../middleware/rbac');
const eventBus = require('../services/eventBus');

// Middleware global para todas as rotas de notificação
router.use(authMiddleware);

// Helpers
const allowedRoles = ['ADMIN', 'LC1', 'LC2', 'LC3', 'LC4'];
const CONTRACT_EXPIRY_MODULE = 'ITENS_ARREMATADOS_VENCIMENTO';

function getNotificationAccess(role) {
    const hasStandardAccess = allowedRoles.includes(role);
    const hasContractAlerts = hasContractExpiryAlertPermission(role, getPermissionsForRole(role));
    return {
        hasStandardAccess,
        hasContractAlerts,
        canAccess: hasStandardAccess || hasContractAlerts
    };
}

function buildVisibilityClause(access) {
    const standardClause = `(
        n.module != 'COBRANCA'
        OR n.created_by = $1
        OR (SELECT email FROM users WHERE id = $1) = 'davi.almeida@iebtinnovation.com'
    )`;

    if (access.hasStandardAccess && access.hasContractAlerts) {
        return `(n.module = '${CONTRACT_EXPIRY_MODULE}' OR ${standardClause})`;
    }
    if (access.hasStandardAccess) {
        return `(n.module != '${CONTRACT_EXPIRY_MODULE}' AND ${standardClause})`;
    }
    if (access.hasContractAlerts) {
        return `(n.module = '${CONTRACT_EXPIRY_MODULE}')`;
    }
    return '(FALSE)';
}

// GET /api/notifications/stream (Server-Sent Events)
router.get('/stream', async (req, res) => {
    const userId = req.user.id;
    const userRole = req.user.role;
    const access = getNotificationAccess(userRole);

    if (!access.canAccess) {
        return res.status(403).json({ error: 'Acesso negado' });
    }

    // Configura os cabeçalhos para SSE
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders(); // Envia os cabeçalhos imediatamente

    // Função que busca as notificações do banco e envia para o cliente
    const sendNotifications = async () => {
        try {
            const liveAccess = getNotificationAccess(userRole);
            const whereClause = buildVisibilityClause(liveAccess);
            const query = `
                SELECT 
                    n.id, 
                    n.module, 
                    n.action, 
                    n.message, 
                    n.created_at,
                    u.nome as created_by_name,
                    u.avatar_url,
                    CASE WHEN nr.notification_id IS NULL THEN false ELSE true END as is_read
                FROM notifications n
                LEFT JOIN users u ON n.created_by = u.id
                LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $1
                WHERE ${whereClause}
                ORDER BY n.created_at DESC
                LIMIT 50
            `;
            const result = await pgPool.query(query, [userId]);
            res.write(`data: ${JSON.stringify(result.rows)}\n\n`);
        } catch (err) {
            console.error('Erro no SSE:', err);
        }
    };

    // Envia o estado inicial imediatamente
    await sendNotifications();

    // Registra um listener específico para esta conexão
    const listener = (targetUserId) => {
        // Se targetUserId não for informado (broadcast global) ou se for pra esse usuário específico
        if (!targetUserId || targetUserId === userId) {
            sendNotifications();
        }
    };

    eventBus.on('refresh', listener);

    // Quando o cliente fechar a conexão, removemos o listener da memória
    req.on('close', () => {
        eventBus.off('refresh', listener);
    });
});

// GET /api/notifications
// Retorna as notificações mais recentes para os perfis permitidos
router.get('/', async (req, res) => {
    try {
        const userId = req.user.id;
        const userRole = req.user.role;
        const access = getNotificationAccess(userRole);

        if (!access.canAccess) {
            return res.json([]); // Retorna vazio se não tiver acesso
        }

        const whereClause = buildVisibilityClause(access);
        const query = `
            SELECT 
                n.id, 
                n.module, 
                n.action, 
                n.message, 
                n.created_at,
                u.nome as created_by_name,
                u.avatar_url,
                CASE WHEN nr.notification_id IS NULL THEN false ELSE true END as is_read
            FROM notifications n
            LEFT JOIN users u ON n.created_by = u.id
            LEFT JOIN notification_reads nr ON nr.notification_id = n.id AND nr.user_id = $1
            WHERE ${whereClause}
            ORDER BY n.created_at DESC
            LIMIT 50
        `;

        const result = await pgPool.query(query, [userId]);
        res.json(result.rows);
    } catch (err) {
        console.error('Erro ao buscar notificações:', err);
        res.status(500).json({ error: 'Erro ao buscar notificações' });
    }
});

// POST /api/notifications/read
// Marca uma ou todas as notificações como lidas
router.post('/read', async (req, res) => {
    try {
        const userId = req.user.id;
        const userRole = req.user.role;
        const { notificationId, markAll } = req.body;
        const access = getNotificationAccess(userRole);

        if (!access.canAccess) {
            return res.status(403).json({ error: 'Acesso negado' });
        }

        const whereClause = buildVisibilityClause(access);

        if (markAll) {
            // Pega apenas as notificações visíveis ao usuário que ainda não foram lidas
            const unreadQuery = `
                SELECT n.id FROM notifications n
                WHERE ${whereClause}
                  AND n.id NOT IN (SELECT notification_id FROM notification_reads WHERE user_id = $1)
            `;
            const unreadResult = await pgPool.query(unreadQuery, [userId]);
            
            if (unreadResult.rows.length > 0) {
                // Prepara os valores para um batch insert
                const values = unreadResult.rows.map((_, i) => `($1, $${i + 2})`).join(', ');
                const params = [userId, ...unreadResult.rows.map(row => row.id)];
                
                await pgPool.query(`
                    INSERT INTO notification_reads (user_id, notification_id)
                    VALUES ${values}
                    ON CONFLICT (user_id, notification_id) DO NOTHING
                `, params);
                
                // Emite evento para os devices do usuário atualizarem o estado
                eventBus.emit('refresh', userId);
            }
            return res.json({ success: true, message: 'Todas marcadas como lidas' });
        }

        if (notificationId) {
            const visibleCheck = await pgPool.query(
                `SELECT n.id FROM notifications n WHERE n.id = $2 AND ${whereClause}`,
                [userId, notificationId]
            );
            if (visibleCheck.rows.length === 0) {
                return res.status(404).json({ error: 'Notificação não encontrada ou sem permissão.' });
            }

            await pgPool.query(`
                INSERT INTO notification_reads (user_id, notification_id)
                VALUES ($1, $2)
                ON CONFLICT (user_id, notification_id) DO NOTHING
            `, [userId, notificationId]);
            
            // Emite evento para os devices do usuário atualizarem o estado
            eventBus.emit('refresh', userId);
            return res.json({ success: true });
        }

        res.status(400).json({ error: 'Parâmetros inválidos' });
    } catch (err) {
        console.error('Erro ao marcar como lida:', err);
        res.status(500).json({ error: 'Erro ao processar' });
    }
});

module.exports = router;
