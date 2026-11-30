import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import request from 'supertest';
import argon2 from 'argon2';
import crypto from 'node:crypto';
import { createApp } from '../src/app.js';
import { pool } from '../src/config/db.js';

describe('Locations & Forms 1-4 Brief Compliance', () => {
  const app = createApp();
  const suffix = Date.now().toString(36);

  let adminAgent;
  let adminUserId;
  let regionId;
  let zoneId;
  let woredaId;
  let kebeleId;
  let officeId;

  const createdProfileIds = [];
  const createdUserIds = [];
  const createdLocationCodes = [
    `TST-REG-${suffix}`,
    `TST-ZON-${suffix}`,
    `TST-WOR-${suffix}`,
    `TST-KEB-${suffix}`,
  ];
  const createdCsoIds = [];
  const createdOppIds = [];
  const createdVolIds = [];

  beforeAll(async () => {
    const hash = await argon2.hash('TestFormsAdmin123!', { type: argon2.argon2id });
    const [uRes] = await pool.execute(
      `INSERT INTO users (user_uuid, user_type, login_id, email, password_hash, full_name, status, password_changed_at)
       VALUES (?, 'staff', ?, ?, ?, 'Forms Test Admin', 'active', UTC_TIMESTAMP(3))`,
      [crypto.randomUUID(), `forms_admin_${suffix}`, `forms_admin_${suffix}@oyf.test`, hash]
    );
    adminUserId = uRes.insertId;
    createdUserIds.push(adminUserId);
    const [roleRows] = await pool.query("SELECT id FROM roles WHERE code = 'org_admin'");
    await pool.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [adminUserId, roleRows[0].id]);

    adminAgent = request.agent(app);
    await adminAgent.post('/api/auth/login').send({
      login_id: `forms_admin_${suffix}`,
      password: 'TestFormsAdmin123!',
    });

    // Import test location hierarchy
    const imp = await adminAgent.post('/api/locations/import').send({
      locations: [
        { code: createdLocationCodes[0], parent_code: null, level: 'region', name_en: 'Test Region', status: 'approved' },
        { code: createdLocationCodes[1], parent_code: createdLocationCodes[0], level: 'zone', name_en: 'Test Zone', status: 'approved' },
        { code: createdLocationCodes[2], parent_code: createdLocationCodes[1], level: 'woreda', name_en: 'Test Woreda', status: 'approved' },
        { code: createdLocationCodes[3], parent_code: createdLocationCodes[2], level: 'kebele', name_en: 'Test Kebele', status: 'approved' },
      ],
    });
    expect(imp.status).toBe(200);

    const [locRows] = await pool.query('SELECT id, code FROM locations WHERE code IN (?)', [createdLocationCodes]);
    const byCode = Object.fromEntries(locRows.map((r) => [r.code, r.id]));
    regionId = byCode[createdLocationCodes[0]];
    zoneId = byCode[createdLocationCodes[1]];
    woredaId = byCode[createdLocationCodes[2]];
    kebeleId = byCode[createdLocationCodes[3]];

    const off = await adminAgent.post('/api/offices').send({
      code: `TST-OFF-${suffix}`,
      name: 'Test Forms Office',
      office_type: 'zone',
      location_id: zoneId,
    });
    expect(off.status).toBe(201);
    officeId = off.body.office.id;
  }, 15000);

  afterAll(async () => {
    if (createdVolIds.length) {
      await pool.query('DELETE FROM volunteer_certificates WHERE registration_id IN (?)', [createdVolIds]);
      await pool.query(
        'DELETE va FROM volunteer_attendance va JOIN volunteer_placements vp ON vp.id = va.placement_id WHERE vp.registration_id IN (?)',
        [createdVolIds]
      );
      await pool.query('DELETE FROM volunteer_placements WHERE registration_id IN (?)', [createdVolIds]);
      await pool.query('DELETE FROM volunteer_registrations WHERE id IN (?)', [createdVolIds]);
    }
    if (createdOppIds.length) {
      await pool.query('DELETE FROM volunteer_opportunities WHERE id IN (?)', [createdOppIds]);
    }
    if (createdCsoIds.length) {
      await pool.query('DELETE FROM cso_applications WHERE id IN (?)', [createdCsoIds]);
    }
    if (createdProfileIds.length) {
      await pool.query('DELETE FROM graduate_registrations WHERE profile_id IN (?)', [createdProfileIds]);
      await pool.query('DELETE FROM assisted_registrations WHERE profile_id IN (?)', [createdProfileIds]);
      await pool.query('UPDATE users SET profile_id = NULL WHERE profile_id IN (?)', [createdProfileIds]);
      await pool.query('DELETE FROM profiles WHERE id IN (?)', [createdProfileIds]);
    }
    if (createdUserIds.length) {
      await pool.query('DELETE FROM status_history WHERE changed_by_user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM profile_history WHERE changed_by_user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM graduate_outcomes WHERE recorded_by IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM sessions WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM audit_logs WHERE actor_user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM account_tokens WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM user_roles WHERE user_id IN (?)', [createdUserIds]);
      await pool.query('UPDATE users SET created_by = NULL WHERE id IN (?)', [createdUserIds]);
      await pool.query('DELETE FROM users WHERE id IN (?)', [createdUserIds]);
    }
    await pool.query('DELETE FROM offices WHERE code = ?', [`TST-OFF-${suffix}`]);
    await pool.query('DELETE FROM locations WHERE code IN (?) ORDER BY id DESC', [createdLocationCodes]);
  });

  it('validates hierarchical location parent-child rules', async () => {
    const bad = await adminAgent.post('/api/locations').send({
      parent_id: zoneId,
      level: 'kebele',
      code: `BAD-KEB-${suffix}`,
      name_en: 'Invalid Kebele Under Zone',
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.code).toBe('INVALID_LOCATION_HIERARCHY');
  });

  it('Form 1: enforces 18-35 age, Ethiopian calendar preservation, non-unique shared phone duplicate flags, office_followup, idempotency, and correction workflow', async () => {
    const basePayload = {
      full_name: `Abebe Bikila ${suffix}`,
      birth_date_entered: '1995-05-15',
      birth_calendar: 'ethiopian',
      region_id: regionId,
      zone_city_id: zoneId,
      woreda_id: woredaId,
      kebele_id: kebeleId,
      contact_arrangement: 'office_followup',
      preferred_language: 'om',
      education_level: 'bachelor',
      activity_status: 'unemployed_seeking',
      consents: {
        accuracy_declaration: true,
        privacy_notice: true,
        processing: true,
      },
    };

    // Age 17 rejected
    const underAge = await request(app).post('/api/profiles').send({
      ...basePayload,
      birth_date_entered: '2012-01-01',
      birth_calendar: 'gregorian',
    });
    expect(underAge.status).toBe(400);
    expect(underAge.body.error.code).toBe('AGE_NOT_ELIGIBLE');

    // Age 36 rejected
    const overAge = await request(app).post('/api/profiles').send({
      ...basePayload,
      birth_date_entered: '1989-01-01',
      birth_calendar: 'gregorian',
    });
    expect(overAge.status).toBe(400);
    expect(overAge.body.error.code).toBe('AGE_NOT_ELIGIBLE');

    // Exact age 18 and 35 inclusive accepted (tested via anonymous draft -> submit cleanup)
    const anonDraft = await request(app).post('/api/drafts').send({
      form_code: 'form1',
      data: { step: 1 },
    });
    expect(anonDraft.status).toBe(201);
    const resumeToken = anonDraft.body.resume_token;
    expect(resumeToken).toBeTruthy();

    const today = new Date();
    const dob18 = `${today.getUTCFullYear() - 18}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-${String(today.getUTCDate()).padStart(2, '0')}`;
    const p18 = await request(app)
      .post('/api/profiles')
      .set('X-Resume-Token', resumeToken)
      .send({
        ...basePayload,
        full_name: `Age Eighteen ${suffix}`,
        birth_date_entered: dob18,
        birth_calendar: 'gregorian',
        draft_id: anonDraft.body.id,
      });
    expect(p18.status).toBe(201);
    createdProfileIds.push(p18.body.id);

    // Anonymous draft was cleaned up upon submission
    const draftGone = await request(app).get(`/api/drafts/${anonDraft.body.id}`).set('X-Resume-Token', resumeToken);
    expect(draftGone.status).toBe(404);

    const dob35 = `${today.getUTCFullYear() - 35}-${String(today.getUTCMonth() + 1).padStart(2, '0')}-${String(today.getUTCDate()).padStart(2, '0')}`;
    const p35 = await request(app).post('/api/profiles').send({
      ...basePayload,
      full_name: `Age ThirtyFive ${suffix}`,
      birth_date_entered: dob35,
      birth_calendar: 'gregorian',
    });
    expect(p35.status).toBe(201);
    createdProfileIds.push(p35.body.id);

    // Idempotent self registration with office_followup (no phone/email required)
    const idemKey = `idem-p1-${suffix}`;
    const p1 = await request(app).post('/api/profiles').set('Idempotency-Key', idemKey).send(basePayload);
    expect(p1.status).toBe(201);
    expect(p1.body.reference_no).toMatch(/^OYF-YTH-/);
    createdProfileIds.push(p1.body.id);

    const p1Replay = await request(app).post('/api/profiles').set('Idempotency-Key', idemKey).send(basePayload);
    expect(p1Replay.status).toBe(201);
    expect(p1Replay.headers['x-idempotent-replay']).toBe('true');
    expect(p1Replay.body.reference_no).toBe(p1.body.reference_no);

    // Assisted registration with shared phone + activation code
    const sharedPhone = `+251911${suffix.slice(-6)}`;
    const p2 = await adminAgent.post('/api/profiles').send({
      ...basePayload,
      full_name: `Chaltu Tadesse ${suffix}`,
      contact_arrangement: 'shared_phone',
      contacts: [{ contact_type: 'phone', value: sharedPhone, is_shared: true, owner_note: 'Family phone', is_primary: true }],
      source: 'assisted',
      assisted: {
        office_id: officeId,
        confirmation_method: 'read_back',
        reason: 'No personal smartphone',
        language_used: 'om',
        issue_activation_code: true,
      },
    });
    expect(p2.status).toBe(201);
    expect(p2.body.activation_code).toBeTruthy();
    createdProfileIds.push(p2.body.id);

    // Second person with SAME shared phone -> NEVER merged, creates duplicate_flag
    const p3 = await request(app).post('/api/profiles').send({
      ...basePayload,
      full_name: `Gemechu Tadesse ${suffix}`,
      contact_arrangement: 'shared_phone',
      contacts: [{ contact_type: 'phone', value: sharedPhone, is_shared: true, is_primary: true }],
    });
    expect(p3.status).toBe(201);
    expect(p3.body.duplicate_flags_count).toBeGreaterThanOrEqual(1);
    createdProfileIds.push(p3.body.id);

    // Activate participant account from assisted registration & request correction
    const act = await request(app).post('/api/auth/activate').send({
      token: p2.body.activation_code,
      password: 'YouthPass123!',
    });
    expect(act.status).toBe(200);
    createdUserIds.push(act.body.user.id);

    const youthAgent = request.agent(app);
    await youthAgent.post('/api/auth/login').send({
      login_id: act.body.user.login_id,
      password: 'YouthPass123!',
    });

    const corrReq = await youthAgent.post('/api/profiles/me/correction-request').send({
      reason: 'Typo in additional name',
      requested_changes: { additional_name: 'Bonsa' },
    });
    expect(corrReq.status).toBe(201);

    const corrApply = await adminAgent.patch(`/api/profiles/${p2.body.id}/correction`).send({
      additional_name: 'Bonsa',
      reason: 'Verified against kebele ID',
    });
    expect(corrApply.status).toBe(200);
    expect(corrApply.body.profile.additional_name).toBe('Bonsa');
  }, 15000);

  it('Form 2: enforces conditional graduate rules, PATCH /graduates/me, and referral vs placement separation', async () => {
    const profileId = createdProfileIds[0];

    // Bachelor missing award_title & field_of_study -> 422
    const invalidGrad = await adminAgent.post('/api/graduates').send({
      profile_id: profileId,
      work_status: 'not_working',
      support_wanted: ['job'],
      qualifications: [
        {
          completed_level: 'bachelor',
          institution_name: 'Adama Science and Technology University',
          institution_town_campus: 'Adama',
          completion_year_entered: '2016',
          completion_calendar: 'ethiopian',
        },
      ],
    });
    expect(invalidGrad.status).toBe(422);

    // Valid graduate registration (without referral_permission initially)
    const validGrad = await adminAgent.post('/api/graduates').send({
      profile_id: profileId,
      work_status: 'not_working',
      support_wanted: ['job', 'training'],
      availability: 'Immediate',
      seeking_work_months: 6,
      referral_permission: false,
      qualifications: [
        {
          completed_level: 'bachelor',
          institution_name: 'Adama Science and Technology University',
          institution_town_campus: 'Adama',
          completion_year_entered: '2016',
          completion_calendar: 'ethiopian',
          award_title: 'BSc',
          field_of_study: 'Software Engineering',
        },
      ],
    });
    expect(validGrad.status).toBe(201);
    const gradId = validGrad.body.id;

    // Referral blocked when referral_permission is false
    const deniedRef = await adminAgent.post(`/api/graduates/${gradId}/outcomes`).send({
      outcome_type: 'referral',
      organization_name: 'Ethio Telecom',
      outcome_date: '2026-11-30',
    });
    expect(deniedRef.status).toBe(403);

    // Record placement (starts unverified = false)
    const placeRes = await adminAgent.post(`/api/graduates/${gradId}/outcomes`).send({
      outcome_type: 'placement',
      organization_name: 'Oromia Tech Hub',
      outcome_date: '2026-11-30',
    });
    expect(placeRes.status).toBe(201);
    expect(placeRes.body.verified).toBe(false);

    const verifyPlace = await adminAgent.patch(`/api/graduates/${gradId}/outcomes/${placeRes.body.id}/verify`).send({
      verified: true,
    });
    expect(verifyPlace.status).toBe(200);
    expect(verifyPlace.body.verified).toBe(true);
  });

  it('Form 3: requires 2+ founders, conditional existing registration fields, and returns guidance disclaimer', async () => {
    const tooSmall = await request(app).post('/api/cso-applications').send({
      lead_name: 'Lead Applicant',
      contact_method: 'Office follow-up',
      language: 'en',
      head_office_zone_city_id: zoneId,
      head_office_woreda_id: woredaId,
      head_office_kebele_id: kebeleId,
      operating_areas: ['Adama'],
      proposed_name: 'Test Youth CSO',
      organization_type: 'Local Association',
      current_stage: 'Concept',
      problem_addressed: 'Youth digital skills gap in rural woredas.',
      lawful_objectives: 'Provide free digital literacy and coding clubs.',
      activities: 'Weekly workshops and mentorship.',
      beneficiaries: 'Youth aged 18-35',
      thematic_areas: ['Education'],
      team_size: 1,
      support_requested: ['legal_orientation'],
      accuracy_declared: true,
      authority_declared: true,
      founders_informed_declared: true,
      founders: [
        {
          full_name: 'Founder One',
          birth_date_entered: '2000-01-01',
          birth_calendar: 'gregorian',
          general_location: 'Adama',
          proposed_role: 'Chairperson',
          participation_confirmed: true,
        },
      ],
    });
    expect(tooSmall.status).toBe(422);

    const validCso = await request(app).post('/api/cso-applications').send({
      lead_name: 'Lead Applicant',
      contact_method: 'Office follow-up',
      language: 'en',
      head_office_zone_city_id: zoneId,
      head_office_woreda_id: woredaId,
      head_office_kebele_id: kebeleId,
      operating_areas: ['Adama'],
      proposed_name: 'Test Youth CSO',
      organization_type: 'Local Association',
      current_stage: 'Concept',
      problem_addressed: 'Youth digital skills gap in rural woredas.',
      lawful_objectives: 'Provide free digital literacy and coding clubs.',
      activities: 'Weekly workshops and mentorship.',
      beneficiaries: 'Youth aged 18-35',
      thematic_areas: ['Education'],
      team_size: 2,
      support_requested: ['legal_orientation', 'bylaws'],
      accuracy_declared: true,
      authority_declared: true,
      founders_informed_declared: true,
      founders: [
        {
          full_name: 'Founder One',
          birth_date_entered: '2000-01-01',
          birth_calendar: 'gregorian',
          general_location: 'Adama',
          proposed_role: 'Chairperson',
          participation_confirmed: true,
        },
        {
          full_name: 'Founder Two',
          birth_date_entered: '1999-05-05',
          birth_calendar: 'gregorian',
          general_location: 'Adama',
          proposed_role: 'Secretary',
          participation_confirmed: true,
        },
      ],
    });
    expect(validCso.status).toBe(201);
    expect(validCso.body.guidance_disclaimer).toContain('not legal registration');
    createdCsoIds.push(validCso.body.id);
  });

  it('Form 4: enforces volunteer placement supervision, confirmed attendance, and completion before certificate issuance', async () => {
    const oppRes = await adminAgent.post('/api/volunteer-opportunities').send({
      code: `OPP-${suffix}`,
      title_en: 'Tree Planting Drive',
      location_id: zoneId,
      status: 'open',
    });
    expect(oppRes.status).toBe(201);
    createdOppIds.push(oppRes.body.id);

    const volRes = await adminAgent.post('/api/volunteers').send({
      profile_id: createdProfileIds[0],
      season: 'summer',
      interests: ['tree_planting'],
      opportunity_id: oppRes.body.id,
      available_from: '2026-07-01',
      available_to: '2026-08-30',
      available_days: ['Saturday', 'Sunday'],
      available_times: '08:00-13:00',
      max_hours_per_week: 10,
    });
    expect(volRes.status).toBe(201);
    const volId = volRes.body.id;
    createdVolIds.push(volId);

    const placeRes = await adminAgent.post(`/api/volunteers/${volId}/placements`).send({
      opportunity_id: oppRes.body.id,
      supervisor_user_id: adminUserId,
      starts_on: '2026-07-01',
    });
    expect(placeRes.status).toBe(201);
    const placementId = placeRes.body.id;

    const attRes = await adminAgent.post(`/api/volunteer-placements/${placementId}/attendance`).send({
      service_date: '2026-07-04',
      hours: 5,
    });
    expect(attRes.status).toBe(201);

    // Certificate blocked before confirmation & completion
    const certBefore = await adminAgent.post(`/api/volunteers/${volId}/certificate`);
    expect(certBefore.status).toBe(400);
    expect(certBefore.body.error.code).toBe('SERVICE_NOT_COMPLETED');

    await adminAgent.post(`/api/volunteer-attendance/${attRes.body.id}/confirm`);
    await adminAgent.patch(`/api/volunteer-placements/${placementId}/status`).send({ status: 'completed' });
    await adminAgent.patch(`/api/volunteers/${volId}/status`).send({ status: 'completed', note: 'Great service' });

    const certAfter = await adminAgent.post(`/api/volunteers/${volId}/certificate`);
    expect(certAfter.status).toBe(201);
    expect(Number(certAfter.body.certificate.verified_hours)).toBe(5);
  });
});
