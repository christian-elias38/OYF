// Applies every migrations/*.sql file that has not been applied yet, in filename order.
//   npm run migrate           -> apply pending migrations
//   npm run migrate:status    -> show which are applied / pending
//
// NOTE: MySQL cannot roll back DDL (CREATE/ALTER). If a migration fails half way,
// fix the problem, restore your backup / drop the partly created tables, and run again.
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import mysql from 'mysql2/promise';
import { env } from '../src/config/env.js';

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'migrations');
const statusOnly = process.argv.includes('--status');

const conn = await mysql.createConnection({
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  charset: 'utf8mb4',
  multipleStatements: true, // only for this script, never for the app
});

try {
  await conn.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      name       VARCHAR(190) NOT NULL PRIMARY KEY,
      applied_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);

  const [rows] = await conn.query('SELECT name FROM schema_migrations');
  const applied = new Set(rows.map((r) => r.name));
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.sql')).sort();

  for (const file of files) {
    if (applied.has(file)) {
      console.log(`  applied   ${file}`);
      continue;
    }
    if (statusOnly) {
      console.log(`  PENDING   ${file}`);
      continue;
    }
    const sql = await fs.readFile(path.join(dir, file), 'utf8');
    console.log(`  applying  ${file} ...`);
    await conn.query(sql);
    await conn.query('INSERT INTO schema_migrations (name) VALUES (?)', [file]);
    console.log(`  done      ${file}`);
  }
  console.log(statusOnly ? 'Status check finished.' : 'Migrations finished.');
} catch (err) {
  console.error('Migration failed:', err.message);
  process.exitCode = 1;
} finally {
  await conn.end();
}
