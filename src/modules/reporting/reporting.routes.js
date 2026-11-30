import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import {
  getAccessibleOfficeIds,
  hasAnyPermission,
  hasPermission,
  requireAuth,
  requirePermission,
} from '../../middleware/auth.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { nextReference } from '../../utils/references.js';

export const reportingRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });
const officeParam = z.object({ officeId: z.coerce.number().int().positive() });

const indicatorSchema = z.object({
  code: z.string().trim().min(2).max(60),
  name_om: z.string().trim().max(190).nullable().optional(),
  name_en: z.string().trim().min(2).max(190),
  name_am: z.string().trim().max(190).nullable().optional(),
  unit: z.string().trim().max(40).nullable().optional(),
  count_basis: z.enum(['unique_people', 'attendances', 'referrals', 'verified_placements', 'amount', 'other']),
  aggregation: z.enum(['sum', 'latest', 'distinct_count', 'none']).default('sum'),
});

const templateSchema = z.object({
  period_type: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'annual']),
  name: z.string().trim().min(2).max(190),
  definition: z.record(z.any()),
  effective_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  indicators: z
    .array(
      z.object({
        indicator_id: z.number().int().positive(),
        sort_order: z.number().int().min(0).default(0),
        is_required: z.boolean().default(true),
      })
    )
    .default([]),
});

const periodSchema = z.object({
  period_type: z.enum(['daily', 'weekly', 'monthly', 'quarterly', 'annual']),
  label: z.string().trim().min(2).max(80),
  label_calendar: z.enum(['ethiopian', 'gregorian']),
  starts_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  ends_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  due_at: z.string().min(10),
  status: z.enum(['scheduled', 'open', 'closed']).default('scheduled'),
});

const indicatorValueSchema = z.object({
  indicator_id: z.number().int().positive(),
  target_value: z.number().nullable().optional(),
  actual_value: z.number().nullable().optional(),
  note: z.string().trim().max(500).nullable().optional(),
});

const reportActionSchema = z.object({
  action_type: z.enum(['challenge', 'corrective_action', 'outstanding_action', 'next_plan']),
  description: z.string().trim().min(2).max(3000),
  responsible_person: z.string().trim().max(190).nullable().optional(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  status: z.enum(['open', 'done', 'dropped']).default('open'),
});

const createReportSchema = z.object({
  office_id: z.number().int().positive().optional(),
  period_id: z.number().int().positive(),
  template_id: z.number().int().positive().optional(),
  content: z.record(z.any()).default({}),
  indicator_values: z.array(indicatorValueSchema).default([]),
  actions: z.array(reportActionSchema).default([]),
});

const updateReportSchema = z.object({
  content: z.record(z.any()),
  indicator_values: z.array(indicatorValueSchema).default([]),
  actions: z.array(reportActionSchema).default([]),
  change_reason: z.string().trim().max(500).optional(),
});

const reviewDecisionSchema = z.object({
  decision: z.enum(['forwarded', 'returned', 'approved']),
  comment: z.string().trim().max(1000).nullable().optional(),
});

const reopenSchema = z.object({
  reason: z.string().trim().min(5, 'A reason is required to reopen a locked report').max(500),
});

const participationSchema = z.object({
  office_id: z.number().int().positive().optional(),
  report_id: z.number().int().positive().nullable().optional(),
  profile_id: z.number().int().positive().nullable().optional(),
  activity_type: z.string().trim().min(2).max(60),
  activity_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  headcount: z.number().int().min(1).max(100000).default(1),
});

// --- Indicators ---
reportingRouter.get(
  '/reporting/indicators',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = hasPermission(req.user, 'report:template_manage');
    const [rows] = await pool.query(
      `SELECT * FROM indicators ${canManage ? '' : "WHERE status = 'approved'"} ORDER BY code`
    );
    res.json({ indicators: rows });
  })
);

reportingRouter.post(
  '/reporting/indicators',
  requirePermission('report:template_manage'),
  validateBody(indicatorSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    try {
      const [ins] = await pool.execute(
        `INSERT INTO indicators (code, name_om, name_en, name_am, unit, count_basis, aggregation, status)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'draft')`,
        [d.code, d.name_om ?? null, d.name_en, d.name_am ?? null, d.unit ?? null, d.count_basis, d.aggregation]
      );
      res.status(201).json({ id: ins.insertId, status: 'draft' });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('DUPLICATE_INDICATOR_CODE', 'Indicator code already exists');
      throw err;
    }
  })
);

reportingRouter.patch(
  '/reporting/indicators/:id/approve',
  requirePermission('report:template_manage'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute(
      `UPDATE indicators SET status = 'approved', approved_by = ?, approved_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      [req.user.id, req.params.id]
    );
    if (!upd.affectedRows) throw notFound('Indicator not found');
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'indicator_approved',
      entityType: 'indicator',
      entityId: req.params.id,
      req,
    });
    res.json({ id: req.params.id, status: 'approved' });
  })
);

reportingRouter.patch(
  '/reporting/indicators/:id/retire',
  requirePermission('report:template_manage'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute("UPDATE indicators SET status = 'retired' WHERE id = ?", [req.params.id]);
    if (!upd.affectedRows) throw notFound('Indicator not found');
    res.json({ id: req.params.id, status: 'retired' });
  })
);

// --- Templates ---
reportingRouter.get(
  '/reporting/templates',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = hasPermission(req.user, 'report:template_manage');
    const [rows] = await pool.query(
      `SELECT * FROM report_templates ${canManage ? '' : "WHERE status = 'approved'"} ORDER BY period_type, version DESC`
    );
    res.json({ templates: rows });
  })
);

reportingRouter.get(
  '/reporting/templates/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM report_templates WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Template not found');
    const [indicators] = await pool.query(
      `SELECT ti.sort_order, ti.is_required, i.*
       FROM template_indicators ti
       JOIN indicators i ON i.id = ti.indicator_id
       WHERE ti.template_id = ?
       ORDER BY ti.sort_order, i.code`,
      [req.params.id]
    );
    res.json({ template: { ...rows[0], indicators } });
  })
);

reportingRouter.post(
  '/reporting/templates',
  requirePermission('report:template_manage'),
  validateBody(templateSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const result = await withTransaction(async (conn) => {
      const [maxRows] = await conn.query(
        'SELECT COALESCE(MAX(version), 0) AS max_ver FROM report_templates WHERE period_type = ?',
        [d.period_type]
      );
      const nextVer = Number(maxRows[0].max_ver) + 1;

      const [ins] = await conn.execute(
        `INSERT INTO report_templates (period_type, version, name, definition, status, effective_from, created_by)
         VALUES (?, ?, ?, ?, 'draft', ?, ?)`,
        [d.period_type, nextVer, d.name, JSON.stringify(d.definition), d.effective_from ?? null, req.user.id]
      );

      if (d.indicators.length) {
        const indIds = [...new Set(d.indicators.map((i) => i.indicator_id))];
        const [indRows] = await conn.query("SELECT id FROM indicators WHERE id IN (?) AND status = 'approved'", [indIds]);
        if (indRows.length !== indIds.length) {
          throw badRequest('INVALID_INDICATORS', 'All template indicators must exist and be approved');
        }
      }

      for (const item of d.indicators) {
        await conn.execute(
          `INSERT INTO template_indicators (template_id, indicator_id, sort_order, is_required)
           VALUES (?, ?, ?, ?)`,
          [ins.insertId, item.indicator_id, item.sort_order, item.is_required ? 1 : 0]
        );
      }

      return { id: ins.insertId, version: nextVer, status: 'draft' };
    });
    res.status(201).json(result);
  })
);

reportingRouter.patch(
  '/reporting/templates/:id/approve',
  requirePermission('report:template_manage'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute(
      `UPDATE report_templates SET status = 'approved', approved_by = ?, approved_at = UTC_TIMESTAMP(3) WHERE id = ?`,
      [req.user.id, req.params.id]
    );
    if (!upd.affectedRows) throw notFound('Template not found');
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'report_template_approved',
      entityType: 'report_template',
      entityId: req.params.id,
      req,
    });
    res.json({ id: req.params.id, status: 'approved' });
  })
);

// --- Reporting Periods ---
reportingRouter.get(
  '/reporting/periods',
  requireAuth,
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM reporting_periods ORDER BY starts_on DESC');
    res.json({ periods: rows });
  })
);

reportingRouter.post(
  '/reporting/periods',
  requirePermission('report:template_manage'),
  validateBody(periodSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    try {
      const [ins] = await pool.execute(
        `INSERT INTO reporting_periods (period_type, label, label_calendar, starts_on, ends_on, due_at, status, created_by)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [d.period_type, d.label, d.label_calendar, d.starts_on, d.ends_on, new Date(d.due_at), d.status, req.user.id]
      );
      res.status(201).json({ id: ins.insertId });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('PERIOD_EXISTS', 'A period with this type and date span already exists');
      throw err;
    }
  })
);

reportingRouter.patch(
  '/reporting/periods/:id/status',
  requirePermission('report:template_manage'),
  validateParams(idParam),
  validateBody(z.object({ status: z.enum(['scheduled', 'open', 'closed']) })),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute('UPDATE reporting_periods SET status = ? WHERE id = ?', [
      req.body.status,
      req.params.id,
    ]);
    if (!upd.affectedRows) throw notFound('Reporting period not found');
    res.json({ id: req.params.id, status: req.body.status });
  })
);

// --- Reports & Revisions ---
async function writeRevisionChildren(conn, reportId, revisionNo, indicatorValues, actions) {
  for (const iv of indicatorValues) {
    await conn.execute(
      `INSERT INTO report_indicator_values (report_id, revision_no, indicator_id, target_value, actual_value, note)
       VALUES (?, ?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE target_value = VALUES(target_value), actual_value = VALUES(actual_value), note = VALUES(note)`,
      [reportId, revisionNo, iv.indicator_id, iv.target_value ?? null, iv.actual_value ?? null, iv.note ?? null]
    );
  }
  for (const act of actions) {
    await conn.execute(
      `INSERT INTO report_actions (report_id, revision_no, action_type, description, responsible_person, due_date, status)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [
        reportId,
        revisionNo,
        act.action_type,
        act.description,
        act.responsible_person ?? null,
        act.due_date ?? null,
        act.status,
      ]
    );
  }
}

async function ensureOfficeScope(user, permCode, officeId) {
  if (user.roles.includes('org_admin')) return;
  const allowed = await getAccessibleOfficeIds(pool, user, permCode);
  if (allowed !== null && !allowed.includes(Number(officeId))) {
    throw forbidden('Report is outside your assigned office or regional scope');
  }
}

reportingRouter.post(
  '/reports',
  requirePermission('report:prepare'),
  validateBody(createReportSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const officeId = d.office_id ?? req.user.primary_office_id;
    if (!officeId) throw badRequest('OFFICE_REQUIRED', 'office_id is required');
    await ensureOfficeScope(req.user, 'report:prepare', officeId);

    const created = await withTransaction(async (conn) => {
      const [periods] = await conn.query('SELECT * FROM reporting_periods WHERE id = ?', [d.period_id]);
      if (!periods.length) throw notFound('Reporting period not found');
      const period = periods[0];
      if (period.status === 'closed') throw badRequest('PERIOD_CLOSED', 'Reporting period is closed');

      let templateId = d.template_id;
      if (templateId) {
        const [tRows] = await conn.query('SELECT * FROM report_templates WHERE id = ?', [templateId]);
        if (!tRows.length) throw notFound('Report template not found');
        if (tRows[0].period_type !== period.period_type) {
          throw badRequest('TEMPLATE_PERIOD_MISMATCH', 'Template period_type does not match reporting period');
        }
        if (tRows[0].status !== 'approved') {
          throw badRequest('TEMPLATE_NOT_APPROVED', 'Only approved templates can be used for reports');
        }
      } else {
        const [tRows] = await conn.query(
          "SELECT id FROM report_templates WHERE period_type = ? AND status = 'approved' ORDER BY version DESC LIMIT 1",
          [period.period_type]
        );
        if (!tRows.length) throw badRequest('NO_APPROVED_TEMPLATE', `No approved template found for ${period.period_type}`);
        templateId = tRows[0].id;
      }

      const refNo = await nextReference(conn, 'OYF-RPT');
      let reportId;
      try {
        const [ins] = await conn.execute(
          `INSERT INTO reports (reference_no, office_id, period_id, template_id, responsible_user_id, status, current_revision_no)
           VALUES (?, ?, ?, ?, ?, 'draft', 1)`,
          [refNo, officeId, d.period_id, templateId, req.user.id]
        );
        reportId = ins.insertId;
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
          throw conflict('REPORT_EXISTS', 'A report already exists for this office and reporting period');
        }
        throw err;
      }

      await conn.execute(
        `INSERT INTO report_revisions (report_id, revision_no, content, is_amendment, created_by)
         VALUES (?, 1, ?, 0, ?)`,
        [reportId, JSON.stringify(d.content), req.user.id]
      );
      await writeRevisionChildren(conn, reportId, 1, d.indicator_values, d.actions);
      await recordStatusHistory(conn, {
        entityType: 'report',
        entityId: reportId,
        fromStatus: null,
        toStatus: 'draft',
        changedByUserId: req.user.id,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'report_created',
        entityType: 'report',
        entityId: reportId,
        officeId,
        req,
        details: { period_id: d.period_id, template_id: templateId },
      });

      return { id: reportId, reference_no: refNo, template_id: templateId, status: 'draft', current_revision_no: 1 };
    });

    res.status(201).json(created);
  })
);

reportingRouter.get(
  '/reports',
  requireAuth,
  asyncHandler(async (req, res, next) => {
    if (!hasAnyPermission(req.user, ['report:prepare', 'report:review_local', 'report:approve_regional'])) {
      return next(forbidden('Requires reporting permission'));
    }
    return next();
  }),
  asyncHandler(async (req, res) => {
    const perm = hasPermission(req.user, 'report:approve_regional')
      ? 'report:approve_regional'
      : hasPermission(req.user, 'report:review_local')
        ? 'report:review_local'
        : 'report:prepare';

    const where = [];
    const params = [];
    const officeIds = await getAccessibleOfficeIds(pool, req.user, perm);
    if (officeIds !== null) {
      if (!officeIds.length) return res.json({ reports: [] });
      where.push('r.office_id IN (?)');
      params.push(officeIds);
    }
    if (req.query.status) {
      where.push('r.status = ?');
      params.push(String(req.query.status));
    }
    if (req.query.period_id) {
      where.push('r.period_id = ?');
      params.push(Number(req.query.period_id));
    }

    const [rows] = await pool.query(
      `SELECT r.*, o.name AS office_name, rp.label AS period_label, rp.period_type, rt.version AS template_version
       FROM reports r
       JOIN offices o ON o.id = r.office_id
       JOIN reporting_periods rp ON rp.id = r.period_id
       JOIN report_templates rt ON rt.id = r.template_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY r.id DESC LIMIT 200`,
      params
    );
    res.json({ reports: rows });
  })
);

reportingRouter.get(
  '/reports/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    if (!hasAnyPermission(req.user, ['report:prepare', 'report:review_local', 'report:approve_regional'])) {
      throw forbidden('Requires reporting permission');
    }
    const [rows] = await pool.query(
      `SELECT r.*, rt.version AS template_version, rt.name AS template_name, rt.definition AS template_definition
       FROM reports r
       JOIN report_templates rt ON rt.id = r.template_id
       WHERE r.id = ?`,
      [req.params.id]
    );
    if (!rows.length) throw notFound('Report not found');
    const report = rows[0];

    const perm = hasPermission(req.user, 'report:approve_regional')
      ? 'report:approve_regional'
      : hasPermission(req.user, 'report:review_local')
        ? 'report:review_local'
        : 'report:prepare';
    await ensureOfficeScope(req.user, perm, report.office_id);

    const [revisions] = await pool.query('SELECT * FROM report_revisions WHERE report_id = ? ORDER BY revision_no DESC', [
      report.id,
    ]);
    const [indicatorValues] = await pool.query(
      `SELECT riv.*, i.code AS indicator_code, i.name_en, i.count_basis, i.unit
       FROM report_indicator_values riv
       JOIN indicators i ON i.id = riv.indicator_id
       WHERE riv.report_id = ? ORDER BY riv.revision_no DESC, i.code`,
      [report.id]
    );
    const [actions] = await pool.query(
      'SELECT * FROM report_actions WHERE report_id = ? ORDER BY revision_no DESC, id',
      [report.id]
    );
    const [approvals] = await pool.query(
      'SELECT * FROM report_approvals WHERE report_id = ? ORDER BY decided_at DESC',
      [report.id]
    );

    res.json({
      report: {
        ...report,
        revisions,
        indicator_values: indicatorValues,
        actions,
        approvals,
      },
    });
  })
);

// Draft updates rev 1 in place; returned report ALWAYS creates a NEW revision row, keeping prior revisions immutable.
reportingRouter.put(
  '/reports/:id',
  requirePermission('report:prepare'),
  validateParams(idParam),
  validateBody(updateReportSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const out = await withTransaction(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM reports WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw notFound('Report not found');
      const report = rows[0];
      await ensureOfficeScope(req.user, 'report:prepare', report.office_id);

      if (!['draft', 'returned'].includes(report.status)) {
        throw conflict(
          'REPORT_NOT_EDITABLE',
          `Report in status "${report.status}" cannot be edited; it must be returned or reopened first`
        );
      }

      if (report.status === 'draft' && Number(report.current_revision_no) === 1 && !report.submitted_at) {
        await conn.execute('UPDATE report_revisions SET content = ? WHERE report_id = ? AND revision_no = 1', [
          JSON.stringify(d.content),
          report.id,
        ]);
        await conn.execute('DELETE FROM report_indicator_values WHERE report_id = ? AND revision_no = 1', [report.id]);
        await conn.execute('DELETE FROM report_actions WHERE report_id = ? AND revision_no = 1', [report.id]);
        await writeRevisionChildren(conn, report.id, 1, d.indicator_values, d.actions);
        return { id: report.id, revision_no: 1, created_new_revision: false };
      }

      const nextRev = Number(report.current_revision_no) + 1;
      await conn.execute('UPDATE reports SET current_revision_no = ? WHERE id = ?', [nextRev, report.id]);
      await conn.execute(
        `INSERT INTO report_revisions (report_id, revision_no, content, is_amendment, change_reason, created_by)
         VALUES (?, ?, ?, 1, ?, ?)`,
        [report.id, nextRev, JSON.stringify(d.content), d.change_reason ?? 'Revision after return/reopen', req.user.id]
      );
      await writeRevisionChildren(conn, report.id, nextRev, d.indicator_values, d.actions);
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'report_revision_created',
        entityType: 'report',
        entityId: report.id,
        officeId: report.office_id,
        req,
        details: { revision_no: nextRev },
      });

      return { id: report.id, revision_no: nextRev, created_new_revision: true };
    });

    res.json(out);
  })
);

reportingRouter.post(
  '/reports/:id/submit',
  requirePermission('report:prepare'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const out = await withTransaction(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM reports WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw notFound('Report not found');
      const report = rows[0];
      await ensureOfficeScope(req.user, 'report:prepare', report.office_id);

      if (!['draft', 'returned'].includes(report.status)) {
        throw conflict('INVALID_STATE', `Cannot submit report from status "${report.status}"`);
      }

      const [reqInds] = await conn.query(
        'SELECT indicator_id FROM template_indicators WHERE template_id = ? AND is_required = 1',
        [report.template_id]
      );
      if (reqInds.length) {
        const [vals] = await conn.query(
          'SELECT indicator_id FROM report_indicator_values WHERE report_id = ? AND revision_no = ? AND actual_value IS NOT NULL',
          [report.id, report.current_revision_no]
        );
        const present = new Set(vals.map((v) => Number(v.indicator_id)));
        const missing = reqInds.filter((i) => !present.has(Number(i.indicator_id))).map((i) => i.indicator_id);
        if (missing.length) {
          throw badRequest('MISSING_REQUIRED_INDICATORS', 'Required template indicators are missing actual values', {
            missing_indicator_ids: missing,
          });
        }
      }

      await conn.execute(
        "UPDATE reports SET status = 'submitted', submitted_at = UTC_TIMESTAMP(3) WHERE id = ?",
        [report.id]
      );
      await recordStatusHistory(conn, {
        entityType: 'report',
        entityId: report.id,
        fromStatus: report.status,
        toStatus: 'submitted',
        changedByUserId: req.user.id,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'report_submitted',
        entityType: 'report',
        entityId: report.id,
        officeId: report.office_id,
        req,
        details: { revision_no: report.current_revision_no },
      });

      return { id: report.id, status: 'submitted', revision_no: report.current_revision_no };
    });
    res.json(out);
  })
);

reportingRouter.post(
  '/reports/:id/review-local',
  requirePermission('report:review_local'),
  validateParams(idParam),
  validateBody(reviewDecisionSchema),
  asyncHandler(async (req, res) => {
    if (!['forwarded', 'returned'].includes(req.body.decision)) {
      throw badRequest('INVALID_DECISION', 'Local review decision must be forwarded or returned');
    }
    const nextStatus = req.body.decision === 'forwarded' ? 'regional_review' : 'returned';

    const out = await withTransaction(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM reports WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw notFound('Report not found');
      const report = rows[0];
      await ensureOfficeScope(req.user, 'report:review_local', report.office_id);
      if (!['submitted', 'local_review'].includes(report.status)) {
        throw conflict('INVALID_STATE', `Report in status "${report.status}" is not awaiting local review`);
      }

      await conn.execute('UPDATE reports SET status = ? WHERE id = ?', [nextStatus, report.id]);
      await conn.execute(
        `INSERT INTO report_approvals (report_id, revision_no, stage, decision, decided_by, comment)
         VALUES (?, ?, 'local', ?, ?, ?)`,
        [report.id, report.current_revision_no, req.body.decision, req.user.id, req.body.comment ?? null]
      );
      await recordStatusHistory(conn, {
        entityType: 'report',
        entityId: report.id,
        fromStatus: report.status,
        toStatus: nextStatus,
        changedByUserId: req.user.id,
        note: req.body.comment,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: `report_local_${req.body.decision}`,
        entityType: 'report',
        entityId: report.id,
        officeId: report.office_id,
        req,
      });
      return { id: report.id, status: nextStatus };
    });
    res.json(out);
  })
);

reportingRouter.post(
  '/reports/:id/review-regional',
  requirePermission('report:approve_regional'),
  validateParams(idParam),
  validateBody(reviewDecisionSchema),
  asyncHandler(async (req, res) => {
    if (!['approved', 'returned'].includes(req.body.decision)) {
      throw badRequest('INVALID_DECISION', 'Regional review decision must be approved or returned');
    }
    const nextStatus = req.body.decision === 'approved' ? 'approved' : 'returned';

    const out = await withTransaction(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM reports WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw notFound('Report not found');
      const report = rows[0];
      await ensureOfficeScope(req.user, 'report:approve_regional', report.office_id);
      if (!['regional_review', 'submitted'].includes(report.status)) {
        throw conflict('INVALID_STATE', `Report in status "${report.status}" is not awaiting regional review`);
      }

      await conn.execute(
        `UPDATE reports SET status = ?, approved_at = ${nextStatus === 'approved' ? 'UTC_TIMESTAMP(3)' : 'approved_at'} WHERE id = ?`,
        [nextStatus, report.id]
      );
      await conn.execute(
        `INSERT INTO report_approvals (report_id, revision_no, stage, decision, decided_by, comment)
         VALUES (?, ?, 'regional', ?, ?, ?)`,
        [report.id, report.current_revision_no, req.body.decision, req.user.id, req.body.comment ?? null]
      );
      await recordStatusHistory(conn, {
        entityType: 'report',
        entityId: report.id,
        fromStatus: report.status,
        toStatus: nextStatus,
        changedByUserId: req.user.id,
        note: req.body.comment,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: nextStatus === 'approved' ? 'report_approve' : 'report_regional_returned',
        entityType: 'report',
        entityId: report.id,
        officeId: report.office_id,
        req,
        details: { revision_no: report.current_revision_no },
      });
      return { id: report.id, status: nextStatus };
    });
    res.json(out);
  })
);

reportingRouter.post(
  '/reports/:id/lock',
  requirePermission('report:approve_regional'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const out = await withTransaction(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM reports WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw notFound('Report not found');
      const report = rows[0];
      await ensureOfficeScope(req.user, 'report:approve_regional', report.office_id);
      if (report.status !== 'approved') {
        throw conflict('INVALID_STATE', 'Only approved reports can be locked');
      }
      await conn.execute("UPDATE reports SET status = 'locked', locked_at = UTC_TIMESTAMP(3) WHERE id = ?", [report.id]);
      await recordStatusHistory(conn, {
        entityType: 'report',
        entityId: report.id,
        fromStatus: 'approved',
        toStatus: 'locked',
        changedByUserId: req.user.id,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'report_locked',
        entityType: 'report',
        entityId: report.id,
        officeId: report.office_id,
        req,
      });
      return { id: report.id, status: 'locked' };
    });
    res.json(out);
  })
);

reportingRouter.post(
  '/reports/:id/reopen',
  requirePermission('report:reopen'),
  validateParams(idParam),
  validateBody(reopenSchema),
  asyncHandler(async (req, res) => {
    const out = await withTransaction(async (conn) => {
      const [rows] = await conn.query('SELECT * FROM reports WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!rows.length) throw notFound('Report not found');
      const report = rows[0];
      await ensureOfficeScope(req.user, 'report:reopen', report.office_id);
      if (report.status !== 'locked' && report.status !== 'approved') {
        throw conflict('INVALID_STATE', 'Only approved or locked reports can be reopened');
      }

      const [prevRev] = await conn.query(
        'SELECT content FROM report_revisions WHERE report_id = ? AND revision_no = ?',
        [report.id, report.current_revision_no]
      );
      const nextRev = Number(report.current_revision_no) + 1;
      const contentStr = prevRev.length
        ? typeof prevRev[0].content === 'string'
          ? prevRev[0].content
          : JSON.stringify(prevRev[0].content)
        : '{}';

      await conn.execute("UPDATE reports SET status = 'returned', current_revision_no = ? WHERE id = ?", [
        nextRev,
        report.id,
      ]);
      await conn.execute(
        `INSERT INTO report_revisions (report_id, revision_no, content, is_amendment, change_reason, created_by)
         VALUES (?, ?, ?, 1, ?, ?)`,
        [report.id, nextRev, contentStr, req.body.reason, req.user.id]
      );
      await recordStatusHistory(conn, {
        entityType: 'report',
        entityId: report.id,
        fromStatus: report.status,
        toStatus: 'returned',
        changedByUserId: req.user.id,
        note: req.body.reason,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'report_reopened',
        entityType: 'report',
        entityId: report.id,
        officeId: report.office_id,
        req,
        details: { new_revision_no: nextRev, reason: req.body.reason },
      });
      return { id: report.id, status: 'returned', current_revision_no: nextRev };
    });
    res.json(out);
  })
);

// --- Activity Participations (unique reach vs total attendances) ---
reportingRouter.post(
  '/reporting/participations',
  requirePermission('report:prepare'),
  validateBody(participationSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const officeId = d.office_id ?? req.user.primary_office_id;
    if (!officeId) throw badRequest('OFFICE_REQUIRED', 'office_id is required');
    await ensureOfficeScope(req.user, 'report:prepare', officeId);

    const [ins] = await pool.execute(
      `INSERT INTO activity_participations (office_id, report_id, profile_id, activity_type, activity_date, headcount, recorded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [officeId, d.report_id ?? null, d.profile_id ?? null, d.activity_type, d.activity_date, d.headcount, req.user.id]
    );
    res.status(201).json({ id: ins.insertId });
  })
);

reportingRouter.get(
  '/reporting/participations',
  requireAuth,
  asyncHandler(async (req, res, next) => {
    if (!hasAnyPermission(req.user, ['dashboard:view_office', 'dashboard:view_regional'])) {
      return next(forbidden('Requires dashboard permission'));
    }
    return next();
  }),
  asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    if (req.query.office_id) {
      where.push('office_id = ?');
      params.push(Number(req.query.office_id));
    }
    if (req.query.from) {
      where.push('activity_date >= ?');
      params.push(String(req.query.from));
    }
    if (req.query.to) {
      where.push('activity_date <= ?');
      params.push(String(req.query.to));
    }
    const [summary] = await pool.query(
      `SELECT COUNT(DISTINCT profile_id) AS unique_people_reached,
              COALESCE(SUM(headcount), 0) AS total_attendances
       FROM activity_participations
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`,
      params
    );
    res.json({ summary: summary[0] });
  })
);

// --- Reminders ---
reportingRouter.post(
  '/reporting/reminders/run',
  requirePermission('report:template_manage'),
  asyncHandler(async (req, res) => {
    const [openPeriods] = await pool.query("SELECT id, due_at FROM reporting_periods WHERE status = 'open'");
    let created = 0;

    for (const period of openPeriods) {
      const isOverdue = new Date(period.due_at) < new Date();
      const reminderType = isOverdue ? 'overdue' : 'upcoming';

      const [missingUsers] = await pool.query(
        `SELECT o.id AS office_id, u.id AS user_id
         FROM offices o
         JOIN user_roles ur ON ur.office_id = o.id
         JOIN roles r ON r.id = ur.role_id AND r.code = 'zone_city_officer'
         JOIN users u ON u.id = ur.user_id AND u.status = 'active'
         LEFT JOIN reports rep ON rep.office_id = o.id AND rep.period_id = ?
         WHERE o.status = 'active' AND (rep.id IS NULL OR rep.status IN ('draft','returned'))`,
        [period.id]
      );

      for (const row of missingUsers) {
        const [ins] = await pool.execute(
          `INSERT IGNORE INTO report_reminders (office_id, period_id, reminder_type, sent_to_user_id)
           VALUES (?, ?, ?, ?)`,
          [row.office_id, period.id, reminderType, row.user_id]
        );
        if (ins.affectedRows) created += 1;
      }
    }

    res.json({ reminders_created: created });
  })
);

reportingRouter.get(
  '/reporting/reminders',
  requireAuth,
  asyncHandler(async (req, res) => {
    const canManage = hasPermission(req.user, 'report:template_manage');
    const [rows] = await pool.query(
      `SELECT rr.*, o.name AS office_name, rp.label AS period_label, rp.due_at
       FROM report_reminders rr
       JOIN offices o ON o.id = rr.office_id
       JOIN reporting_periods rp ON rp.id = rr.period_id
       ${canManage ? '' : 'WHERE rr.sent_to_user_id = ?'}
       ORDER BY rr.sent_at DESC LIMIT 100`,
      canManage ? [] : [req.user.id]
    );
    res.json({ reminders: rows });
  })
);

// --- Dashboards & Export ---
reportingRouter.get(
  '/reporting/dashboard/office/:officeId',
  requirePermission('dashboard:view_office'),
  validateParams(officeParam),
  asyncHandler(async (req, res) => {
    await ensureOfficeScope(req.user, 'dashboard:view_office', req.params.officeId);

    const periodId = req.query.period_id ? Number(req.query.period_id) : null;
    const [reportStats] = await pool.query(
      `SELECT status, COUNT(*) AS count FROM reports WHERE office_id = ? ${periodId ? 'AND period_id = ?' : ''} GROUP BY status`,
      periodId ? [req.params.officeId, periodId] : [req.params.officeId]
    );
    const [recentReports] = await pool.query(
      `SELECT r.id, r.reference_no, r.period_id, r.status, r.current_revision_no, r.updated_at, rp.label AS period_label, rp.period_type
       FROM reports r
       JOIN reporting_periods rp ON rp.id = r.period_id
       WHERE r.office_id = ? ${periodId ? 'AND r.period_id = ?' : ''}
       ORDER BY r.updated_at DESC LIMIT 20`,
      periodId ? [req.params.officeId, periodId] : [req.params.officeId]
    );
    const [reach] = await pool.query(
      `SELECT COUNT(DISTINCT profile_id) AS unique_people_reached,
              COALESCE(SUM(headcount), 0) AS total_attendances
       FROM activity_participations WHERE office_id = ?`,
      [req.params.officeId]
    );
    const [outcomes] = await pool.query(
      `SELECT go.outcome_type, go.verified, COUNT(*) AS count
       FROM graduate_outcomes go
       JOIN graduate_registrations gr ON gr.id = go.graduate_registration_id
       JOIN profiles p ON p.id = gr.profile_id
       WHERE p.registered_office_id = ?
       GROUP BY go.outcome_type, go.verified`,
      [req.params.officeId]
    );
    res.json({ office_id: req.params.officeId, report_stats: reportStats, recent_reports: recentReports, participation: reach[0], graduate_outcomes: outcomes });
  })
);

reportingRouter.get(
  '/reporting/dashboard/regional',
  requirePermission('dashboard:view_regional'),
  asyncHandler(async (req, res) => {
    const periodId = req.query.period_id ? Number(req.query.period_id) : null;
    const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'dashboard:view_regional');
    if (allowedOffices !== null && !allowedOffices.length) {
      return res.json({
        report_compliance: [],
        approved_indicator_totals: [],
        participation: { unique_people_reached: 0, total_attendances: 0 },
        graduate_outcomes: [],
      });
    }

    const repWhere = [];
    const repParams = [];
    if (periodId) {
      repWhere.push('period_id = ?');
      repParams.push(periodId);
    }
    if (allowedOffices !== null) {
      repWhere.push('office_id IN (?)');
      repParams.push(allowedOffices);
    }

    const [reportCompliance] = await pool.query(
      `SELECT status, COUNT(*) AS count FROM reports ${repWhere.length ? `WHERE ${repWhere.join(' AND ')}` : ''} GROUP BY status`,
      repParams
    );

    const indWhere = ["r.status IN ('approved', 'locked')"];
    const indParams = [];
    if (periodId) {
      indWhere.push('r.period_id = ?');
      indParams.push(periodId);
    }
    if (allowedOffices !== null) {
      indWhere.push('r.office_id IN (?)');
      indParams.push(allowedOffices);
    }

    const [indicators] = await pool.query(
      `SELECT i.code, i.name_en, i.count_basis, i.aggregation,
              SUM(CASE WHEN i.aggregation = 'sum' THEN COALESCE(riv.actual_value, 0) ELSE 0 END) AS sum_actual,
              SUM(COALESCE(riv.target_value, 0)) AS sum_target
       FROM report_indicator_values riv
       JOIN reports r ON r.id = riv.report_id AND r.current_revision_no = riv.revision_no
       JOIN indicators i ON i.id = riv.indicator_id
       WHERE ${indWhere.join(' AND ')}
       GROUP BY i.id, i.code, i.name_en, i.count_basis, i.aggregation`,
      indParams
    );

    const [reach] = await pool.query(
      `SELECT COUNT(DISTINCT profile_id) AS unique_people_reached,
              COALESCE(SUM(headcount), 0) AS total_attendances
       FROM activity_participations
       ${allowedOffices !== null ? 'WHERE office_id IN (?)' : ''}`,
      allowedOffices !== null ? [allowedOffices] : []
    );

    const [outcomes] = await pool.query(
      `SELECT go.outcome_type, go.verified, COUNT(*) AS count
       FROM graduate_outcomes go
       JOIN graduate_registrations gr ON gr.id = go.graduate_registration_id
       JOIN profiles p ON p.id = gr.profile_id
       ${allowedOffices !== null ? 'WHERE p.registered_office_id IN (?)' : ''}
       GROUP BY go.outcome_type, go.verified`,
      allowedOffices !== null ? [allowedOffices] : []
    );

    res.json({
      report_compliance: reportCompliance,
      approved_indicator_totals: indicators,
      participation: reach[0],
      graduate_outcomes: outcomes,
    });
  })
);

reportingRouter.get(
  '/reporting/export',
  requirePermission('export:run'),
  asyncHandler(async (req, res) => {
    const periodId = req.query.period_id ? Number(req.query.period_id) : null;
    const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'export:run');
    if (allowedOffices !== null && !allowedOffices.length) {
      return res.json({ rows: [] });
    }
    const where = [];
    const params = [];
    if (periodId) {
      where.push('r.period_id = ?');
      params.push(periodId);
    }
    if (allowedOffices !== null) {
      where.push('r.office_id IN (?)');
      params.push(allowedOffices);
    }
    const [rows] = await pool.query(
      `SELECT r.reference_no, o.code AS office_code, o.name AS office_name,
              rp.label AS period_label, rp.period_type, r.status, r.current_revision_no,
              i.code AS indicator_code, i.count_basis, riv.target_value, riv.actual_value
       FROM reports r
       JOIN offices o ON o.id = r.office_id
       JOIN reporting_periods rp ON rp.id = r.period_id
       JOIN report_indicator_values riv ON riv.report_id = r.id AND riv.revision_no = r.current_revision_no
       JOIN indicators i ON i.id = riv.indicator_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY r.id, i.code`,
      params
    );

    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'export',
      entityType: 'report',
      req,
      details: { period_id: periodId, row_count: rows.length, format: req.query.format || 'json' },
    });

    if (req.query.format === 'csv') {
      const headers = [
        'reference_no',
        'office_code',
        'office_name',
        'period_label',
        'period_type',
        'status',
        'current_revision_no',
        'indicator_code',
        'count_basis',
        'target_value',
        'actual_value',
      ];
      const escapeCsv = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
      const csv = [headers.join(','), ...rows.map((r) => headers.map((h) => escapeCsv(r[h])).join(','))].join('\n');
      res.set('Content-Type', 'text/csv; charset=utf-8');
      res.set('Content-Disposition', 'attachment; filename="oyf-report-export.csv"');
      return res.send(csv);
    }

    return res.json({ rows });
  })
);
