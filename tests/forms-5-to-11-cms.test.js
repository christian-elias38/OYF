import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';
import { env } from '../src/config/env.js';

describe('Forms 5-10, Private Files, Form 11 Reporting & CMS', () => {
  const app = createApp();
  const suffix = Date.now().toString(36);

  let adminAgent;
  let editorAgent;
  let approverAgent;
  let zoneId;
  let officeId;

  const createdUserIds = [];
  const createdLocCodes = [`T5-REG-${suffix}`, `T5-ZON-${suffix}`];
  const createdFileUuids = [];
  const createdOrgIds = [];
  const createdEventIds = [];
  const createdPartIds = [];
  const createdInqIds = [];
  const createdPrivIds = [];
  const createdReportIds = [];
  const createdPeriodIds = [];
  const createdTemplateIds = [];
  const createdIndicatorIds = [];
  const createdCmsIds = [];

  beforeAll(async () => {
    const hash = await argon2.hash('TestSuitePass123!', { type: argon2.argon2id });

    async function makeUser(loginPrefix, roleCode) {
      const loginId = `${loginPrefix}_${suffix}`;
      const [uRes] = await pool.execute(
        `INSERT INTO users (user_uuid, user_type, login_id, email, password_hash, full_name, status, password_changed_at)
         VALUES (?, 'staff', ?, ?, ?, ?, 'active', UTC_TIMESTAMP(3))`,
        [crypto.randomUUID(), loginId, `${loginId}@oyf.test`, hash, loginPrefix]
      );
      const uid = uRes.insertId;
      createdUserIds.push(uid);
      const [roleRows] = await pool.query('SELECT id FROM roles WHERE code = ?', [roleCode]);
      await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [uid, roleRows[0].id]);
      const agent = request.agent(app);
      await agent.post('/api/auth/login').send({ login_id: loginId, password: 'TestSuitePass123!' });
      return agent;
    }

    adminAgent = await makeUser('t5_admin', 'org_admin');
    editorAgent = await makeUser('t5_editor', 'editor');
    approverAgent = await makeUser('t5_approver', 'approver');

    await adminAgent.post('/api/locations/import').send({
      locations: [
        { code: createdLocCodes[0], parent_code: null, level: 'region', name_en: 'T5 Region', status: 'approved' },
        { code: createdLocCodes[1], parent_code: createdLocCodes[0], level: 'zone', name_en: 'T5 Zone', status: 'approved' },
      ],
    });
    const [locRows] = await pool.query('SELECT id FROM locations WHERE code = ?', [createdLocCodes[1]]);
    zoneId = locRows[0].id;

    const off = await adminAgent.post('/api/offices').send({
      code: `T5-OFF-${suffix}`,
      name: 'T5 Office',
      office_type: 'zone',
      location_id: zoneId,
    });
    officeId = off.body.office.id;
  }, 20000);

  afterAll(async () => {
    for (const uuid of createdFileUuids) {
      const [fRows] = await pool.query('SELECT stored_name FROM files WHERE file_uuid = ?', [uuid]);
      if (fRows.length) {
        await fs.unlink(path.join(path.resolve(env.UPLOAD_DIR), fRows[0].stored_name)).catch(() => { });
      }
    }
    if (createdFileUuids.length) await pool.query('DELETE FROM files WHERE file_uuid IN (?)', [createdFileUuids]);
    if (createdReportIds.length) {
      await pool.query('DELETE FROM activity_participations WHERE report_id IN (?)', [createdReportIds]);
      await pool.query('DELETE FROM reports WHERE id IN (?)', [createdReportIds]);
    }
    if (createdPeriodIds.length) await pool.query('DELETE FROM reporting_periods WHERE id IN (?)', [createdPeriodIds]);
    if (createdTemplateIds.length) await pool.query('DELETE FROM report_templates WHERE id IN (?)', [createdTemplateIds]);
    if (createdIndicatorIds.length) await pool.query('DELETE FROM indicators WHERE id IN (?)', [createdIndicatorIds]);
    if (createdCmsIds.length) {
      await pool.query('UPDATE content_items SET current_version_id = NULL, published_version_id = NULL WHERE id IN (?)', [createdCmsIds]);
      await pool.query('DELETE FROM content_items WHERE id IN (?)', [createdCmsIds]);
    }
    if (createdOrgIds.length) await pool.query('DELETE FROM org_applications WHERE id IN (?)', [createdOrgIds]);
    if (createdEventIds.length) {
      await pool.query('DELETE FROM event_registrations WHERE event_id IN (?)', [createdEventIds]);
      await pool.query('DELETE FROM events WHERE id IN (?)', [createdEventIds]);
    }
    if (createdPartIds.length) await pool.query('DELETE FROM partnership_inquiries WHERE id IN (?)', [createdPartIds]);
    if (createdInqIds.length) await pool.query('DELETE FROM inquiries WHERE id IN (?)', [createdInqIds]);
    if (createdPrivIds.length) await pool.query('DELETE FROM privacy_requests WHERE id IN (?)', [createdPrivIds]);
    await pool.execute('DELETE FROM newsletter_subscriptions WHERE contact_value = ?', [`news_${suffix}@oyf.test`]);

    if (createdUserIds.length) {
      await pool.query('DELETE FROM status_history WHERE changed_by_user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM sessions WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM audit_logs WHERE actor_user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM user_roles WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('UPDATE users SET created_by = NULL WHERE id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM users WHERE id IN (?)', [createdUserIds]);
    }
    if (officeId) await pool.query('DELETE FROM offices WHERE id = ?', [officeId]);
    await pool.query('DELETE FROM locations WHERE code IN (?) ORDER BY id DESC', [createdLocCodes]);
  });

  it('Private Files: uploads PDF by magic bytes and blocks cross-module BOLA download', async () => {
    const pdfBuf = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF');
    const upRes = await adminAgent
      .post('/api/files')
      .field('owner_entity_type', 'graduate_registration')
      .field('owner_entity_id', '0')
      .field('purpose', 'cv')
      .attach('file', pdfBuf, { filename: 'cv.pdf', contentType: 'application/pdf' });
    expect(upRes.status).toBe(201);
    const uuid = upRes.body.file_uuid;
    createdFileUuids.push(uuid);

    // Editor (content:edit) must NOT be able to download a graduate CV
    const bolaRes = await editorAgent.get(`/api/files/${uuid}/download`);
    expect(bolaRes.status).toBe(403);

    // Admin can download
    const okRes = await adminAgent.get(`/api/files/${uuid}/download`);
    expect(okRes.status).toBe(200);
  });

  it('Forms 5-10: membership directory gating, event waitlisting, partnerships, inquiries, privacy identity verification, newsletter', async () => {
    // Form 5: Membership
    const memRes = await request(app).post('/api/membership-applications').send({
      legal_name: `Oromia Youth Org ${suffix}`,
      membership_category: 'full',
      organization_type: 'Youth Association',
      mission: 'Empowering youth across Oromia with skills and civic engagement.',
      programs: 'Digital skills, entrepreneurship, and volunteerism.',
      zone_city_id: zoneId,
      operating_areas: ['East Shewa'],
      contact_name: 'Lensa',
      representative_name: 'Lensa',
      representative_role: 'Director',
      accuracy_declared: true,
      obligations_declared: true,
      request_directory_listing: true,
    });
    expect(memRes.status).toBe(201);
    createdOrgIds.push(memRes.body.id);

    // Approve membership & directory listing
    await adminAgent.patch(`/api/membership-applications/${memRes.body.id}/status`).send({ status: 'active' });
    await adminAgent.patch(`/api/membership-applications/${memRes.body.id}/directory`).send({ directory_status: 'approved' });

    const dirRes = await request(app).get('/api/public/member-directory');
    expect(dirRes.status).toBe(200);
    expect(dirRes.body.members.some((m) => m.id === memRes.body.id)).toBe(true);

    // Form 6: Events (capacity 1 -> 2nd waitlisted)
    const evRes = await adminAgent.post('/api/events').send({
      event_type: 'training',
      title_en: `Leadership Workshop ${suffix}`,
      starts_at: '2026-12-15T09:00:00Z',
      capacity: 1,
      status: 'open',
    });
    expect(evRes.status).toBe(201);
    createdEventIds.push(evRes.body.id);

    const r1 = await request(app).post(`/api/events/${evRes.body.id}/register`).send({
      contact_name: 'Person 1',
      contact_method: '0911000001',
      declaration_accepted: true,
    });
    expect(r1.status).toBe(201);
    expect(r1.body.status).toBe('submitted');

    const r2 = await request(app).post(`/api/events/${evRes.body.id}/register`).send({
      contact_name: 'Person 2',
      contact_method: '0911000002',
      declaration_accepted: true,
    });
    expect(r2.status).toBe(201);
    expect(r2.body.status).toBe('waitlisted');

    // Form 7 & 8: Partnerships & Inquiries
    const prt = await request(app).post('/api/partnerships').send({
      organization_name: 'Partner Org',
      country: 'Ethiopia',
      contact_name: 'Bona',
      contact_email: 'partner@oyf.test',
      sector: 'Education',
      proposed_collaboration: 'Co-fund youth coding bootcamps in 6 zones.',
    });
    expect(prt.status).toBe(201);
    createdPartIds.push(prt.body.id);

    const inq = await request(app).post('/api/inquiries').send({
      topic: 'Registration',
      message: 'Where is the Adama office located?',
      language: 'en',
      reply_method: 'none',
      routed_office_id: officeId,
    });
    expect(inq.status).toBe(201);
    expect(inq.body.status).toBe('routed');
    createdInqIds.push(inq.body.id);

    // Form 9: Privacy request requires identity verification before completion
    const prv = await request(app).post('/api/privacy-requests').send({
      request_type: 'access',
      description: 'Requesting copy of my personal data.',
      contact_method: 'office_followup',
    });
    expect(prv.status).toBe(201);
    createdPrivIds.push(prv.body.id);

    const completeEarly = await adminAgent.patch(`/api/privacy-requests/${prv.body.id}/status`).send({ status: 'completed' });
    expect(completeEarly.status).toBe(400);
    expect(completeEarly.body.error.code).toBe('IDENTITY_VERIFICATION_REQUIRED');

    await adminAgent.post(`/api/privacy-requests/${prv.body.id}/verify-identity`);
    const completeOk = await adminAgent.patch(`/api/privacy-requests/${prv.body.id}/status`).send({ status: 'completed' });
    expect(completeOk.status).toBe(200);

    // Form 10: Newsletter opt-in & unsubscribe
    const sub = await request(app).post('/api/newsletter/subscribe').send({
      channel: 'email',
      contact_value: `news_${suffix}@oyf.test`,
      language: 'om',
      explicit_opt_in: true,
    });
    expect(sub.status).toBe(201);

    const unsub = await request(app).post('/api/newsletter/unsubscribe').send({ token: sub.body.unsubscribe_token });
    expect(unsub.status).toBe(200);
    expect(unsub.body.unsubscribed).toBe(true);
  });

  it('Form 11 & CMS: immutable report revisions, workflow, participations, regional dashboard/CSV, and editor!=approver CMS', async () => {
    // Reporting setup
    const ind = await adminAgent.post('/api/reporting/indicators').send({
      code: `IND-${suffix}`,
      name_en: 'Youth Trained',
      count_basis: 'unique_people',
      aggregation: 'sum',
    });
    expect(ind.status).toBe(201);
    createdIndicatorIds.push(ind.body.id);
    await adminAgent.patch(`/api/reporting/indicators/${ind.body.id}/approve`);

    const tpl = await adminAgent.post('/api/reporting/templates').send({
      period_type: 'monthly',
      name: `Monthly Template ${suffix}`,
      definition: { sections: ['Summary'] },
      indicators: [{ indicator_id: ind.body.id, sort_order: 1, is_required: true }],
    });
    expect(tpl.status).toBe(201);
    createdTemplateIds.push(tpl.body.id);
    await adminAgent.patch(`/api/reporting/templates/${tpl.body.id}/approve`);

    const per = await adminAgent.post('/api/reporting/periods').send({
      period_type: 'monthly',
      label: `Sadaasa 2019 (${suffix})`,
      label_calendar: 'ethiopian',
      starts_on: '2026-11-01',
      ends_on: '2026-11-30',
      due_at: '2026-12-05T14:00:00Z',
      status: 'open',
    });
    expect(per.status).toBe(201);
    createdPeriodIds.push(per.body.id);

    // Create report
    const rep = await adminAgent.post('/api/reports').send({
      office_id: officeId,
      period_id: per.body.id,
      template_id: tpl.body.id,
      content: { summary: 'Initial draft' },
      indicator_values: [{ indicator_id: ind.body.id, target_value: 100, actual_value: 80 }],
    });
    expect(rep.status).toBe(201);
    const reportId = rep.body.id;
    createdReportIds.push(reportId);

    // Submit -> local return -> edit creates rev 2 (rev 1 preserved)
    await adminAgent.post(`/api/reports/${reportId}/submit`);
    await adminAgent.post(`/api/reports/${reportId}/review-local`).send({ decision: 'returned', comment: 'Clarify numbers' });

    const editRev2 = await adminAgent.put(`/api/reports/${reportId}`).send({
      content: { summary: 'Updated summary' },
      indicator_values: [{ indicator_id: ind.body.id, target_value: 100, actual_value: 85 }],
      change_reason: 'Corrected figure',
    });
    expect(editRev2.status).toBe(200);
    expect(editRev2.body.revision_no).toBe(2);
    expect(editRev2.body.created_new_revision).toBe(true);

    // Resubmit -> forward -> approve -> lock -> reopen with reason -> rev 3
    await adminAgent.post(`/api/reports/${reportId}/submit`);
    await adminAgent.post(`/api/reports/${reportId}/review-local`).send({ decision: 'forwarded' });
    await adminAgent.post(`/api/reports/${reportId}/review-regional`).send({ decision: 'approved' });
    await adminAgent.post(`/api/reports/${reportId}/lock`);

    const reopen = await adminAgent.post(`/api/reports/${reportId}/reopen`).send({ reason: 'Audit correction approved' });
    expect(reopen.status).toBe(200);
    expect(reopen.body.current_revision_no).toBe(3);

    // Activity participations
    const partRes = await adminAgent.post('/api/reporting/participations').send({
      office_id: officeId,
      report_id: reportId,
      activity_type: 'workshop',
      activity_date: '2026-11-10',
      headcount: 25,
    });
    expect(partRes.status).toBe(201);

    // Regional dashboard & CSV export
    const dash = await adminAgent.get(`/api/reporting/dashboard/regional?period_id=${per.body.id}`);
    expect(dash.status).toBe(200);

    const csv = await adminAgent.get(`/api/reporting/export?period_id=${per.body.id}&format=csv`);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');

    const remRes = await adminAgent.get('/api/reporting/reminders');
    expect(remRes.status).toBe(200);
    expect(Array.isArray(remRes.body.reminders)).toBe(true);

    // CMS: Editor creates & submits, cannot approve; Approver publishes
    const cmsCreate = await editorAgent.post('/api/cms/items').send({
      content_type: 'news',
      slug: `youth-summit-${suffix}`,
      translations: [{ language: 'en', title: 'Oromia Youth Summit', body: 'Details here.' }],
    });
    expect(cmsCreate.status).toBe(201);
    const cmsId = cmsCreate.body.id;
    createdCmsIds.push(cmsId);

    await editorAgent.post(`/api/cms/items/${cmsId}/submit`);
    const editorCannotApprove = await editorAgent.post(`/api/cms/items/${cmsId}/review`).send({ decision: 'approved' });
    expect(editorCannotApprove.status).toBe(403);

    const approveCms = await approverAgent.post(`/api/cms/items/${cmsId}/review`).send({ decision: 'approved' });
    expect(approveCms.status).toBe(200);
    expect(approveCms.body.status).toBe('published');

    // Public content returns English fallback when requesting 'om'
    const pubRes = await request(app).get(`/api/public/content/news/youth-summit-${suffix}?lang=om`);
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.item.title).toBe('Oromia Youth Summit');
  });
});
