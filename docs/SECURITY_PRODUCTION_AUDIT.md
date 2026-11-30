# OYF Backend — Security & Production Audit (Phase 7)

**Audit Date:** 2026-11-30  

---

## 1. Security Controls Verified

| Control | Implementation & Verification |
|---|---|
| **Authentication & Password Hashing** | Argon2id (`argon2.argon2id`), 10+ char minimum, 5-attempt account lockout (`423 ACCOUNT_LOCKED`, 15-min cooldown), admin recovery via `PATCH /api/users/:id/status`. Tested in `tests/auth-rbac.test.js`. |
| **TOTP MFA** | AES-256-GCM encrypted secrets (`MFA_ENC_KEY` or HKDF from `SESSION_SECRET`), RFC 6238 6-digit TOTP, 5-attempt MFA lockout, session regeneration on login/MFA verify. Tested in `tests/auth-rbac.test.js`. |
| **Session Management & Revocation** | `HttpOnly`, `SameSite=Lax`, `Secure` (in prod) HMAC-SHA256 signed cookie (`oyf_sid`) backed by MySQL `sessions` (`user_id` indexed via `006_session_user_id.sql`). Sessions revoked on password reset, password change (other sessions), `logout-all`, disable/lock, and admin MFA reset. |
| **RBAC & Office Isolation** | 8 roles, 29 permissions; `it_admin` has **0** `report:*` permissions by default; extra grants require `reason` + `audit_logs`. Office/regional scope enforced via `getAccessibleOfficeIds` across profiles, duplicates, graduates, inquiries, reports, dashboards, and `/offices/mine`. |
| **CSRF & CORS** | Explicit `APP_ORIGIN` allowlist via `cors`, plus Origin check on cookie-authenticated `POST/PUT/PATCH/DELETE` in `sessionMiddleware`. |
| **SQL Injection & XSS** | Parameterized `mysql2` prepared statements everywhere; `helmet` (`X-Frame-Options: DENY`, HSTS in prod, `X-Content-Type-Options: nosniff`); JSON API only (no HTML template rendering). |
| **Rate Limiting** | Global `/api` limiter (600 req / 15 min) + strict `/api/auth/*` limiter (30 req / 15 min). |
| **Private Upload Security** | Magic-byte inspection (`detectAllowedFile`), 10 MB cap (`MAX_UPLOAD_MB`), UUID filenames stored outside web root, path-traversal guard (`fullPath.startsWith(uploadRoot + path.sep)`), entity-aware + office-scoped `authorizeFileAccess` (BOLA tested), `file_download` audit logging. |
| **Audit Logging** | Append-only `audit_logs` with `SENSITIVE_KEYS` redaction (`password`, `token`, `secret`, `phone`, `email`, `full_name`). Production MySQL user must have `SELECT, INSERT` only on `audit_logs`. |

---

## 2. Production Hardening & Backup Recommendations

1. **Backup Encryption (`scripts/backup.js`):** Currently `backup.js` creates `database.sql`, `uploads/`, and `manifest.json` (SHA-256 checksums) on disk. In production, encrypt the backup directory at rest (e.g., `tar` + `gpg`/`age` or encrypted volume) before off-site transfer, and run a staging restore drill with `node scripts/restore.js <dir> --confirm`.
2. **Production Admin MFA:** Enable TOTP MFA on `admin@oyf.org.et` (`id=1`) and remove any non-production test accounts before go-live.
## 3. Staging Verification Checklist
- [ ] **MySQL Least-Privilege Permissions:** Grant `SELECT, INSERT, UPDATE, DELETE` on `oyf_database.*` to `oyf_app`.
- [ ] **Audit Log Immutability:** Restrict `oyf_app` on `oyf_database.audit_logs` to `SELECT, INSERT` only (no `UPDATE` or `DELETE`).
- [ ] **TLS & HTTPS:** Verify Nginx TLS 1.2/1.3 certificate and HTTP -> HTTPS redirect (`deploy/nginx.conf`).
- [ ] **Secure Cookies:** Confirm `NODE_ENV=production` so `oyf_sid` sets `Secure`, `HttpOnly`, and `SameSite=Lax`.
- [ ] **Production Secrets:** Generate fresh `SESSION_SECRET` (48+ random bytes) and optional `MFA_ENC_KEY`; verify `.env` is excluded from Git.
- [ ] **Backup Encryption & Restore Drill:** Run `npm run backup`, encrypt backup directory at rest (`gpg`/`age`), and verify `node scripts/restore.js <dir> --confirm` on staging.
- [ ] **Administrator MFA:** Enable TOTP MFA on `admin@oyf.org.et` (`POST /api/auth/mfa/setup` + `enable`).
- [ ] **Remove Development Accounts:** Delete any non-production test users (`id=2`, `id=3`, etc.) before go-live.
- [ ] **Cleanup Scheduling:** Schedule periodic `POST /api/system/cleanup-expired` (or cron) to purge expired sessions, drafts, idempotency keys, and tokens.
- [ ] **Log Security:** Verify Pino logs contain no passwords, tokens, or PII and are rotated via systemd/journald.

