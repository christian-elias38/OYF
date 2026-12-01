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
    `user=${env.BACKUP_DB_USER ?? env.DB_USER}`,
    `password=${env.BACKUP_DB_PASSWORD ?? env.DB_PASSWORD}`,
  ].join('\n');
  await fs.writeFile(tmpCnf, cnfContent, { mode: 0o600 });

  let sql;
  if (manifest.encrypted) {
    if (!env.BACKUP_ENC_KEY) throw new Error('This backup is encrypted. Set BACKUP_ENC_KEY (the same key used to create it).');
    const raw = await fs.readFile(path.join(backupDir, 'database.sql.enc'));
    const key = crypto.createHash('sha256').update(env.BACKUP_ENC_KEY).digest();
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    try {
      sql = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8');
    } catch {
      throw new Error('Could not decrypt the backup: wrong BACKUP_ENC_KEY or the file was tampered with.');
    }
  } else {
    sql = await fs.readFile(path.join(backupDir, 'database.sql'), 'utf8');
  }
  await new Promise((resolve, reject) => {
    const child = execFile(
      env.MYSQL_PATH,
      [`--defaults-extra-file=${tmpCnf}`, '--default-character-set=utf8mb4', env.DB_NAME],
      (err) => (err ? reject(err) : resolve())
    );
    child.stdin.write(sql);
    child.stdin.end();
  });

  const copyTree = async (src, dest) => {
    const entries = await fs.readdir(src, { withFileTypes: true }).catch(() => []);
    await fs.mkdir(dest, { recursive: true });
    for (const e of entries) {
      if (e.isDirectory()) await copyTree(path.join(src, e.name), path.join(dest, e.name));
      else if (e.isFile()) await fs.copyFile(path.join(src, e.name), path.join(dest, e.name));
    }
  };
  await copyTree(path.join(backupDir, 'uploads'), path.resolve(env.UPLOAD_DIR));

  console.log(`Restore verified and completed from ${backupDir}`);
} catch (err) {
  console.error('Restore failed:', err.message);
  process.exitCode = 1;
} finally {
  await fs.unlink(tmpCnf).catch(() => { });
}
