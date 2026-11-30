import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { hasAnyPermission, requireAuth, requirePermission } from '../../middleware/auth.js';
import { asyncHandler, validateBody, validateParams, validateQuery } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';

export const cmsRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });
const contentTypeEnum = z.enum([
  'page',
  'publication',
  'project',
  'opportunity',
  'donor_info',
  'policy',
  'plan',
  'public_result',
  'news',
]);

const translationSchema = z.object({
  language: z.enum(['om', 'en', 'am']),
  title: z.string().trim().min(1).max(255),
  summary: z.string().trim().max(500).nullable().optional(),
  body: z.string().nullable().optional(),
});

const createCmsItemSchema = z.object({
  content_type: contentTypeEnum,
  slug: z.string().trim().min(2).max(150).regex(/^[a-z0-9-]+$/i, 'Slug may contain letters, numbers, and hyphens'),
  attachment_file_id: z.number().int().positive().nullable().optional(),
  translations: z.array(translationSchema).min(1).max(3),
});

const createVersionSchema = z.object({
  attachment_file_id: z.number().int().positive().nullable().optional(),
  translations: z.array(translationSchema).min(1).max(3),
});

const reviewSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
});

// --- Public Published Content ---
cmsRouter.get(
  '/public/content',
  asyncHandler(async (req, res) => {
    const lang = ['om', 'en', 'am'].includes(String(req.query.lang)) ? String(req.query.lang) : 'en';
    const contentType = req.query.content_type ? String(req.query.content_type) : null;

    const [rows] = await pool.query(
      `SELECT ci.id, ci.content_type, ci.slug, ci.updated_at, cv.version_no, cv.attachment_file_id,
              COALESCE(ct_pref.language, ct_en.language) AS language,
              COALESCE(ct_pref.title, ct_en.title) AS title,
              COALESCE(ct_pref.summary, ct_en.summary) AS summary,
              COALESCE(ct_pref.body, ct_en.body) AS body
       FROM content_items ci
       JOIN content_versions cv ON cv.id = ci.published_version_id
       LEFT JOIN content_translations ct_pref ON ct_pref.version_id = cv.id AND ct_pref.language = ?
       LEFT JOIN content_translations ct_en ON ct_en.version_id = cv.id AND ct_en.language = 'en'
       WHERE ci.status = 'published' ${contentType ? 'AND ci.content_type = ?' : ''}
       ORDER BY ci.updated_at DESC`,
      contentType ? [lang, contentType] : [lang]
    );
    res.json({ items: rows });
  })
);

cmsRouter.get(
  '/public/content/:type/:slug',
  asyncHandler(async (req, res) => {
    const lang = ['om', 'en', 'am'].includes(String(req.query.lang)) ? String(req.query.lang) : 'en';
    const [rows] = await pool.query(
      `SELECT ci.id, ci.content_type, ci.slug, ci.updated_at, cv.version_no, cv.attachment_file_id,
              COALESCE(ct_pref.language, ct_en.language) AS language,
              COALESCE(ct_pref.title, ct_en.title) AS title,
              COALESCE(ct_pref.summary, ct_en.summary) AS summary,
              COALESCE(ct_pref.body, ct_en.body) AS body
       FROM content_items ci
       JOIN content_versions cv ON cv.id = ci.published_version_id
       LEFT JOIN content_translations ct_pref ON ct_pref.version_id = cv.id AND ct_pref.language = ?
       LEFT JOIN content_translations ct_en ON ct_en.version_id = cv.id AND ct_en.language = 'en'
       WHERE ci.status = 'published' AND ci.content_type = ? AND ci.slug = ?`,
      [lang, req.params.type, req.params.slug]
    );
    if (!rows.length) throw notFound('Published content item not found');
    res.json({ item: rows[0] });
  })
);

// --- Staff CMS Workflow (Editor != Approver) ---
cmsRouter.get(
  '/cms/items',
  requireAuth,
  asyncHandler(async (req, res, next) => {
    if (!hasAnyPermission(req.user, ['content:edit', 'content:approve'])) {
      return next(forbidden('Requires content:edit or content:approve'));
    }
    return next();
  }),
  asyncHandler(async (req, res) => {
    const status = req.query.status ? String(req.query.status) : null;
    const [rows] = await pool.query(
      `SELECT * FROM content_items ${status ? 'WHERE status = ?' : ''} ORDER BY updated_at DESC`,
      status ? [status] : []
    );
    res.json({ items: rows });
  })
);

cmsRouter.get(
  '/cms/items/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    if (!hasAnyPermission(req.user, ['content:edit', 'content:approve'])) {
      throw forbidden('Requires content:edit or content:approve');
    }
    const [items] = await pool.query('SELECT * FROM content_items WHERE id = ?', [req.params.id]);
    if (!items.length) throw notFound('Content item not found');
    const [versions] = await pool.query(
      'SELECT * FROM content_versions WHERE content_item_id = ? ORDER BY version_no DESC',
      [req.params.id]
    );
    const versionIds = versions.map((v) => v.id);
    const translationsByVer = new Map();
    if (versionIds.length) {
      const [trans] = await pool.query('SELECT * FROM content_translations WHERE version_id IN (?)', [versionIds]);
      for (const t of trans) {
        if (!translationsByVer.has(t.version_id)) translationsByVer.set(t.version_id, []);
        translationsByVer.get(t.version_id).push(t);
      }
    }
    res.json({
      item: {
        ...items[0],
        versions: versions.map((v) => ({ ...v, translations: translationsByVer.get(v.id) || [] })),
      },
    });
  })
);

cmsRouter.post(
  '/cms/items',
  requirePermission('content:edit'),
  validateBody(createCmsItemSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const created = await withTransaction(async (conn) => {
      if (d.attachment_file_id) {
        const [fRows] = await conn.query('SELECT id FROM files WHERE id = ? AND deleted_at IS NULL', [d.attachment_file_id]);
        if (!fRows.length) throw badRequest('INVALID_FILE', 'attachment_file_id does not exist');
      }
      let itemId;
      try {
        const [ins] = await conn.execute(
          `INSERT INTO content_items (content_type, slug, status, created_by)
           VALUES (?, ?, 'draft', ?)`,
          [d.content_type, d.slug, req.user.id]
        );
        itemId = ins.insertId;
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') throw conflict('SLUG_EXISTS', 'Slug already exists for this content_type');
        throw err;
      }

      const [ver] = await conn.execute(
        `INSERT INTO content_versions (content_item_id, version_no, attachment_file_id, status, created_by)
         VALUES (?, 1, ?, 'draft', ?)`,
        [itemId, d.attachment_file_id ?? null, req.user.id]
      );
      for (const t of d.translations) {
        await conn.execute(
          `INSERT INTO content_translations (version_id, language, title, summary, body)
           VALUES (?, ?, ?, ?, ?)`,
          [ver.insertId, t.language, t.title, t.summary ?? null, t.body ?? null]
        );
      }

      await conn.execute('UPDATE content_items SET current_version_id = ? WHERE id = ?', [ver.insertId, itemId]);
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'cms_item_created',
        entityType: 'content_item',
        entityId: itemId,
        req,
      });

      return { id: itemId, version_id: ver.insertId, version_no: 1, status: 'draft' };
    });
    res.status(201).json(created);
  })
);

cmsRouter.post(
  '/cms/items/:id/versions',
  requirePermission('content:edit'),
  validateParams(idParam),
  validateBody(createVersionSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const out = await withTransaction(async (conn) => {
      const [items] = await conn.query('SELECT * FROM content_items WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!items.length) throw notFound('Content item not found');

      const [maxRows] = await conn.query(
        'SELECT COALESCE(MAX(version_no), 0) AS max_ver FROM content_versions WHERE content_item_id = ?',
        [req.params.id]
      );
      const nextVer = Number(maxRows[0].max_ver) + 1;

      const [ver] = await conn.execute(
        `INSERT INTO content_versions (content_item_id, version_no, attachment_file_id, status, created_by)
         VALUES (?, ?, ?, 'draft', ?)`,
        [req.params.id, nextVer, d.attachment_file_id ?? null, req.user.id]
      );
      for (const t of d.translations) {
        await conn.execute(
          `INSERT INTO content_translations (version_id, language, title, summary, body)
           VALUES (?, ?, ?, ?, ?)`,
          [ver.insertId, t.language, t.title, t.summary ?? null, t.body ?? null]
        );
      }

      await conn.execute('UPDATE content_items SET current_version_id = ? WHERE id = ?', [ver.insertId, req.params.id]);
      return { item_id: req.params.id, version_id: ver.insertId, version_no: nextVer, status: 'draft' };
    });
    res.status(201).json(out);
  })
);

cmsRouter.post(
  '/cms/items/:id/submit',
  requirePermission('content:edit'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    await withTransaction(async (conn) => {
      const [items] = await conn.query('SELECT * FROM content_items WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!items.length) throw notFound('Content item not found');
      const item = items[0];
      if (!item.current_version_id) throw badRequest('NO_VERSION', 'No draft version to submit');

      await conn.execute("UPDATE content_versions SET status = 'submitted' WHERE id = ?", [item.current_version_id]);
      await conn.execute("UPDATE content_items SET status = 'pending_approval' WHERE id = ?", [item.id]);
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'cms_item_submitted',
        entityType: 'content_item',
        entityId: item.id,
        req,
      });
    });
    res.json({ id: req.params.id, status: 'pending_approval' });
  })
);

cmsRouter.post(
  '/cms/items/:id/review',
  requirePermission('content:approve'),
  validateParams(idParam),
  validateBody(reviewSchema),
  asyncHandler(async (req, res) => {
    const out = await withTransaction(async (conn) => {
      const [items] = await conn.query('SELECT * FROM content_items WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!items.length) throw notFound('Content item not found');
      const item = items[0];
      if (item.status !== 'pending_approval' || !item.current_version_id) {
        throw conflict('NOT_PENDING_APPROVAL', 'Content item is not pending approval');
      }

      if (req.body.decision === 'approved') {
        await conn.execute(
          `UPDATE content_versions SET status = 'approved', approved_by = ?, approved_at = UTC_TIMESTAMP(3) WHERE id = ?`,
          [req.user.id, item.current_version_id]
        );
        await conn.execute(
          `UPDATE content_items SET status = 'published', published_version_id = ? WHERE id = ?`,
          [item.current_version_id, item.id]
        );
      } else {
        await conn.execute("UPDATE content_versions SET status = 'rejected' WHERE id = ?", [item.current_version_id]);
        await conn.execute("UPDATE content_items SET status = 'draft' WHERE id = ?", [item.id]);
      }

      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: `cms_item_${req.body.decision}`,
        entityType: 'content_item',
        entityId: item.id,
        req,
      });
      return { id: item.id, status: req.body.decision === 'approved' ? 'published' : 'draft' };
    });
    res.json(out);
  })
);

cmsRouter.post(
  '/cms/items/:id/archive',
  requirePermission('content:approve'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute("UPDATE content_items SET status = 'archived' WHERE id = ?", [req.params.id]);
    if (!upd.affectedRows) throw notFound('Content item not found');
    res.json({ id: req.params.id, status: 'archived' });
  })
);

const cmsDashboardQuerySchema = z.object({
  content_type: contentTypeEnum.optional(),
  status: z.enum(['draft', 'pending_approval', 'published', 'archived']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

cmsRouter.get(
  '/cms/dashboard/editor',
  requirePermission('content:edit'),
  validateQuery(cmsDashboardQuerySchema),
  asyncHandler(async (req, res) => {
    const q = req.validatedQuery;
    const [statusCounts] = await pool.query('SELECT status, COUNT(*) AS count FROM content_items GROUP BY status');

    const where = [];
    const params = [];
    if (q.content_type) {
      where.push('ci.content_type = ?');
      params.push(q.content_type);
    }
    if (q.status) {
      where.push('ci.status = ?');
      params.push(q.status);
    }

    const [items] = await pool.query(
      `SELECT ci.id, ci.content_type, ci.slug, ci.status, ci.updated_at, cv.version_no, cv.status AS version_status
       FROM content_items ci
       LEFT JOIN content_versions cv ON cv.id = ci.current_version_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY ci.updated_at DESC LIMIT ? OFFSET ?`,
      [...params, q.limit, q.offset]
    );
    res.json({ status_counts: statusCounts, items });
  })
);

cmsRouter.get(
  '/cms/dashboard/approver',
  requirePermission('content:approve'),
  validateQuery(cmsDashboardQuerySchema),
  asyncHandler(async (req, res) => {
    const q = req.validatedQuery;
    const [statusCounts] = await pool.query('SELECT status, COUNT(*) AS count FROM content_items GROUP BY status');
    const [typeCounts] = await pool.query(
      "SELECT content_type, COUNT(*) AS count FROM content_items WHERE status = 'pending_approval' GROUP BY content_type"
    );

    const where = ['ci.status = ?'];
    const params = [q.status || 'pending_approval'];
    if (q.content_type) {
      where.push('ci.content_type = ?');
      params.push(q.content_type);
    }

    const [queue] = await pool.query(
      `SELECT ci.id, ci.content_type, ci.slug, ci.status, ci.updated_at, cv.version_no, u.full_name AS author_name
       FROM content_items ci
       LEFT JOIN content_versions cv ON cv.id = ci.current_version_id
       LEFT JOIN users u ON u.id = ci.created_by
       WHERE ${where.join(' AND ')}
       ORDER BY ci.updated_at DESC LIMIT ? OFFSET ?`,
      [...params, q.limit, q.offset]
    );
    res.json({ status_counts: statusCounts, pending_by_type: typeCounts, queue });
  })
);
