import { pool } from '../config/db.js';
import { canonicalJson, sha256 } from '../utils/crypto.js';
import { conflict } from '../utils/errors.js';

/**
 * Idempotency middleware backed by `idempotency_keys`.
 * Clients (especially the offline-first PWA) send `Idempotency-Key: <uuid>`.
 */
export function withIdempotency(scope) {
  return async (req, res, next) => {
    const rawKey = req.get('Idempotency-Key');
    if (!rawKey) return next();

    const keyHash = sha256(rawKey.trim());
    const requestHash = sha256(canonicalJson(req.body ?? {}));

    try {
      // Remove expired row with same key if present
      await pool.execute(
        'DELETE FROM idempotency_keys WHERE scope = ? AND key_hash = ? AND expires_at <= UTC_TIMESTAMP(3)',
        [scope, keyHash]
      );

      try {
        await pool.execute(
          `INSERT INTO idempotency_keys (scope, key_hash, request_hash, state, expires_at)
           VALUES (?, ?, ?, 'in_progress', DATE_ADD(UTC_TIMESTAMP(3), INTERVAL 24 HOUR))`,
          [scope, keyHash, requestHash]
        );
      } catch (err) {
        if (err.code !== 'ER_DUP_ENTRY') throw err;
        const [rows] = await pool.query(
          'SELECT request_hash, state, response_status, response_body FROM idempotency_keys WHERE scope = ? AND key_hash = ?',
          [scope, keyHash]
        );
        if (!rows.length) throw err;
        const existing = rows[0];
        if (existing.request_hash !== requestHash) {
          return next(conflict('IDEMPOTENCY_CONFLICT', 'Idempotency-Key reused with a different request payload'));
        }
        if (existing.state === 'in_progress') {
          return next(conflict('IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is currently processing'));
        }
        const body = typeof existing.response_body === 'string'
          ? JSON.parse(existing.response_body)
          : existing.response_body;
        res.set('X-Idempotent-Replay', 'true');
        return res.status(existing.response_status || 200).json(body);
      }

      const originalJson = res.json.bind(res);
      res.json = (body) => {
        const status = res.statusCode || 200;
        if (status >= 500) {
          pool.execute('DELETE FROM idempotency_keys WHERE scope = ? AND key_hash = ?', [scope, keyHash]).catch(() => { });
        } else {
          pool
            .execute(
              `UPDATE idempotency_keys
               SET state = 'completed', response_status = ?, response_body = ?
               WHERE scope = ? AND key_hash = ?`,
              [status, JSON.stringify(body ?? null), scope, keyHash]
            )
            .catch(() => { });
        }
        return originalJson(body);
      };

      res.on('close', () => {
        if (!res.writableEnded) {
          pool.execute('DELETE FROM idempotency_keys WHERE scope = ? AND key_hash = ? AND state = ?', [
            scope,
            keyHash,
            'in_progress',
          ]).catch(() => { });
        }
      });

      return next();
    } catch (err) {
      return next(err);
    }
  };
}
