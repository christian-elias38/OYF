# OYF Backend — Security Architecture & Controls

**Last Updated:** 2026-11-30  
**Related Audit:** `docs/SECURITY_PRODUCTION_AUDIT.md`

---

## 1. Authentication, Passwords & MFA
- **Password Hashing:** `argon2.argon2id` (`auth.routes.js`, `scripts/create-admin.js`), minimum 10 characters (12+ for organizational admin).
- **Brute-Force Protection:** 5 failed login attempts or 5 failed TOTP MFA attempts lock the account for 15 minutes (`423 ACCOUNT_LOCKED`). Strict IP rate-limiting on `/api/auth/*` (30 requests / 15 minutes).
- **TOTP MFA:** RFC 6238 6-digit TOTP; secrets encrypted at rest with AES-256-GCM (`MFA_ENC_KEY` or HKDF derived from `SESSION_SECRET`).

## 2. Sessions & CSRF
- **Cookie:** `oyf_sid` (`HttpOnly`, `SameSite=Lax`, `Secure` in production), HMAC-SHA256 signed (`signValue`/`verifySignedValue`).
- **Session Store & Revocation:** Stored in MySQL `sessions` with indexed `user_id` (`006_session_user_id.sql`). Active sessions are automatically revoked on password reset, password change (other sessions), `POST /api/auth/logout-all`, account suspension/lock, admin MFA reset, and `POST /api/users/:id/sessions/revoke`.
- **Origin CSRF Guard:** Cookie-authenticated mutations (`POST`, `PUT`, `PATCH`, `DELETE`) verify `Origin` against `APP_ORIGIN`.
- **No-Store Policy:** All `/api/*` responses include `Cache-Control: no-store` and `Pragma: no-cache` so browsers and PWA service workers never cache personal data.

## 3. Authorization (RBAC & Office Scope)
- **8 Roles, 29 Permissions:** Seeded via `npm run seed`. `it_admin` has **zero** `report:*` permissions by default; extra authority requires `user_permission_grants` with a written `reason` and `audit_logs` entry.
- **Office & Regional Isolation:** `getAccessibleOfficeIds` enforces office/location-tree boundaries on profiles, duplicate flags, graduates, inquiries, reports, dashboards, and `/api/offices/mine`.

## 4. File Uploads & Audit Trail
- **Uploads:** Magic-byte signature check (`detectAllowedFile`), 10 MB limit, UUID disk filenames stored outside web root, path-traversal guard, entity-aware + office-scoped `authorizeFileAccess`.
- **Audit Logs:** Append-only `audit_logs` with `SENSITIVE_KEYS` redaction. Production MySQL user must be restricted to `SELECT, INSERT` on `audit_logs`.
