// Least-privilege MySQL accounts. Run ONCE on the server as a MySQL administrator, and AGAIN after every `npm run migrate`
// that adds tables (so the new tables get the right rights).
//
//   DB_ADMIN_USER=root DB_ADMIN_PASSWORD='...' APP_DB_PASSWORD='...' MIGRATOR_DB_PASSWORD='...' npm run db:grants
//
// Result:
//   oyf_app       -> the running API. SELECT/INSERT/UPDATE/DELETE on every table EXCEPT audit_logs, where it only has SELECT + INSERT.
//                    A hacked API can therefore never edit or erase the audit trail.
//   oyf_migrator  -> migrations, backup and restore (full rights on this schema only). Put it in BACKUP_DB_USER / BACKUP_DB_PASSWORD.
import mysql from 'mysql2/promise';
import { env } from '../src/config/env.js';

const { DB_ADMIN_USER, DB_ADMIN_PASSWORD = '', APP_DB_PASSWORD, MIGRATOR_DB_PASSWORD } = process.env;
const HOST = process.env.GRANT_HOST || 'localhost';
const APP_USER = process.env.APP_DB_USER || 'oyf_app';
const MIG_USER = process.env.MIGRATOR_DB_USER || 'oyf_migrator';
const APPEND_ONLY = ['audit_logs'];

if (!DB_ADMIN_USER || !APP_DB_PASSWORD || !MIGRATOR_DB_PASSWORD) {
    console.error('Set DB_ADMIN_USER, DB_ADMIN_PASSWORD, APP_DB_PASSWORD and MIGRATOR_DB_PASSWORD (see the comment at the top of this file).');
    process.exit(1);
}
const ident = (s) => { if (!/^[A-Za-z0-9_]+$/.test(s)) throw new Error(`Unsafe identifier: ${s}`); return s; };

const conn = await mysql.createConnection({ host: env.DB_HOST, port: env.DB_PORT, user: DB_ADMIN_USER, password: DB_ADMIN_PASSWORD, multipleStatements: false });
try {
    const db = ident(env.DB_NAME);
    const acct = (u) => `${conn.escape(u)}@${conn.escape(HOST)}`;

    await conn.query(`CREATE USER IF NOT EXISTS ${acct(APP_USER)} IDENTIFIED BY ${conn.escape(APP_DB_PASSWORD)}`);
    await conn.query(`ALTER USER ${acct(APP_USER)} IDENTIFIED BY ${conn.escape(APP_DB_PASSWORD)}`);
    await conn.query(`CREATE USER IF NOT EXISTS ${acct(MIG_USER)} IDENTIFIED BY ${conn.escape(MIGRATOR_DB_PASSWORD)}`);
    await conn.query(`ALTER USER ${acct(MIG_USER)} IDENTIFIED BY ${conn.escape(MIGRATOR_DB_PASSWORD)}`);

    await conn.query(`REVOKE ALL PRIVILEGES, GRANT OPTION FROM ${acct(APP_USER)}`);
    await conn.query(`GRANT ALL PRIVILEGES ON \`${db}\`.* TO ${acct(MIG_USER)}`);

    const [tables] = await conn.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? AND table_type = \'BASE TABLE\'', [db]);
    for (const { name } of tables) {
        const rights = APPEND_ONLY.includes(name) ? 'SELECT, INSERT' : 'SELECT, INSERT, UPDATE, DELETE';
        await conn.query(`GRANT ${rights} ON \`${db}\`.\`${ident(name)}\` TO ${acct(APP_USER)}`);
    }
    await conn.query('FLUSH PRIVILEGES');
    console.log(`Done. ${APP_USER}: ${tables.length} tables (append-only: ${APPEND_ONLY.join(', ')}). ${MIG_USER}: full rights on ${db}.`);
    console.log(`Now put ${APP_USER} in DB_USER/DB_PASSWORD, and ${MIG_USER} in BACKUP_DB_USER/BACKUP_DB_PASSWORD, then run: npm run prod:check`);
} finally {
    await conn.end();
}
