import { pool } from '../config/db.js';
import { env } from '../config/env.js';
import { randomToken, signValue, verifySignedValue } from '../utils/crypto.js';
import { forbidden } from '../utils/errors.js';

function parseCookies(header) {
  const map = {};
  if (!header) return map;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      map[key] = decodeURIComponent(val);
    } catch {
      map[key] = val;
    }
  }
  return map;
}

function setSessionCookie(res, sessionId, maxAgeSeconds) {
  res.cookie(env.SESSION_COOKIE_NAME, signValue(sessionId), {
    httpOnly: true,
    secure: env.isProduction,
    sameSite: 'lax',
    path: '/',
    maxAge: maxAgeSeconds * 1000,
  });
}

function clearSessionCookie(res) {
  res.clearCookie(env.SESSION_COOKIE_NAME, {
    httpOnly: true,
    secure: env.isProduction,
    sameSite: 'lax',
    path: '/',
  });
}

const MUTATION_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export async function sessionMiddleware(req, res, next) {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const rawCookie = cookies[env.SESSION_COOKIE_NAME];
    const sid = verifySignedValue(rawCookie);

    // CSRF protection for cookie-authenticated mutations when browser sends Origin
    if (sid && MUTATION_METHODS.has(req.method) && req.headers.origin) {
      if (!env.corsOrigins.includes(req.headers.origin)) {
        return next(forbidden('Cross-origin request blocked'));
      }
    }

    req.sessionId = sid || null;
    req.session = {};

    if (sid) {
      const nowSec = Math.floor(Date.now() / 1000);
      const [rows] = await pool.query(
        'SELECT data, expires FROM sessions WHERE session_id = ? AND expires > ?',
        [sid, nowSec]
      );
      if (rows.length && rows[0].data) {
        try {
          req.session = JSON.parse(rows[0].data);
        } catch {
          req.session = {};
        }
      } else {
        req.sessionId = null;
      }
    }

    req.saveSession = async (data = req.session) => {
      const id = req.sessionId || randomToken(32);
      const expires = Math.floor(Date.now() / 1000) + env.sessionTtlSeconds;
      const json = JSON.stringify(data);
      const userId = data?.userId ?? data?.mfaPendingUserId ?? null;
      await pool.execute(
        `INSERT INTO sessions (session_id, user_id, expires, data) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE user_id = VALUES(user_id), expires = VALUES(expires), data = VALUES(data)`,
        [id, userId, expires, json]
      );
      req.sessionId = id;
      req.session = data;
      setSessionCookie(res, id, env.sessionTtlSeconds);
    };

    req.regenerateSession = async (data = {}) => {
      if (req.sessionId) {
        await pool.execute('DELETE FROM sessions WHERE session_id = ?', [req.sessionId]);
      }
      req.sessionId = randomToken(32);
      await req.saveSession(data);
    };

    req.destroySession = async () => {
      if (req.sessionId) {
        await pool.execute('DELETE FROM sessions WHERE session_id = ?', [req.sessionId]);
      }
      req.sessionId = null;
      req.session = {};
      clearSessionCookie(res);
    };

    return next();
  } catch (err) {
    return next(err);
  }
}

export async function revokeUserSessions(userId, exceptSessionId = null, executor = pool) {
  if (!userId) return;
  if (exceptSessionId) {
    await executor.execute('DELETE FROM sessions WHERE user_id = ? AND session_id <> ?', [userId, exceptSessionId]);
  } else {
    await executor.execute('DELETE FROM sessions WHERE user_id = ?', [userId]);
  }
}
