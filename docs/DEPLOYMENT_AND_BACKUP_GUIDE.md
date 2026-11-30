# OYF Deployment, Backup & Restoration Guide

---

## 1. Server Deployment (Ubuntu / Nginx / Systemd)
1. **Database Setup:**
   - Create `oyf_database` (`utf8mb4_unicode_ci`) and `oyf_app` user.
   - Grant `SELECT, INSERT, UPDATE, DELETE` on `oyf_database.*`, and restrict `oyf_database.audit_logs` to `SELECT, INSERT` only.
2. **Application Setup:**
   - Copy `.env.example` to `.env`, set `NODE_ENV=production`, strong `SESSION_SECRET` (48+ random bytes), `APP_ORIGIN=https://oyf.org.et`, and `UPLOAD_DIR=/var/lib/oyf/uploads` (outside web root).
   - Run `npm ci --omit=dev`, `npm run migrate`, `npm run seed`, and `ADMIN_PASSWORD='...' npm run create-admin -- admin@oyf.org.et "OYF Administrator"`.
3. **Systemd & Nginx:**
   - Install `deploy/oyf-api.service` to `/etc/systemd/system/oyf-api.service` and enable/start it.
   - Install `deploy/nginx.conf` to `/etc/nginx/sites-available/oyf`, link to `sites-enabled`, obtain TLS certificates, and reload Nginx.

## 2. Backup & Restoration
- **Automated Backup (`npm run backup`):** Runs `scripts/backup.js`, creating `backups/<timestamp>/` containing `database.sql` (via `mysqldump --single-transaction --routines --triggers`), `uploads/`, and `manifest.json` (SHA-256 checksums), while pruning backups older than `BACKUP_RETENTION_DAYS`.
- **Encryption Recommendation:** Encrypt backup folders at rest (`gpg`/`age`) before off-site sync.
- **Verified Restore Drill:**
  ```bash
  node scripts/restore.js backups/<timestamp> --confirm
  ```
  Verifies all SHA-256 checksums in `manifest.json` before restoring `database.sql` and `uploads/`.
