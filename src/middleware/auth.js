import { pool } from '../config/db.js';
import { forbidden, unauthorized } from '../utils/errors.js';

export async function loadAuthContext(req, res, next) {
  try {
    req.user = null;
    const userId = req.session?.userId;
    if (!userId) return next();

    const [users] = await pool.query(
      `SELECT id, user_uuid, user_type, login_id, email, full_name, preferred_language,
              status, mfa_enabled, profile_id, primary_office_id
       FROM users WHERE id = ?`,
      [userId]
    );
    if (!users.length || users[0].status !== 'active') {
      await req.destroySession();
      return next();
    }
    const user = users[0];

    // If MFA is enabled on the account, require mfaVerified in session
    if (user.mfa_enabled && !req.session.mfaVerified) {
      return next();
    }

    const [roleRows] = await pool.query(
      `SELECT ur.id AS assignment_id, r.id AS role_id, r.code AS role_code,
              ur.office_id, ur.scope_location_id, p.code AS perm_code
       FROM user_roles ur
       JOIN roles r ON r.id = ur.role_id
       LEFT JOIN role_permissions rp ON rp.role_id = r.id
       LEFT JOIN permissions p ON p.id = rp.permission_id
       WHERE ur.user_id = ?`,
      [user.id]
    );

    const [grantRows] = await pool.query(
      `SELECT upg.id AS grant_id, upg.office_id, p.code AS perm_code
       FROM user_permission_grants upg
       JOIN permissions p ON p.id = upg.permission_id
       WHERE upg.user_id = ? AND upg.revoked_at IS NULL`,
      [user.id]
    );

    const roleSet = new Set();
    const roleAssignments = [];
    const seenAssignments = new Set();
    const permissions = new Set();
    const permissionScopes = new Map(); // perm_code -> [{ officeId, scopeLocationId, source }]

    const addScope = (permCode, scope) => {
      if (!permissionScopes.has(permCode)) permissionScopes.set(permCode, []);
      permissionScopes.get(permCode).push(scope);
    };

    for (const row of roleRows) {
      roleSet.add(row.role_code);
      if (!seenAssignments.has(row.assignment_id)) {
        seenAssignments.add(row.assignment_id);
        roleAssignments.push({
          id: row.assignment_id,
          roleCode: row.role_code,
          officeId: row.office_id,
          scopeLocationId: row.scope_location_id,
        });
      }
      if (row.perm_code) {
        permissions.add(row.perm_code);
        addScope(row.perm_code, {
          officeId: row.office_id,
          scopeLocationId: row.scope_location_id,
          source: 'role',
        });
      }
    }

    for (const row of grantRows) {
      permissions.add(row.perm_code);
      addScope(row.perm_code, {
        officeId: row.office_id,
        scopeLocationId: null,
        source: 'grant',
        grantId: row.grant_id,
      });
    }

    req.user = {
      ...user,
      roles: [...roleSet],
      roleAssignments,
      permissions: [...permissions],
      permissionSet: permissions,
      permissionScopes,
    };
    return next();
  } catch (err) {
    return next(err);
  }
}

export function hasPermission(user, permCode) {
  return Boolean(user?.permissionSet?.has(permCode));
}

export function hasAnyPermission(user, permCodes) {
  return permCodes.some((code) => hasPermission(user, code));
}

export function requireAuth(req, res, next) {
  if (!req.user) return next(unauthorized());
  return next();
}

export function requirePermission(permCode, officeResolver = null) {
  return async (req, res, next) => {
    try {
      if (!req.user) return next(unauthorized());
      if (!hasPermission(req.user, permCode)) {
        return next(forbidden(`Missing required permission: ${permCode}`));
      }
      if (officeResolver && !req.user.roles.includes('org_admin')) {
        const targetOfficeId = await officeResolver(req);
        if (targetOfficeId !== null && targetOfficeId !== undefined) {
          const scopes = req.user.permissionScopes.get(permCode) || [];
          const hasGlobal = scopes.some((s) => s.officeId == null && s.scopeLocationId == null);
          if (!hasGlobal) {
            const allowedOfficeIds = await getAccessibleOfficeIds(pool, req.user, permCode);
            if (allowedOfficeIds !== null && !allowedOfficeIds.includes(Number(targetOfficeId))) {
              return next(forbidden('Outside your assigned office or regional scope'));
            }
          }
        }
      }
      return next();
    } catch (err) {
      return next(err);
    }
  };
}

export function requireAnyPermission(...permCodes) {
  return (req, res, next) => {
    if (!req.user) return next(unauthorized());
    if (!hasAnyPermission(req.user, permCodes)) {
      return next(forbidden(`Requires one of: ${permCodes.join(', ')}`));
    }
    return next();
  };
}

/**
 * Returns null if user has unrestricted/global scope for `permCode`,
 * or an array of allowed office IDs (combining direct office assignments + regional scope locations).
 */
export async function getAccessibleOfficeIds(conn, user, permCode) {
  if (!user) return [];
  if (user.roles.includes('org_admin')) return null;

  const scopes = user.permissionScopes.get(permCode) || [];
  if (!scopes.length) return [];
  if (scopes.some((s) => s.officeId == null && s.scopeLocationId == null)) return null;

  const officeIds = new Set();
  const locationRoots = [];
  for (const s of scopes) {
    if (s.officeId != null) officeIds.add(Number(s.officeId));
    if (s.scopeLocationId != null) locationRoots.push(Number(s.scopeLocationId));
  }
  if (user.primary_office_id && officeIds.size === 0 && locationRoots.length === 0) {
    officeIds.add(Number(user.primary_office_id));
  }

  if (locationRoots.length > 0) {
    const [rows] = await conn.query(
      `WITH RECURSIVE loc_tree AS (
         SELECT id FROM locations WHERE id IN (?)
         UNION ALL
         SELECT l.id FROM locations l JOIN loc_tree t ON l.parent_id = t.id
       )
       SELECT id FROM offices WHERE location_id IN (SELECT id FROM loc_tree)`,
      [locationRoots]
    );
    for (const r of rows) officeIds.add(Number(r.id));
  }

  return [...officeIds];
}
