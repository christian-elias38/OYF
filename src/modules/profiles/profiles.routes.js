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
import { withIdempotency } from '../../middleware/idempotency.js';
import { asyncHandler, validateBody, validateParams } from '../../middleware/validate.js';
import { recordStatusHistory, writeAuditLog } from '../../utils/audit.js';
import { randomToken, sha256 } from '../../utils/crypto.js';
import { normalizeCalendarDate } from '../../utils/dates.js';
import { badRequest, conflict, forbidden, notFound } from '../../utils/errors.js';
import { validateLocationHierarchy } from '../../utils/locationHelpers.js';
import { nextReference } from '../../utils/references.js';

export const profilesRouter = Router();

const idParam = z.object({ id: z.coerce.number().int().positive() });

const contactItemSchema = z.object({
  contact_type: z.enum(['phone', 'email']),
  value: z.string().trim().min(3).max(190),
  is_shared: z.boolean().default(false),
  owner_note: z.string().trim().max(100).nullable().optional(),
  is_primary: z.boolean().default(false),
});

const createProfileSchema = z.object({
  full_name: z.string().trim().min(2).max(190),
  additional_name: z.string().trim().max(190).nullable().optional(),
  birth_date_entered: z.string().trim().min(8).max(20),
  birth_calendar: z.enum(['ethiopian', 'gregorian']),
  sex: z.enum(['female', 'male', 'prefer_not_to_say']).nullable().optional(),

  region_id: z.number().int().positive(),
  zone_city_id: z.number().int().positive(),
  woreda_id: z.number().int().positive(),
  kebele_id: z.number().int().positive(),
  locality_note: z.string().trim().max(255).nullable().optional(),

  contact_arrangement: z.enum(['own_phone', 'shared_phone', 'email', 'office_followup']),
  preferred_language: z.enum(['om', 'en', 'am']),
  contacts: z.array(contactItemSchema).max(5).default([]),

  education_level: z.enum([
    'no_formal',
    'primary',
    'lower_secondary',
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
  activity_status: z.enum([
    'student',
    'employed',
    'self_employed',
    'unemployed_seeking',
    'unemployed_not_seeking',
    'volunteering',
    'other',
  ]),
  skills: z.string().trim().max(2000).nullable().optional(),
  service_interests: z.array(z.string().trim().max(80)).max(20).nullable().optional(),
  accessibility_support: z.string().trim().max(1000).nullable().optional(),

  form_version: z.string().trim().min(1).max(20).default('1.0'),
  source: z.enum(['self', 'assisted']).default('self'),
  registered_office_id: z.number().int().positive().nullable().optional(),

  consents: z.object({
    accuracy_declaration: z.literal(true),
    privacy_notice: z.literal(true),
    processing: z.literal(true),
    updates: z.boolean().default(false),
    media_use: z.boolean().default(false),
    referrals: z.boolean().default(false),
    notice_version_id: z.number().int().positive().nullable().optional(),
  }),

  assisted: z
    .object({
      office_id: z.number().int().positive().optional(),
      confirmation_method: z.enum(['read_back', 'entry_shown', 'signed_paper', 'thumbprint_witnessed']),
      reason: z.string().trim().min(3).max(255),
      language_used: z.enum(['om', 'en', 'am']),
      authorization_recorded: z.boolean().default(true),
      issue_activation_code: z.boolean().default(false),
    })
    .optional(),

  draft_id: z.number().int().positive().optional(),
});

const updateOwnProfileSchema = z.object({
  additional_name: z.string().trim().max(190).nullable().optional(),
  locality_note: z.string().trim().max(255).nullable().optional(),
  contact_arrangement: z.enum(['own_phone', 'shared_phone', 'email', 'office_followup']).optional(),
  preferred_language: z.enum(['om', 'en', 'am']).optional(),
  education_level: createProfileSchema.shape.education_level.optional(),
  activity_status: createProfileSchema.shape.activity_status.optional(),
  skills: z.string().trim().max(2000).nullable().optional(),
  service_interests: z.array(z.string().trim().max(80)).max(20).nullable().optional(),
  accessibility_support: z.string().trim().max(1000).nullable().optional(),
  contacts: z.array(contactItemSchema).max(5).optional(),
  consents: z
    .object({
      updates: z.boolean().optional(),
      media_use: z.boolean().optional(),
      referrals: z.boolean().optional(),
    })
    .optional(),
  reason: z.string().trim().max(500).optional(),
});

const reviewStatusSchema = z.object({
  review_status: z.enum(['submitted', 'under_review', 'information_needed', 'verified', 'closed']),
  note: z.string().trim().max(500).optional(),
});

const resolveDuplicateSchema = z.object({
  status: z.enum(['confirmed_duplicate', 'not_duplicate']),
  note: z.string().trim().min(3).max(500),
});

const createNoticeSchema = z.object({
  notice_code: z.string().trim().min(2).max(40),
  version: z.string().trim().min(1).max(20),
  language: z.enum(['om', 'en', 'am']),
  body: z.string().trim().min(5),
  publish: z.boolean().default(true),
});

// --- Notices ---
profilesRouter.get(
  '/notices/current',
  asyncHandler(async (req, res) => {
    const lang = ['om', 'en', 'am'].includes(String(req.query.language)) ? String(req.query.language) : null;
    const [rows] = await pool.query(
      `SELECT id, notice_code, version, language, body, published_at
       FROM notice_versions
       WHERE published_at IS NOT NULL ${lang ? 'AND language = ?' : ''}
       ORDER BY published_at DESC, id DESC`,
      lang ? [lang] : []
    );
    res.json({ notices: rows });
  })
);

profilesRouter.post(
  '/notices',
  requireAuth,
  asyncHandler(async (req, res, next) => {
    if (!hasAnyPermission(req.user, ['content:approve', 'system:manage'])) {
      return next(forbidden('Requires content:approve or system:manage'));
    }
    return next();
  }),
  validateBody(createNoticeSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;
    try {
      const [ins] = await pool.execute(
        `INSERT INTO notice_versions (notice_code, version, language, body, published_at)
         VALUES (?, ?, ?, ?, ${d.publish ? 'UTC_TIMESTAMP(3)' : 'NULL'})`,
        [d.notice_code, d.version, d.language, d.body]
      );
      res.status(201).json({ id: ins.insertId });
    } catch (err) {
      if (err.code === 'ER_DUP_ENTRY') throw conflict('NOTICE_EXISTS', 'Notice code/version/language already exists');
      throw err;
    }
  })
);

// --- Form 1: Youth Registration (self or assisted) ---
profilesRouter.post(
  '/profiles',
  withIdempotency('POST /api/profiles'),
  validateBody(createProfileSchema),
  asyncHandler(async (req, res) => {
    const d = req.body;

    if (d.source === 'assisted') {
      if (!req.user || !hasPermission(req.user, 'profile:create_assisted')) {
        throw forbidden('Assisted registration requires profile:create_assisted permission');
      }
      if (!d.assisted) {
        throw badRequest('ASSISTED_METADATA_REQUIRED', 'Assisted registration details are required');
      }
    }

    if (d.contact_arrangement !== 'office_followup' && d.contacts.length === 0) {
      throw badRequest('CONTACT_REQUIRED', 'At least one phone or email contact is required unless office_followup is selected');
    }

    const parsedBirth = normalizeCalendarDate(d.birth_date_entered, d.birth_calendar, 'birth_date_entered');
    if (parsedBirth.age < 18 || parsedBirth.age > 35) {
      throw badRequest('AGE_NOT_ELIGIBLE', 'Age at registration must be 18 to 35 years inclusive');
    }

    const officeId = d.assisted?.office_id ?? d.registered_office_id ?? req.user?.primary_office_id ?? null;
    if (d.source === 'assisted') {
      if (!officeId) throw badRequest('OFFICE_REQUIRED', 'Assisted registration requires an office_id');
      const allowed = await getAccessibleOfficeIds(pool, req.user, 'profile:create_assisted');
      if (allowed !== null && !allowed.includes(Number(officeId))) {
        throw forbidden('Cannot create assisted registration for an office outside your scope');
      }
    }

    const rawActivationCode = d.source === 'assisted' && d.assisted?.issue_activation_code ? randomToken(16) : null;

    const created = await withTransaction(async (conn) => {
      await validateLocationHierarchy(conn, {
        regionId: d.region_id,
        zoneCityId: d.zone_city_id,
        woredaId: d.woreda_id,
        kebeleId: d.kebele_id,
      });

      const profileCode = await nextReference(conn, 'OYF-P');
      const referenceNo = await nextReference(conn, 'OYF-YTH');

      const [ins] = await conn.execute(
        `INSERT INTO profiles (
          profile_code, reference_no, full_name, additional_name,
          birth_date, birth_calendar, birth_date_entered, age_at_registration, sex,
          region_id, zone_city_id, woreda_id, kebele_id, locality_note,
          contact_arrangement, preferred_language, education_level, activity_status,
          skills, service_interests, accessibility_support,
          form_version, source, registered_office_id, review_status
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted')`,
        [
          profileCode,
          referenceNo,
          d.full_name,
          d.additional_name ?? null,
          parsedBirth.gregorian,
          parsedBirth.calendar,
          parsedBirth.entered,
          parsedBirth.age,
          d.sex ?? null,
          d.region_id,
          d.zone_city_id,
          d.woreda_id,
          d.kebele_id,
          d.locality_note ?? null,
          d.contact_arrangement,
          d.preferred_language,
          d.education_level,
          d.activity_status,
          d.skills ?? null,
          d.service_interests ? JSON.stringify(d.service_interests) : null,
          d.accessibility_support ?? null,
          d.form_version,
          d.source,
          officeId,
        ]
      );
      const profileId = ins.insertId;

      for (const c of d.contacts) {
        await conn.execute(
          `INSERT INTO profile_contacts (profile_id, contact_type, value, is_shared, owner_note, is_primary)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [profileId, c.contact_type, c.value, c.is_shared ? 1 : 0, c.owner_note ?? null, c.is_primary ? 1 : 0]
        );
      }

      const recordedVia = d.source === 'assisted' ? 'assisted' : 'self';
      const consentPairs = [
        ['accuracy_declaration', true],
        ['privacy_notice', true],
        ['processing', true],
        ['updates', Boolean(d.consents.updates)],
        ['media_use', Boolean(d.consents.media_use)],
        ['referrals', Boolean(d.consents.referrals)],
      ];
      for (const [consentType, granted] of consentPairs) {
        await conn.execute(
          `INSERT INTO consents (profile_id, consent_type, granted, notice_version_id, recorded_via)
           VALUES (?, ?, ?, ?, ?)`,
          [profileId, consentType, granted ? 1 : 0, d.consents.notice_version_id ?? null, recordedVia]
        );
      }

      if (d.source === 'assisted') {
        await conn.execute(
          `INSERT INTO assisted_registrations (
            profile_id, officer_user_id, office_id, confirmation_method, reason,
            language_used, authorization_recorded, acknowledgment_issued_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, UTC_TIMESTAMP(3))`,
          [
            profileId,
            req.user.id,
            officeId,
            d.assisted.confirmation_method,
            d.assisted.reason,
            d.assisted.language_used,
            d.assisted.authorization_recorded ? 1 : 0,
          ]
        );
      }

      if (rawActivationCode) {
        await conn.execute(
          `INSERT INTO account_tokens (profile_id, purpose, token_hash, expires_at, created_by)
           VALUES (?, 'activation', ?, DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 30 DAY), ?)`,
          [profileId, sha256(rawActivationCode), req.user.id]
        );
      }

      // Link signed-in participant account if they had no profile yet
      if (req.user && req.user.user_type === 'participant' && !req.user.profile_id) {
        await conn.execute('UPDATE users SET profile_id = ? WHERE id = ?', [profileId, req.user.id]);
      }

      // Possible duplicate detection: NEVER auto-merge! Flag for human review.
      const candidateReasons = new Map(); // matched_profile_id -> Set(reason)
      const [nameBirthMatches] = await conn.query(
        `SELECT id FROM profiles
         WHERE id <> ? AND deleted_at IS NULL AND LOWER(full_name) = LOWER(?) AND birth_date = ?`,
        [profileId, d.full_name, parsedBirth.gregorian]
      );
      for (const m of nameBirthMatches) {
        if (!candidateReasons.has(m.id)) candidateReasons.set(m.id, new Set());
        candidateReasons.get(m.id).add('same_name_birthdate');
      }

      if (d.contacts.length) {
        for (const c of d.contacts) {
          const [contactMatches] = await conn.query(
            `SELECT DISTINCT pc.profile_id FROM profile_contacts pc
             JOIN profiles p ON p.id = pc.profile_id
             WHERE pc.profile_id <> ? AND p.deleted_at IS NULL
               AND pc.contact_type = ? AND pc.value = ?`,
            [profileId, c.contact_type, c.value]
          );
          for (const m of contactMatches) {
            if (!candidateReasons.has(m.profile_id)) candidateReasons.set(m.profile_id, new Set());
            candidateReasons.get(m.profile_id).add(c.contact_type === 'phone' ? 'shared_phone' : 'same_email');
          }
        }
      }

      for (const [matchedId, reasonsSet] of candidateReasons.entries()) {
        await conn.execute(
          `INSERT IGNORE INTO duplicate_flags (profile_id, matched_profile_id, reasons, status)
           VALUES (?, ?, ?, 'open')`,
          [profileId, matchedId, JSON.stringify([...reasonsSet])]
        );
      }

      await conn.execute(
        `INSERT INTO profile_history (profile_id, changed_by_user_id, change_type, changes)
         VALUES (?, ?, 'created', ?)`,
        [profileId, req.user?.id ?? null, JSON.stringify({ source: d.source, form_version: d.form_version })]
      );
      await recordStatusHistory(conn, {
        entityType: 'profile',
        entityId: profileId,
        fromStatus: null,
        toStatus: 'submitted',
        changedByUserId: req.user?.id ?? null,
      });

      if (d.draft_id) {
        if (req.user) {
          await conn.execute('DELETE FROM drafts WHERE id = ? AND user_id = ?', [d.draft_id, req.user.id]);
        } else {
          const resumeToken = req.get('X-Resume-Token');
          if (resumeToken) {
            await conn.execute('DELETE FROM drafts WHERE id = ? AND resume_token_hash = ?', [
              d.draft_id,
              sha256(String(resumeToken).trim()),
            ]);
          }
        }
      }

      await writeAuditLog(conn, {
        actorUserId: req.user?.id ?? null,
        actorRole: req.user?.roles?.[0] ?? null,
        action: d.source === 'assisted' ? 'profile_created_assisted' : 'profile_created_self',
        entityType: 'profile',
        entityId: profileId,
        officeId,
        req,
        details: { duplicate_flags_created: candidateReasons.size },
      });

      return {
        id: profileId,
        profile_code: profileCode,
        reference_no: referenceNo,
        review_status: 'submitted',
        duplicate_flags_count: candidateReasons.size,
        ...(rawActivationCode ? { activation_code: rawActivationCode } : {}),
      };
    });

    res.status(201).json(created);
  })
);

async function fetchFullProfile(profileId) {
  const [rows] = await pool.query('SELECT * FROM profiles WHERE id = ? AND deleted_at IS NULL', [profileId]);
  if (!rows.length) throw notFound('Profile not found');
  const [contacts] = await pool.query('SELECT * FROM profile_contacts WHERE profile_id = ? ORDER BY is_primary DESC, id', [
    profileId,
  ]);
  const [consents] = await pool.query('SELECT * FROM consents WHERE profile_id = ? ORDER BY id', [profileId]);
  const [assisted] = await pool.query('SELECT * FROM assisted_registrations WHERE profile_id = ?', [profileId]);
  const [history] = await pool.query(
    'SELECT id, changed_by_user_id, change_type, changes, reason, created_at FROM profile_history WHERE profile_id = ? ORDER BY created_at DESC',
    [profileId]
  );
  return {
    ...rows[0],
    contacts,
    consents,
    assisted_registration: assisted[0] || null,
    history,
  };
}

profilesRouter.get(
  '/profiles/me',
  requirePermission('profile:read_own'),
  asyncHandler(async (req, res) => {
    if (!req.user.profile_id) throw notFound('No youth profile linked to your account');
    const profile = await fetchFullProfile(req.user.profile_id);
    res.json({ profile });
  })
);

profilesRouter.patch(
  '/profiles/me',
  requirePermission('profile:write_own'),
  validateBody(updateOwnProfileSchema),
  asyncHandler(async (req, res) => {
    if (!req.user.profile_id) throw notFound('No youth profile linked to your account');
    const profileId = req.user.profile_id;
    const d = req.body;

    await withTransaction(async (conn) => {
      const editable = [
        'additional_name',
        'locality_note',
        'contact_arrangement',
        'preferred_language',
        'education_level',
        'activity_status',
        'skills',
        'accessibility_support',
      ];
      const sets = [];
      const params = [];
      for (const field of editable) {
        if (d[field] !== undefined) {
          sets.push(`${field} = ?`);
          params.push(d[field]);
        }
      }
      if (d.service_interests !== undefined) {
        sets.push('service_interests = ?');
        params.push(d.service_interests ? JSON.stringify(d.service_interests) : null);
      }
      if (sets.length) {
        params.push(profileId);
        await conn.execute(`UPDATE profiles SET ${sets.join(', ')} WHERE id = ?`, params);
      }

      if (d.contacts !== undefined) {
        await conn.execute('DELETE FROM profile_contacts WHERE profile_id = ?', [profileId]);
        for (const c of d.contacts) {
          await conn.execute(
            `INSERT INTO profile_contacts (profile_id, contact_type, value, is_shared, owner_note, is_primary)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [profileId, c.contact_type, c.value, c.is_shared ? 1 : 0, c.owner_note ?? null, c.is_primary ? 1 : 0]
          );
        }
      }

      if (d.consents) {
        for (const key of ['updates', 'media_use', 'referrals']) {
          if (d.consents[key] !== undefined) {
            await conn.execute(
              `INSERT INTO consents (profile_id, consent_type, granted, recorded_via, withdrawn_at)
               VALUES (?, ?, ?, 'self', ${d.consents[key] ? 'NULL' : 'UTC_TIMESTAMP(3)'})`,
              [profileId, key, d.consents[key] ? 1 : 0]
            );
          }
        }
      }

      await conn.execute(
        `INSERT INTO profile_history (profile_id, changed_by_user_id, change_type, changes, reason)
         VALUES (?, ?, 'updated', ?, ?)`,
        [profileId, req.user.id, JSON.stringify({ fields: Object.keys(d) }), d.reason ?? null]
      );
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'profile_updated_own',
        entityType: 'profile',
        entityId: profileId,
        req,
      });
    });

    const profile = await fetchFullProfile(profileId);
    res.json({ profile });
  })
);

const correctionRequestSchema = z.object({
  reason: z.string().trim().min(5).max(500),
  requested_changes: z.record(z.any()),
});

profilesRouter.post(
  '/profiles/me/correction-request',
  requirePermission('profile:write_own'),
  validateBody(correctionRequestSchema),
  asyncHandler(async (req, res) => {
    if (!req.user.profile_id) throw notFound('No youth profile linked to your account');
    const profileId = req.user.profile_id;
    await withTransaction(async (conn) => {
      await conn.execute(
        `INSERT INTO profile_history (profile_id, changed_by_user_id, change_type, changes, reason)
         VALUES (?, ?, 'correction_requested', ?, ?)`,
        [profileId, req.user.id, JSON.stringify(req.body.requested_changes), req.body.reason]
      );
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'profile_correction_requested',
        entityType: 'profile',
        entityId: profileId,
        req,
      });
    });
    res.status(201).json({ ok: true, profile_id: profileId });
  })
);

const applyCorrectionSchema = z.object({
  full_name: z.string().trim().min(2).max(190).optional(),
  additional_name: z.string().trim().max(190).nullable().optional(),
  birth_date_entered: z.string().trim().min(8).max(20).optional(),
  birth_calendar: z.enum(['ethiopian', 'gregorian']).optional(),
  sex: z.enum(['female', 'male', 'prefer_not_to_say']).nullable().optional(),
  reason: z.string().trim().min(5).max(500),
});

profilesRouter.patch(
  '/profiles/:id/correction',
  requirePermission('profile:review'),
  validateParams(idParam),
  validateBody(applyCorrectionSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM profiles WHERE id = ? AND deleted_at IS NULL', [req.params.id]);
    if (!rows.length) throw notFound('Profile not found');
    const existing = rows[0];
    const allowed = await getAccessibleOfficeIds(pool, req.user, 'profile:review');
    if (allowed !== null && existing.registered_office_id && !allowed.includes(Number(existing.registered_office_id))) {
      throw forbidden('Profile is outside your office/regional scope');
    }

    const d = req.body;
    const sets = [];
    const params = [];
    const diff = {};

    if (d.full_name !== undefined) {
      sets.push('full_name = ?');
      params.push(d.full_name);
      diff.full_name = { from: existing.full_name, to: d.full_name };
    }
    if (d.additional_name !== undefined) {
      sets.push('additional_name = ?');
      params.push(d.additional_name);
      diff.additional_name = { from: existing.additional_name, to: d.additional_name };
    }
    if (d.sex !== undefined) {
      sets.push('sex = ?');
      params.push(d.sex);
      diff.sex = { from: existing.sex, to: d.sex };
    }
    if (d.birth_date_entered || d.birth_calendar) {
      const cal = d.birth_calendar || existing.birth_calendar;
      const ent = d.birth_date_entered || existing.birth_date_entered;
      const parsed = normalizeCalendarDate(ent, cal, 'birth_date_entered');
      if (parsed.age < 18 || parsed.age > 35) {
        throw badRequest('AGE_NOT_ELIGIBLE', 'Age at registration must be 18 to 35 years inclusive');
      }
      sets.push('birth_date = ?, birth_calendar = ?, birth_date_entered = ?, age_at_registration = ?');
      params.push(parsed.gregorian, parsed.calendar, parsed.entered, parsed.age);
      diff.birth_date = { from: existing.birth_date_entered, to: parsed.entered, calendar: parsed.calendar };
    }

    if (!sets.length) throw badRequest('NO_CHANGES', 'Provide at least one field to correct');

    await withTransaction(async (conn) => {
      params.push(req.params.id);
      await conn.execute(`UPDATE profiles SET ${sets.join(', ')} WHERE id = ?`, params);
      await conn.execute(
        `INSERT INTO profile_history (profile_id, changed_by_user_id, change_type, changes, reason)
         VALUES (?, ?, 'correction_applied', ?, ?)`,
        [req.params.id, req.user.id, JSON.stringify(diff), d.reason]
      );
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'profile_correction_applied',
        entityType: 'profile',
        entityId: req.params.id,
        officeId: existing.registered_office_id,
        req,
      });
    });

    const profile = await fetchFullProfile(req.params.id);
    res.json({ profile });
  })
);

profilesRouter.get(
  '/profiles',
  requireAuth,
  asyncHandler(async (req, res, next) => {
    if (!hasAnyPermission(req.user, ['profile:read_office', 'profile:read_scope'])) {
      return next(forbidden('Requires profile:read_office or profile:read_scope'));
    }
    return next();
  }),
  asyncHandler(async (req, res) => {
    const where = ['p.deleted_at IS NULL'];
    const params = [];

    const perm = hasPermission(req.user, 'profile:read_scope') ? 'profile:read_scope' : 'profile:read_office';
    const officeIds = await getAccessibleOfficeIds(pool, req.user, perm);
    if (officeIds !== null) {
      if (!officeIds.length) return res.json({ profiles: [] });
      where.push('p.registered_office_id IN (?)');
      params.push(officeIds);
    }

    if (req.query.review_status) {
      where.push('p.review_status = ?');
      params.push(String(req.query.review_status));
    }
    if (req.query.zone_city_id) {
      where.push('p.zone_city_id = ?');
      params.push(Number(req.query.zone_city_id));
    }
    if (req.query.q) {
      const like = `%${String(req.query.q).trim()}%`;
      where.push('(p.profile_code LIKE ? OR p.reference_no LIKE ? OR p.full_name LIKE ?)');
      params.push(like, like, like);
    }

    const limit = Math.min(Number(req.query.limit || 50), 200);
    const offset = Math.max(Number(req.query.offset || 0), 0);
    const [rows] = await pool.query(
      `SELECT p.id, p.profile_code, p.reference_no, p.full_name, p.sex, p.age_at_registration,
              p.zone_city_id, p.woreda_id, p.kebele_id, p.contact_arrangement, p.preferred_language,
              p.source, p.registered_office_id, p.review_status, p.created_at
       FROM profiles p
       WHERE ${where.join(' AND ')}
       ORDER BY p.id DESC LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    res.json({ profiles: rows });
  })
);

profilesRouter.get(
  '/profiles/:id',
  requireAuth,
  validateParams(idParam),
  asyncHandler(async (req, res) => {
    const profile = await fetchFullProfile(req.params.id);
    const isOwn = req.user.profile_id && Number(req.user.profile_id) === Number(profile.id) && hasPermission(req.user, 'profile:read_own');
    const isStaff = hasAnyPermission(req.user, ['profile:read_office', 'profile:read_scope']);
    if (!isOwn && !isStaff) throw forbidden();

    if (!isOwn && !req.user.roles.includes('org_admin')) {
      const perm = hasPermission(req.user, 'profile:read_scope') ? 'profile:read_scope' : 'profile:read_office';
      const officeIds = await getAccessibleOfficeIds(pool, req.user, perm);
      if (officeIds !== null && profile.registered_office_id && !officeIds.includes(Number(profile.registered_office_id))) {
        throw forbidden('Profile is outside your office/regional scope');
      }
    }

    res.json({ profile });
  })
);

profilesRouter.patch(
  '/profiles/:id/status',
  requirePermission('profile:review'),
  validateParams(idParam),
  validateBody(reviewStatusSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT id, review_status, registered_office_id FROM profiles WHERE id = ? AND deleted_at IS NULL', [
      req.params.id,
    ]);
    if (!rows.length) throw notFound('Profile not found');
    const allowed = await getAccessibleOfficeIds(pool, req.user, 'profile:review');
    if (allowed !== null && rows[0].registered_office_id && !allowed.includes(Number(rows[0].registered_office_id))) {
      throw forbidden('Profile is outside your office/regional scope');
    }
    const prevStatus = rows[0].review_status;

    await withTransaction(async (conn) => {
      await conn.execute('UPDATE profiles SET review_status = ? WHERE id = ?', [req.body.review_status, req.params.id]);
      await conn.execute(
        `INSERT INTO profile_history (profile_id, changed_by_user_id, change_type, changes, reason)
         VALUES (?, ?, 'status_changed', ?, ?)`,
        [
          req.params.id,
          req.user.id,
          JSON.stringify({ from: prevStatus, to: req.body.review_status }),
          req.body.note ?? null,
        ]
      );
      await recordStatusHistory(conn, {
        entityType: 'profile',
        entityId: req.params.id,
        fromStatus: prevStatus,
        toStatus: req.body.review_status,
        changedByUserId: req.user.id,
        note: req.body.note,
      });
      await writeAuditLog(conn, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'profile_status_changed',
        entityType: 'profile',
        entityId: req.params.id,
        officeId: rows[0].registered_office_id,
        req,
        details: { from: prevStatus, to: req.body.review_status },
      });
    });

    res.json({ id: req.params.id, review_status: req.body.review_status });
  })
);

// --- Duplicate Flags ---
profilesRouter.get(
  '/duplicates',
  requirePermission('duplicate:review'),
  asyncHandler(async (req, res) => {
    const status = req.query.status ? String(req.query.status) : 'open';
    const where = [];
    const params = [];
    if (status !== 'all') {
      where.push('df.status = ?');
      params.push(status);
    }
    const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'duplicate:review');
    if (allowedOffices !== null) {
      if (!allowedOffices.length) return res.json({ duplicates: [] });
      where.push('(p1.registered_office_id IN (?) OR p2.registered_office_id IN (?))');
      params.push(allowedOffices, allowedOffices);
    }
    const [rows] = await pool.query(
      `SELECT df.*,
              p1.profile_code AS profile_code, p1.full_name AS profile_name, p1.birth_date AS profile_birth_date,
              p2.profile_code AS matched_code, p2.full_name AS matched_name, p2.birth_date AS matched_birth_date
       FROM duplicate_flags df
       JOIN profiles p1 ON p1.id = df.profile_id
       JOIN profiles p2 ON p2.id = df.matched_profile_id
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY df.created_at DESC LIMIT 200`,
      params
    );
    res.json({ duplicates: rows });
  })
);

profilesRouter.patch(
  '/duplicates/:id',
  requirePermission('duplicate:review'),
  validateParams(idParam),
  validateBody(resolveDuplicateSchema),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query(
      `SELECT df.*, p1.registered_office_id AS office1, p2.registered_office_id AS office2
       FROM duplicate_flags df
       JOIN profiles p1 ON p1.id = df.profile_id
       JOIN profiles p2 ON p2.id = df.matched_profile_id
       WHERE df.id = ?`,
      [req.params.id]
    );
    if (!rows.length) throw notFound('Duplicate flag not found');
    const allowedOffices = await getAccessibleOfficeIds(pool, req.user, 'duplicate:review');
    if (
      allowedOffices !== null &&
      !allowedOffices.includes(Number(rows[0].office1)) &&
      !allowedOffices.includes(Number(rows[0].office2))
    ) {
      throw forbidden('Duplicate flag is outside your office/regional scope');
    }

    await pool.execute(
      `UPDATE duplicate_flags
       SET status = ?, reviewed_by = ?, reviewed_at = UTC_TIMESTAMP(3), note = ?
       WHERE id = ?`,
      [req.body.status, req.user.id, req.body.note, req.params.id]
    );
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'duplicate_resolved',
      entityType: 'duplicate_flag',
      entityId: req.params.id,
      req,
      details: { resolution: req.body.status },
    });
    res.json({ id: req.params.id, status: req.body.status });
  })
);
