// Production readiness check. Run on the real server before go-live and before each handover:  npm run prod:check
// Prints PASS / WARN / FAIL. Exit code 1 if anything FAILS.
import fs from 'node:fs/promises';
import path from 'node:path';
import { pool } from '../src/config/db.js';
import { env } from '../src/config/env.js';

const results = [];
const add = (level, name, hint = '') => results.push({ level, name, hint });
const q = async (sql, args = []) => (await pool.query(sql, args))[0];
const safe = async (fn, name) => { try { await fn(); } catch (e) { add('FAIL', `${name} could not be checked`, e.message); } };

// ----- configuration
await safe(async () => {
  env.isProduction ? add('PASS', 'NODE_ENV=production') : add('FAIL', 'NODE_ENV is not production', 'Set NODE_ENV=production in .env');
  /^replace|change-me|test-secret/i.test(env.SESSION_SECRET) || env.SESSION_SECRET.length < 48
    ? add('FAIL', 'SESSION_SECRET is weak or a placeholder', 'Use 48+ random characters')
    : add('PASS', 'SESSION_SECRET looks strong');
  env.corsOrigins.every((o) => o.startsWith('https://')) ? add('PASS', 'APP_ORIGIN is HTTPS only') : add('FAIL', 'APP_ORIGIN must be https://oyf.org.et in production', env.APP_ORIGIN);
  env.MFA_ENC_KEY ? add('PASS', 'Dedicated MFA encryption key set') : add('WARN', 'MFA_ENC_KEY not set (falls back to SESSION_SECRET)', 'Set a separate 32+ char MFA_ENC_KEY. Changing it later locks everyone out of MFA, so decide now.');
  env.BACKUP_ENC_KEY ? add('PASS', 'Backups are encrypted (BACKUP_ENC_KEY set)') : add('WARN', 'Backups are NOT encrypted', 'Set BACKUP_ENC_KEY and store a copy of it somewhere safe and separate');
  env.SMTP_HOST ? add('PASS', 'SMTP configured (reminders/notifications can be emailed)') : add('WARN', 'SMTP not configured: no emails will be sent');
  env.runJobs ? add('PASS', 'Scheduled jobs enabled') : add('WARN', 'Scheduled jobs are OFF', 'RUN_JOBS=true on exactly one server instance');
  const up = path.resolve(env.UPLOAD_DIR);
  up.startsWith(process.cwd()) ? add('WARN', 'UPLOAD_DIR is inside the project folder', 'Use a folder outside the code and outside any web root, e.g. /var/oyf/uploads') : add('PASS', 'UPLOAD_DIR is outside the project folder');
}, 'Configuration');

// ----- accounts
await safe(async () => {
  const admins = await q("SELECT u.id, u.login_id, u.mfa_enabled FROM users u JOIN user_roles ur ON ur.user_id = u.id JOIN roles r ON r.id = ur.role_id WHERE r.code IN ('org_admin','it_admin','regional_officer','editor','approver') AND u.status = 'active'");
  const noMfa = admins.filter((a) => !a.mfa_enabled);
  noMfa.length ? add('FAIL', `${noMfa.length} privileged account(s) without MFA`, noMfa.map((a) => a.login_id).join(', ')) : add('PASS', 'All privileged accounts use MFA');
  const test = await q("SELECT login_id FROM users WHERE login_id REGEXP '(_test|test_|@oyf\\\\.test|@example\\\\.)' AND status <> 'disabled'");
  test.length ? add('FAIL', `${test.length} test account(s) still active`, test.map((t) => t.login_id).slice(0, 5).join(', ')) : add('PASS', 'No test accounts found');
}, 'Accounts');

// ----- OYF-supplied data present
await safe(async () => {
  const count = async (sql) => Number((await q(sql))[0].n);
  (await count("SELECT COUNT(*) n FROM locations WHERE status='approved' AND level='kebele'")) > 0 ? add('PASS', 'Approved locations imported') : add('FAIL', 'No approved kebeles: import the OYF-approved location list', 'npm run import:locations');
  (await count("SELECT COUNT(*) n FROM offices WHERE status='active'")) > 0 ? add('PASS', 'Offices exist') : add('FAIL', 'No offices created');
  (await count("SELECT COUNT(*) n FROM notice_versions WHERE notice_code='privacy' AND published_at IS NOT NULL")) >= 1 ? add('PASS', 'A privacy notice is published') : add('FAIL', 'No published privacy notice (needed BEFORE collecting real data)', 'npm run import:reference');
  (await count("SELECT COUNT(*) n FROM report_templates WHERE status='approved'")) > 0 ? add('PASS', 'Approved report templates exist') : add('WARN', 'No approved report templates yet');
  (await count('SELECT COUNT(*) n FROM volunteer_seasons')) > 0 ? add('PASS', 'Volunteer seasons loaded') : add('WARN', 'No volunteer seasons loaded');
}, 'Data');

// ----- least privilege: this app's DB user must NOT be able to change or delete audit logs
await safe(async () => {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    let canDelete = true;
    try { await conn.query('DELETE FROM audit_logs WHERE id = -1'); } catch (e) { if (/denied/i.test(e.message)) canDelete = false; else throw e; }
    let canUpdate = true;
    try { await conn.query('UPDATE audit_logs SET action = action WHERE id = -1'); } catch (e) { if (/denied/i.test(e.message)) canUpdate = false; else throw e; }
    await conn.rollback();
    canDelete || canUpdate
      ? add('FAIL', `The app database user (${env.DB_USER}) can ${canUpdate ? 'UPDATE ' : ''}${canDelete ? 'DELETE ' : ''}audit_logs`, 'Run: npm run db:grants')
      : add('PASS', 'Audit log is append-only for the app database user');
  } finally { conn.release(); }
}, 'Audit-log privileges');

// ----- backups
await safe(async () => {
  const dirs = (await fs.readdir(path.resolve(env.BACKUP_DIR), { withFileTypes: true }).catch(() => [])).filter((d) => d.isDirectory());
  if (!dirs.length) return add('FAIL', 'No backup exists yet', 'npm run backup, then do a restore drill on a spare database');
  const newest = Math.max(...(await Promise.all(dirs.map(async (d) => (await fs.stat(path.join(path.resolve(env.BACKUP_DIR), d.name))).mtimeMs))));
  Date.now() - newest < 2 * 86400000 ? add('PASS', 'A backup from the last 48 hours exists') : add('WARN', 'Newest backup is older than 48 hours', 'Schedule npm run backup daily');
}, 'Backups');

await pool.end();
const icon = { PASS: 'PASS', WARN: 'WARN', FAIL: 'FAIL' };
for (const r of results) console.log(`${icon[r.level]}  ${r.name}${r.hint ? `\n      -> ${r.hint}` : ''}`);
const fails = results.filter((r) => r.level === 'FAIL').length;
console.log(`\n${results.filter((r) => r.level === 'PASS').length} passed, ${results.filter((r) => r.level === 'WARN').length} warnings, ${fails} failed.`);
process.exitCode = fails ? 1 : 0;
