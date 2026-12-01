import { createApp } from './app.js';
import { env } from './config/env.js';
import { pool } from './config/db.js';
import { logger } from './utils/logger.js';
import { startJobs } from './jobs/maintenance.js';

const app = createApp();
const server = app.listen(env.PORT, () => {
  logger.info(`OYF API listening on port ${env.PORT}`);
  startJobs(); // daily reminders + cleanup (production, or RUN_JOBS=true)
});

async function shutdown(signal) {
  logger.info(`${signal} received, shutting down`);
  server.close(async () => {
    await pool.end();
    process.exit(0);
  });
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
