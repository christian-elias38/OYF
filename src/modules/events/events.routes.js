import { Router } from 'express';
import { z } from 'zod';
import { pool, withTransaction } from '../../config/db.js';
import { hasPermission, requirePermission } from '../../middleware/auth.js';
import { withIdempotency } from '../../middleware/idempotency.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { badRequest, conflict, notFound } from '../../utils/errors.js';
import { nextReference } from '../../utils/references.js';

export const eventsRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });
const regParam = z.object({ regId: z.coerce.number().int().positive() });

const createEventSchema = z.object({
  event_type: z.enum(['event', 'training']),
  title_om: z.string().trim().max(190).nullable().optional(),
  title_en: z.string().trim().min(2).max(190),
  title_am: z.string().trim().max(190).nullable().optional(),
  description: z.string().trim().max(5000).nullable().optional(),
  starts_at: z.string().min(10),
  ends_at: z.string().min(10).nullable().optional(),
  venue: z.string().trim().max(255).nullable().optional(),
  eligibility_rules: z.record(z.any()).nullable().optional(),
  capacity: z.number().int().positive().nullable().optional(),
  status: z.enum(['draft', 'open', 'closed', 'completed', 'cancelled']).default('draft'),
});

const registerEventSchema = z.object({
  profile_id: z.number().int().positive().nullable().optional(),
  contact_name: z.string().trim().max(190).nullable().optional(),
  contact_method: z.string().trim().max(190).nullable().optional(),
  eligibility_responses: z.record(z.any()).nullable().optional(),
  accommodation_request: z.string().trim().max(1000).nullable().optional(),
  declaration_accepted: z.literal(true),
});

const regStatusSchema = z.object({
  status: z.enum(['submitted', 'accepted', 'waitlisted', 'declined', 'cancelled']),
  note: z.string().trim().max(500).optional(),
});

eventsRouter.get(
  '/events',
  asyncHandler(async (req, res) => {
    const canManage = hasPermission(req.user, 'inquiry:handle');
    const [rows] = await pool.query(
      `SELECT * FROM events
       ${canManage ? '' : "WHERE status IN ('open', 'completed')"}
       ORDER BY starts_at DESC`
    );
    res.json({ events: rows });
  })
);

eventsRouter.post(
  '/events',
  requirePermission('inquiry:handle'),
  validateBody(createEventSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const startsAt = new Date(d.starts_at);
    if (Number.isNaN(startsAt.getTime())) {
      throw badRequest('INVALID_DATE', 'starts_at must be a valid ISO date/datetime');
    }
    const endsAt = d.ends_at ? new Date(d.ends_at) : null;
    if (endsAt && (Number.isNaN(endsAt.getTime()) || endsAt < startsAt)) {
      throw badRequest('INVALID_DATE_RANGE', 'ends_at must be a valid date on or after starts_at');
    }
    const [ins] = await pool.execute(
      `INSERT INTO events (
        event_type, title_om, title_en, title_am, description, starts_at, ends_at,
        venue, eligibility_rules, capacity, status
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        d.event_type,
        d.title_om ?? null,
        d.title_en,
        d.title_am ?? null,
        d.description ?? null,
        startsAt,
        endsAt,
        d.venue ?? null,
        d.eligibility_rules ? JSON.stringify(d.eligibility_rules) : null,
        d.capacity ?? null,
        d.status,
      ]
    );
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'event_created',
      entityType: 'event',
      entityId: ins.insertId,
      req,
    });
    res.status(201).json({ id: ins.insertId });
  })
);

eventsRouter.patch(
  '/events/:id',
  requirePermission('inquiry:handle'),
  validateParams(idParam),
  validateBody(createEventSchema.partial()),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id FROM events WHERE id = ?', [req.params.id]);
    if (!rows.length) throw notFound('Event not found');
    const updates = [];
    const params = [];
    for (const [k, v] of Object.entries(req.body)) {
      if (v === undefined) continue;
      updates.push(`${k} = ?`);
      if (k === 'starts_at' || k === 'ends_at') params.push(v ? new Date(v) : null);
      else if (k === 'eligibility_rules') params.push(v ? JSON.stringify(v) : null);
      else params.push(v);
    }
    if (updates.length) {
      params.push(req.params.id);
      await pool.execute(`UPDATE events SET ${updates.join(', ')} WHERE id = ?`, params);
    }
    const [updated] = await pool.query('SELECT * FROM events WHERE id = ?', [req.params.id]);
    res.json({ event: updated[0] });
  })
);

eventsRouter.post(
  '/events/:id/register',
  validateParams(idParam),
  withIdempotency('POST /api/events/register'),
  validateBody(registerEventSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    const profileId = d.profile_id ?? req.user?.profile_id ?? null;
    if (!profileId && (!d.contact_name || !d.contact_method)) {
      throw badRequest('CONTACT_REQUIRED', 'Provide either a linked profile_id or contact_name and contact_method');
    }

    const reg = await withTransaction(async (conn) => {
      if (profileId) {
        const [pRows] = await conn.query('SELECT id FROM profiles WHERE id = ? AND deleted_at IS NULL', [profileId]);
        if (!pRows.length) throw notFound('Linked youth profile not found');
      }
      const [events] = await conn.query('SELECT * FROM events WHERE id = ? FOR UPDATE', [req.params.id]);
      if (!events.length) throw notFound('Event not found');
      const ev = events[0];
      if (ev.status !== 'open') throw badRequest('EVENT_NOT_OPEN', 'Registration is not open for this event');

      let status = 'submitted';
      if (ev.capacity) {
        const [counts] = await conn.query(
          "SELECT COUNT(*) AS cnt FROM event_registrations WHERE event_id = ? AND status IN ('submitted','accepted')",
          [ev.id]
        );
        if (Number(counts[0].cnt) >= Number(ev.capacity)) {
          status = 'waitlisted';
        }
      }

      const referenceNo = await nextReference(conn, 'OYF-EVT');
      try {
        const [ins] = await conn.execute(
          `INSERT INTO event_registrations (
            reference_no, event_id, profile_id, contact_name, contact_method,
            eligibility_responses, accommodation_request, declaration_accepted, status
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?)`,
          [
            referenceNo,
            ev.id,
            profileId,
            d.contact_name ?? null,
            d.contact_method ?? null,
            d.eligibility_responses ? JSON.stringify(d.eligibility_responses) : null,
            d.accommodation_request ?? null,
            status,
          ]
        );

        await recordStatusHistory(conn, {
          entityType: 'event_registration',
          entityId: ins.insertId,
          fromStatus: null,
          toStatus: status,
          changedByUserId: req.user?.id ?? null,
        });

        return { id: ins.insertId, reference_no: referenceNo, status };
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
          throw conflict('ALREADY_REGISTERED', 'You are already registered for this event');
        }
        throw err;
      }
    });

    res.status(201).json(reg);
  })
);

eventsRouter.get(
  '/events/:id/registrations',
  requirePermission('inquiry:handle'),
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT er.*, p.profile_code, p.full_name
       FROM event_registrations er
       LEFT JOIN profiles p ON p.id = er.profile_id
       WHERE er.event_id = ?
       ORDER BY er.id DESC`,
      [req.params.id]
    );
    res.json({ registrations: rows });
  })
);

eventsRouter.patch(
  '/event-registrations/:regId/status',
  requirePermission('inquiry:handle'),
  validateParams(regParam),
  validateBody(regStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, status FROM event_registrations WHERE id = ?', [req.params.regId]);
    if (!rows.length) throw notFound('Event registration not found');
    const prev = rows[0].status;
    await withTransaction(async (conn) => {
      await conn.execute('UPDATE event_registrations SET status = ? WHERE id = ?', [req.body.status, req.params.regId]);
      await recordStatusHistory(conn, {
        entityType: 'event_registration',
        entityId: req.params.regId,
        fromStatus: prev,
        toStatus: req.body.status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
    });
    res.json({ id: req.params.regId, status: req.body.status });
  })
);
