import { Router } from 'express';
import { pool } from '../../config/db.js';
import { requirePermission } from '../../middleware/auth.js';
import { asyncHandler } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';

export const auditRouter = Router();

auditRouter.get(
  '/audit-logs',
  requirePermission('audit:view'),
  asyncHandler(async (req, res) => {
    const where = [];
    const params = [];

    if (req.query.action) {
      where.push('action = ?');
      params.push(String(req.query.action));
    }
    if (req.query.actor_user_id) {
      where.push('actor_user_id = ?');
      params.push(Number(req.query.actor_user_id));
    }
    if (req.query.entity_type) {
      where.push('entity_type = ?');
      params.push(String(req.query.entity_type));
    }
    if (req.query.entity_id) {
      where.push('entity_id = ?');
      params.push(Number(req.query.entity_id));
    }
    if (req.query.office_id) {
      where.push('office_id = ?');
      params.push(Number(req.query.office_id));
    }
    if (req.query.from) {
      where.push('occurred_at >= ?');
      params.push(new Date(String(req.query.from)));
    }
    if (req.query.to) {
      where.push('occurred_at <= ?');
      params.push(new Date(String(req.query.to)));
    }

    const limit = Math.min(Number(req.query.limit || 100), 500);
    const offset = Math.max(Number(req.query.offset || 0), 0);
    const [rows] = await pool.query(
      `SELECT * FROM audit_logs
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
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
