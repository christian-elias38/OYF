import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { hasPermission, requireAuth, requirePermission } from '../../middleware/auth.js';
import { withIdempotency } from '../../middleware/idempotency.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { normalizeCalendarDate } from '../../utils/dates.js';
import { forbidden, notFound } from '../../utils/errors.js';
import { validateLocationHierarchy } from '../../utils/locationHelpers.js';
import { nextReference } from '../../utils/references.js';

export const csoRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });

const founderSchema = z.object({
  profile_id: z.number().int().positive().nullable().optional(),
  full_name: z.string().trim().min(2).max(190),
  birth_date_entered: z.string().trim().min(8).max(20),
  birth_calendar: z.enum(['ethiopian', 'gregorian']),
  general_location: z.string().trim().min(2).max(190),
  proposed_role: z.string().trim().min(2).max(100),
  participation_confirmed: z.boolean().default(false),
});

const createCsoSchema = z
  .object({
    lead_profile_id: z.number().int().positive().nullable().optional(),
    lead_name: z.string().trim().min(2).max(190),
    contact_method: z.string().trim().min(3).max(190),
    language: z.enum(['om', 'en', 'am']),
    head_office_zone_city_id: z.number().int().positive(),
    head_office_woreda_id: z.number().int().positive(),
    head_office_kebele_id: z.number().int().positive(),
    operating_areas: z.array(z.union([z.number().int().positive(), z.string()])).min(1),
    proposed_name: z.string().trim().min(2).max(190),
    alternative_name: z.string().trim().max(190).nullable().optional(),
    organization_type: z.string().trim().min(2).max(80),
    current_stage: z.string().trim().min(2).max(80),
    problem_addressed: z.string().trim().min(10).max(5000),
    lawful_objectives: z.string().trim().min(10).max(5000),
    activities: z.string().trim().min(10).max(5000),
    beneficiaries: z.string().trim().min(5).max(3000),
    thematic_areas: z.array(z.string().trim().max(80)).min(1),
    team_size: z.number().int().min(2, 'At least 2 founding team members are required').max(10000),
    support_requested: z.array(z.string().trim().max(80)).min(1),
    capacity_needs: z.string().trim().max(3000).nullable().optional(),
    already_registered: z.boolean().default(false),
    registration_authority: z.string().trim().max(190).nullable().optional(),
    registration_number: z.string().trim().max(80).nullable().optional(),
    registration_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
    accuracy_declared: z.literal(true),
    authority_declared: z.literal(true),
    founders_informed_declared: z.literal(true),
    legal_guidance_version: z.string().trim().max(20).nullable().optional(),
    founders: z.array(founderSchema).min(2, 'At least 2 founding members must be listed').max(50),
  })
  .superRefine((d, ctx) => {
    if (d.already_registered) {
      if (!d.registration_authority) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['registration_authority'], message: 'Registration authority is required when already registered' });
      }
      if (!d.registration_number) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['registration_number'], message: 'Registration number is required when already registered' });
      }
      if (!d.registration_date) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['registration_date'], message: 'Registration date is required when already registered' });
      }
    }
  });

const statusSchema = z.object({
  status: z.enum([
    'submitted',
    'initial_review',
    'information_needed',
    'guidance_offered',
    'authority_referral',
    'registration_recorded',
    'closed',
  ]),
  assigned_user_id: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(500).optional(),
});

csoRouter.post(
  '/cso-applications',
  withIdempotency('POST /api/cso-applications'),
  validateBody(createCsoSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const parsedFounders = d.founders.map((f) => {
      const birth = normalizeCalendarDate(f.birth_date_entered, f.birth_calendar, 'founder.birth_date');
      return {
        ...f,
        birthGregorian: birth.gregorian,
        ageEligible: birth.age >= 15 && birth.age <= 35 ? 1 : 0,
      };
    });

    const leadProfileId = d.lead_profile_id ?? req.user?.profile_id ?? null;

    const result = await withTransaction(async (conn) => {
      await validateLocationHierarchy(conn, {
        zoneCityId: d.head_office_zone_city_id,
        woredaId: d.head_office_woreda_id,
        kebeleId: d.head_office_kebele_id,
      });

      const referenceNo = await nextReference(conn, 'OYF-CSO');
      const [ins] = await conn.execute(
        `INSERT INTO cso_applications (
          reference_no, lead_profile_id, lead_name, contact_method, language,
          head_office_zone_city_id, head_office_woreda_id, head_office_kebele_id,
          operating_areas, proposed_name, alternative_name, organization_type, current_stage,
          problem_addressed, lawful_objectives, activities, beneficiaries, thematic_areas,
          team_size, support_requested, capacity_needs, already_registered,
          registration_authority, registration_number, registration_date,
          accuracy_declared, authority_declared, founders_informed_declared, legal_guidance_version, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 1, ?, 'submitted')`,
        [
          referenceNo,
          leadProfileId,
          d.lead_name,
          d.contact_method,
          d.language,
          d.head_office_zone_city_id,
          d.head_office_woreda_id,
          d.head_office_kebele_id,
          JSON.stringify(d.operating_areas),
          d.proposed_name,
          d.alternative_name ?? null,
          d.organization_type,
          d.current_stage,
          d.problem_addressed,
          d.lawful_objectives,
          d.activities,
          d.beneficiaries,
          JSON.stringify(d.thematic_areas),
          d.team_size,
          JSON.stringify(d.support_requested),
          d.capacity_needs ?? null,
          d.already_registered ? 1 : 0,
          d.registration_authority ?? null,
          d.registration_number ?? null,
          d.registration_date ?? null,
          d.legal_guidance_version ?? null,
        ]
      );
      const appId = ins.insertId;

      for (const f of parsedFounders) {
        await conn.execute(
          `INSERT INTO cso_founders (
            cso_application_id, profile_id, full_name, birth_date, birth_calendar,
            age_eligible, general_location, proposed_role, participation_confirmed
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            appId,
            f.profile_id ?? null,
            f.full_name,
            f.birthGregorian,
            f.birth_calendar,
            f.ageEligible,
            f.general_location,
            f.proposed_role,
            f.participation_confirmed ? 1 : 0,
          ]
        );
      }

      await recordStatusHistory(conn, {
        entityType: 'cso_application',
        entityId: appId,
        fromStatus: null,
        toStatus: 'submitted',
        changedByUserId: req.user?.id ?? null,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user?.id ?? null,
        actorRole: req.user?.roles?.[0] ?? null,
        action: 'cso_application_submitted',
        entityType: 'cso_application',
        entityId: appId,
        req,
        details: { founders_count: parsedFounders.length },
      });

      return {
        id: appId,
        reference_no: referenceNo,
        status: 'submitted',
        guidance_disclaimer: 'This application requests OYF guidance and support only; it is not legal registration by the competent authority.',
      };
    });

    res.status(201).json(result);
  })
);

csoRouter.get(
  '/cso-applications',
  requirePermission('cso:review'),
  asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    if (req.query.status) {
      where.push('status = ?');
      params.push(String(req.query.status));
    }
    const limit = Math.min(Number(req.query.limit || 50), 200);
    const offset = Math.max(Number(req.query.offset || 0), 0);
    const [rows] = await pool.query(
      `SELECT id, reference_no, lead_name, proposed_name, organization_type, current_stage,
              team_size, head_office_zone_city_id, status, assigned_user_id, created_at
       FROM cso_applications
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    res.json({ applications: rows });
  })
);

csoRouter.get(
  '/cso-applications/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM cso_applications WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('CSO application not found');
    const appRow = rows[0];
    const isOwner = req.user.profile_id && Number(req.user.profile_id) === Number(appRow.lead_profile_id);
    if (!isOwner && !hasPermission(req.user, 'cso:review')) throw forbidden();

    const [founders] = await pool.query('SELECT * FROM cso_founders WHERE cso_application_id = ? ORDER BY id', [
      req.params.id,
    ]);
    res.json({ application: { ...appRow, founders } });
  })
);

csoRouter.patch(
  '/cso-applications/:id/status',
  requirePermission('cso:review'),
  validateParams(idParam),
  validateBody(statusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status FROM cso_applications WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('CSO application not found');
    const prev = rows[0].status;

    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE cso_applications
         SET status = ?, assigned_user_id = COALESCE(?, assigned_user_id)
         WHERE id = ?`,
        [req.body.status, req.body.assigned_user_id ?? null, req.params.id]
      );
      await recordStatusHistory(conn, {
        entityType: 'cso_application',
        entityId: req.params.id,
        fromStatus: prev,
        toStatus: req.body.status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'cso_application_status_changed',
        entityType: 'cso_application',
        entityId: req.params.id,
        req,
        details: { from: prev, to: req.body.status },
      });
    });

    res.json({ id: req.params.id, status: req.body.status });
  })
);
