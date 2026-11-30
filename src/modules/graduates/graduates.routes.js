import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { getAccessibleOfficeIds, hasPermission, requireAuth, requirePermission } from '../../middleware/auth.js';
import { withIdempotency } from '../../middleware/idempotency.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { normalizeCompletionYear } from '../../utils/dates.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { nextReference } from '../../utils/references.js';

export const graduatesRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });
const qualParam = z.object({
  id: z.coerce.number().int().positive(),
  qualId: z.coerce.number().int().positive(),
});
const outcomeParam = z.object({
  id: z.coerce.number().int().positive(),
  outcomeId: z.coerce.number().int().positive(),
});

const qualificationSchema = z
  .object({
    completed_level: z.enum([
      'grade_12',
      'tvet',
      'diploma',
      'bachelor',
      'postgraduate_diploma',
      'master',
      'professional_qualification',
      'phd',
      'other',
    ]),
    level_other_text: z.string().trim().max(100).nullable().optional(),
    institution_name: z.string().trim().min(2).max(190),
    institution_country: z.string().trim().min(2).max(80).default('Ethiopia'),
    institution_town_campus: z.string().trim().min(2).max(150),
    completion_year_entered: z.string().trim().min(4).max(10),
    completion_calendar: z.enum(['ethiopian', 'gregorian']),
    award_title: z.string().trim().max(190).nullable().optional(),
    field_of_study: z.string().trim().max(190).nullable().optional(),
    grade12_stream: z.enum(['natural_science', 'social_science', 'not_applicable']).nullable().optional(),
    certificate_file_id: z.number().int().positive().nullable().optional(),
  })
  .superRefine((q, ctx) => {
    const postSecondary = ['tvet', 'diploma', 'bachelor', 'postgraduate_diploma', 'master', 'professional_qualification', 'phd'];
    if (postSecondary.includes(q.completed_level)) {
      if (!q.award_title) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['award_title'], message: 'Award title is required for post-secondary study' });
      }
      if (!q.field_of_study) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['field_of_study'], message: 'Department or field of study is required for post-secondary study' });
      }
    }
    if (q.completed_level === 'grade_12' && !q.grade12_stream) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['grade12_stream'], message: 'Select Grade 12 stream or not_applicable' });
    }
    if (q.completed_level === 'other' && !q.level_other_text) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['level_other_text'], message: 'Specify the qualification level' });
    }
  });

const createGraduateSchema = z
  .object({
    profile_id: z.number().int().positive().optional(),
    work_status: z.enum(['not_working', 'employed', 'self_employed', 'student', 'other']),
    support_wanted: z.array(z.enum(['job', 'training', 'internship', 'enterprise_support'])).min(1),
    availability: z.string().trim().max(100).nullable().optional(),
    seeking_work_months: z.number().int().min(0).max(600).nullable().optional(),
    preferred_locations: z.array(z.union([z.number().int().positive(), z.string()])).nullable().optional(),
    relocation_preference: z.enum(['yes', 'no', 'maybe']).nullable().optional(),
    skills: z.array(z.string().trim().max(80)).nullable().optional(),
    languages: z.array(z.string().trim().max(50)).nullable().optional(),
    experience_summary: z.string().trim().max(3000).nullable().optional(),
    support_needs: z.string().trim().max(2000).nullable().optional(),
    cv_file_id: z.number().int().positive().nullable().optional(),
    portfolio_url: z.string().trim().url().max(255).nullable().optional(),
    referral_permission: z.boolean().default(false),
    qualifications: z.array(qualificationSchema).min(1).max(10),
  })
  .superRefine((d, ctx) => {
    if (d.work_status === 'not_working') {
      if (!d.availability) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['availability'], message: 'Availability is required when not working' });
      }
      if (d.seeking_work_months === undefined || d.seeking_work_months === null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['seeking_work_months'], message: 'Time seeking work (months) is required when not working' });
      }
    }
  });

const updateOwnGraduateSchema = z.object({
  work_status: z.enum(['not_working', 'employed', 'self_employed', 'student', 'other']).optional(),
  support_wanted: z.array(z.enum(['job', 'training', 'internship', 'enterprise_support'])).min(1).optional(),
  availability: z.string().trim().max(100).nullable().optional(),
  seeking_work_months: z.number().int().min(0).max(600).nullable().optional(),
  preferred_locations: z.array(z.union([z.number().int().positive(), z.string()])).nullable().optional(),
  relocation_preference: z.enum(['yes', 'no', 'maybe']).nullable().optional(),
  skills: z.array(z.string().trim().max(80)).nullable().optional(),
  languages: z.array(z.string().trim().max(50)).nullable().optional(),
  experience_summary: z.string().trim().max(3000).nullable().optional(),
  support_needs: z.string().trim().max(2000).nullable().optional(),
  cv_file_id: z.number().int().positive().nullable().optional(),
  portfolio_url: z.string().trim().url().max(255).nullable().optional(),
  referral_permission: z.boolean().optional(),
});

const statusSchema = z.object({
  review_status: z.enum(['submitted', 'under_review', 'information_needed', 'verified', 'closed']),
  note: z.string().trim().max(500).optional(),
});

const verifyQualSchema = z.object({
  verification_status: z.enum(['requested', 'verified', 'rejected']),
});

const createOutcomeSchema = z.object({
  outcome_type: z.enum(['referral', 'interview', 'training', 'placement', 'self_employment']),
  organization_name: z.string().trim().max(190).nullable().optional(),
  outcome_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  notes: z.string().trim().max(500).nullable().optional(),
});

const verifyOutcomeSchema = z.object({
  verified: z.boolean(),
  notes: z.string().trim().max(500).optional(),
});

graduatesRouter.post(
  '/graduates',
  requireAuth,
  withIdempotency('POST /api/graduates'),
  validateBody(createGraduateSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const isStaff = hasPermission(req.user, 'profile:create_assisted') || hasPermission(req.user, 'graduate:manage');
    const profileId = isStaff && d.profile_id ? d.profile_id : req.user.profile_id;
    if (!profileId) {
      throw badRequest('PROFILE_REQUIRED', 'A linked youth profile is required before graduate registration');
    }

    const parsedQuals = d.qualifications.map((q) => ({
      ...q,
      yearMeta: normalizeCompletionYear(q.completion_year_entered, q.completion_calendar),
    }));

    const result = await withTransaction(async (conn) => {
      const [pRows] = await conn.query('SELECT id FROM profiles WHERE id = ? AND deleted_at IS NULL', [profileId]);
      if (!pRows.length) throw notFound('Youth profile not found');

      const [existing] = await conn.query('SELECT id FROM graduate_registrations WHERE profile_id = ?', [profileId]);
      if (existing.length) throw conflict('GRADUATE_EXISTS', 'Graduate registration already exists for this profile');

      const referenceNo = await nextReference(conn, 'OYF-GRD');
      const [ins] = await conn.execute(
        `INSERT INTO graduate_registrations (
          reference_no, profile_id, work_status, support_wanted, availability, seeking_work_months,
          preferred_locations, relocation_preference, skills, languages, experience_summary,
          support_needs, cv_file_id, portfolio_url, referral_permission, referral_permission_at,
          last_confirmed_status, last_confirmed_at, review_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${d.referral_permission ? 'UTC_TIMESTAMP(3)' : 'NULL'}, ?, UTC_TIMESTAMP(3), 'submitted')`,
        [
          referenceNo,
          profileId,
          d.work_status,
          JSON.stringify(d.support_wanted),
          d.availability ?? null,
          d.seeking_work_months ?? null,
          d.preferred_locations ? JSON.stringify(d.preferred_locations) : null,
          d.relocation_preference ?? null,
          d.skills ? JSON.stringify(d.skills) : null,
          d.languages ? JSON.stringify(d.languages) : null,
          d.experience_summary ?? null,
          d.support_needs ?? null,
          d.cv_file_id ?? null,
          d.portfolio_url ?? null,
          d.referral_permission ? 1 : 0,
          d.work_status,
        ]
      );
      const gradId = ins.insertId;

      for (const q of parsedQuals) {
        await conn.execute(
          `INSERT INTO qualifications (
            graduate_registration_id, completed_level, level_other_text, institution_name,
            institution_country, institution_town_campus, completion_year_entered,
            completion_calendar, completion_year_gregorian, award_title, field_of_study,
            grade12_stream, certificate_file_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            gradId,
            q.completed_level,
            q.level_other_text ?? null,
            q.institution_name,
            q.institution_country,
            q.institution_town_campus,
            q.yearMeta.entered,
            q.yearMeta.calendar,
            q.yearMeta.gregorianYear,
            q.award_title ?? null,
            q.field_of_study ?? null,
            q.grade12_stream ?? null,
            q.certificate_file_id ?? null,
          ]
        );
      }

      await recordStatusHistory(conn, {
        entityType: 'graduate_registration',
        entityId: gradId,
        fromStatus: null,
        toStatus: 'submitted',
        changedByUserId: req.user.id,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'graduate_registered',
        entityType: 'graduate_registration',
        entityId: gradId,
        req,
      });

      return { id: gradId, reference_no: referenceNo, review_status: 'submitted' };
    });

    res.status(201).json(result);
  })
);

async function fetchGraduateDetail(id) {
  const [rows] = await pool.query(
    `SELECT g.*, p.profile_code, p.full_name, p.zone_city_id, p.woreda_id, p.registered_office_id
     FROM graduate_registrations g
     JOIN profiles p ON p.id = g.profile_id
     WHERE g.id = ?`,
    [id]
  );
  if (!rows.length) throw notFound('Graduate registration not found');
  const [qualifications] = await pool.query('SELECT * FROM qualifications WHERE graduate_registration_id = ? ORDER BY id', [id]);
  const [outcomes] = await pool.query('SELECT * FROM graduate_outcomes WHERE graduate_registration_id = ? ORDER BY outcome_date DESC', [
    id,
  ]);
  return { ...rows[0], qualifications, outcomes };
}

graduatesRouter.get(
  '/graduates/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!req.user.profile_id) throw notFound('No linked profile');
    const [rows] = await pool.query('SELECT id FROM graduate_registrations WHERE profile_id = ?', [req.user.profile_id]);
    if (!rows.length) throw notFound('Graduate registration not found');
    const graduate = await fetchGraduateDetail(rows[0].id);
    res.json({ graduate });
  })
);

graduatesRouter.patch(
  '/graduates/me',
  requireAuth,
  validateBody(updateOwnGraduateSchema),
  asyncHandler(async (req, res) => {
    if (!req.user.profile_id) throw notFound('No linked profile');
    const [rows] = await pool.query('SELECT id FROM graduate_registrations WHERE profile_id = ?', [req.user.profile_id]);
    if (!rows.length) throw notFound('Graduate registration not found');
    const gradId = rows[0].id;
    const d = req.body;

    const sets = [];
    const params = [];
    const jsonFields = new Set(['support_wanted', 'preferred_locations', 'skills', 'languages']);
    for (const key of [
      'work_status',
      'support_wanted',
      'availability',
      'seeking_work_months',
      'preferred_locations',
      'relocation_preference',
      'skills',
      'languages',
      'experience_summary',
      'support_needs',
      'cv_file_id',
      'portfolio_url',
    ]) {
      if (d[key] !== undefined) {
        sets.push(`${key} = ?`);
        params.push(jsonFields.has(key) && d[key] !== null ? JSON.stringify(d[key]) : d[key]);
      }
    }
    if (d.work_status !== undefined) {
      sets.push('last_confirmed_status = ?, last_confirmed_at = UTC_TIMESTAMP(3)');
      params.push(d.work_status);
    }
    if (d.referral_permission !== undefined) {
      sets.push('referral_permission = ?, referral_permission_at = UTC_TIMESTAMP(3)');
      params.push(d.referral_permission ? 1 : 0);
    }

    if (sets.length) {
      params.push(gradId);
      await pool.execute(`UPDATE graduate_registrations SET ${sets.join(', ')} WHERE id = ?`, params);
      await writeAuditLog(pool, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'graduate_updated_own',
        entityType: 'graduate_registration',
        entityId: gradId,
        req,
        details: { fields: Object.keys(d) },
      });
    }

    const graduate = await fetchGraduateDetail(gradId);
    res.json({ graduate });
  })
);

graduatesRouter.post(
  '/graduates/me/qualifications',
  requireAuth,
  validateBody(qualificationSchema),
  asyncHandler(async (req, res) => {
    if (!req.user.profile_id) throw notFound('No linked profile');
    const [rows] = await pool.query('SELECT id FROM graduate_registrations WHERE profile_id = ?', [req.user.profile_id]);
    if (!rows.length) throw notFound('Graduate registration not found');
    const gradId = rows[0].id;
    const q = req.body;
    const yearMeta = normalizeCompletionYear(q.completion_year_entered, q.completion_calendar);

    const [ins] = await pool.execute(
      `INSERT INTO qualifications (
        graduate_registration_id, completed_level, level_other_text, institution_name,
        institution_country, institution_town_campus, completion_year_entered,
        completion_calendar, completion_year_gregorian, award_title, field_of_study,
        grade12_stream, certificate_file_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        gradId,
        q.completed_level,
        q.level_other_text ?? null,
        q.institution_name,
        q.institution_country,
        q.institution_town_campus,
        yearMeta.entered,
        yearMeta.calendar,
        yearMeta.gregorianYear,
        q.award_title ?? null,
        q.field_of_study ?? null,
        q.grade12_stream ?? null,
        q.certificate_file_id ?? null,
      ]
    );
    res.status(201).json({ id: ins.insertId });
  })
);

graduatesRouter.get(
  '/graduates',
  requirePermission('graduate:manage'),
  asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'graduate:manage');
    if (allowedOffices !== null) {
      if (!allowedOffices.length) return res.json({ graduates: [] });
      where.push('p.registered_office_id IN (?)');
      params.push(allowedOffices);
    }
    if (req.query.review_status) {
      where.push('g.review_status = ?');
      params.push(String(req.query.review_status));
    }
    if (req.query.work_status) {
      where.push('g.work_status = ?');
      params.push(String(req.query.work_status));
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const [rows] = await pool.query(
      `SELECT g.id, g.reference_no, g.profile_id, g.work_status, g.support_wanted,
              g.referral_permission, g.review_status, g.created_at,
              p.profile_code, p.full_name, p.zone_city_id
       FROM graduate_registrations g
       JOIN profiles p ON p.id = g.profile_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY g.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    res.json({ graduates: rows });
  })
);

graduatesRouter.get(
  '/graduates/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const graduate = await fetchGraduateDetail(req.params.id);
    const isOwn = req.user.profile_id && Number(req.user.profile_id) === Number(graduate.profile_id);
    if (!isOwn) {
      if (!hasPermission(req.user, 'graduate:manage')) throw forbidden();
      const allowed = await getAccessibleOfficeIds(pool, req.user, 'graduate:manage');
      if (allowed !== null && graduate.registered_office_id && !allowed.includes(Number(graduate.registered_office_id))) {
        throw forbidden('Graduate record is outside your office/regional scope');
      }
    }
    res.json({ graduate });
  })
);

graduatesRouter.patch(
  '/graduates/:id/status',
  requirePermission('graduate:manage'),
  validateParams(idParam),
  validateBody(statusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, review_status FROM graduate_registrations WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Graduate registration not found');
    const prev = rows[0].review_status;

    await withTransaction(async (conn) => {
      await conn.execute('UPDATE graduate_registrations SET review_status = ? WHERE id = ?', [
        req.body.review_status,
        req.params.id,
      ]);
      await recordStatusHistory(conn, {
        entityType: 'graduate_registration',
        entityId: req.params.id,
        fromStatus: prev,
        toStatus: req.body.review_status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'graduate_status_changed',
        entityType: 'graduate_registration',
        entityId: req.params.id,
        req,
        details: { from: prev, to: req.body.review_status },
      });
    });

    res.json({ id: req.params.id, review_status: req.body.review_status });
  })
);

graduatesRouter.patch(
  '/graduates/:id/qualifications/:qualId/verify',
  requirePermission('graduate:manage'),
  validateParams(qualParam),
  validateBody(verifyQualSchema),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute(
      `UPDATE qualifications
       SET verification_status = ?, verified_by = ?, verified_at = UTC_TIMESTAMP(3)
       WHERE id = ? AND graduate_registration_id = ?`,
      [req.body.verification_status, req.user.id, req.params.qualId, req.params.id]
    );
    if (!upd.affectedRows) throw notFound('Qualification not found');
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'qualification_verification_updated',
      entityType: 'qualification',
      entityId: req.params.qualId,
      req,
      details: { verification_status: req.body.verification_status },
    });
    res.json({ id: req.params.qualId, verification_status: req.body.verification_status });
  })
);

// Referrals and placements are distinct outcome types; verified always starts at 0 until verified explicitly.
graduatesRouter.post(
  '/graduates/:id/outcomes',
  requirePermission('graduate:manage'),
  validateParams(idParam),
  validateBody(createOutcomeSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, referral_permission FROM graduate_registrations WHERE id = ?', [
      req.params.id,
    ]);
    if (!rows.length) throw notFound('Graduate registration not found');

    if (req.body.outcome_type === 'referral' && !rows[0].referral_permission) {
      throw forbidden('Graduate has not granted referral_permission for identified employer referrals');
    }

    const [ins] = await pool.execute(
      `INSERT INTO graduate_outcomes (
        graduate_registration_id, outcome_type, organization_name, outcome_date, verified, recorded_by, notes
      ) VALUES (?, ?, ?, ?, 0, ?, ?)`,
      [
        req.params.id,
        req.body.outcome_type,
        req.body.organization_name ?? null,
        req.body.outcome_date,
        req.user.id,
        req.body.notes ?? null,
      ]
    );

    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'graduate_outcome_recorded',
      entityType: 'graduate_outcome',
      entityId: ins.insertId,
      req,
      details: { outcome_type: req.body.outcome_type, verified: false },
    });

    res.status(201).json({
      id: ins.insertId,
      outcome_type: req.body.outcome_type,
      verified: false,
    });
  })
);

graduatesRouter.patch(
  '/graduates/:id/outcomes/:outcomeId/verify',
  requirePermission('graduate:manage'),
  validateParams(outcomeParam),
  validateBody(verifyOutcomeSchema),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute(
      `UPDATE graduate_outcomes
       SET verified = ?,
           verified_by = ?,
           verified_at = ${req.body.verified ? 'UTC_TIMESTAMP(3)' : 'NULL'},
           notes = COALESCE(?, notes)
       WHERE id = ? AND graduate_registration_id = ?`,
      [req.body.verified ? 1 : 0, req.user.id, req.body.notes ?? null, req.params.outcomeId, req.params.id]
    );
    if (!upd.affectedRows) throw notFound('Graduate outcome not found');
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'graduate_outcome_verified',
      entityType: 'graduate_outcome',
      entityId: req.params.outcomeId,
      req,
      details: { verified: req.body.verified },
    });
    res.json({ id: req.params.outcomeId, verified: req.body.verified });
  })
);
