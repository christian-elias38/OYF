import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../config/db.js';
import { hasPermission, requireAuth, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { getLocationOrFail, importLocationsList } from './locations.service.js';

export const locationsRouter = Router();

const levelEnum = z.enum(['region', 'zone', 'city_admin', 'woreda', 'kebele']);
const statusEnum = z.enum(['approved', 'pending', 'retired']);

const idParam = z.object({ id: z.coerce.number().int().positive() });

const createLocationSchema = z.object({
  parent_id: z.number().int().positive().nullable().optional(),
  level: levelEnum,
  code: z.string().trim().min(2).max(30),
  name_om: z.string().trim().max(150).nullable().optional(),
  name_en: z.string().trim().min(1).max(150),
  name_am: z.string().trim().max(150).nullable().optional(),
  status: statusEnum.default('approved'),
});

const patchLocationSchema = z.object({
  name_om: z.string().trim().max(150).nullable().optional(),
  name_en: z.string().trim().min(1).max(150).optional(),
  name_am: z.string().trim().max(150).nullable().optional(),
  status: statusEnum.optional(),
});

const importLocationsSchema = z.object({
  locations: z
    .array(
      z.object({
        code: z.string().trim().min(2).max(30),
        parent_code: z.string().trim().min(2).max(30).nullable().optional(),
        level: levelEnum,
        name_om: z.string().trim().max(150).nullable().optional(),
        name_en: z.string().trim().min(1).max(150),
        name_am: z.string().trim().max(150).nullable().optional(),
        status: statusEnum.default('approved'),
      })
    )
    .min(1)
    .max(10000),
});

locationsRouter.get(
  '/locations',
  asyncHandler(async (req, res) => {
    const canManage = hasPermission(req.user, 'location:manage');
    const { parent_id, level, status, q } = req.query;

    const where = [];
    const params = [];

    if (parent_id !== undefined) {
      if (parent_id === 'null' || parent_id === '') {
        where.push('parent_id IS NULL');
      } else {
        where.push('parent_id = ?');
        params.push(Number(parent_id));
      }
    }
    if (level) {
      where.push('level = ?');
      params.push(String(level));
    }
    if (status && canManage) {
      where.push('status = ?');
      params.push(String(status));
    } else if (!canManage) {
      where.push("status = 'approved'");
    }
    if (q) {
      const like = `%${String(q).trim()}%`;
      where.push('(code LIKE ? OR name_en LIKE ? OR name_om LIKE ? OR name_am LIKE ?)');
      params.push(like, like, like, like);
    }

    const sql = `SELECT id, parent_id, level, code, name_om, name_en, name_am, status
                 FROM locations
                 ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
                 ORDER BY level, name_en`;
    const [rows] = await pool.query(sql, params);
    res.json({ locations: rows });
  })
);

locationsRouter.post(
  '/locations',
  requirePermission('location:manage'),
  validateBody(createLocationSchema),
  asyncHandler(async (req, res) => {
    const data = req.body;
    if (data.level === 'region' && data.parent_id) {
      throw badRequest('INVALID_PARENT', 'Region cannot have a parent_id');
    }
    if (data.level !== 'region' && !data.parent_id) {
      throw badRequest('PARENT_REQUIRED', `${data.level} requires a parent_id`);
    }
    if (data.parent_id) {
      const parent = await getLocationOrFail(data.parent_id);
      const allowedParents = {
        zone: ['region'],
        city_admin: ['region'],
        woreda: ['zone', 'city_admin'],
        kebele: ['woreda'],
      };
      if (!allowedParents[data.level]?.includes(parent.level)) {
        throw badRequest(
          'INVALID_LOCATION_HIERARCHY',
          `Level ${data.level} cannot have parent level ${parent.level}`
        );
      }
    }

    try {
      const [result] = await pool.execute(
        `INSERT INTO locations (parent_id, level, code, name_om, name_en, name_am, status)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [data.parent_id ?? null, data.level, data.code, data.name_om ?? null, data.name_en, data.name_am ?? null, data.status]
      );
      await writeAuditLog(pool, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'location_created',
        entityType: 'location',
        entityId: result.insertId,
        req,
        details: { code: data.code, level: data.level },
      });
      const created = await getLocationOrFail(result.insertId);
      res.status(201).json({ location: created });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('DUPLICATE_CODE', 'Location code already exists');
      throw err;
    }
  })
);

locationsRouter.patch(
  '/locations/:id',
  requirePermission('location:manage'),
  validateParams(idParam),
  validateBody(patchLocationSchema),
  asyncHandler(async (req, res) => {
    const existing = await getLocationOrFail(req.params.id);
    const updates = [];
    const params = [];
    for (const key of ['name_om', 'name_en', 'name_am', 'status']) {
      if (req.body[key] !== undefined) {
        updates.push(`${key} = ?`);
        params.push(req.body[key]);
      }
    }
    if (!updates.length) return res.json({ location: existing });

    params.push(req.params.id);
    await pool.execute(`UPDATE locations SET ${updates.join(', ')} WHERE id = ?`, params);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'location_updated',
      entityType: 'location',
      entityId: req.params.id,
      req,
      details: { fields: Object.keys(req.body) },
    });
    const updated = await getLocationOrFail(req.params.id);
    res.json({ location: updated });
  })
);

locationsRouter.post(
  '/locations/import',
  requirePermission('location:manage'),
  validateBody(importLocationsSchema),
  asyncHandler(async (req, res) => {
    const summary = await importLocationsList(req.body.locations);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'locations_imported',
      entityType: 'location',
      req,
      details: summary,
    });
    res.json(summary);
  })
);

// --- Offices ---
const createOfficeSchema = z.object({
  code: z.string().trim().min(2).max(30),
  name: z.string().trim().min(2).max(190),
  office_type: z.enum(['head_office', 'regional', 'zone', 'city', 'woreda']),
  location_id: z.number().int().positive().nullable().optional(),
  parent_office_id: z.number().int().positive().nullable().optional(),
  status: z.enum(['active', 'inactive']).default('active'),
});

const patchOfficeSchema = createOfficeSchema.partial().omit({ code: true });

locationsRouter.get(
  '/offices',
  asyncHandler(async (req, res) => {
    const canManage = hasPermission(req.user, 'location:manage');
    const [rows] = await pool.query(
      `SELECT o.id, o.code, o.name, o.office_type, o.location_id, o.parent_office_id, o.status,
              l.name_en AS location_name_en, l.name_om AS location_name_om
       FROM offices o
       LEFT JOIN locations l ON l.id = o.location_id
       ${canManage ? '' : "WHERE o.status = 'active'"}
       ORDER BY o.office_type, o.name`
    );
    res.json({ offices: rows });
  })
);

locationsRouter.post(
  '/offices',
  requirePermission('location:manage'),
  validateBody(createOfficeSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    if (d.location_id) await getLocationOrFail(d.location_id);
    if (d.parent_office_id) {
      const [p] = await pool.query('SELECT id FROM offices WHERE id = ?', [d.parent_office_id]);
      if (!p.length) throw badRequest('INVALID_PARENT_OFFICE', 'Parent office not found');
    }
    try {
      const [result] = await pool.execute(
        `INSERT INTO offices (code, name, office_type, location_id, parent_office_id, status)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [d.code, d.name, d.office_type, d.location_id ?? null, d.parent_office_id ?? null, d.status]
      );
      await writeAuditLog(pool, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'office_created',
        entityType: 'office',
        entityId: result.insertId,
        req,
        details: { code: d.code, office_type: d.office_type },
      });
      const [rows] = await pool.query('SELECT * FROM offices WHERE id = ?', [result.insertId]);
      res.status(201).json({ office: rows[0] });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('DUPLICATE_OFFICE_CODE', 'Office code already exists');
      throw err;
    }
  })
);

locationsRouter.patch(
  '/offices/:id',
  requirePermission('location:manage'),
  validateParams(idParam),
  validateBody(patchOfficeSchema),
  asyncHandler(async (req, res) => {
    const [existing] = await pool.query('SELECT * FROM offices WHERE id = ?', [req.params.id]);
    if (!existing.length) throw notFound('Office not found');
    if (req.body.location_id) await getLocationOrFail(req.body.location_id);
    if (req.body.parent_office_id) {
      if (Number(req.body.parent_office_id) === Number(req.params.id)) {
        throw badRequest('INVALID_PARENT_OFFICE', 'Office cannot be its own parent');
      }
      const [p] = await pool.query('SELECT id FROM offices WHERE id = ?', [req.body.parent_office_id]);
      if (!p.length) throw badRequest('INVALID_PARENT_OFFICE', 'Parent office not found');
    }
    const updates = [];
    const params = [];
    for (const key of ['name', 'office_type', 'location_id', 'parent_office_id', 'status']) {
      if (req.body[key] !== undefined) {
        updates.push(`${key} = ?`);
        params.push(req.body[key]);
      }
    }
    if (updates.length) {
      params.push(req.params.id);
      await pool.execute(`UPDATE offices SET ${updates.join(', ')} WHERE id = ?`, params);
      await writeAuditLog(pool, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'office_updated',
        entityType: 'office',
        entityId: req.params.id,
        req,
        details: { fields: Object.keys(req.body) },
      });
    }
    const [rows] = await pool.query('SELECT * FROM offices WHERE id = ?', [req.params.id]);
    res.json({ office: rows[0] });
  })
);

// Authenticated staff/participant helper endpoint for current user's accessible offices
locationsRouter.get(
  '/offices/mine',
  requireAuth,
  asyncHandler(async (req, res) => {
    const hasGlobal =
      req.user.roles.includes('org_admin') ||
      req.user.roleAssignments.some((a) => a.officeId == null && a.scopeLocationId == null && a.roleCode !== 'youth_participant');

    if (hasGlobal) {
      const [rows] = await pool.query(
        "SELECT id, code, name, office_type, location_id FROM offices WHERE status = 'active' ORDER BY office_type, name"
      );
      return res.json({ offices: rows });
    }

    const officeIds = new Set();
    const locationRoots = [];
    if (req.user.primary_office_id) officeIds.add(Number(req.user.primary_office_id));
    for (const a of req.user.roleAssignments) {
      if (a.officeId != null) officeIds.add(Number(a.officeId));
      if (a.scopeLocationId != null) locationRoots.push(Number(a.scopeLocationId));
    }

    if (locationRoots.length > 0) {
      const [locOffices] = await pool.query(
        `WITH RECURSIVE loc_tree AS (
           SELECT id FROM locations WHERE id IN (?)
           UNION ALL
           SELECT l.id FROM locations l JOIN loc_tree t ON l.parent_id = t.id
         )
         SELECT id FROM offices WHERE status = 'active' AND location_id IN (SELECT id FROM loc_tree)`,
        [locationRoots]
      );
      for (const r of locOffices) officeIds.add(Number(r.id));
    }

    if (!officeIds.size) return res.json({ offices: [] });
    const [rows] = await pool.query(
      "SELECT id, code, name, office_type, location_id FROM offices WHERE status = 'active' AND id IN (?) ORDER BY office_type, name",
      [[...officeIds]]
    );
    return res.json({ offices: rows });
  })
);
