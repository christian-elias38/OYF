import 'dotenv/config';
import { z } from 'zod';

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(4000),
  LOG_LEVEL: z.string().default('info'),

  DB_HOST: z.string().default('127.0.0.1'),
  DB_PORT: z.coerce.number().int().positive().default(3306),
  DB_USER: z.string().min(1),
  DB_PASSWORD: z.string().default(''),
  DB_NAME: z.string().min(1),

  APP_ORIGIN: z.string().default('http://localhost:5173'),
  SESSION_SECRET: z.string().min(32, 'SESSION_SECRET must be at least 32 characters'),
  SESSION_COOKIE_NAME: z.string().default('oyf_sid'),
  SESSION_TTL_HOURS: z.coerce.number().int().positive().default(12),
  MFA_ENC_KEY: z.string().optional(),
  UPLOAD_DIR: z.string().default('./uploads'),
  MAX_UPLOAD_MB: z.coerce.number().int().positive().max(50).default(10),
  BACKUP_DIR: z.string().default('./backups'),
  BACKUP_RETENTION_DAYS: z.coerce.number().int().positive().default(30),
  // Optional: encrypt database backups (AES-256-GCM). Keep this key safe: without it a backup cannot be restored.
  // Privileged account for backup/restore/migrations (the runtime app user should NOT have these rights).
  BACKUP_DB_USER: z.string().optional(),
  BACKUP_DB_PASSWORD: z.string().optional(),
  BACKUP_ENC_KEY: z.string().min(32).optional(),
  // Windows: set these if mysqldump/mysql are not on PATH, e.g. C:\\Program Files\\MySQL\\MySQL Server 8.0\\bin\\mysqldump.exe
  MYSQLDUMP_PATH: z.string().default('mysqldump'),
  MYSQL_PATH: z.string().default('mysql'),
  // Email (optional). Without SMTP_HOST, emails are only logged, never sent.
  SMTP_HOST: z.string().optional(),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_USER: z.string().optional(),
  SMTP_PASSWORD: z.string().optional(),
  MAIL_FROM: z.string().default('OYF <no-reply@oyf.org.et>'),
  APP_BASE_URL: z.string().default('http://localhost:5173'),
  // Scheduled jobs (reminders, cleanup). Default: on in production, off elsewhere. Run ONE instance only.
  RUN_JOBS: z.enum(['true', 'false']).optional(),
  REMINDER_HOUR_ADDIS: z.coerce.number().int().min(0).max(23).default(6),
});

const parsed = schema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment configuration:');
  console.error(parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  isProduction: parsed.data.NODE_ENV === 'production',
  corsOrigins: parsed.data.APP_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean),
  maxUploadBytes: parsed.data.MAX_UPLOAD_MB * 1024 * 1024,
  sessionTtlSeconds: parsed.data.SESSION_TTL_HOURS * 3600,
  runJobs: parsed.data.RUN_JOBS ? parsed.data.RUN_JOBS === 'true' : parsed.data.NODE_ENV === 'production',
};
