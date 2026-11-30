// Verifies SHA-256 manifest and restores database.sql + uploads/ from a backup folder.
// Usage: node scripts/restore.js backups/<timestamp> --confirm
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { env } from '../src/config/env.js';

const execFileAsync = promisify(execFile);

const dirArg = process.argv[2];
const confirmed = process.argv.includes('--confirm');

if (!dirArg || !confirmed) {
  console.error('Usage: node scripts/restore.js <backup-dir> --confirm');
  process.exit(1);
}

const backupDir = path.resolve(dirArg);
const tmpCnf = path.join(os.tmpdir(), `oyf-restore-${process.pid}-${Date.now()}.cnf`);

try {
  const manifest = JSON.parse(await fs.readFile(path.join(backupDir, 'manifest.json'), 'utf8'));
  for (const [rel, expectedHash] of Object.entries(manifest.files)) {
    const data = await fs.readFile(path.join(backupDir, rel));
    const actualHash = crypto.createHash('sha256').update(data).digest('hex');
    if (actualHash !== expectedHash) {
      throw new Error(`Checksum mismatch for ${rel}`);
    }
  }

  const cnfContent = [
    '[client]',
    `host=${env.DB_HOST}`,
    `port=${env.DB_PORT}`,
    `user=${env.DB_USER}`,
    `password=${env.DB_PASSWORD}`,
  ].join('\n');
  await fs.writeFile(tmpCnf, cnfContent, { mode: 0o600 });

  const sql = await fs.readFile(path.join(backupDir, 'database.sql'), 'utf8');
  await new Promise((resolve, reject) => {
    const child = execFile(
      'mysql',
      [`--defaults-extra-file=${tmpCnf}`, '--default-character-set=utf8mb4', env.DB_NAME],
      (err) => (err ? reject(err) : resolve())
    );
    child.stdin.write(sql);
    child.stdin.end();
  });

  const srcUploads = path.join(backupDir, 'uploads');
  const destUploads = path.resolve(env.UPLOAD_DIR);
  await fs.mkdir(destUploads, { recursive: true });
  const entries = await fs.readdir(srcUploads, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (entry.isFile()) {
      await fs.copyFile(path.join(srcUploads, entry.name), path.join(destUploads, entry.name));
    }
  }

  console.log(`Restore verified and completed from ${backupDir}`);
} catch (err) {
  console.error('Restore failed:', err.message);
  process.exitCode = 1;
} finally {
  await fs.unlink(tmpCnf).catch(() => {});
}
