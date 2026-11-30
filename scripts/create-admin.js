// Creates the first organizational administrator (give these credentials to OYF at handover, then change the password).
//   ADMIN_PASSWORD='a-long-password-12+' node scripts/create-admin.js admin@oyf.org.et "Full Name"
import crypto from 'node:crypto';
import argon2 from 'argon2';
import { pool } from '../src/config/db.js';

const [loginId, fullName] = process.argv.slice(2);
const password = process.env.ADMIN_PASSWORD;

if (!loginId || !fullName || !password) {
  console.error('Usage: ADMIN_PASSWORD=... node scripts/create-admin.js <email> "<full name>"');
  process.exit(1);
}
if (password.length < 12) {
  console.error('ADMIN_PASSWORD must be at least 12 characters.');
  process.exit(1);
}

const conn = await pool.getConnection();
try {
  await conn.beginTransaction();
  const [roleRows] = await conn.query("SELECT id FROM roles WHERE code = 'org_admin'");
  if (!roleRows.length) throw new Error('Role org_admin not found. Run: npm run seed');

  const hash = await argon2.hash(password, { type: argon2.argon2id });
  const [result] = await conn.execute(
    `INSERT INTO users (user_uuid, user_type, login_id, email, password_hash, full_name, status, password_changed_at)
     VALUES (?, 'staff', ?, ?, ?, ?, 'active', UTC_TIMESTAMP(3))`,
    [crypto.randomUUID(), loginId, loginId.includes('@') ? loginId : null, hash, fullName]
  );
  await conn.execute('INSERT INTO user_roles (user_id, role_id) VALUES (?, ?)', [result.insertId, roleRows[0].id]);
  await conn.commit();
  console.log(`Created organizational administrator "${loginId}" (user id ${result.insertId}).`);
} catch (err) {
  await conn.rollback();
  console.error('Failed:', err.message);
  process.exitCode = 1;
} finally {
  conn.release();
  await pool.end();
}
