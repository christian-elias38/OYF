import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../config/db.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';
import rateLimit from 'express-rate-limit';
import { env } from '../../config/env.js';

export const draftsRouter = Router();

// Drafts hold unfinished answers only. Never accept passwords, and cap the size so nobody can fill the database.
const SECRET_KEY = /pass(word)?|secret|token|otp|mfa/i;
function assertSafeDraft(data) {
  const walk = (o) => Object.entries(o ?? {}).some(([k, v]) => SECRET_KEY.test(k) || (v && typeof v === 'object' && walk(v)));
  if (walk(data)) throw badRequest('DRAFT_CONTAINS_SECRET', 'Drafts cannot contain passwords or tokens');
  if (JSON.stringify(data).length > 100_000) throw badRequest('DRAFT_TOO_LARGE', 'Draft is too large (max 100 KB)');
}
const anonymousDraftLimiter = rateLimit({
  windowMs: 60 * 60 * 1000, limit: 30, standardHeaders: true, legacyHeaders: false,
  skip: (req) => env.NODE_ENV === 'test' || Boolean(req.user),
  handler: (req, res) => res.status(429).json({ error: { code: 'TOO_MANY_DRAFTS', message: 'Too many drafts. Please try again later.' } }),
});

const idParam = z.object({ id: z.coerce.number().int().positive() });

const createDraftSchema = z.object({
  form_code: z.string().trim().min(2).max(30),
  data: z.record(z.any()),
});

const updateDraftSchema = z.object({
  data: z.record(z.any()),
});

async function resolveDraftAccess(req, draftId) {
  const [rows] = await pool.query(
    'SELECT id, user_id, form_code, resume_token_hash, data, expires_at, updated_at FROM drafts WHERE id = ? AND expires_at > UTC_TIMESTAMP(3)',
    [draftId]
  );
  if (!rows.length) throw notFound('Draft not found or expired');
  const draft = rows[0];

  if (draft.user_id) {
    if (!req.user || Number(req.user.id) !== Number(draft.user_id)) {
      throw forbidden('Not authorized to access this draft');
    }
    return draft;
  }

  const rawToken = req.get('X-Resume-Token') || req.query.token;
  if (!rawToken || sha256(String(rawToken).trim()) !== draft.resume_token_hash) {
    throw forbidden('Valid resume token is required');
  }
  return draft;
}

draftsRouter.get(
  '/drafts',
  asyncHandler(async (req, res) => {
    if (!req.user) return res.json({ drafts: [] });
    const [rows] = await pool.query(
      `SELECT id, form_code, expires_at, created_at, updated_at
       FROM drafts
       WHERE user_id = ? AND expires_at > UTC_TIMESTAMP(3)
       ORDER BY updated_at DESC`,
      [req.user.id]
    );
    return res.json({ drafts: rows });
  })
);

draftsRouter.post(
  '/drafts',
  anonymousDraftLimiter,
  validateBody(createDraftSchema),
  asyncHandler(async (req, res) => {
    const { form_code, data } = req.body;
    assertSafeDraft(data);
    const resumeToken = req.user ? null : randomToken(24);
    const tokenHash = resumeToken ? sha256(resumeToken) : null;

    const [ins] = await pool.execute(
      `INSERT INTO drafts (user_id, form_code, resume_token_hash, data, expires_at)
       VALUES (?, ?, ?, ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 14 DAY))`,
      [req.user?.id ?? null, form_code, tokenHash, JSON.stringify(data)]
    );

    res.status(201).json({
      id: ins.insertId,
      form_code,
      ...(resumeToken ? { resume_token: resumeToken } : {}),
    });
  })
);

draftsRouter.get(
  '/drafts/:id',
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const draft = await resolveDraftAccess(req, req.params.id);
    res.json({
      id: draft.id,
      form_code: draft.form_code,
      data: typeof draft.data === 'string' ? JSON.parse(draft.data) : draft.data,
      expires_at: draft.expires_at,
      updated_at: draft.updated_at,
    });
  })
);

draftsRouter.put(
  '/drafts/:id',
  validateParams(idParam),
  validateBody(updateDraftSchema),
  asyncHandler(async (req, res) => {
    await resolveDraftAccess(req, req.params.id);
    assertSafeDraft(req.body.data);
    await pool.execute(
      `UPDATE drafts SET data = ?, expires_at = DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 14 DAY) WHERE id = ?`,
      [JSON.stringify(req.body.data), req.params.id]
    );
    res.json({ ok: true, id: req.params.id });
  })
);

draftsRouter.delete(
  '/drafts/:id',
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    await resolveDraftAccess(req, req.params.id);
    await pool.execute('DELETE FROM drafts WHERE id = ?', [req.params.id]);
    res.json({ ok: true });
  })
);
