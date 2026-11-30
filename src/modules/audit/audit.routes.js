import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../config/db.js';
import { requirePermission } from '../../middleware/auth.js';
import { asyncHandler, validateQuery } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';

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
