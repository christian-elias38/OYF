import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';

import { env } from './config/env.js';
import { pool } from './config/db.js';
import { logger } from './utils/logger.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';
import { sessionMiddleware } from './middleware/session.js';
import { loadAuthContext } from './middleware/auth.js';

import { locationsRouter } from './modules/locations/locations.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { usersRouter } from './modules/users/users.routes.js';
import { draftsRouter } from './modules/drafts/drafts.routes.js';
import { profilesRouter } from './modules/profiles/profiles.routes.js';
import { graduatesRouter } from './modules/graduates/graduates.routes.js';
import { csoRouter } from './modules/cso/cso.routes.js';
import { volunteersRouter } from './modules/volunteers/volunteers.routes.js';
import { filesRouter } from './modules/files/files.routes.js';
import { membershipRouter } from './modules/membership/membership.routes.js';
import { eventsRouter } from './modules/events/events.routes.js';
import { inquiriesRouter } from './modules/inquiries/inquiries.routes.js';
import { reportingRouter } from './modules/reporting/reporting.routes.js';
import { cmsRouter } from './modules/cms/cms.routes.js';
import { auditRouter } from './modules/audit/audit.routes.js';

export function createApp() {
  const app = express();

  // Behind Nginx in production: trust the first proxy so req.ip and secure cookies work.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(pinoHttp({ logger }));
  app.use(
    helmet({
      frameguard: { action: 'deny' },
      referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
      hsts: env.isProduction ? { maxAge: 31536000, includeSubDomains: true } : false,
    })
  );
  app.use(
    cors({
      origin: env.corsOrigins,
      credentials: true,
    })
  );

  // Authenticated/personal API responses must never be stored by browsers, proxies or the PWA service worker.
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Pragma', 'no-cache');
    next();
  });

  app.use(
    '/api',
    rateLimit({
      windowMs: 15 * 60 * 1000,
      limit: 600,
      standardHeaders: true,
      legacyHeaders: false,
      skip: () => env.NODE_ENV === 'test',
    })
  );

  // Parse JSON everywhere except file upload multipart route
  app.use((req, res, next) => {
    if (req.path === '/api/files' && req.method === 'POST') return next();
    return express.json({ limit: '1mb' })(req, res, next);
  });

  app.get('/api/health', async (req, res, next) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', time: new Date().toISOString() });
    } catch (err) {
      next(err);
    }
  });

  // Session + RBAC context for all API routes
  app.use('/api', sessionMiddleware, loadAuthContext);

  // Feature routers
  app.use('/api', locationsRouter);
  app.use('/api', authRouter);
  app.use('/api', usersRouter);
  app.use('/api', draftsRouter);
  app.use('/api', profilesRouter);
  app.use('/api', graduatesRouter);
  app.use('/api', csoRouter);
  app.use('/api', volunteersRouter);
  app.use('/api', filesRouter);
  app.use('/api', membershipRouter);
  app.use('/api', eventsRouter);
  app.use('/api', inquiriesRouter);
  app.use('/api', reportingRouter);
  app.use('/api', cmsRouter);
  app.use('/api', auditRouter);

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
