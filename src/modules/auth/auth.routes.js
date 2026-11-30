import crypto from 'node:crypto';
import { Router } from 'express';
import argon2 from 'argon2';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { requireAuth } from '../../middleware/auth.js';
import { revokeUserSessions } from '../../middleware/session.js';
import { asyncHandler, validateBody } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';
import {
  decryptSecret,
  encryptSecret,
  generateTotpSecret,
  randomToken,
  sha256,
  totpUri,
  verifyTotp,
} from '../../utils/crypto.js';
import { AppError, badRequest, conflict, forbidden, unauthorized } from '../../utils/errors.js';

export const authRouter = Router();

const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  skip: () => process.env.NODE_ENV === 'test',
});

const loginSchema = z.object({
  login_id: z.string().trim().min(1).max(190),
  password: z.string().min(1).max(200),
});

const mfaCodeSchema = z.object({
  code: z.string().trim().regex(/^\d{6}$/, 'Enter a 6-digit authenticator code'),
});

const activateSchema = z.object({
  token: z.string().trim().min(10).max(200),
  password: z.string().min(10, 'Password must be at least 10 characters').max(200),
  login_id: z.string().trim().min(3).max(190).optional(),
});

const resetRequestSchema = z.object({
  login_id: z.string().trim().min(1).max(190),
});

const resetConfirmSchema = z.object({
  token: z.string().trim().min(10).max(200),
  password: z.string().min(10, 'Password must be at least 10 characters').max(200),
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1).max(200),
  new_password: z.string().min(10).max(200),
});

const disableMfaSchema = z.object({
  password: z.string().min(1).max(200),
  code: z.string().trim().regex(/^\d{6}$/),
});

async function buildUserPayload(userId) {
  const [users] = await pool.query(
    `SELECT id, user_uuid, user_type, login_id, email, full_name, preferred_language,
            status, mfa_enabled, profile_id, primary_office_id, last_login_at
     FROM users WHERE id = ?`,
    [userId]
  );
  if (!users.length) return null;
  const [roles] = await pool.query(
    `SELECT r.code AS role_code, ur.office_id, ur.scope_location_id
     FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?`,
    [userId]
  );
  const [rolePerms] = await pool.query(
    `SELECT DISTINCT p.code FROM user_roles ur
     JOIN role_permissions rp ON rp.role_id = ur.role_id
     JOIN permissions p ON p.id = rp.permission_id
     WHERE ur.user_id = ?`,
    [userId]
  );
  const [grants] = await pool.query(
    `SELECT DISTINCT p.code FROM user_permission_grants upg
     JOIN permissions p ON p.id = upg.permission_id
     WHERE upg.user_id = ? AND upg.revoked_at IS NULL`,
    [userId]
  );
  const permissions = [...new Set([...rolePerms.map((p) => p.code), ...grants.map((g) => g.code)])];
  return {
    ...users[0],
    mfa_enabled: Boolean(users[0].mfa_enabled),
    roles,
    permissions,
  };
}

authRouter.post(
  '/auth/login',
  authLimiter,
  validateBody(loginSchema),
  asyncHandler(async (req, res) => {
    const { login_id, password } = req.body;
    const [rows] = await pool.query(
      `SELECT id, user_type, login_id, password_hash, status, mfa_enabled,
              failed_login_count, locked_until, primary_office_id
       FROM users WHERE login_id = ?`,
      [login_id]
    );
    if (!rows.length) {
      await writeAuditLog(pool, { action: 'login_failed', req, details: { reason: 'unknown_user' } });
      throw unauthorized('Invalid credentials');
    }

    const user = rows[0];
    if (user.status === 'invited') throw forbidden('Account is not activated yet');
    if (user.status === 'disabled') throw forbidden('Account is disabled');
    if (user.status === 'locked' || (user.locked_until && new Date(user.locked_until) > new Date())) {
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Account is temporarily locked. Try again later or contact an administrator.');
    }
    if (!user.password_hash) throw forbidden('Account password is not set');

    const valid = await argon2.verify(user.password_hash, password);
    if (!valid) {
      const nextCount = Number(user.failed_login_count || 0) + 1;
      const shouldLock = nextCount >= 5;
      await pool.execute(
        `UPDATE users
         SET failed_login_count = ?,
             locked_until = ${shouldLock ? 'DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 15 MINUTE)' : 'NULL'}
         WHERE id = ?`,
        [nextCount, user.id]
      );
      await writeAuditLog(pool, {
        actorUserId: user.id,
        action: 'login_failed',
        entityType: 'user',
        entityId: user.id,
        officeId: user.primary_office_id,
        req,
        details: { locked: shouldLock },
      });
      throw unauthorized('Invalid credentials');
    }

    await pool.execute(
      'UPDATE users SET failed_login_count = 0, locked_until = NULL, last_login_at = UTC_TIMESTAMP(3) WHERE id = ?',
      [user.id]
    );

    if (user.mfa_enabled) {
      await req.regenerateSession({ mfaPendingUserId: user.id, mfaVerified: false });
      await writeAuditLog(pool, {
        actorUserId: user.id,
        action: 'login_mfa_pending',
        entityType: 'user',
        entityId: user.id,
        officeId: user.primary_office_id,
        req,
      });
      return res.json({ mfaRequired: true });
    }

    await req.regenerateSession({ userId: user.id, mfaVerified: true });
    await writeAuditLog(pool, {
      actorUserId: user.id,
      action: 'login',
      entityType: 'user',
      entityId: user.id,
      officeId: user.primary_office_id,
      req,
    });
    const profile = await buildUserPayload(user.id);
    return res.json({ mfaRequired: false, user: profile });
  })
);

authRouter.post(
  '/auth/mfa/verify',
  authLimiter,
  validateBody(mfaCodeSchema),
  asyncHandler(async (req, res) => {
    const pendingId = req.session?.mfaPendingUserId;
    if (!pendingId) throw unauthorized('No MFA verification pending');

    const [rows] = await pool.query(
      `SELECT id, mfa_enabled, mfa_secret_enc, primary_office_id, status, failed_login_count, locked_until
       FROM users WHERE id = ?`,
      [pendingId]
    );
    if (!rows.length || rows[0].status !== 'active' || !rows[0].mfa_enabled || !rows[0].mfa_secret_enc) {
      await req.destroySession();
      throw unauthorized('MFA verification invalid');
    }
    const user = rows[0];
    if (user.locked_until && new Date(user.locked_until) > new Date()) {
      await req.destroySession();
      throw new AppError(423, 'ACCOUNT_LOCKED', 'Account is temporarily locked. Try again later or contact an administrator.');
    }

    const secret = decryptSecret(user.mfa_secret_enc);
    if (!verifyTotp(secret, req.body.code)) {
      const nextCount = Number(user.failed_login_count || 0) + 1;
      const shouldLock = nextCount >= 5;
      await pool.execute(
        `UPDATE users
         SET failed_login_count = ?,
             locked_until = ${shouldLock ? 'DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 15 MINUTE)' : 'NULL'}
         WHERE id = ?`,
        [nextCount, user.id]
      );
      if (shouldLock) {
        await req.destroySession();
      }
      await writeAuditLog(pool, {
        actorUserId: pendingId,
        action: 'mfa_failed',
        entityType: 'user',
        entityId: pendingId,
        officeId: user.primary_office_id,
        req,
        details: { locked: shouldLock },
      });
      if (shouldLock) {
        throw new AppError(423, 'ACCOUNT_LOCKED', 'Account is temporarily locked due to failed MFA attempts.');
      }
      throw unauthorized('Invalid authenticator code');
    }

    await pool.execute('UPDATE users SET failed_login_count = 0, locked_until = NULL WHERE id = ?', [user.id]);
    await req.regenerateSession({ userId: user.id, mfaVerified: true });
    await writeAuditLog(pool, {
      actorUserId: user.id,
      action: 'login_mfa',
      entityType: 'user',
      entityId: user.id,
      officeId: user.primary_office_id,
      req,
    });
    const profile = await buildUserPayload(user.id);
    res.json({ user: profile });
  })
);

authRouter.post(
  '/auth/logout',
  asyncHandler(async (req, res) => {
    if (req.user) {
      await writeAuditLog(pool, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'logout',
        entityType: 'user',
        entityId: req.user.id,
        req,
      });
    }
    await req.destroySession();
    res.json({ ok: true });
  })
);

authRouter.post(
  '/auth/logout-all',
  requireAuth,
  asyncHandler(async (req, res) => {
    await revokeUserSessions(req.user.id);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'logout_all',
      entityType: 'user',
      entityId: req.user.id,
      req,
    });
    await req.destroySession();
    res.json({ ok: true });
  })
);

authRouter.get(
  '/auth/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const profile = await buildUserPayload(req.user.id);
    res.json({ user: profile });
  })
);

authRouter.post(
  '/auth/mfa/setup',
  requireAuth,
  asyncHandler(async (req, res) => {
    const secret = generateTotpSecret();
    await req.saveSession({ ...req.session, pendingMfaSecret: secret });
    res.json({
      secret,
      otpauthUri: totpUri({ secret, accountName: req.user.login_id }),
    });
  })
);

authRouter.post(
  '/auth/mfa/enable',
  requireAuth,
  validateBody(mfaCodeSchema),
  asyncHandler(async (req, res) => {
    const pendingSecret = req.session?.pendingMfaSecret;
    if (!pendingSecret) throw badRequest('MFA_SETUP_REQUIRED', 'Start MFA setup first');
    if (!verifyTotp(pendingSecret, req.body.code)) {
      throw badRequest('INVALID_TOTP', 'Invalid authenticator code');
    }

    const encrypted = encryptSecret(pendingSecret);
    await pool.execute('UPDATE users SET mfa_enabled = 1, mfa_secret_enc = ? WHERE id = ?', [encrypted, req.user.id]);
    const nextSession = { ...req.session, mfaVerified: true };
    delete nextSession.pendingMfaSecret;
    await req.saveSession(nextSession);

    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'mfa_enabled',
      entityType: 'user',
      entityId: req.user.id,
      req,
    });
    res.json({ mfa_enabled: true });
  })
);

authRouter.post(
  '/auth/mfa/disable',
  requireAuth,
  validateBody(disableMfaSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT password_hash, mfa_enabled, mfa_secret_enc FROM users WHERE id = ?', [
      req.user.id,
    ]);
    if (!rows.length || !rows[0].mfa_enabled) throw badRequest('MFA_NOT_ENABLED', 'MFA is not enabled');
    const passOk = await argon2.verify(rows[0].password_hash, req.body.password);
    if (!passOk) throw unauthorized('Current password is incorrect');
    const secret = decryptSecret(rows[0].mfa_secret_enc);
    if (!verifyTotp(secret, req.body.code)) throw unauthorized('Invalid authenticator code');

    await pool.execute('UPDATE users SET mfa_enabled = 0, mfa_secret_enc = NULL WHERE id = ?', [req.user.id]);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'mfa_disabled',
      entityType: 'user',
      entityId: req.user.id,
      req,
    });
    res.json({ mfa_enabled: false });
  })
);

authRouter.post(
  '/auth/activate',
  authLimiter,
  validateBody(activateSchema),
  asyncHandler(async (req, res) => {
    const tokenHash = sha256(req.body.token);

    const userId = await withTransaction(async (conn) => {
      const [tokens] = await conn.query(
        `SELECT id, user_id, profile_id, expires_at, used_at
         FROM account_tokens
         WHERE token_hash = ? AND purpose = 'activation'
         FOR UPDATE`,
        [tokenHash]
      );
      if (!tokens.length) throw badRequest('INVALID_TOKEN', 'Activation token is invalid');
      const tok = tokens[0];
      if (tok.used_at) throw badRequest('TOKEN_USED', 'Activation token has already been used');
      if (new Date(tok.expires_at) <= new Date()) throw badRequest('TOKEN_EXPIRED', 'Activation token has expired');

      const hash = await argon2.hash(req.body.password, { type: argon2.argon2id });
      let targetUserId = tok.user_id;

      if (targetUserId) {
        await conn.execute(
          `UPDATE users
           SET password_hash = ?, status = 'active', password_changed_at = UTC_TIMESTAMP(3),
               failed_login_count = 0, locked_until = NULL
           WHERE id = ?`,
          [hash, targetUserId]
        );
      } else if (tok.profile_id) {
        // Office-registered participant creating an account from an activation code
        const [profiles] = await conn.query(
          'SELECT id, profile_code, full_name, preferred_language, registered_office_id FROM profiles WHERE id = ?',
          [tok.profile_id]
        );
        if (!profiles.length) throw badRequest('PROFILE_NOT_FOUND', 'Linked profile not found');
        const p = profiles[0];
        const loginId = req.body.login_id || p.profile_code;

        const [existingUser] = await conn.query('SELECT id FROM users WHERE login_id = ?', [loginId]);
        if (existingUser.length) throw conflict('LOGIN_ID_TAKEN', 'Chosen login_id is already in use');

        const [uRes] = await conn.execute(
          `INSERT INTO users (user_uuid, user_type, login_id, password_hash, full_name, preferred_language, status,
                              password_changed_at, profile_id, primary_office_id)
           VALUES (?, 'participant', ?, ?, ?, ?, 'active', UTC_TIMESTAMP(3), ?, ?)`,
          [crypto.randomUUID(), loginId, hash, p.full_name, p.preferred_language, p.id, p.registered_office_id]
        );
        targetUserId = uRes.insertId;
        const [roleRows] = await conn.query("SELECT id FROM roles WHERE code = 'youth_participant'");
        if (roleRows.length) {
          await conn.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [targetUserId, roleRows[0].id]);
        }
      } else {
        throw badRequest('INVALID_TOKEN', 'Token is not linked to a user or profile');
      }

      await conn.execute('UPDATE account_tokens SET used_at = UTC_TIMESTAMP(3) WHERE id = ?', [tok.id]);
      await writeAuditLog(conn, {
        actorUserId: targetUserId,
        action: 'account_activated',
        entityType: 'user',
        entityId: targetUserId,
        req,
      });
      return targetUserId;
    });

    const user = await buildUserPayload(userId);
    res.json({ activated: true, user });
  })
);

authRouter.post(
  '/auth/password-reset/request',
  authLimiter,
  validateBody(resetRequestSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status FROM users WHERE login_id = ?', [req.body.login_id]);
    let resetToken = null;
    if (rows.length && rows[0].status === 'active') {
      resetToken = randomToken(32);
      await pool.execute(
        `INSERT INTO account_tokens (user_id, purpose, token_hash, expires_at)
         VALUES (?, 'password_reset', ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 2 HOUR))`,
        [rows[0].id, sha256(resetToken)]
      );
      await writeAuditLog(pool, {
        actorUserId: rows[0].id,
        action: 'password_reset_requested',
        entityType: 'user',
        entityId: rows[0].id,
        req,
      });
    }
    // Never reveal whether login_id exists in production; in dev/test expose token only if configured or return generic ack
    res.json({
      ok: true,
      message: 'If the account exists and is active, a reset token has been issued.',
      ...(process.env.NODE_ENV !== 'production' && resetToken ? { dev_reset_token: resetToken } : {}),
    });
  })
);

authRouter.post(
  '/auth/password-reset/confirm',
  authLimiter,
  validateBody(resetConfirmSchema),
  asyncHandler(async (req, res) => {
    const tokenHash = sha256(req.body.token);
    await withTransaction(async (conn) => {
      const [tokens] = await conn.query(
        `SELECT id, user_id, expires_at, used_at FROM account_tokens
         WHERE token_hash = ? AND purpose = 'password_reset' FOR UPDATE`,
        [tokenHash]
      );
      if (!tokens.length || tokens[0].used_at || new Date(tokens[0].expires_at) <= new Date()) {
        throw badRequest('INVALID_OR_EXPIRED_TOKEN', 'Reset token is invalid or expired');
      }
      const hash = await argon2.hash(req.body.password, { type: argon2.argon2id });
      await conn.execute(
        `UPDATE users
         SET password_hash = ?, password_changed_at = UTC_TIMESTAMP(3), failed_login_count = 0, locked_until = NULL
         WHERE id = ?`,
        [hash, tokens[0].user_id]
      );
      await conn.execute('UPDATE account_tokens SET used_at = UTC_TIMESTAMP(3) WHERE id = ?', [tokens[0].id]);
      await revokeUserSessions(tokens[0].user_id, null, conn);
      await writeAuditLog(conn, {
        actorUserId: tokens[0].user_id,
        action: 'password_reset_completed',
        entityType: 'user',
        entityId: tokens[0].user_id,
        req,
      });
    });
    res.json({ ok: true });
  })
);

authRouter.post(
  '/auth/password/change',
  requireAuth,
  validateBody(changePasswordSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT password_hash FROM users WHERE id = ?', [req.user.id]);
    if (!rows.length || !rows[0].password_hash) throw unauthorized();
    const ok = await argon2.verify(rows[0].password_hash, req.body.current_password);
    if (!ok) throw unauthorized('Current password is incorrect');

    const hash = await argon2.hash(req.body.new_password, { type: argon2.argon2id });
    await pool.execute('UPDATE users SET password_hash = ?, password_changed_at = UTC_TIMESTAMP(3) WHERE id = ?', [
      hash,
      req.user.id,
    ]);
    await revokeUserSessions(req.user.id, req.sessionId);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'password_changed',
      entityType: 'user',
      entityId: req.user.id,
      req,
    });
    res.json({ ok: true });
  })
);
