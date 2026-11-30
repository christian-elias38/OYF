import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { hasPermission, requireAuth, requirePermission } from '../../middleware/auth.js';
import { withIdempotency } from '../../middleware/idempotency.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { nextReference } from '../../utils/references.js';

export const volunteersRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });
const placementParam = z.object({ placementId: z.coerce.number().int().positive() });
const attendanceParam = z.object({ attId: z.coerce.number().int().positive() });

const seasonSchema = z.object({
  season: z.enum(['summer', 'winter']),
  year: z.number().int().min(2024).max(2100),
  local_name_om: z.string().trim().max(100).nullable().optional(),
  local_name_en: z.string().trim().max(100).nullable().optional(),
  local_name_am: z.string().trim().max(100).nullable().optional(),
  starts_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const opportunitySchema = z.object({
  code: z.string().trim().min(2).max(30),
  title_om: z.string().trim().max(190).nullable().optional(),
  title_en: z.string().trim().min(2).max(190),
  title_am: z.string().trim().max(190).nullable().optional(),
  description: z.string().trim().max(3000).nullable().optional(),
  season_id: z.number().int().positive().nullable().optional(),
  location_id: z.number().int().positive().nullable().optional(),
  role_eligibility: z.string().trim().max(2000).nullable().optional(),
  requires_credentials: z.boolean().default(false),
  requires_emergency_contact: z.boolean().default(false),
  is_clinical_hazardous_or_emergency: z.boolean().default(false),
  starts_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  capacity: z.number().int().positive().nullable().optional(),
  status: z.enum(['draft', 'open', 'closed', 'completed']).default('draft'),
});

const registerVolunteerSchema = z.object({
  profile_id: z.number().int().positive().optional(),
  season: z.enum(['summer', 'winter', 'both']),
  interests: z.array(z.string().trim().max(80)).min(1),
  opportunity_id: z.number().int().positive().nullable().optional(),
  available_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  available_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  available_days: z.array(z.string().trim().max(20)).min(1),
  available_times: z.string().trim().min(2).max(100),
  max_hours_per_week: z.number().int().min(1).max(80),
  preferred_location_id: z.number().int().positive().nullable().optional(),
  willing_to_travel: z.boolean().nullable().optional(),
  skills: z.string().trim().max(2000).nullable().optional(),
  languages: z.array(z.string().trim().max(50)).nullable().optional(),
  previous_service: z.string().trim().max(2000).nullable().optional(),
  support_needs: z.string().trim().max(2000).nullable().optional(),
  credentials: z.string().trim().max(2000).nullable().optional(),
  emergency_contact_name: z.string().trim().max(190).nullable().optional(),
  emergency_contact_phone: z.string().trim().max(30).nullable().optional(),
  photo_story_permission: z.boolean().default(false),
});

const regStatusSchema = z.object({
  status: z.enum([
    'registered',
    'reviewed',
    'selected',
    'waitlisted',
    'placement_accepted',
    'inducted',
    'active',
    'completed',
    'withdrawn',
  ]),
  note: z.string().trim().max(500).optional(),
});

const createPlacementSchema = z.object({
  opportunity_id: z.number().int().positive(),
  supervisor_user_id: z.number().int().positive(),
  starts_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

const placementStatusSchema = z.object({
  status: z.enum(['offered', 'accepted', 'inducted', 'active', 'completed', 'withdrawn']),
});

const attendanceSchema = z.object({
  service_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  hours: z.number().positive().max(24),
});

// --- Seasons & Opportunities ---
volunteersRouter.get(
  '/volunteer-seasons',
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM volunteer_seasons ORDER BY year DESC, season');
    res.json({ seasons: rows });
  })
);

volunteersRouter.post(
  '/volunteer-seasons',
  requirePermission('volunteer:manage'),
  validateBody(seasonSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    try {
      const [ins] = await pool.execute(
        `INSERT INTO volunteer_seasons (season, year, local_name_om, local_name_en, local_name_am, starts_on, ends_on)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [d.season, d.year, d.local_name_om ?? null, d.local_name_en ?? null, d.local_name_am ?? null, d.starts_on, d.ends_on]
      );
      res.status(201).json({ id: ins.insertId });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('SEASON_EXISTS', 'Season for this year already exists');
      throw err;
    }
  })
);

volunteersRouter.get(
  '/volunteer-opportunities',
  asyncHandler(async (req, res) => {
    const canManage = hasPermission(req.user, 'volunteer:manage');
    const [rows] = await pool.query(
      `SELECT * FROM volunteer_opportunities
       ${canManage ? '' : "WHERE status = 'open'"}
       ORDER BY id DESC`
    );
    res.json({ opportunities: rows });
  })
);

volunteersRouter.post(
  '/volunteer-opportunities',
  requirePermission('volunteer:manage'),
  validateBody(opportunitySchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    try {
      const [ins] = await pool.execute(
        `INSERT INTO volunteer_opportunities (
          code, title_om, title_en, title_am, description, season_id, location_id,
          role_eligibility, requires_credentials, requires_emergency_contact,
          is_clinical_hazardous_or_emergency, starts_on, ends_on, capacity, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          d.code,
          d.title_om ?? null,
          d.title_en,
          d.title_am ?? null,
          d.description ?? null,
          d.season_id ?? null,
          d.location_id ?? null,
          d.role_eligibility ?? null,
          d.requires_credentials ? 1 : 0,
          d.requires_emergency_contact ? 1 : 0,
          d.is_clinical_hazardous_or_emergency ? 1 : 0,
          d.starts_on ?? null,
          d.ends_on ?? null,
          d.capacity ?? null,
          d.status,
        ]
      );
      res.status(201).json({ id: ins.insertId });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('DUPLICATE_OPPORTUNITY_CODE', 'Opportunity code already exists');
      throw err;
    }
  })
);

volunteersRouter.patch(
  '/volunteer-opportunities/:id',
  requirePermission('volunteer:manage'),
  validateParams(idParam),
  validateBody(opportunitySchema.partial().omit({ code: true })),
  asyncHandler(async (req, res) => {
    const [existing] = await pool.query('SELECT id FROM volunteer_opportunities WHERE id = ?', [req.params.id]);
    if (!existing.length) throw notFound('Opportunity not found');
    const updates = [];
    const params = [];
    for (const [k, v] of Object.entries(req.body)) {
      if (v !== undefined) {
        updates.push(`${k} = ?`);
        params.push(typeof v === 'boolean' ? (v ? 1 : 0) : v);
      }
    }
    if (updates.length) {
      params.push(req.params.id);
      await pool.execute(`UPDATE volunteer_opportunities SET ${updates.join(', ')} WHERE id = ?`, params);
    }
    const [rows] = await pool.query('SELECT * FROM volunteer_opportunities WHERE id = ?', [req.params.id]);
    res.json({ opportunity: rows[0] });
  })
);

// --- Volunteer Registrations ---
volunteersRouter.post(
  '/volunteers',
  requireAuth,
  withIdempotency('POST /api/volunteers'),
  validateBody(registerVolunteerSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const isStaff = hasPermission(req.user, 'profile:create_assisted') || hasPermission(req.user, 'volunteer:manage');
    const profileId = isStaff && d.profile_id ? d.profile_id : req.user.profile_id;
    if (!profileId) throw badRequest('PROFILE_REQUIRED', 'A linked youth profile is required');
    if (d.available_from > d.available_to) {
      throw badRequest('INVALID_DATE_RANGE', 'available_from must be on or before available_to');
    }

    const result = await withTransaction(async (conn) => {
      if (d.opportunity_id) {
        const [opps] = await conn.query('SELECT * FROM volunteer_opportunities WHERE id = ?', [d.opportunity_id]);
        if (!opps.length) throw notFound('Opportunity not found');
        if (opps[0].status !== 'open') {
          throw badRequest('OPPORTUNITY_NOT_OPEN', 'This volunteer opportunity is not open for registration');
        }
        if (opps[0].requires_credentials && !d.credentials) {
          throw badRequest('CREDENTIALS_REQUIRED', 'This opportunity requires credentials');
        }
        if (opps[0].requires_emergency_contact && (!d.emergency_contact_name || !d.emergency_contact_phone)) {
          throw badRequest('EMERGENCY_CONTACT_REQUIRED', 'This opportunity requires an emergency contact');
        }
      }

      const referenceNo = await nextReference(conn, 'OYF-VOL');
      const [ins] = await conn.execute(
        `INSERT INTO volunteer_registrations (
          reference_no, profile_id, season, interests, opportunity_id,
          available_from, available_to, available_days, available_times, max_hours_per_week,
          preferred_location_id, willing_to_travel, skills, languages, previous_service,
          support_needs, credentials, emergency_contact_name, emergency_contact_phone,
          photo_story_permission, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'registered')`,
        [
          referenceNo,
          profileId,
          d.season,
          JSON.stringify(d.interests),
          d.opportunity_id ?? null,
          d.available_from,
          d.available_to,
          JSON.stringify(d.available_days),
          d.available_times,
          d.max_hours_per_week,
          d.preferred_location_id ?? null,
          d.willing_to_travel === undefined || d.willing_to_travel === null ? null : d.willing_to_travel ? 1 : 0,
          d.skills ?? null,
          d.languages ? JSON.stringify(d.languages) : null,
          d.previous_service ?? null,
          d.support_needs ?? null,
          d.credentials ?? null,
          d.emergency_contact_name ?? null,
          d.emergency_contact_phone ?? null,
          d.photo_story_permission ? 1 : 0,
        ]
      );

      await recordStatusHistory(conn, {
        entityType: 'volunteer_registration',
        entityId: ins.insertId,
        fromStatus: null,
        toStatus: 'registered',
        changedByUserId: req.user.id,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'volunteer_registered',
        entityType: 'volunteer_registration',
        entityId: ins.insertId,
        req,
      });

      return { id: ins.insertId, reference_no: referenceNo, status: 'registered' };
    });

    res.status(201).json(result);
  })
);

volunteersRouter.get(
  '/volunteers/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    if (!req.user.profile_id) return res.json({ registrations: [] });
    const [rows] = await pool.query('SELECT * FROM volunteer_registrations WHERE profile_id = ? ORDER BY id DESC', [
      req.user.profile_id,
    ]);
    res.json({ registrations: rows });
  })
);

volunteersRouter.get(
  '/volunteers',
  requirePermission('volunteer:manage'),
  asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    if (req.query.status) {
      where.push('vr.status = ?');
      params.push(String(req.query.status));
    }
    if (req.query.season) {
      where.push('vr.season = ?');
      params.push(String(req.query.season));
    }
    const [rows] = await pool.query(
      `SELECT vr.id, vr.reference_no, vr.profile_id, vr.season, vr.opportunity_id,
              vr.status, vr.created_at, p.profile_code, p.full_name
       FROM volunteer_registrations vr
       JOIN profiles p ON p.id = vr.profile_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY vr.id DESC LIMIT 200`,
      params
    );
    res.json({ volunteers: rows });
  })
);

volunteersRouter.get(
  '/volunteers/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM volunteer_registrations WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Volunteer registration not found');
    const reg = rows[0];
    const isOwn = req.user.profile_id && Number(req.user.profile_id) === Number(reg.profile_id);
    if (!isOwn && !hasPermission(req.user, 'volunteer:manage')) throw forbidden();

    const [placements] = await pool.query('SELECT * FROM volunteer_placements WHERE registration_id = ?', [reg.id]);
    const [certificates] = await pool.query('SELECT * FROM volunteer_certificates WHERE registration_id = ?', [reg.id]);
    res.json({ volunteer: { ...reg, placements, certificate: certificates[0] || null } });
  })
);

volunteersRouter.patch(
  '/volunteers/:id/status',
  requirePermission('volunteer:manage'),
  validateParams(idParam),
  validateBody(regStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status FROM volunteer_registrations WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Volunteer registration not found');
    const prev = rows[0].status;

    await withTransaction(async (conn) => {
      await conn.execute('UPDATE volunteer_registrations SET status = ? WHERE id = ?', [req.body.status, req.params.id]);
      await recordStatusHistory(conn, {
        entityType: 'volunteer_registration',
        entityId: req.params.id,
        fromStatus: prev,
        toStatus: req.body.status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'volunteer_status_changed',
        entityType: 'volunteer_registration',
        entityId: req.params.id,
        req,
        details: { from: prev, to: req.body.status },
      });
    });

    res.json({ id: req.params.id, status: req.body.status });
  })
);

volunteersRouter.post(
  '/volunteers/:id/withdraw',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, profile_id, status FROM volunteer_registrations WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Volunteer registration not found');
    const reg = rows[0];
    if (!req.user.profile_id || Number(req.user.profile_id) !== Number(reg.profile_id)) {
      throw forbidden('Only the volunteer can withdraw their registration');
    }
    if (['completed', 'withdrawn'].includes(reg.status)) {
      throw badRequest('INVALID_STATE', `Cannot withdraw registration in status "${reg.status}"`);
    }
    await withTransaction(async (conn) => {
      await conn.execute("UPDATE volunteer_registrations SET status = 'withdrawn' WHERE id = ?", [reg.id]);
      await recordStatusHistory(conn, {
        entityType: 'volunteer_registration',
        entityId: reg.id,
        fromStatus: reg.status,
        toStatus: 'withdrawn',
        changedByUserId: req.user.id,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'volunteer_withdrawn',
        entityType: 'volunteer_registration',
        entityId: reg.id,
        req,
        details: { from: reg.status, to: 'withdrawn' },
      });
    });
    res.json({ id: reg.id, status: 'withdrawn' });
  })
);

// --- Placements, Attendance & Certificates ---
volunteersRouter.post(
  '/volunteers/:id/placements',
  requirePermission('volunteer:manage'),
  validateParams(idParam),
  validateBody(createPlacementSchema),
  asyncHandler(async (req, res) => {
    const [reg] = await pool.query('SELECT * FROM volunteer_registrations WHERE id = ?', [req.params.id]);
    if (!reg.length) throw notFound('Volunteer registration not found');
    const [opps] = await pool.query('SELECT * FROM volunteer_opportunities WHERE id = ?', [req.body.opportunity_id]);
    if (!opps.length) throw notFound('Opportunity not found');
    if (opps[0].requires_credentials && !reg[0].credentials) {
      throw badRequest('CREDENTIALS_REQUIRED', 'Volunteer lacks required credentials for this placement');
    }
    if (opps[0].requires_emergency_contact && (!reg[0].emergency_contact_name || !reg[0].emergency_contact_phone)) {
      throw badRequest('EMERGENCY_CONTACT_REQUIRED', 'Volunteer lacks required emergency contact for this placement');
    }

    const [sup] = await pool.query("SELECT id FROM users WHERE id = ? AND user_type = 'staff' AND status = 'active'", [
      req.body.supervisor_user_id,
    ]);
    if (!sup.length) throw badRequest('INVALID_SUPERVISOR', 'Placements must have an active staff supervisor');

    const [ins] = await pool.execute(
      `INSERT INTO volunteer_placements (registration_id, opportunity_id, supervisor_user_id, starts_on, ends_on, status)
       VALUES (?, ?, ?, ?, ?, 'offered')`,
      [req.params.id, req.body.opportunity_id, req.body.supervisor_user_id, req.body.starts_on, req.body.ends_on ?? null]
    );
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'volunteer_placement_created',
      entityType: 'volunteer_placement',
      entityId: ins.insertId,
      req,
    });
    res.status(201).json({ id: ins.insertId, status: 'offered' });
  })
);

volunteersRouter.patch(
  '/volunteer-placements/:placementId/status',
  requireAuth,
  validateParams(placementParam),
  validateBody(placementStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM volunteer_placements WHERE id = ?', [req.params.placementId]);
    if (!rows.length) throw notFound('Placement not found');
    const p = rows[0];
    const isSupervisor = Number(p.supervisor_user_id) === Number(req.user.id);
    if (!isSupervisor && !hasPermission(req.user, 'volunteer:manage')) throw forbidden();

    await pool.execute('UPDATE volunteer_placements SET status = ? WHERE id = ?', [
      req.body.status,
      req.params.placementId,
    ]);
    res.json({ id: req.params.placementId, status: req.body.status });
  })
);

volunteersRouter.post(
  '/volunteer-placements/:placementId/attendance',
  requireAuth,
  validateParams(placementParam),
  validateBody(attendanceSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM volunteer_placements WHERE id = ?', [req.params.placementId]);
    if (!rows.length) throw notFound('Placement not found');
    const isSupervisor = Number(rows[0].supervisor_user_id) === Number(req.user.id);
    if (!isSupervisor && !hasPermission(req.user, 'volunteer:manage')) throw forbidden();

    try {
      const [ins] = await pool.execute(
        `INSERT INTO volunteer_attendance (placement_id, service_date, hours)
         VALUES (?, ?, ?)`,
        [req.params.placementId, req.body.service_date, req.body.hours]
      );
      res.status(201).json({ id: ins.insertId, confirmed: false });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('ATTENDANCE_EXISTS', 'Attendance for this date already logged');
      throw err;
    }
  })
);

volunteersRouter.post(
  '/volunteer-attendance/:attId/confirm',
  requireAuth,
  validateParams(attendanceParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT va.id, vp.supervisor_user_id
       FROM volunteer_attendance va
       JOIN volunteer_placements vp ON vp.id = va.placement_id
       WHERE va.id = ?`,
      [req.params.attId]
    );
    if (!rows.length) throw notFound('Attendance record not found');
    const isSupervisor = Number(rows[0].supervisor_user_id) === Number(req.user.id);
    if (!isSupervisor && !hasPermission(req.user, 'volunteer:manage')) throw forbidden();

    await pool.execute('UPDATE volunteer_attendance SET confirmed_by = ?, confirmed_at = UTC_TIMESTAMP(3) WHERE id = ?', [
      req.user.id,
      req.params.attId,
    ]);
    res.json({ id: req.params.attId, confirmed: true });
  })
);

// Certificates are issued ONLY after verified service completion and CONFIRMED attendance hours.
volunteersRouter.post(
  '/volunteers/:id/certificate',
  requirePermission('volunteer:manage'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const cert = await withTransaction(async (conn) => {
      const [reg] = await conn.query('SELECT id, status FROM volunteer_registrations WHERE id = ?', [req.params.id]);
      if (!reg.length) throw notFound('Volunteer registration not found');

      const [completedPlacements] = await conn.query(
        "SELECT id FROM volunteer_placements WHERE registration_id = ? AND status = 'completed'",
        [req.params.id]
      );
      if (reg[0].status !== 'completed' && !completedPlacements.length) {
        throw badRequest(
          'SERVICE_NOT_COMPLETED',
          'Certificates can only be issued after verified service completion'
        );
      }

      const [existingCert] = await conn.query('SELECT * FROM volunteer_certificates WHERE registration_id = ?', [
        req.params.id,
      ]);
      if (existingCert.length) throw conflict('CERTIFICATE_EXISTS', 'Certificate already issued for this registration');

      const [hoursRows] = await conn.query(
        `SELECT COALESCE(SUM(va.hours), 0) AS confirmed_hours
         FROM volunteer_attendance va
         JOIN volunteer_placements vp ON vp.id = va.placement_id
         WHERE vp.registration_id = ? AND va.confirmed_at IS NOT NULL`,
        [req.params.id]
      );
      const verifiedHours = Number(hoursRows[0].confirmed_hours || 0);
      if (verifiedHours <= 0) {
        throw badRequest(
          'NO_CONFIRMED_HOURS',
          'Certificates can only be issued after at least one attendance entry is confirmed'
        );
      }

      const certNo = await nextReference(conn, 'OYF-CRT');
      const [ins] = await conn.execute(
        `INSERT INTO volunteer_certificates (registration_id, certificate_no, verified_hours, issued_by)
         VALUES (?, ?, ?, ?)`,
        [req.params.id, certNo, verifiedHours, req.user.id]
      );
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'volunteer_certificate_issued',
        entityType: 'volunteer_certificate',
        entityId: ins.insertId,
        req,
        details: { verified_hours: verifiedHours },
      });

      return { id: ins.insertId, certificate_no: certNo, verified_hours: verifiedHours };
    });

    res.status(201).json({ certificate: cert });
  })
);
