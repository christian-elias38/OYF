import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { getAccessibleOfficeIds, hasPermission, requireAuth, requirePermission } from '../../middleware/auth.js';
import { withIdempotency } from '../../middleware/idempotency.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';
import { validateLocationHierarchy } from '../../utils/locationHelpers.js';
import { nextReference } from '../../utils/references.js';

export const membershipRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });

const createOrgAppSchema = z.object({
  legal_name: z.string().trim().min(2).max(190),
  operating_name: z.string().trim().max(190).nullable().optional(),
  membership_category: z.enum(['full', 'associate']),
  organization_type: z.string().trim().min(2).max(80),
  mission: z.string().trim().min(10).max(5000),
  programs: z.string().trim().min(10).max(5000),
  zone_city_id: z.number().int().positive(),
  woreda_id: z.number().int().positive().nullable().optional(),
  kebele_id: z.number().int().positive().nullable().optional(),
  operating_areas: z.array(z.union([z.number().int().positive(), z.string()])).min(1),
  contact_name: z.string().trim().min(2).max(190),
  contact_phone: z.string().trim().max(30).nullable().optional(),
  contact_email: z.string().trim().email().max(190).nullable().optional(),
  representative_name: z.string().trim().min(2).max(190),
  representative_role: z.string().trim().min(2).max(100),
  registration_authority: z.string().trim().max(190).nullable().optional(),
  registration_number: z.string().trim().max(80).nullable().optional(),
  registration_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  youth_participation: z.string().trim().max(3000).nullable().optional(),
  support_needs: z.string().trim().max(3000).nullable().optional(),
  accuracy_declared: z.boolean().default(false),
  obligations_declared: z.boolean().default(false),
  submit: z.boolean().default(true),
  request_directory_listing: z.boolean().default(false),
});

const reviewStatusSchema = z.object({
  status: z.enum(['reviewed', 'information_needed', 'approved', 'declined', 'active', 'renewal_due', 'lapsed', 'withdrawn']),
  decision_reason: z.string().trim().max(500).nullable().optional(),
  valid_until: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

const directorySchema = z.object({
  directory_status: z.enum(['not_requested', 'requested', 'approved', 'withdrawn']),
});

membershipRouter.post(
  '/membership-applications',
  withIdempotency('POST /api/membership-applications'),
  validateBody(createOrgAppSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    if (d.submit && (!d.accuracy_declared || !d.obligations_declared)) {
      throw badRequest('DECLARATIONS_REQUIRED', 'Both accuracy and membership obligations must be declared before submission');
    }

    const initialStatus = d.submit ? 'submitted' : 'draft';
    const directoryStatus = d.request_directory_listing ? 'requested' : 'not_requested';

    const result = await withTransaction(async (conn) => {
      await validateLocationHierarchy(conn, {
        zoneCityId: d.zone_city_id,
        woredaId: d.woreda_id ?? null,
        kebeleId: d.kebele_id ?? null,
      });

      const referenceNo = await nextReference(conn, 'OYF-ORG');
      const [ins] = await conn.execute(
        `INSERT INTO org_applications (
          reference_no, applicant_user_id, legal_name, operating_name, membership_category,
          organization_type, mission, programs, zone_city_id, woreda_id, kebele_id,
          operating_areas, contact_name, contact_phone, contact_email,
          representative_name, representative_role, registration_authority, registration_number,
          registration_date, youth_participation, support_needs,
          accuracy_declared, obligations_declared, status, directory_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          referenceNo,
          req.user?.id ?? null,
          d.legal_name,
          d.operating_name ?? null,
          d.membership_category,
          d.organization_type,
          d.mission,
          d.programs,
          d.zone_city_id,
          d.woreda_id ?? null,
          d.kebele_id ?? null,
          JSON.stringify(d.operating_areas),
          d.contact_name,
          d.contact_phone ?? null,
          d.contact_email ?? null,
          d.representative_name,
          d.representative_role,
          d.registration_authority ?? null,
          d.registration_number ?? null,
          d.registration_date ?? null,
          d.youth_participation ?? null,
          d.support_needs ?? null,
          d.accuracy_declared ? 1 : 0,
          d.obligations_declared ? 1 : 0,
          initialStatus,
          directoryStatus,
        ]
      );

      await recordStatusHistory(conn, {
        entityType: 'org_application',
        entityId: ins.insertId,
        fromStatus: null,
        toStatus: initialStatus,
        changedByUserId: req.user?.id ?? null,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user?.id ?? null,
        actorRole: req.user?.roles?.[0] ?? null,
        action: 'membership_application_created',
        entityType: 'org_application',
        entityId: ins.insertId,
        req,
        details: { status: initialStatus, membership_category: d.membership_category },
      });

      return { id: ins.insertId, reference_no: referenceNo, status: initialStatus };
    });

    res.status(201).json(result);
  })
);

membershipRouter.get(
  '/membership-applications',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canReview = hasPermission(req.user, 'membership:review');
    const where = [];
    const params = [];
    if (!canReview) {
      where.push('applicant_user_id = ?');
      params.push(req.user.id);
    } else {
      const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'membership:review');
      if (allowedOffices !== null && allowedOffices.length) {
        const [oLocs] = await pool.query('SELECT DISTINCT location_id FROM offices WHERE id IN (?) AND location_id IS NOT NULL', [allowedOffices]);
        const locIds = oLocs.map((r) => r.location_id);
        if (locIds.length) {
          where.push('(zone_city_id IN (?) OR woreda_id IN (?) OR kebele_id IN (?))');
          params.push(locIds, locIds, locIds);
        }
      }
      if (req.query.status) {
        where.push('status = ?');
        params.push(String(req.query.status));
      }
    }

    const [rows] = await pool.query(
      `SELECT id, reference_no, legal_name, operating_name, membership_category,
              organization_type, zone_city_id, status, directory_status, valid_until, created_at
       FROM org_applications
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY id DESC LIMIT 200`,
      params
    );
    res.json({ applications: rows });
  })
);

membershipRouter.get(
  '/membership-applications/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM org_applications WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Membership application not found');
    const appRow = rows[0];
    const isOwner = appRow.applicant_user_id && Number(appRow.applicant_user_id) === Number(req.user.id);
    if (!isOwner && !hasPermission(req.user, 'membership:review')) throw forbidden();
    res.json({ application: appRow });
  })
);

membershipRouter.patch(
  '/membership-applications/:id',
  requireAuth,
  validateParams(idParam),
  validateBody(createOrgAppSchema.partial()),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM org_applications WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Membership application not found');
    const existing = rows[0];
    if (!existing.applicant_user_id || Number(existing.applicant_user_id) !== Number(req.user.id)) {
      throw forbidden('Only the applicant can update this membership application');
    }
    if (!['draft', 'information_needed'].includes(existing.status)) {
      throw badRequest('INVALID_STATE', 'Only draft or information_needed applications can be edited');
    }

    const d = req.body;
    const willSubmit = d.submit === true;
    const acc = d.accuracy_declared ?? Boolean(existing.accuracy_declared);
    const obl = d.obligations_declared ?? Boolean(existing.obligations_declared);
    if (willSubmit && (!acc || !obl)) {
      throw badRequest('DECLARATIONS_REQUIRED', 'Both accuracy and membership obligations must be declared before submission');
    }

    const sets = [];
    const params = [];
    const simpleFields = [
      'legal_name', 'operating_name', 'membership_category', 'organization_type', 'mission', 'programs',
      'zone_city_id', 'woreda_id', 'kebele_id', 'contact_name', 'contact_phone', 'contact_email',
      'representative_name', 'representative_role', 'registration_authority', 'registration_number',
      'registration_date', 'youth_participation', 'support_needs',
    ];
    for (const f of simpleFields) {
      if (d[f] !== undefined) {
        sets.push(`${f} = ?`);
        params.push(d[f]);
      }
    }
    if (d.operating_areas !== undefined) {
      sets.push('operating_areas = ?');
      params.push(JSON.stringify(d.operating_areas));
    }
    if (d.accuracy_declared !== undefined) {
      sets.push('accuracy_declared = ?');
      params.push(d.accuracy_declared ? 1 : 0);
    }
    if (d.obligations_declared !== undefined) {
      sets.push('obligations_declared = ?');
      params.push(d.obligations_declared ? 1 : 0);
    }
    if (willSubmit) {
      sets.push("status = 'submitted'");
    }

    if (sets.length) {
      await withTransaction(async (conn) => {
        if (d.zone_city_id || d.woreda_id || d.kebele_id) {
          await validateLocationHierarchy(conn, {
            zoneCityId: d.zone_city_id ?? existing.zone_city_id,
            woredaId: d.woreda_id !== undefined ? d.woreda_id : existing.woreda_id,
            kebeleId: d.kebele_id !== undefined ? d.kebele_id : existing.kebele_id,
          });
        }
        params.push(req.params.id);
        await conn.execute(`UPDATE org_applications SET ${sets.join(', ')} WHERE id = ?`, params);
        if (willSubmit) {
          await recordStatusHistory(conn, {
            entityType: 'org_application',
            entityId: req.params.id,
            fromStatus: existing.status,
            toStatus: 'submitted',
            changedByUserId: req.user.id,
          });
        }
        await writeAuditLog(conn, {
          actorUserId: req.user.id,
          actorRole: req.user.roles[0] || null,
          action: willSubmit ? 'membership_application_submitted' : 'membership_application_updated',
          entityType: 'org_application',
          entityId: req.params.id,
          req,
          details: { from: existing.status, to: willSubmit ? 'submitted' : existing.status, fields: Object.keys(d) },
        });
      });
    }

    const [updated] = await pool.query('SELECT * FROM org_applications WHERE id = ?', [req.params.id]);
    res.json({ application: updated[0] });
  })
);

membershipRouter.patch(
  '/membership-applications/:id/status',
  requirePermission('membership:review'),
  validateParams(idParam),
  validateBody(reviewStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status FROM org_applications WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Membership application not found');
    const prev = rows[0].status;
    const isDecision = ['approved', 'declined', 'active'].includes(req.body.status);

    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE org_applications
         SET status = ?,
             decision_reason = COALESCE(?, decision_reason),
             valid_until = COALESCE(?, valid_until),
             decided_by = ${isDecision ? '?' : 'decided_by'},
             decided_at = ${isDecision ? 'UTC_TIMESTAMP(3)' : 'decided_at'}
         WHERE id = ?`,
        isDecision
          ? [req.body.status, req.body.decision_reason ?? null, req.body.valid_until ?? null, req.user.id, req.params.id]
          : [req.body.status, req.body.decision_reason ?? null, req.body.valid_until ?? null, req.params.id]
      );
      await recordStatusHistory(conn, {
        entityType: 'org_application',
        entityId: req.params.id,
        fromStatus: prev,
        toStatus: req.body.status,
        changedByUserId: req.user.id,
        note: req.body.decision_reason ?? null,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'membership_status_changed',
        entityType: 'org_application',
        entityId: req.params.id,
        req,
        details: { from: prev, to: req.body.status },
      });
    });

    res.json({ id: req.params.id, status: req.body.status });
  })
);

membershipRouter.patch(
  '/membership-applications/:id/directory',
  requireAuth,
  validateParams(idParam),
  validateBody(directorySchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM org_applications WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Membership application not found');
    const appRow = rows[0];
    const isReviewer = hasPermission(req.user, 'membership:review');
    const isOwner = appRow.applicant_user_id && Number(appRow.applicant_user_id) === Number(req.user.id);

    if (req.body.directory_status === 'approved') {
      if (!isReviewer) throw forbidden('Only membership reviewers can approve public directory listing');
      if (!['approved', 'active'].includes(appRow.status)) {
        throw badRequest('MEMBERSHIP_NOT_ACTIVE', 'Only approved or active members can be listed in the public directory');
      }
    } else if (!isReviewer && !isOwner) {
      throw forbidden();
    }

    await pool.execute(
      `UPDATE org_applications
       SET directory_status = ?,
           directory_permission_at = ${req.body.directory_status === 'approved' ? 'UTC_TIMESTAMP(3)' : 'directory_permission_at'}
       WHERE id = ?`,
      [req.body.directory_status, req.params.id]
    );

    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'membership_directory_updated',
      entityType: 'org_application',
      entityId: req.params.id,
      req,
      details: { directory_status: req.body.directory_status },
    });

    res.json({ id: req.params.id, directory_status: req.body.directory_status });
  })
);

// Public directory returns only approved/active members who have explicitly approved directory listing.
membershipRouter.get(
  '/public/member-directory',
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT oa.id, oa.legal_name, oa.operating_name, oa.membership_category,
              oa.organization_type, oa.mission, oa.operating_areas,
              l.name_en AS zone_name_en, l.name_om AS zone_name_om
       FROM org_applications oa
       JOIN locations l ON l.id = oa.zone_city_id
       WHERE oa.status IN ('approved', 'active') AND oa.directory_status = 'approved'
       ORDER BY oa.legal_name`
    );
    res.json({ members: rows });
  })
);
