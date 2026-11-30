import { pool } from '../config/db.js';

const SENSITIVE_KEYS = new Set([
  'password',
  'password_hash',
  'token',
  'secret',
  'mfa_secret',
  'mfa_secret_enc',
  'phone',
  'email',
  'full_name',
]);

function sanitizeDetails(details) {
  if (!details || typeof details !== 'object') return details ?? null;
  if (Array.isArray(details)) return details.map(sanitizeDetails);
  const out = {};
  for (const [k, v] of Object.entries(details)) {
    if (SENSITIVE_KEYS.has(k.toLowerCase())) continue;
    out[k] = typeof v === 'object' && v !== null ? sanitizeDetails(v) : v;
  }
  return out;
}

export async function writeAuditLog(
  connOrPool = pool,
  {
    actorUserId = null,
    actorRole = null,
    action,
    entityType = null,
    entityId = null,
    officeId = null,
    req = null,
    details = null,
  }
) {
  const executor = connOrPool || pool;
  const ipAddress = req?.ip ? String(req.ip).slice(0, 45) : null;
  const userAgent = req?.headers?.['user-agent'] ? String(req.headers['user-agent']).slice(0, 255) : null;
  const cleanDetails = sanitizeDetails(details);

  await executor.execute(
    `INSERT INTO audit_logs (actor_user_id, actor_role, action, entity_type, entity_id, office_id, ip_address, user_agent, details)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      actorUserId,
      actorRole,
      action,
      entityType,
      entityId,
      officeId,
      ipAddress,
      userAgent,
      cleanDetails ? JSON.stringify(cleanDetails) : null,
    ]
  );
}

export async function recordStatusHistory(
  conn,
  { entityType, entityId, fromStatus = null, toStatus, changedByUserId = null, note = null }
) {
  await conn.execute(
    `INSERT INTO status_history (entity_type, entity_id, from_status, to_status, changed_by_user_id, note)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [entityType, entityId, fromStatus, toStatus, changedByUserId, note ? String(note).slice(0, 500) : null]
  );
}
