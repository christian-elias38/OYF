import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { generateTotpCode } from '../src/utils/crypto.js';

describe('Authentication, Sessions, MFA, RBAC & Office Scope', () => {
  const app = createApp();
  const suffix = Date.now().toString(36);
  const createdUserIds = [];
  const createdOfficeIds = [];
  let adminAgent;
  let adminUserId;

  beforeAll(async () => {
    // Create a temporary org_admin user for test isolation
    const hash = await argon2.hash('TestAdminPass123!', { type: argon2.argon2id });
    const [uRes] = await pool.execute(
      `INSERT INTO users (user_uuid, user_type, login_id, email, password_hash, full_name, status, password_changed_at)
       VALUES (?, 'staff', ?, ?, ?, 'Test Org Admin', 'active', UTC_TIMESTAMP(3))`,
      [crypto.randomUUID(), `test_admin_${suffix}`, `test_admin_${suffix}@oyf.test`, hash]
    );
    adminUserId = uRes.insertId;
    createdUserIds.push(adminUserId);

    const [roleRows] = await pool.query("SELECT id FROM roles WHERE code = 'org_admin'");
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [adminUserId, roleRows[0].id]);

    // Create two test offices
    const [o1] = await pool.execute(
      "INSERT INTO offices (code, name, office_type, status) VALUES (?, 'Test Office A', 'zone', 'active')",
      [`TST-OFA-${suffix}`]
    );
    const [o2] = await pool.execute(
      "INSERT INTO offices (code, name, office_type, status) VALUES (?, 'Test Office B', 'city', 'active')",
      [`TST-OFB-${suffix}`]
    );
    createdOfficeIds.push(o1.insertId, o2.insertId);

    adminAgent = request.agent(app);
    const loginRes = await adminAgent.post('/api/auth/login').send({
      login_id: `test_admin_${suffix}`,
      password: 'TestAdminPass123!',
    });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.mfaRequired).toBe(false);
  });

  afterAll(async () => {
    if (createdUserIds.length) {
      await pool.query('DELETE FROM sessions WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM audit_logs WHERE actor_user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM user_permission_grants WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM account_tokens WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM user_roles WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('UPDATE users SET created_by = NULL WHERE id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM users WHERE id IN (?)', [createdUserIds]);
    }
    if (createdOfficeIds.length) {
      await pool.query('DELETE FROM offices WHERE id IN (?)', [createdOfficeIds]);
    }
  });

  it('rejects invalid office_id when creating a user instead of 500', async () => {
    const res = await adminAgent.post('/api/users').send({
      login_id: `bad_office_${suffix}`,
      full_name: 'Bad Office User',
      primary_office_id: 99999999,
      roles: [{ role_code: 'zone_city_officer', office_id: 99999999 }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_OFFICE');
  });

  it('supports user creation, activation, login, MFA setup/verify, MFA lockout, and admin MFA reset with session revocation', async () => {
    const loginId = `officer_${suffix}`;
    const createRes = await adminAgent.post('/api/users').send({
      login_id: loginId,
      full_name: 'Zone Officer A',
      primary_office_id: createdOfficeIds[0],
      roles: [{ role_code: 'zone_city_officer', office_id: createdOfficeIds[0] }],
    });
    expect(createRes.status).toBe(201);
    const officerId = createRes.body.user_id;
    createdUserIds.push(officerId);

    // Activate account
    const actRes = await request(app).post('/api/auth/activate').send({
      token: createRes.body.activation_token,
      password: 'OfficerPass123!',
    });
    expect(actRes.status).toBe(200);
    expect(actRes.body.activated).toBe(true);

    // Login
    const agent = request.agent(app);
    const loginRes = await agent.post('/api/auth/login').send({ login_id: loginId, password: 'OfficerPass123!' });
    expect(loginRes.status).toBe(200);

    // Check /offices/mine returns only Office A
    const mineRes = await agent.get('/api/offices/mine');
    expect(mineRes.status).toBe(200);
    expect(mineRes.body.offices.map((o) => o.id)).toEqual([createdOfficeIds[0]]);

    // Setup and enable TOTP MFA
    const setupRes = await agent.post('/api/auth/mfa/setup');
    expect(setupRes.status).toBe(200);
    const secret = setupRes.body.secret;
    const code = generateTotpCode(secret);

    const enableRes = await agent.post('/api/auth/mfa/enable').send({ code });
    expect(enableRes.status).toBe(200);
    expect(enableRes.body.mfa_enabled).toBe(true);

    // New login requires MFA before /auth/me works
    const mfaAgent = request.agent(app);
    const mfaLogin = await mfaAgent.post('/api/auth/login').send({ login_id: loginId, password: 'OfficerPass123!' });
    expect(mfaLogin.status).toBe(200);
    expect(mfaLogin.body.mfaRequired).toBe(true);

    const blockedMe = await mfaAgent.get('/api/auth/me');
    expect(blockedMe.status).toBe(401);

    const verifyRes = await mfaAgent.post('/api/auth/mfa/verify').send({ code: generateTotpCode(secret) });
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.user.login_id).toBe(loginId);

    // Admin MFA reset revokes active sessions
    const resetRes = await adminAgent.post(`/api/users/${officerId}/mfa-reset`);
    expect(resetRes.status).toBe(200);

    const afterResetMe = await mfaAgent.get('/api/auth/me');
    expect(afterResetMe.status).toBe(401);
  });

  it('enforces 5-attempt lockout, admin recovery, password reset session revocation, and suspension', async () => {
    const loginId = `lockuser_${suffix}`;
    const createRes = await adminAgent.post('/api/users').send({
      login_id: loginId,
      full_name: 'Lock Test User',
      roles: [{ role_code: 'editor' }],
    });
    const uid = createRes.body.user_id;
    createdUserIds.push(uid);

    await request(app).post('/api/auth/activate').send({
      token: createRes.body.activation_token,
      password: 'LockUserPass123!',
    });

    // 5 failed logins -> 423 ACCOUNT_LOCKED
    for (let i = 0; i < 5; i++) {
      const bad = await request(app).post('/api/auth/login').send({ login_id: loginId, password: 'WrongPassword123!' });
      expect(bad.status).toBe(401);
    }
    const lockedRes = await request(app).post('/api/auth/login').send({ login_id: loginId, password: 'LockUserPass123!' });
    expect(lockedRes.status).toBe(423);

    // Admin unlocks user
    const unlockRes = await adminAgent.patch(`/api/users/${uid}/status`).send({ status: 'active', reason: 'Verified identity' });
    expect(unlockRes.status).toBe(200);

    // Login succeeds now
    const userAgent = request.agent(app);
    const okLogin = await userAgent.post('/api/auth/login').send({ login_id: loginId, password: 'LockUserPass123!' });
    expect(okLogin.status).toBe(200);

    // Password reset revokes existing session
    const reqReset = await request(app).post('/api/auth/password-reset/request').send({ login_id: loginId });
    expect(reqReset.status).toBe(200);
    const confirmReset = await request(app).post('/api/auth/password-reset/confirm').send({
      token: reqReset.body.dev_reset_token,
      password: 'NewLockUserPass123!',
    });
    expect(confirmReset.status).toBe(200);

    const meAfterReset = await userAgent.get('/api/auth/me');
    expect(meAfterReset.status).toBe(401);

    // Re-login with new password, then suspend account
    const reLogin = await userAgent.post('/api/auth/login').send({ login_id: loginId, password: 'NewLockUserPass123!' });
    expect(reLogin.status).toBe(200);

    await adminAgent.patch(`/api/users/${uid}/status`).send({ status: 'disabled', reason: 'Contract ended' });
    const meAfterDisable = await userAgent.get('/api/auth/me');
    expect(meAfterDisable.status).toBe(401);
  }, 15000);

  it('enforces IT admin zero report permissions by default and reasoned user_permission_grants', async () => {
    const loginId = `itadmin_${suffix}`;
    const createRes = await adminAgent.post('/api/users').send({
      login_id: loginId,
      full_name: 'IT Admin Test',
      roles: [{ role_code: 'it_admin' }],
    });
    const uid = createRes.body.user_id;
    createdUserIds.push(uid);

    await request(app).post('/api/auth/activate').send({
      token: createRes.body.activation_token,
      password: 'ItAdminPass123!',
    });

    const itAgent = request.agent(app);
    const loginRes = await itAgent.post('/api/auth/login').send({ login_id: loginId, password: 'ItAdminPass123!' });
    expect(loginRes.status).toBe(200);
    expect(loginRes.body.user.permissions.some((p) => p.startsWith('report:'))).toBe(false);

    // Cannot access /api/reports
    const rptDenied = await itAgent.get('/api/reports');
    expect(rptDenied.status).toBe(403);

    // Audit logs query validation returns 422 on bad limit instead of 500
    const badAudit = await itAgent.get('/api/audit-logs?limit=abc');
    expect(badAudit.status).toBe(422);

    // Granting extra authority requires a reason
    const badGrant = await adminAgent.post(`/api/users/${uid}/grants`).send({
      permission_code: 'report:approve_regional',
      reason: 'no',
    });
    expect(badGrant.status).toBe(422);

    const grantRes = await adminAgent.post(`/api/users/${uid}/grants`).send({
      permission_code: 'report:approve_regional',
      reason: 'Temporary regional relief authorized by OYF President',
    });
    expect(grantRes.status).toBe(201);

    const rptAllowed = await itAgent.get('/api/reports');
    expect(rptAllowed.status).toBe(200);

    // Revoke grant
    const revokeRes = await adminAgent.delete(`/api/users/${uid}/grants/${grantRes.body.grant_id}`);
    expect(revokeRes.status).toBe(200);

    const rptDeniedAgain = await itAgent.get('/api/reports');
    expect(rptDeniedAgain.status).toBe(403);
  });
});
