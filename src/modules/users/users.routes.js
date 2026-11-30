import crypto from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { requirePermission } from '../../middleware/auth.js';
import { revokeUserSessions } from '../../middleware/session.js';
import { asyncHandler, validateBody, validateParams, validateQuery } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';

export const usersRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });
const roleAssignParam = z.object({
  id: z.coerce.number().int().positive(),
  assignmentId: z.coerce.number().int().positive(),
});
const grantParam = z.object({
  id: z.coerce.number().int().positive(),
  grantId: z.coerce.number().int().positive(),
});

const createUserSchema = z.object({
  user_type: z.enum(['staff', 'participant']).default('staff'),
  login_id: z.string().trim().min(3).max(190),
  email: z.string().trim().email().max(190).nullable().optional(),
  phone: z.string().trim().max(30).nullable().optional(),
  full_name: z.string().trim().min(2).max(190),
  preferred_language: z.enum(['om', 'en', 'am']).default('en'),
  primary_office_id: z.number().int().positive().nullable().optional(),
  roles: z
    .array(
      z.object({
        role_code: z.string().trim().min(2).max(40),
        office_id: z.number().int().positive().nullable().optional(),
        scope_location_id: z.number().int().positive().nullable().optional(),
      })
    )
    .min(1),
});

const addRoleSchema = z.object({
  role_code: z.string().trim().min(2).max(40),
  office_id: z.number().int().positive().nullable().optional(),
  scope_location_id: z.number().int().positive().nullable().optional(),
});

const grantPermissionSchema = z.object({
  permission_code: z.string().trim().min(2).max(60),
  office_id: z.number().int().positive().nullable().optional(),
  reason: z.string().trim().min(5, 'A clear reason is required for extra permission grants').max(255),
});

const statusSchema = z.object({
  status: z.enum(['active', 'locked', 'disabled']),
  reason: z.string().trim().min(3).max(255).optional(),
});

const listUsersQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  status: z.enum(['invited', 'active', 'locked', 'disabled']).optional(),
  user_type: z.enum(['staff', 'participant']).optional(),
  q: z.string().trim().max(100).optional(),
});

async function assertOfficesAndLocationsExist(conn, officeIds, locationIds) {
  const uniqueOffices = [...new Set(officeIds.filter((id) => id != null))];
  if (uniqueOffices.length) {
    const [oRows] = await conn.query('SELECT id FROM offices WHERE id IN (?)', [uniqueOffices]);
    if (oRows.length !== uniqueOffices.length) {
      throw badRequest('INVALID_OFFICE', 'One or more referenced office_id values do not exist');
    }
  }
  const uniqueLocs = [...new Set(locationIds.filter((id) => id != null))];
  if (uniqueLocs.length) {
    const [lRows] = await conn.query('SELECT id FROM locations WHERE id IN (?)', [uniqueLocs]);
    if (lRows.length !== uniqueLocs.length) {
      throw badRequest('INVALID_LOCATION', 'One or more referenced scope_location_id values do not exist');
    }
  }
}

usersRouter.get(
  '/users',
  requirePermission('user:manage'),
  validateQuery(listUsersQuerySchema),
  asyncHandler(async (req, res) => {
    const { limit, offset, status, user_type, q } = req.validatedQuery;
    const where = [];
    const params = [];
    if (status) {
      where.push('status = ?');
      params.push(status);
    }
    if (user_type) {
      where.push('user_type = ?');
      params.push(user_type);
    }
    if (q) {
      const like = `%${q}%`;
      where.push('(login_id LIKE ? OR full_name LIKE ? OR email LIKE ?)');
      params.push(like, like, like);
    }
    const [users] = await pool.query(
      `SELECT id, user_uuid, user_type, login_id, email, phone, full_name, preferred_language,
              status, mfa_enabled, primary_office_id, last_login_at, created_at
       FROM users
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    const userIds = users.map((u) => u.id);
    let rolesByUser = new Map();
    let grantsByUser = new Map();

    if (userIds.length) {
      const [roleRows] = await pool.query(
        `SELECT ur.id, ur.user_id, r.code AS role_code, ur.office_id, ur.scope_location_id
         FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id IN (?)`,
        [userIds]
      );
      for (const r of roleRows) {
        if (!rolesByUser.has(r.user_id)) rolesByUser.set(r.user_id, []);
        rolesByUser.get(r.user_id).push(r);
      }

      const [grantRows] = await pool.query(
        `SELECT upg.id, upg.user_id, p.code AS permission_code, upg.office_id, upg.reason, upg.granted_at, upg.revoked_at
         FROM user_permission_grants upg JOIN permissions p ON p.id = upg.permission_id
         WHERE upg.user_id IN (?) AND upg.revoked_at IS NULL`,
        [userIds]
      );
      for (const g of grantRows) {
        if (!grantsByUser.has(g.user_id)) grantsByUser.set(g.user_id, []);
        grantsByUser.get(g.user_id).push(g);
      }
    }

    res.json({
      users: users.map((u) => ({
        ...u,
        mfa_enabled: Boolean(u.mfa_enabled),
        roles: rolesByUser.get(u.id) || [],
        grants: grantsByUser.get(u.id) || [],
      })),
    });
  })
);

usersRouter.post(
  '/users',
  requirePermission('user:manage'),
  validateBody(createUserSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const rawActivationToken = randomToken(32);

    const result = await withTransaction(async (conn) => {
      const [dup] = await conn.query('SELECT id FROM users WHERE login_id = ?', [d.login_id]);
      if (dup.length) throw conflict('LOGIN_ID_EXISTS', 'A user with this login_id already exists');

      const [roleRows] = await conn.query('SELECT id, code FROM roles');
      const roleMap = new Map(roleRows.map((r) => [r.code, r.id]));
      for (const r of d.roles) {
        if (!roleMap.has(r.role_code)) throw badRequest('UNKNOWN_ROLE', `Unknown role: ${r.role_code}`);
      }
      await assertOfficesAndLocationsExist(
        conn,
        [d.primary_office_id, ...d.roles.map((r) => r.office_id)],
        d.roles.map((r) => r.scope_location_id)
      );

      const [uRes] = await conn.execute(
        `INSERT INTO users (user_uuid, user_type, login_id, email, phone, full_name, preferred_language,
                            status, primary_office_id, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'invited', ?, ?)`,
        [
          crypto.randomUUID(),
          d.user_type,
          d.login_id,
          d.email ?? null,
          d.phone ?? null,
          d.full_name,
          d.preferred_language,
          d.primary_office_id ?? null,
          req.user.id,
        ]
      );

      for (const r of d.roles) {
        await conn.execute(
          `INSERT INTO user_roles (user_id, role_id, office_id, scope_location_id, granted_by)
           VALUES (?, ?, ?, ?, ?)`,
          [uRes.insertId, roleMap.get(r.role_code), r.office_id ?? null, r.scope_location_id ?? null, req.user.id]
        );
      }

      await conn.execute(
        `INSERT INTO account_tokens (user_id, purpose, token_hash, expires_at, created_by)
         VALUES (?, 'activation', ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 72 HOUR), ?)`,
        [uRes.insertId, sha256(rawActivationToken), req.user.id]
      );

      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'user_created',
        entityType: 'user',
        entityId: uRes.insertId,
        officeId: d.primary_office_id ?? null,
        req,
        details: { user_type: d.user_type, roles: d.roles.map((r) => r.role_code) },
      });

      return uRes.insertId;
    });

    res.status(201).json({
      user_id: result,
      status: 'invited',
      activation_token: rawActivationToken,
    });
  })
);

usersRouter.post(
  '/users/:id/roles',
  requirePermission('user:manage'),
  validateParams(idParam),
  validateBody(addRoleSchema),
  asyncHandler(async (req, res) => {
    const [u] = await pool.query('SELECT id FROM users WHERE id = ?', [req.params.id]);
    if (!u.length) throw notFound('User not found');
    const [roles] = await pool.query('SELECT id FROM roles WHERE code = ?', [req.body.role_code]);
    if (!roles.length) throw badRequest('UNKNOWN_ROLE', `Unknown role: ${req.body.role_code}`);
    await assertOfficesAndLocationsExist(pool, [req.body.office_id], [req.body.scope_location_id]);

    const [ins] = await pool.execute(
      `INSERT INTO user_roles (user_id, role_id, office_id, scope_location_id, granted_by)
       VALUES (?, ?, ?, ?, ?)`,
      [req.params.id, roles[0].id, req.body.office_id ?? null, req.body.scope_location_id ?? null, req.user.id]
    );

    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'user_role_assigned',
      entityType: 'user',
      entityId: req.params.id,
      officeId: req.body.office_id ?? null,
      req,
      details: { role_code: req.body.role_code },
    });
    res.status(201).json({ assignment_id: ins.insertId });
  })
);

usersRouter.delete(
  '/users/:id/roles/:assignmentId',
  requirePermission('user:manage'),
  validateParams(roleAssignParam),
  asyncHandler(async (req, res) => {
    const [del] = await pool.execute('DELETE FROM user_roles WHERE id = ? AND user_id = ?', [
      req.params.assignmentId,
      req.params.id,
    ]);
    if (!del.affectedRows) throw notFound('Role assignment not found');
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'user_role_removed',
      entityType: 'user',
      entityId: req.params.id,
      req,
      details: { assignment_id: req.params.assignmentId },
    });
    res.json({ ok: true });
  })
);

// Explicit extra authority grant (e.g. granting an IT admin a specific permission with mandatory reason + audit log)
usersRouter.post(
  '/users/:id/grants',
  requirePermission('user:manage'),
  validateParams(idParam),
  validateBody(grantPermissionSchema),
  asyncHandler(async (req, res) => {
    const [u] = await pool.query('SELECT id FROM users WHERE id = ?', [req.params.id]);
    if (!u.length) throw notFound('User not found');
    const [perms] = await pool.query('SELECT id FROM permissions WHERE code = ?', [req.body.permission_code]);
    if (!perms.length) throw badRequest('UNKNOWN_PERMISSION', `Unknown permission: ${req.body.permission_code}`);

    const [ins] = await pool.execute(
      `INSERT INTO user_permission_grants (user_id, permission_id, office_id, reason, granted_by)
       VALUES (?, ?, ?, ?, ?)`,
      [req.params.id, perms[0].id, req.body.office_id ?? null, req.body.reason, req.user.id]
    );
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'permission_grant_created',
      entityType: 'user_permission_grant',
      entityId: ins.insertId,
      officeId: req.body.office_id ?? null,
      req,
      details: { target_user_id: req.params.id, permission_code: req.body.permission_code, reason: req.body.reason },
    });
    res.status(201).json({ grant_id: ins.insertId });
  })
);

usersRouter.delete(
  '/users/:id/grants/:grantId',
  requirePermission('user:manage'),
  validateParams(grantParam),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute(
      `UPDATE user_permission_grants
       SET revoked_at = UTC_TIMESTAMP(3), revoked_by = ?
       WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      [req.user.id, req.params.grantId, req.params.id]
    );
    if (!upd.affectedRows) throw notFound('Active permission grant not found');
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'permission_grant_revoked',
      entityType: 'user_permission_grant',
      entityId: req.params.grantId,
      req,
      details: { target_user_id: req.params.id },
    });
    res.json({ ok: true });
  })
);

usersRouter.patch(
  '/users/:id/status',
  requirePermission('user:manage'),
  validateParams(idParam),
  validateBody(statusSchema),
  asyncHandler(async (req, res) => {
    const [u] = await pool.query('SELECT id, status FROM users WHERE id = ?', [req.params.id]);
    if (!u.length) throw notFound('User not found');

    await pool.execute(
      `UPDATE users
       SET status = ?,
           failed_login_count = CASE WHEN ? = 'active' THEN 0 ELSE failed_login_count END,
           locked_until = CASE WHEN ? = 'active' THEN NULL ELSE locked_until END
       WHERE id = ?`,
      [req.body.status, req.body.status, req.body.status, req.params.id]
    );
    if (req.body.status !== 'active') {
      await revokeUserSessions(req.params.id);
    }
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'user_status_changed',
      entityType: 'user',
      entityId: req.params.id,
      req,
      details: { from: u[0].status, to: req.body.status, reason: req.body.reason || null },
    });
    res.json({ id: req.params.id, status: req.body.status });
  })
);

usersRouter.post(
  '/users/:id/mfa-reset',
  requirePermission('user:manage'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute('UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL WHERE id = ?', [
      req.params.id,
    ]);
    if (!upd.affectedRows) throw notFound('User not found');
    await revokeUserSessions(req.params.id);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'user_mfa_reset',
      entityType: 'user',
      entityId: req.params.id,
      req,
    });
    res.json({ ok: true });
  })
);

usersRouter.post(
  '/users/:id/sessions/revoke',
  requirePermission('user:manage'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [u] = await pool.query('SELECT id FROM users WHERE id = ?', [req.params.id]);
    if (!u.length) throw notFound('User not found');
    await revokeUserSessions(req.params.id);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'user_sessions_revoked',
      entityType: 'user',
      entityId: req.params.id,
      req,
    });
    res.json({ ok: true });
  })
);

usersRouter.post(
  '/users/:id/reissue-activation',
  requirePermission('user:manage'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [u] = await pool.query('SELECT id, status FROM users WHERE id = ?', [req.params.id]);
    if (!u.length) throw notFound('User not found');
    if (u[0].status !== 'invited') {
      throw badRequest('USER_NOT_INVITED', 'Activation token can only be reissued for invited accounts');
    }
    const rawToken = randomToken(32);
    await withTransaction(async (conn) => {
      await conn.execute(
        "UPDATE account_tokens SET used_at = UTC_TIMESTAMP(3) WHERE user_id = ? AND purpose = 'activation' AND used_at IS NULL",
        [req.params.id]
      );
      await conn.execute(
        `INSERT INTO account_tokens (user_id, purpose, token_hash, expires_at, created_by)
         VALUES (?, 'activation', ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 72 HOUR), ?)`,
        [req.params.id, sha256(rawToken), req.user.id]
      );
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'activation_token_reissued',
        entityType: 'user',
        entityId: req.params.id,
        req,
      });
    });
    res.status(201).json({ user_id: req.params.id, activation_token: rawToken });
  })
);
