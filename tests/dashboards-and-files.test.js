import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { env } from '../src/config/env.js';

describe('Phase 1-3: Forms 6-10 Edge Cases, Private File Security & Admin Dashboards', () => {
  const app = createApp();
  const suffix = Date.now().toString(36);

  let adminAgent;
  let itAgent;
  let editorAgent;
  let approverAgent;
  let officeId;
  const createdUserIds = [];
  const createdFileUuids = [];

  beforeAll(async () => {
    const hash = await argon2.hash('DashTestPass123!', { type: argon2.argon2id });

    async function makeUser(prefix, roleCode) {
      const loginId = `${prefix}_${suffix}`;
      const [uRes] = await pool.execute(
        `INSERT INTO users (user_uuid, user_type, login_id, email, password_hash, full_name, status, password_changed_at)
         VALUES (?, 'staff', ?, ?, ?, ?, 'active', UTC_TIMESTAMP(3))`,
        [crypto.randomUUID(), loginId, `${loginId}@oyf.test`, hash, prefix]
      );
      const uid = uRes.insertId;
      createdUserIds.push(uid);
      const [rRows] = await pool.query('SELECT id FROM roles WHERE code = ?', [roleCode]);
      await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [uid, rRows[0].id]);
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ login_id: loginId, password: 'DashTestPass123!' });
      return agent;
    }

    adminAgent = await makeUser('d_admin', 'org_admin');
    itAgent = await makeUser('d_it', 'it_admin');
    editorAgent = await makeUser('d_ed', 'editor');
    approverAgent = await makeUser('d_app', 'approver');

    const [off] = await pool.execute(
      "INSERT INTO offices (code, name, office_type, status) VALUES (?, 'Dash Test Office', 'zone', 'active')",
      [`D-OFF-${suffix}`]
    );
    officeId = off.insertId;
  }, 20000);

  afterAll(async () => {
    for (const uuid of createdFileUuids) {
      const [fRows] = await pool.query('SELECT stored_name FROM files WHERE file_uuid = ?', [uuid]);
      if (fRows.length) {
        await fs.unlink(path.join(path.resolve(env.UPLOAD_DIR), fRows[0].stored_name)).catch(() => { });
      }
    }
    if (createdFileUuids.length) await pool.query('DELETE FROM files WHERE file_uuid IN (?)', [createdFileUuids]);
    if (createdUserIds.length) {
      await pool.query('DELETE FROM sessions WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM audit_logs WHERE actor_user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM user_roles WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('UPDATE users SET created_by = NULL WHERE id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM users WHERE id IN (?)', [createdUserIds]);
    }
    if (officeId) await pool.query('DELETE FROM offices WHERE id = ?', [officeId]);
  });

  it('Forms 6-10 validation guards reject bad dates, missing contacts, invalid FKs, and malformed emails', async () => {
    // Form 6: ends_at before starts_at
    const badEvent = await adminAgent.post('/api/events').send({
      event_type: 'event',
      title_en: 'Bad Range Event',
      starts_at: '2026-12-10T10:00:00Z',
      ends_at: '2026-12-09T10:00:00Z',
    });
    expect(badEvent.status).toBe(400);
    expect(badEvent.body.error.code).toBe('INVALID_DATE_RANGE');

    // Form 7: missing both contact_email and contact_phone
    const badPrt = await request(app).post('/api/partnerships').send({
      organization_name: 'No Contact Org',
      country: 'Ethiopia',
      contact_name: 'Test',
      sector: 'Health',
      proposed_collaboration: 'Partnership proposal without contact info.',
    });
    expect(badPrt.status).toBe(400);
    expect(badPrt.body.error.code).toBe('CONTACT_REQUIRED');

    // Form 7: invalid concept_note_file_id
    const badPrtFile = await request(app).post('/api/partnerships').send({
      organization_name: 'Bad File Org',
      country: 'Ethiopia',
      contact_name: 'Test',
      contact_email: 'partner@oyf.test',
      sector: 'Health',
      proposed_collaboration: 'Partnership proposal with nonexistent file.',
      concept_note_file_id: 99999999,
    });
    expect(badPrtFile.status).toBe(400);
    expect(badPrtFile.body.error.code).toBe('INVALID_FILE');

    // Form 8: invalid routed_office_id
    const badInq = await request(app).post('/api/inquiries').send({
      topic: 'Support',
      message: 'Routing to nonexistent office.',
      language: 'en',
      reply_method: 'none',
      routed_office_id: 99999999,
    });
    expect(badInq.status).toBe(400);
    expect(badInq.body.error.code).toBe('INVALID_OFFICE');

    // Form 9: invalid profile_id
    const badPrv = await request(app).post('/api/privacy-requests').send({
      request_type: 'access',
      description: 'Accessing nonexistent profile.',
      profile_id: 99999999,
    });
    expect(badPrv.status).toBe(400);
    expect(badPrv.body.error.code).toBe('INVALID_PROFILE');

    // Form 10: invalid email for email channel
    const badNews = await request(app).post('/api/newsletter/subscribe').send({
      channel: 'email',
      contact_value: 'not-an-email',
      language: 'en',
      explicit_opt_in: true,
    });
    expect(badNews.status).toBe(400);
    expect(badNews.body.error.code).toBe('INVALID_EMAIL');
  });

  it('Private Files: rejects disguised HTML scripts, invalid UUID traversal, and deletes cleanly', async () => {
    const evilUpload = await adminAgent
      .post('/api/files')
      .field('owner_entity_type', 'general')
      .attach('file', Buffer.from('<html><script>alert(1)</script></html>'), {
        filename: 'evil.txt',
        contentType: 'text/plain',
      });
    expect(evilUpload.status).toBe(400);
    expect(evilUpload.body.error.code).toBe('UNSUPPORTED_FILE_TYPE');

    const traversal = await adminAgent.get('/api/files/..%2F..%2Fetc%2Fpasswd/download');
    expect(traversal.status).toBe(422);

    const pngBuf = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const okUp = await adminAgent
      .post('/api/files')
      .field('owner_entity_type', 'general')
      .attach('file', pngBuf, { filename: 'badge.png', contentType: 'image/png' });
    expect(okUp.status).toBe(201);
    const uuid = okUp.body.file_uuid;
    createdFileUuids.push(uuid);

    const delRes = await adminAgent.delete(`/api/files/${uuid}`);
    expect(delRes.status).toBe(200);

    const afterDel = await adminAgent.get(`/api/files/${uuid}/download`);
    expect(afterDel.status).toBe(404);
  });

  it('Dashboards: enforces RBAC on IT, CMS Editor, CMS Approver, and Office dashboards', async () => {
    const itOk = await itAgent.get('/api/admin/dashboard/it');
    expect(itOk.status).toBe(200);
    expect(Array.isArray(itOk.body.user_stats)).toBe(true);
    expect(typeof itOk.body.active_sessions).toBe('number');

    const itDeniedToEditor = await editorAgent.get('/api/admin/dashboard/it');
    expect(itDeniedToEditor.status).toBe(403);

    const edOk = await editorAgent.get('/api/cms/dashboard/editor');
    expect(edOk.status).toBe(200);
    expect(Array.isArray(edOk.body.status_counts)).toBe(true);

    const edDeniedToApprover = await approverAgent.get('/api/cms/dashboard/editor');
    expect(edDeniedToApprover.status).toBe(403);

    const appOk = await approverAgent.get('/api/cms/dashboard/approver');
    expect(appOk.status).toBe(200);
    expect(Array.isArray(appOk.body.queue)).toBe(true);

    const appDeniedToEditor = await editorAgent.get('/api/cms/dashboard/approver');
    expect(appDeniedToEditor.status).toBe(403);

    const offDash = await adminAgent.get(`/api/reporting/dashboard/office/${officeId}`);
    expect(offDash.status).toBe(200);
    expect(Array.isArray(offDash.body.recent_reports)).toBe(true);
  });
});
