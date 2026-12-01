// Creates a timestamped MySQL dump + private uploads copy + SHA-256 manifest in BACKUP_DIR.
// Usage: npm run backup
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { env } from '../src/config/env.js';

const execFileAsync = promisify(execFile);

async function sha256File(filePath) {
  const data = await fs.readFile(filePath);
  return crypto.createHash('sha256').update(data).digest('hex');
}

async function copyDirRecursive(src, dest) {
  await fs.mkdir(dest, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  const copied = [];
  for (const entry of entries) {
    if (entry.name === '.gitkeep') continue;
    const sPath = path.join(src, entry.name);
    const dPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copied.push(...(await copyDirRecursive(sPath, dPath)));
    } else if (entry.isFile()) {
      await fs.copyFile(sPath, dPath);
      copied.push(dPath);
    }
  }
  return copied;
}

const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
const backupRoot = path.resolve(env.BACKUP_DIR);
const targetDir = path.join(backupRoot, timestamp);
const tmpCnf = path.join(os.tmpdir(), `oyf-my-${process.pid}-${Date.now()}.cnf`);

try {
  await fs.mkdir(targetDir, { recursive: true });

  // Use defaults-extra-file so DB_PASSWORD never appears in process arguments
  const cnfContent = [
    '[client]',
    `host=${env.DB_HOST}`,
    `port=${env.DB_PORT}`,
    `user=${env.BACKUP_DB_USER ?? env.DB_USER}`,
    `password=${env.BACKUP_DB_PASSWORD ?? env.DB_PASSWORD}`,
  ].join('\n');
  await fs.writeFile(tmpCnf, cnfContent, { mode: 0o600 });

  const dumpPath = path.join(targetDir, 'database.sql');
  await execFileAsync(env.MYSQLDUMP_PATH, [
    `--defaults-extra-file=${tmpCnf}`,
    '--single-transaction',
    '--routines',
    '--triggers',
    '--default-character-set=utf8mb4',
    `--result-file=${dumpPath}`,
    env.DB_NAME,
  ]);

  // Optional encryption at rest (AES-256-GCM). Layout of database.sql.enc: iv(12) + authTag(16) + ciphertext.
  let dbFile = 'database.sql';
  if (env.BACKUP_ENC_KEY) {
    const key = crypto.createHash('sha256').update(env.BACKUP_ENC_KEY).digest();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(await fs.readFile(dumpPath)), cipher.final()]);
    dbFile = 'database.sql.enc';
    await fs.writeFile(path.join(targetDir, dbFile), Buffer.concat([iv, cipher.getAuthTag(), enc]), { mode: 0o600 });
    await fs.unlink(dumpPath); // never leave the plain-text dump next to the encrypted one
  }

  const uploadsSrc = path.resolve(env.UPLOAD_DIR);
  const uploadsDest = path.join(targetDir, 'uploads');
  const uploadedFiles = await copyDirRecursive(uploadsSrc, uploadsDest).catch(() => []);

  const manifest = {
    created_at: new Date().toISOString(),
    db_name: env.DB_NAME,
    encrypted: Boolean(env.BACKUP_ENC_KEY),
    files: {
      [dbFile]: await sha256File(path.join(targetDir, dbFile)),
    },
  };
  for (const abs of uploadedFiles) {
    const rel = path.relative(targetDir, abs).replace(/\\/g, '/');
    manifest.files[rel] = await sha256File(abs);
  }
  await fs.writeFile(path.join(targetDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

  // Prune backups older than BACKUP_RETENTION_DAYS
  const cutoffMs = Date.now() - env.BACKUP_RETENTION_DAYS * 86400 * 1000;
  const allDirs = await fs.readdir(backupRoot, { withFileTypes: true });
  for (const d of allDirs) {
    if (!d.isDirectory() || d.name === timestamp) continue;
    const p = path.join(backupRoot, d.name);
    const stat = await fs.stat(p);
    if (stat.mtimeMs < cutoffMs) {
      await fs.rm(p, { recursive: true, force: true });
    }
  }

  console.log(`Backup completed: ${targetDir}`);
} catch (err) {
  console.error('Backup failed:', err.message);
  process.exitCode = 1;
} finally {
  await fs.unlink(tmpCnf).catch(() => { });
}
