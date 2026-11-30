import mysql from 'mysql2/promise';
import { env } from './env.js';

export const pool = mysql.createPool({
  host: env.DB_HOST,
  port: env.DB_PORT,
  user: env.DB_USER,
  password: env.DB_PASSWORD,
  database: env.DB_NAME,
  charset: 'utf8mb4',
  waitForConnections: true,
  connectionLimit: 10,
  queueLimit: 0,
  namedPlaceholders: true,
  decimalNumbers: true,
  timezone: 'Z', // JS Date <-> DATETIME in UTC. Convert to Africa/Addis_Ababa only when displaying.
});

// Make sure every connection works in UTC too (NOW(), CURRENT_TIMESTAMP).
pool.pool.on('connection', (conn) => {
  conn.query("SET time_zone = '+00:00'");
});

/**
 * Run several queries in ONE transaction.
 * Usage:
 *   const result = await withTransaction(async (conn) => {
 *     await conn.execute('INSERT ...', [..]);
 *     return something;
 *   });
 * If the callback throws, everything is rolled back.
 */
export async function withTransaction(fn) {
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}
