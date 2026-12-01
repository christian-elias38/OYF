import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { Router } from 'express';
import { z } from 'zod';
import { pool } from '../../config/db.js';
import { env } from '../../config/env.js';
import { getAccessibleOfficeIds, hasAnyPermission, hasPermission, requireAuth } from '../../middleware/auth.js';
import { detectAllowedFile, parseSingleFileUpload } from '../../middleware/upload.js';
import { asyncHandler, validateParams } from '../../middleware/validate.js';
import { writeAuditLog } from '../../utils/audit.js';
import { sha256 } from '../../utils/crypto.js';
import { badRequest, forbidden, notFound } from '../../utils/errors.js';

export const filesRouter = Router();

const uuidParam = z.object({ uuid: z.string().uuid() });

const ALLOWED_OWNER_TYPES = new Set([
  'profile',
  'graduate_registration',
  'qualification',
  'cso_application',
  'org_application',
  'partnership_inquiry',
  'report',
  'content_item',
  'general',
]);

const OWNER_TYPE_PERMS = {
  profile: ['profile:read_office', 'profile:read_scope'],
  graduate_registration: ['graduate:manage'],
  qualification: ['graduate:manage'],
  cso_application: ['cso:review'],
  org_application: ['membership:review'],
  partnership_inquiry: ['inquiry:handle'],
  report: ['report:prepare', 'report:review_local', 'report:approve_regional'],
  content_item: ['content:edit', 'content:approve'],
  general: ['system:manage', 'data:repair'],
};

async function resolveEntityOfficeId(ownerType, ownerId) {
  if (!ownerId) return null;
  if (ownerType === 'profile') {
    const [r] = await pool.query('SELECT registered_office_id AS office_id FROM profiles WHERE id = ?', [ownerId]);
    return r[0]?.office_id ?? null;
  }
  if (ownerType === 'graduate_registration') {
    const [r] = await pool.query(
      'SELECT p.registered_office_id AS office_id FROM graduate_registrations g JOIN profiles p ON p.id = g.profile_id WHERE g.id = ?',
      [ownerId]
    );
    return r[0]?.office_id ?? null;
  }
  if (ownerType === 'qualification') {
    const [r] = await pool.query(
      `SELECT p.registered_office_id AS office_id FROM qualifications q
       JOIN graduate_registrations g ON g.id = q.graduate_registration_id
       JOIN profiles p ON p.id = g.profile_id WHERE q.id = ?`,
      [ownerId]
    );
    return r[0]?.office_id ?? null;
  }
  if (ownerType === 'report') {
    const [r] = await pool.query('SELECT office_id FROM reports WHERE id = ?', [ownerId]);
    return r[0]?.office_id ?? null;
  }
  return null;
}

filesRouter.post(
  '/files',
  requireAuth,
  parseSingleFileUpload,
  asyncHandler(async (req, res) => {
    const file = req.uploadedFile;
    const ownerEntityType = (req.formFields.owner_entity_type || 'general').trim();
    const ownerEntityId = Number(req.formFields.owner_entity_id || 0);
    const purpose = (req.formFields.purpose || 'attachment').trim().slice(0, 60);
    const isPrivate = req.formFields.is_private === 'false' || req.formFields.is_private === '0' ? 0 : 1;

    if (!ALLOWED_OWNER_TYPES.has(ownerEntityType)) {
      throw badRequest('INVALID_OWNER_TYPE', 'Unsupported owner_entity_type');
    }
    if (!isPrivate && !hasAnyPermission(req.user, ['content:edit', 'content:approve'])) {
      throw forbidden('Only content editors/approvers can upload non-private files');
    }

    const detected = detectAllowedFile(file.buffer, file.originalName, file.declaredMime);
    if (!detected) {
      throw badRequest('UNSUPPORTED_FILE_TYPE', 'File content does not match an allowed format (PDF, PNG, JPG, WEBP, DOCX, XLSX, TXT, CSV)');
    }

    const uploadRoot = path.resolve(env.UPLOAD_DIR);
    await fs.mkdir(uploadRoot, { recursive: true });

    const fileUuid = crypto.randomUUID();
    const storedName = `${fileUuid}${detected.ext}`;
    const destPath = path.join(uploadRoot, storedName);
    const digest = sha256(file.buffer);

    await fs.writeFile(destPath, file.buffer, { mode: 0o640 });

    try {
      const [ins] = await pool.execute(
        `INSERT INTO files (
          file_uuid, owner_entity_type, owner_entity_id, purpose,
          original_name, stored_name, mime_type, size_bytes, sha256,
          scan_status, is_private, uploaded_by_user_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'skipped', ?, ?)`,
        [
          fileUuid,
          ownerEntityType,
          ownerEntityId,
          purpose,
          file.originalName,
          storedName,
          detected.mime,
          file.buffer.length,
          digest,
          isPrivate,
          req.user.id,
        ]
      );

      await writeAuditLog(pool, {
        actorUserId: req.user.id,
        actorRole: req.user.roles[0] || null,
        action: 'file_uploaded',
        entityType: 'file',
        entityId: ins.insertId,
        req,
        details: { owner_entity_type: ownerEntityType, purpose, size_bytes: file.buffer.length, is_private: Boolean(isPrivate) },
      });

      res.status(201).json({
        id: ins.insertId,
        file_uuid: fileUuid,
        original_name: file.originalName,
        mime_type: detected.mime,
        size_bytes: file.buffer.length,
        is_private: Boolean(isPrivate),
      });
    } catch (err) {
      await fs.unlink(destPath).catch(() => { });
      throw err;
    }
  })
);

async function authorizeFileAccess(req, file) {
  if (file.deleted_at) throw notFound('File not found');
  if (file.scan_status === 'infected') throw forbidden('File blocked by security scan');
  if (!file.is_private) return;

  if (!req.user) throw forbidden('Authentication required to access private file');
  const isUploader = file.uploaded_by_user_id && Number(file.uploaded_by_user_id) === Number(req.user.id);
  if (isUploader || req.user.roles.includes('org_admin')) return;

  const requiredPerms = OWNER_TYPE_PERMS[file.owner_entity_type] || ['system:manage', 'data:repair'];
  const matchingPerm = requiredPerms.find((p) => hasPermission(req.user, p));
  if (!matchingPerm) {
    throw forbidden('You do not have permission to access this private file');
  }

  const officeId = await resolveEntityOfficeId(file.owner_entity_type, file.owner_entity_id);
  if (officeId != null) {
    const allowedOffices = await getAccessibleOfficeIds(pool, req.user, matchingPerm);
    if (allowedOffices !== null && !allowedOffices.includes(Number(officeId))) {
      throw forbidden('File belongs to an entity outside your office or regional scope');
    }
  }
}

filesRouter.get(
  '/files/:uuid',
  validateParams(uuidParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM files WHERE file_uuid = ?', [req.params.uuid]);
    if (!rows.length) throw notFound('File not found');
    const file = rows[0];
    await authorizeFileAccess(req, file);

    res.json({
      file: {
        id: file.id,
        file_uuid: file.file_uuid,
        owner_entity_type: file.owner_entity_type,
        owner_entity_id: file.owner_entity_id,
        purpose: file.purpose,
        original_name: file.original_name,
        mime_type: file.mime_type,
        size_bytes: file.size_bytes,
        scan_status: file.scan_status,
        is_private: Boolean(file.is_private),
        created_at: file.created_at,
      },
    });
  })
);

filesRouter.get(
  '/files/:uuid/download',
  validateParams(uuidParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM files WHERE file_uuid = ?', [req.params.uuid]);
    if (!rows.length) throw notFound('File not found');
    const file = rows[0];
    await authorizeFileAccess(req, file);

    const uploadRoot = path.resolve(env.UPLOAD_DIR);
    const fullPath = path.resolve(uploadRoot, file.stored_name);
    if (!fullPath.startsWith(uploadRoot + path.sep)) {
      throw forbidden('Invalid file path');
    }

    let data;
    try {
      data = await fs.readFile(fullPath);
    } catch {
      throw notFound('File content missing on storage');
    }

    await writeAuditLog(pool, {
      actorUserId: req.user?.id ?? null,
      actorRole: req.user?.roles?.[0] ?? null,
      action: 'file_download',
      entityType: 'file',
      entityId: file.id,
      req,
    });

    const safeDownloadName = file.original_name.replace(/["\r\n]/g, '_');
    res.set('Content-Type', file.mime_type);
    res.set('Content-Disposition', `attachment; filename="${safeDownloadName}"`);
    res.set('X-Content-Type-Options', 'nosniff');
    res.send(data);
  })
);

filesRouter.delete(
  '/files/:uuid',
  requireAuth,
  validateParams(uuidParam),
  asyncHandler(async (req, res) => {
    const [rows] = await pool.query('SELECT * FROM files WHERE file_uuid = ? AND deleted_at IS NULL', [req.params.uuid]);
    if (!rows.length) throw notFound('File not found');
    const file = rows[0];
    const isUploader = file.uploaded_by_user_id && Number(file.uploaded_by_user_id) === Number(req.user.id);
    if (!isUploader && !hasAnyPermission(req.user, ['system:manage', 'data:repair'])) {
      throw forbidden();
    }

    await pool.execute('UPDATE files SET deleted_at = UTC_TIMESTAMP(3) WHERE id = ?', [file.id]);
    await writeAuditLog(pool, {
      actorUserId: req.user.id,
      actorRole: req.user.roles[0] || null,
      action: 'file_deleted',
      entityType: 'file',
      entityId: file.id,
      req,
    });
    res.json({ ok: true });
  })
);
