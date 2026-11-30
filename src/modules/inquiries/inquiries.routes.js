import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { getAccessibleOfficeIds, requirePermission } from '../../middleware/auth.js';
import { withIdempotency } from '../../middleware/idempotency.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';
import { nextReference } from '../../utils/references.js';

export const inquiriesRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });

// --- Form 7: Partnership Inquiries ---
const createPartnershipSchema = z.object({
  organization_name: z.string().trim().min(2).max(190),
  country: z.string().trim().min(2).max(80),
  contact_name: z.string().trim().min(2).max(190),
  contact_email: z.string().trim().email().max(190).nullable().optional(),
  contact_phone: z.string().trim().max(30).nullable().optional(),
  sector: z.string().trim().min(2).max(100),
  location_text: z.string().trim().max(190).nullable().optional(),
  proposed_collaboration: z.string().trim().min(10).max(5000),
  concept_note_file_id: z.number().int().positive().nullable().optional(),
});

const partnershipStatusSchema = z.object({
  status: z.enum(['received', 'in_review', 'responded', 'closed']),
  assigned_user_id: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(500).optional(),
});

inquiriesRouter.post(
  '/partnerships',
  withIdempotency('POST /api/partnerships'),
  validateBody(createPartnershipSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    if (!d.contact_email && !d.contact_phone) {
      throw badRequest('CONTACT_REQUIRED', 'Provide at least contact_email or contact_phone');
    }
    const out = await withTransaction(async (conn) => {
      if (d.concept_note_file_id) {
        const [fRows] = await conn.query('SELECT id FROM files WHERE id = ? AND deleted_at IS NULL', [d.concept_note_file_id]);
        if (!fRows.length) throw badRequest('INVALID_FILE', 'concept_note_file_id does not exist');
      }
      const ref = await nextReference(conn, 'OYF-PRT');
      const [ins] = await conn.execute(
        `INSERT INTO partnership_inquiries (
          reference_no, organization_name, country, contact_name, contact_email, contact_phone,
          sector, location_text, proposed_collaboration, concept_note_file_id, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'received')`,
        [
          ref,
          d.organization_name,
          d.country,
          d.contact_name,
          d.contact_email ?? null,
          d.contact_phone ?? null,
          d.sector,
          d.location_text ?? null,
          d.proposed_collaboration,
          d.concept_note_file_id ?? null,
        ]
      );
      await recordStatusHistory(conn, {
        entityType: 'partnership_inquiry',
        entityId: ins.insertId,
        fromStatus: null,
        toStatus: 'received',
        changedByUserId: req.user?.id ?? null,
      });
      return { id: ins.insertId, reference_no: ref, status: 'received' };
    });
    res.status(201).json(out);
  })
);

inquiriesRouter.get(
  '/partnerships',
  requirePermission('inquiry:handle'),
  asyncHandler(async (req, res) => {
    const status = req.query.status ? String(req.query.status) : null;
    const [rows] = await pool.query(
      `SELECT * FROM partnership_inquiries ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT 200`,
      status ? [status] : []
    );
    res.json({ partnerships: rows });
  })
);

inquiriesRouter.patch(
  '/partnerships/:id/status',
  requirePermission('inquiry:handle'),
  validateParams(idParam),
  validateBody(partnershipStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status FROM partnership_inquiries WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Partnership inquiry not found');
    const prev = rows[0].status;
    await withTransaction(async (conn) => {
      await conn.execute(
        'UPDATE partnership_inquiries SET status = ?, assigned_user_id = COALESCE(?, assigned_user_id) WHERE id = ?',
        [req.body.status, req.body.assigned_user_id ?? null, req.params.id]
      );
      await recordStatusHistory(conn, {
        entityType: 'partnership_inquiry',
        entityId: req.params.id,
        fromStatus: prev,
        toStatus: req.body.status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
    });
    res.json({ id: req.params.id, status: req.body.status });
  })
);

// --- Form 8: Inquiries and Feedback ---
const createInquirySchema = z.object({
  topic: z.string().trim().min(2).max(100),
  message: z.string().trim().min(5).max(5000),
  language: z.enum(['om', 'en', 'am']),
  reply_method: z.enum(['email', 'phone', 'office_followup', 'none']).default('none'),
  reply_contact: z.string().trim().max(190).nullable().optional(),
  routed_office_id: z.number().int().positive().nullable().optional(),
});

const inquiryStatusSchema = z.object({
  status: z.enum(['received', 'routed', 'in_progress', 'answered', 'closed']),
  routed_office_id: z.number().int().positive().nullable().optional(),
  assigned_user_id: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(500).optional(),
});

inquiriesRouter.post(
  '/inquiries',
  withIdempotency('POST /api/inquiries'),
  validateBody(createInquirySchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    if (d.reply_method !== 'none' && !d.reply_contact) {
      throw badRequest('REPLY_CONTACT_REQUIRED', 'Provide reply_contact when a reply_method is requested');
    }
    const initialStatus = d.routed_office_id ? 'routed' : 'received';
    const out = await withTransaction(async (conn) => {
      if (d.routed_office_id) {
        const [oRows] = await conn.query("SELECT id FROM offices WHERE id = ? AND status = 'active'", [d.routed_office_id]);
        if (!oRows.length) throw badRequest('INVALID_OFFICE', 'routed_office_id does not exist or is inactive');
      }
      const ref = await nextReference(conn, 'OYF-INQ');
      const [ins] = await conn.execute(
        `INSERT INTO inquiries (
          reference_no, topic, message, language, reply_method, reply_contact, routed_office_id, status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [ref, d.topic, d.message, d.language, d.reply_method, d.reply_contact ?? null, d.routed_office_id ?? null, initialStatus]
      );
      await recordStatusHistory(conn, {
        entityType: 'inquiry',
        entityId: ins.insertId,
        fromStatus: null,
        toStatus: initialStatus,
        changedByUserId: req.user?.id ?? null,
      });
      return { id: ins.insertId, reference_no: ref, status: initialStatus };
    });
    res.status(201).json(out);
  })
);

inquiriesRouter.get(
  '/inquiries',
  requirePermission('inquiry:handle'),
  asyncHandler(async (req, res) => {
    const where = [];
    const params = [];
    const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'inquiry:handle');
    if (allowedOffices !== null) {
      if (!allowedOffices.length) return res.json({ inquiries: [] });
      where.push('(routed_office_id IN (?) OR routed_office_id IS NULL)');
      params.push(allowedOffices);
    }
    if (req.query.status) {
      where.push('status = ?');
      params.push(String(req.query.status));
    }
    if (req.query.routed_office_id) {
      where.push('routed_office_id = ?');
      params.push(Number(req.query.routed_office_id));
    }
    const [rows] = await pool.query(
      `SELECT * FROM inquiries ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT 200`,
      params
    );
    res.json({ inquiries: rows });
  })
);

inquiriesRouter.patch(
  '/inquiries/:id/status',
  requirePermission('inquiry:handle'),
  validateParams(idParam),
  validateBody(inquiryStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status, routed_office_id FROM inquiries WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Inquiry not found');
    if (rows[0].routed_office_id) {
      const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'inquiry:handle');
      if (allowedOffices !== null && !allowedOffices.includes(Number(rows[0].routed_office_id))) {
        throw forbidden('Inquiry is routed to an office outside your scope');
      }
    }
    const prev = rows[0].status;
    await withTransaction(async (conn) => {
      await conn.execute(
        `UPDATE inquiries
         SET status = ?,
             routed_office_id = COALESCE(?, routed_office_id),
             assigned_user_id = COALESCE(?, assigned_user_id)
         WHERE id = ?`,
        [req.body.status, req.body.routed_office_id ?? null, req.body.assigned_user_id ?? null, req.params.id]
      );
      await recordStatusHistory(conn, {
        entityType: 'inquiry',
        entityId: req.params.id,
        fromStatus: prev,
        toStatus: req.body.status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
    });
    res.json({ id: req.params.id, status: req.body.status });
  })
);

// --- Form 9: Privacy or Accessibility Requests ---
const createPrivacyReqSchema = z.object({
  request_type: z.enum(['access', 'correction', 'deletion', 'objection', 'withdraw_consent', 'accessibility', 'other']),
  description: z.string().trim().min(5).max(5000),
  contact_method: z.string().trim().max(190).nullable().optional(),
  profile_id: z.number().int().positive().nullable().optional(),
});

const privacyStatusSchema = z.object({
  status: z.enum(['received', 'verifying_identity', 'in_progress', 'completed', 'declined']),
  assigned_user_id: z.number().int().positive().nullable().optional(),
  note: z.string().trim().max(500).optional(),
});

inquiriesRouter.post(
  '/privacy-requests',
  withIdempotency('POST /api/privacy-requests'),
  validateBody(createPrivacyReqSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const profileId = d.profile_id ?? req.user?.profile_id ?? null;
    const due = new Date(Date.now() + 30 * 86400 * 1000).toISOString().slice(0, 10);

    const out = await withTransaction(async (conn) => {
      if (profileId) {
        const [pRows] = await conn.query('SELECT id FROM profiles WHERE id = ? AND deleted_at IS NULL', [profileId]);
        if (!pRows.length) throw badRequest('INVALID_PROFILE', 'Referenced profile_id does not exist');
      }
      const ref = await nextReference(conn, 'OYF-PRV');
      const [ins] = await conn.execute(
        `INSERT INTO privacy_requests (
          reference_no, request_type, description, contact_method, profile_id, status, due_date
        ) VALUES (?, ?, ?, ?, ?, 'received', ?)`,
        [ref, d.request_type, d.description, d.contact_method ?? null, profileId, due]
      );
      await recordStatusHistory(conn, {
        entityType: 'privacy_request',
        entityId: ins.insertId,
        fromStatus: null,
        toStatus: 'received',
        changedByUserId: req.user?.id ?? null,
      });
      return { id: ins.insertId, reference_no: ref, status: 'received', due_date: due };
    });
    res.status(201).json(out);
  })
);

inquiriesRouter.get(
  '/privacy-requests',
  requirePermission('privacy_request:handle'),
  asyncHandler(async (req, res) => {
    const status = req.query.status ? String(req.query.status) : null;
    const [rows] = await pool.query(
      `SELECT * FROM privacy_requests ${status ? 'WHERE status = ?' : ''} ORDER BY id DESC LIMIT 200`,
      status ? [status] : []
    );
    res.json({ privacy_requests: rows });
  })
);

inquiriesRouter.post(
  '/privacy-requests/:id/verify-identity',
  requirePermission('privacy_request:handle'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status FROM privacy_requests WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Privacy request not found');
    await pool.execute(
      `UPDATE privacy_requests
       SET identity_verified_at = UTC_TIMESTAMP(3),
           identity_verified_by = ?,
           status = CASE WHEN status IN ('received','verifying_identity') THEN 'in_progress' ELSE status END
       WHERE id = ?`,
      [req.user.id, req.params.id]
    );
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'privacy_identity_verified',
      entityType: 'privacy_request',
      entityId: req.params.id,
      req,
    });
    res.json({ id: req.params.id, identity_verified: true });
  })
);

inquiriesRouter.patch(
  '/privacy-requests/:id/status',
  requirePermission('privacy_request:handle'),
  validateParams(idParam),
  validateBody(privacyStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM privacy_requests WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Privacy request not found');
    const pr = rows[0];

    const requiresVerification = ['access', 'correction', 'deletion', 'withdraw_consent'].includes(pr.request_type);
    if (req.body.status === 'completed' && requiresVerification && !pr.identity_verified_at) {
      throw badRequest(
        'IDENTITY_VERIFICATION_REQUIRED',
        'Verify identity proportionately before completing data access, correction, deletion, or consent withdrawal requests'
      );
    }

    await withTransaction(async (conn) => {
      await conn.execute(
        'UPDATE privacy_requests SET status = ?, assigned_user_id = COALESCE(?, assigned_user_id) WHERE id = ?',
        [req.body.status, req.body.assigned_user_id ?? null, req.params.id]
      );
      await recordStatusHistory(conn, {
        entityType: 'privacy_request',
        entityId: req.params.id,
        fromStatus: pr.status,
        toStatus: req.body.status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'privacy_request_status_changed',
        entityType: 'privacy_request',
        entityId: req.params.id,
        req,
        details: { from: pr.status, to: req.body.status },
      });
    });

    res.json({ id: req.params.id, status: req.body.status });
  })
);

// --- Form 10: Newsletter (explicit opt-in only) ---
const subscribeSchema = z.object({
  channel: z.enum(['email', 'sms']),
  contact_value: z.string().trim().min(5).max(190),
  language: z.enum(['om', 'en', 'am']),
  explicit_opt_in: z.literal(true),
});

const unsubscribeSchema = z.object({
  token: z.string().trim().min(10).max(200),
});

inquiriesRouter.post(
  '/newsletter/subscribe',
  validateBody(subscribeSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    if (d.channel === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(d.contact_value)) {
      throw badRequest('INVALID_EMAIL', 'Provide a valid email address for email subscription');
    }
    const unsubToken = randomToken(24);
    const tokenHash = sha256(unsubToken);

    await pool.execute(
      `INSERT INTO newsletter_subscriptions (channel, contact_value, language, opted_in_at, confirmed_at, unsubscribed_at, unsubscribe_token_hash)
       VALUES (?, ?, ?, UTC_TIMESTAMP(3), UTC_TIMESTAMP(3), NULL, ?)
       ON DUPLICATE KEY UPDATE language = VALUES(language), opted_in_at = UTC_TIMESTAMP(3),
                               unsubscribed_at = NULL, unsubscribe_token_hash = VALUES(unsubscribe_token_hash)`,
      [d.channel, d.contact_value, d.language, tokenHash]
    );

    res.status(201).json({
      subscribed: true,
      unsubscribe_token: unsubToken,
    });
  })
);

inquiriesRouter.post(
  '/newsletter/unsubscribe',
  validateBody(unsubscribeSchema),
  asyncHandler(async (req, res) => {
    const [upd] = await pool.execute(
      'UPDATE newsletter_subscriptions SET unsubscribed_at = UTC_TIMESTAMP(3) WHERE unsubscribe_token_hash = ? AND unsubscribed_at IS NULL',
      [sha256(req.body.token)]
    );
    if (!upd.affectedRows) throw notFound('Active subscription not found for token');
    res.json({ unsubscribed: true });
  })
);

inquiriesRouter.get(
  '/newsletter/subscriptions',
  requirePermission('inquiry:handle'),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT id, channel, contact_value, language, opted_in_at, confirmed_at, unsubscribed_at
       FROM newsletter_subscriptions ORDER BY id DESC LIMIT 500`
    );
    res.json({ subscriptions: rows });
  })
);
