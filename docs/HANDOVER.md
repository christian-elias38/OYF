# OYF Backend — Operations & Handover Guide

## 1. Architecture & Core Rules
- **Runtime**: Node.js 20+ (ESM), Express, MySQL 8 (`mysql2/promise`).
- **Database Migrations**: `migrations/001_core.sql` through `006_session_user_id.sql` (56 tables). Never edit an applied migration; add `007_*.sql` if needed.
- **No-store API Policy**: All `/api/*` routes return `Cache-Control: no-store` and `Pragma: no-cache` so browsers and PWA service workers never cache personal data.
- **Phone Sharing**: `profile_contacts` is deliberately non-unique. Shared family/office phones never merge people. Potential duplicates are inserted into `duplicate_flags` (`status = 'open'`) for human resolution (`/api/duplicates`).
- **Calendar Preservation**: Birth dates and qualification years accept `ethiopian` or `gregorian`, convert to Gregorian for storage/indexing, and preserve `birth_date_entered` / `completion_year_entered` and the calendar used.
- **IT Admin Separation**: `it_admin` has **zero** `report:*` permissions by default. Extra authority can only be granted via `POST /api/users/:id/grants` (`user_permission_grants`), which enforces a written `reason` and records an `audit_logs` entry.
- **Graduates Outcomes Separation**: `graduate_outcomes` separates `outcome_type` (`referral`, `interview`, `training`, `placement`, `self_employment`) from `verified` (`0`/`1`). Creating a referral does not count as a verified placement.
- **Report Template Versioning & Revisions**: A report locks its `template_id` on creation. Edits after return or reopening (`POST /api/reports/:id/reopen` with mandatory `reason`) create a new `report_revisions` row; historical revisions are never overwritten.
- **Private Uploads**: Uploaded files are validated by magic bytes, renamed to UUIDs, stored in `UPLOAD_DIR` outside the web root, and downloaded only through authenticated/authorized `/api/files/:uuid/download` with `audit_logs` tracking.

---

## 2. Initial Setup & Locations Import
```bash
npm install
cp .env.example .env   # Configure DB_*, APP_ORIGIN, SESSION_SECRET, UPLOAD_DIR
npm run migrate
npm run seed
ADMIN_PASSWORD='StrongPassword12+' npm run create-admin -- admin@oyf.org.et "OYF Administrator"
npm run import:locations -- data/locations.sample.json   # Replace with official OYF gazetteer JSON or CSV
```
- **Locations CSV columns**: `code,parent_code,level,name_om,name_en,name_am,status`
- Levels must be one of `region`, `zone`, `city_admin`, `woreda`, `kebele`.

---

## 3. Endpoint Map (Summary)
- **Health**: `GET /api/health`
- **Locations & Offices**: `GET/POST/PATCH /api/locations`, `POST /api/locations/import`, `GET/POST/PATCH /api/offices`
- **Auth**: `POST /api/auth/login`, `POST /api/auth/mfa/verify`, `POST /api/auth/logout`, `POST /api/auth/logout-all`, `GET /api/auth/me`, `POST /api/auth/mfa/setup|enable|disable`, `POST /api/auth/activate`, `POST /api/auth/password-reset/request|confirm`, `POST /api/auth/password/change`
- **Users & RBAC**: `GET/POST /api/users`, `POST/DELETE /api/users/:id/roles`, `POST/DELETE /api/users/:id/grants`, `PATCH /api/users/:id/status`, `POST /api/users/:id/mfa-reset`, `POST /api/users/:id/sessions/revoke`, `POST /api/users/:id/reissue-activation`
- **Drafts**: `GET/POST /api/drafts`, `GET/PUT/DELETE /api/drafts/:id` (supports `X-Resume-Token` for anonymous drafts)
- **Form 1 (Youth Profiles & Duplicates)**: `GET/POST /api/notices`, `POST /api/profiles` (supports `Idempotency-Key` and `source: 'assisted'`), `GET/PATCH /api/profiles/me`, `GET /api/profiles`, `GET /api/profiles/:id`, `PATCH /api/profiles/:id/status`, `GET/PATCH /api/duplicates`
- **Form 2 (Graduates)**: `POST /api/graduates`, `GET /api/graduates/me`, `GET /api/graduates`, `GET /api/graduates/:id`, `PATCH /api/graduates/:id/status`, `PATCH /api/graduates/:id/qualifications/:qualId/verify`, `POST /api/graduates/:id/outcomes`, `PATCH /api/graduates/:id/outcomes/:outcomeId/verify`
- **Form 3 (CSO Founders)**: `POST /api/cso-applications`, `GET /api/cso-applications`, `GET /api/cso-applications/:id`, `PATCH /api/cso-applications/:id/status`
- **Form 4 (Volunteers)**: `GET/POST /api/volunteer-seasons`, `GET/POST/PATCH /api/volunteer-opportunities`, `POST /api/volunteers`, `GET /api/volunteers/me`, `GET /api/volunteers`, `GET/PATCH /api/volunteers/:id`, `POST /api/volunteers/:id/placements`, `PATCH /api/volunteer-placements/:placementId/status`, `POST /api/volunteer-placements/:placementId/attendance`, `POST /api/volunteer-attendance/:attId/confirm`, `POST /api/volunteers/:id/certificate`
- **Files**: `POST /api/files` (`multipart/form-data`), `GET /api/files/:uuid`, `GET /api/files/:uuid/download`, `DELETE /api/files/:uuid`
- **Form 5 (Membership)**: `POST/GET /api/membership-applications`, `GET /api/membership-applications/:id`, `PATCH /api/membership-applications/:id/status`, `PATCH /api/membership-applications/:id/directory`, `GET /api/public/member-directory`
- **Form 6 (Events)**: `GET/POST/PATCH /api/events`, `POST /api/events/:id/register`, `GET /api/events/:id/registrations`, `PATCH /api/event-registrations/:regId/status`
- **Forms 7–10**: `/api/partnerships`, `/api/inquiries`, `/api/privacy-requests` (+ `/:id/verify-identity`), `/api/newsletter/subscribe|unsubscribe|subscriptions`
- **Form 11 (Reporting)**: `/api/reporting/indicators`, `/api/reporting/templates`, `/api/reporting/periods`, `/api/reports` (+ `submit`, `review-local`, `review-regional`, `lock`, `reopen`), `/api/reporting/participations`, `/api/reporting/reminders/run`, `/api/reporting/dashboard/office/:officeId`, `/api/reporting/dashboard/regional`, `/api/reporting/export`
- **CMS & Public**: `GET /api/public/content`, `GET /api/public/content/:type/:slug`, `/api/cms/items` (+ `versions`, `submit`, `review`, `archive`), `GET /api/cms/dashboard/editor`, `GET /api/cms/dashboard/approver`
- **Audit & Ops**: `GET /api/audit-logs`, `GET /api/admin/dashboard/it`, `POST /api/system/cleanup-expired`

---

## 4. Production Deployment & Backups
1. **MySQL Least Privilege**: In production, grant the app DB user `SELECT, INSERT, UPDATE, DELETE` on `oyf_database.*`, and restrict `audit_logs` to `SELECT, INSERT` only (no `UPDATE`/`DELETE` on `audit_logs`).
2. **Nginx & Systemd**: Copy `deploy/nginx.conf` to `/etc/nginx/sites-available/oyf` and `deploy/oyf-api.service` to `/etc/systemd/system/oyf-api.service`.
3. **Backups**: Schedule daily `npm run backup` via cron/systemd timer. It writes a timestamped folder with `database.sql`, `uploads/`, and `manifest.json` (SHA-256 checksums), and prunes backups older than `BACKUP_RETENTION_DAYS`.
4. **Restore Drill**:
   ```bash
   node scripts/restore.js backups/<timestamp> --confirm
   ```
5. **Handover Checklist**:
   - Rotate `admin@oyf.org.et` password and enable TOTP MFA via `POST /api/auth/mfa/setup` + `enable`.
   - Import the official OYF locations list (`npm run import:locations`).
   - Create regional, zone/city, editor, and approver accounts (`POST /api/users`) and distribute one-time activation tokens securely.
   - Verify a backup and test restore on staging before go-live.
