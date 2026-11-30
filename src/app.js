import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import pinoHttp from 'pino-http';

import { env } from './config/env.js';
import { pool } from './config/db.js';
import { logger } from './utils/logger.js';
import { errorHandler, notFoundHandler } from './middleware/errorHandler.js';

export function createApp() {
  const app = express();

  // Behind Nginx in production: trust the first proxy so req.ip and secure cookies work.
  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  app.use(pinoHttp({ logger }));
  app.use(helmet());
  app.use(
    cors({
      origin: env.corsOrigins,
      credentials: true, // allow the session cookie
    })
  );
  app.use(express.json({ limit: '1mb' }));

  // Authenticated/personal API responses must never be stored by browsers, proxies or the PWA service worker.
  // A public, cacheable endpoint can override this header explicitly later.
  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });

  app.use('/api', rateLimit({ windowMs: 15 * 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false }));

  app.get('/api/health', async (req, res, next) => {
    try {
      await pool.query('SELECT 1');
      res.json({ status: 'ok', time: new Date().toISOString() });
    } catch (err) {
      next(err);
    }
  });

  // Feature routers are mounted here as we build them (auth, locations, profiles, ...).

  app.use(notFoundHandler);
  app.use(errorHandler);
  return app;
}
