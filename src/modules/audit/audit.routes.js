import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../config/db.js';
import { hasAnyPermission, requireAuth, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, validateQuery } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';
import { forbidden } from '../../utils/errors.js';

export const auditRouter = Router();

const auditQuerySchema = z.object({
  action: z.string().trim().max(80).optional(),
  actor_user_id: z.coerce.number().int().positive().optional(),
  entity_type: z.string().trim().max(40).optional(),
  entity_id: z.coerce.number().int().positive().optional(),
  office_id: z.coerce.number().int().positive().optional(),
  from: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  to: z.string().datetime({ offset: true }).or(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

auditRouter.get(
  '/audit-logs',
  requirePermission('audit:view'),
  validateQuery(auditQuerySchema),
  asyncHandler(async (req, res) => {
    const q = req.validatedQuery;
    const where = [];
    const params = [];

    if (q.action) {
      where.push('action = ?');
      params.push(q.action);
    }
    if (q.actor_user_id) {
      where.push('actor_user_id = ?');
      params.push(q.actor_user_id);
    }
    if (q.entity_type) {
      where.push('entity_type = ?');
      params.push(q.entity_type);
    }
    if (q.entity_id) {
      where.push('entity_id = ?');
      params.push(q.entity_id);
    }
    if (q.office_id) {
      where.push('office_id = ?');
      params.push(q.office_id);
    }
    if (q.from) {
      where.push('occurred_at >= ?');
      params.push(new Date(q.from));
    }
    if (q.to) {
      where.push('occurred_at <= ?');
      params.push(new Date(q.to));
    }

    const [rows] = await pool.query(
      `SELECT * FROM audit_logs
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, q.limit, q.offset]
    );
    res.json({ logs: rows });
  })
);

auditRouter.post(
  '/system/cleanup-expired',
  requirePermission('system:manage'),
  asyncHandler(async (req, res) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const [sessDel] = await pool.execute('DELETE FROM sessions WHERE expires <= ?', [nowSec]);
    const [draftDel] = await pool.execute('DELETE FROM drafts WHERE expires_at <= UTC_TIMESTAMP(3)');
    const [idemDel] = await pool.execute('DELETE FROM idempotency_keys WHERE expires_at <= UTC_TIMESTAMP(3)');
    const [tokDel] = await pool.execute(
      'DELETE FROM account_tokens WHERE expires_at <= UTC_TIMESTAMP(3) AND used_at IS NULL'
    );

    const summary = {
      sessions_deleted: sessDel.affectedRows,
      drafts_deleted: draftDel.affectedRows,
      idempotency_keys_deleted: idemDel.affectedRows,
      expired_tokens_deleted: tokDel.affectedRows,
    };

    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'system_cleanup_expired',
      req,
      details: summary,
    });

    res.json(summary);
  })
);

const itDashboardQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).default(0),
});

auditRouter.get(
  '/admin/dashboard/it',
  requireAuth,
  validateQuery(itDashboardQuerySchema),
  asyncHandler(async (req, res, next) => {
    if (!hasAnyPermission(req.user, ['system:manage', 'audit:view'])) {
      return next(forbidden('Requires system:manage or audit:view'));
    }
    const { limit, offset } = req.validatedQuery;
    const nowSec = Math.floor(Date.now() / 1000);

    const [userStats] = await pool.query(
      'SELECT user_type, status, COUNT(*) AS count FROM users GROUP BY user_type, status'
    );
    const [mfaStats] = await pool.query(
      "SELECT mfa_enabled, COUNT(*) AS count FROM users WHERE user_type = 'staff' AND status = 'active' GROUP BY mfa_enabled"
    );
    const [sessCount] = await pool.query('SELECT COUNT(*) AS active_sessions FROM sessions WHERE expires > ?', [nowSec]);
    const [recentSecurityEvents] = await pool.query(
      `SELECT id, occurred_at, actor_user_id, actor_role, action, entity_type, entity_id, office_id, ip_address, details
       FROM audit_logs
       WHERE action IN ('login_failed', 'mfa_failed', 'permission_grant_created', 'permission_grant_revoked', 'user_status_changed', 'user_mfa_reset', 'user_sessions_revoked')
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      [limit, offset]
    );

    res.json({
      user_stats: userStats,
      staff_mfa_stats: mfaStats,
      active_sessions: Number(sessCount[0]?.active_sessions || 0),
      recent_security_events: recentSecurityEvents,
    });
  })
);
