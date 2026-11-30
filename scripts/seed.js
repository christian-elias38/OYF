// Inserts / updates the roles and permissions. Safe to run again at any time.
//   npm run seed
// Locations, offices, report templates and indicators are NOT seeded here:
// they come from OYF-approved data (see the locations import in the next phase).
import { pool } from '../src/config/db.js';

const roles = {
  youth_participant:    'Youth participant: own profile and applications only',
  zone_city_officer:    'Zone/city officer: assisted registration and report preparation for the assigned office',
  zone_city_supervisor: 'Zone/city supervisor: reviews office reports, returns corrections, forwards complete submissions',
  regional_officer:     'Regional officer / leadership: reviews assigned areas, approves reports, templates, consolidated results',
  it_admin:             'IT administrator: infrastructure, accounts, security, backups. No report approval by default',
  editor:               'Content editor: drafts public content. No private database access',
  approver:             'Content approver: approves public content. No private database access',
  org_admin:            'OYF organizational administrator (handover role): full management of the platform',
};

const permissions = {
  'profile:read_own': 'Read own profile and applications',
  'profile:write_own': 'Update own profile, request corrections, change permissions',
  'profile:create_assisted': 'Register people through an office (assisted registration)',
  'profile:read_office': 'Read profiles/registrations of the assigned office',
  'profile:read_scope': 'Read profiles/registrations in the assigned regional area',
  'profile:review': 'Review registrations and change their status',
  'duplicate:review': 'Review and resolve possible duplicates',
  'graduate:manage': 'Record graduate referrals, verification and outcomes',
  'cso:review': 'Review CSO founder support applications',
  'volunteer:manage': 'Manage volunteer selection, placements, attendance and certificates',
  'membership:review': 'Review organizational membership applications',
  'inquiry:handle': 'Handle inquiries, events, partnerships',
  'privacy_request:handle': 'Handle privacy and accessibility requests',
  'report:prepare': 'Create and submit reports for the assigned office',
  'report:review_local': 'Review office reports, return corrections, forward',
  'report:approve_regional': 'Regional review and approval of reports',
  'report:reopen': 'Reopen a locked report (reason required, logged)',
  'report:template_manage': 'Manage templates, indicators, deadlines',
  'dashboard:view_office': 'Office dashboards',
  'dashboard:view_regional': 'Consolidated regional dashboards',
  'export:run': 'Run controlled exports',
  'public_summary:authorize': 'Authorize publication of aggregate results',
  'content:edit': 'Create and edit draft public content',
  'content:approve': 'Approve and publish public content',
  'user:manage': 'Create, disable and assign roles to accounts',
  'location:manage': 'Manage locations and offices',
  'audit:view': 'View audit logs',
  'system:manage': 'Infrastructure, security settings, backups',
  'data:repair': 'Authorized data repair (always logged)',
};

const rolePermissions = {
  youth_participant: ['profile:read_own', 'profile:write_own'],
  zone_city_officer: ['profile:create_assisted', 'profile:read_office', 'report:prepare', 'dashboard:view_office', 'duplicate:review'],
  zone_city_supervisor: ['profile:read_office', 'report:review_local', 'dashboard:view_office', 'duplicate:review'],
  regional_officer: [
    'profile:read_scope', 'profile:review', 'duplicate:review', 'graduate:manage', 'cso:review', 'volunteer:manage',
    'membership:review', 'inquiry:handle', 'privacy_request:handle', 'report:review_local', 'report:approve_regional',
    'report:reopen', 'report:template_manage', 'dashboard:view_office', 'dashboard:view_regional', 'export:run',
    'public_summary:authorize',
  ],
  // IT admin: deliberately WITHOUT any report:* permission.
  it_admin: ['user:manage', 'audit:view', 'system:manage', 'data:repair', 'location:manage'],
  editor: ['content:edit'],
  approver: ['content:approve'],
  org_admin: Object.keys(permissions).filter((p) => !p.startsWith('profile:read_own') && !p.startsWith('profile:write_own')),
};

const conn = await pool.getConnection();
try {
  await conn.beginTransaction();

  for (const [code, description] of Object.entries(roles)) {
    await conn.execute(
      'INSERT INTO roles (code, name, description) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE name = VALUES(name), description = VALUES(description)',
      [code, code.replaceAll('_', ' '), description]
    );
  }
  for (const [code, description] of Object.entries(permissions)) {
    await conn.execute(
      'INSERT INTO permissions (code, description) VALUES (?, ?) ON DUPLICATE KEY UPDATE description = VALUES(description)',
      [code, description]
    );
  }

  const [roleRows] = await conn.query('SELECT id, code FROM roles');
  const [permRows] = await conn.query('SELECT id, code FROM permissions');
  const roleId = Object.fromEntries(roleRows.map((r) => [r.code, r.id]));
  const permId = Object.fromEntries(permRows.map((p) => [p.code, p.id]));

  for (const [role, perms] of Object.entries(rolePermissions)) {
    for (const perm of perms) {
      await conn.execute('INSERT IGNORE INTO role_permissions (role_id, permission_id) VALUES (?, ?)', [roleId[role], permId[perm]]);
    }
  }

  await conn.commit();
  console.log(`Seeded ${Object.keys(roles).length} roles and ${Object.keys(permissions).length} permissions.`);
} catch (err) {
  await conn.rollback();
  console.error('Seed failed:', err.message);
  process.exitCode = 1;
} finally {
  conn.release();
  await pool.end();
}
