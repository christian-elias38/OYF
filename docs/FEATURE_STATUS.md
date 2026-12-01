# OYF Platform — Feature Status Matrix

**Reference:** OYF Website Development Brief (24 October 2026)  
**Last Verified:** 2026-12-01  

### Classification Legend
- **Complete and tested** — Implemented, matches brief, and covered by passing automated tests.
- **Implemented but needs testing** — Implemented and appears to match brief, but lacks automated integration tests.
- **Partially implemented** — Core structure exists, but missing external delivery/notifications or minor edge cases.
- **Not implemented** — Absent from this repository (separate frontend/PWA project).
- **Blocked by OYF approval or external information** — Cannot be finalized until OYF provides official data, content, or decisions.

---

## 1. Core Infrastructure, Security & Operations

| Feature | Classification | Notes |
|---|---|---|
| MySQL 8 Schema (56 tables, `001`–`006`) | **Complete and tested** | Applied and verified in live MySQL 8 DB. |
| Role & Permission Seeding (8 roles, 29 perms) | **Complete and tested** | `it_admin` has 0 `report:*` permissions. |
| `Cache-Control: no-store` on `/api/*` | **Complete and tested** | Verified in `tests/app.test.js`. |
| Ethiopian / Gregorian Date Utilities | **Complete and tested** | Verified in `tests/utils.test.js`. |
| Crypto, HMAC, AES-256-GCM, TOTP, Magic Bytes | **Complete and tested** | Verified in `tests/utils.test.js`. |
| Session Middleware, Origin CSRF & Revocation | **Complete and tested** | Indexed `sessions.user_id` (`006_session_user_id.sql`); verified in `tests/auth-rbac.test.js`. |
| Idempotency Middleware (`Idempotency-Key`) | **Complete and tested** | Replay and payload conflict verified in `tests/forms-1-to-4.test.js`. |
| Auth (Login, MFA, Activation, Password Reset) | **Complete and tested** | 5-attempt login/MFA lockout, `logout-all`, session revocation verified in `tests/auth-rbac.test.js`. |
| User & RBAC Management (`/api/users`, grants) | **Complete and tested** | Reasoned `user_permission_grants`, FK pre-checks, session revocation verified in `tests/auth-rbac.test.js`. |
| Audit Logs, IT Dashboard & Expired Cleanup | **Complete and tested** | `GET /api/audit-logs`, `GET /api/admin/dashboard/it`, and cleanup verified. |
| Backup & Restore Scripts (`backup.js`, `restore.js`) | **Complete and tested** | Restore drill run on MySQL 8 (data wiped, restored, 56 tables + nested uploads back). Optional AES-256-GCM encryption; wrong key and tampering are rejected. Repeat the drill once on the real staging server. |
| Production Deployment Configs (`nginx.conf`, `.service`) | **Implemented but needs testing** | Present in `deploy/`; requires staging server verification. |

## 2. Locations, Offices, Forms 1–11 & CMS

| Feature | Classification | Notes |
|---|---|---|
| Locations Hierarchy & Bulk Import | **Complete and tested** | Verified in `tests/forms-1-to-4.test.js`; `data/README.md` distinguishes sample vs production. |
| Official OYF Locations List (6 Zones, 8 Cities) | **Blocked by OYF approval or external information** | Awaiting OYF-approved gazetteer (`npm run import:locations`). |
| Offices CRUD & `/api/offices/mine` | **Complete and tested** | Scoped to user's assigned offices/regional tree. |
| Form 1: Youth Registration, Assisted, Corrections & Duplicates | **Complete and tested** | 18–35 age, Ethiopian/Gregorian preservation, non-unique shared phone flagging, correction workflow verified. |
| Form 1: Privacy & Accuracy Notice Versions (`/api/notices`) | **Blocked by OYF approval or external information** | Endpoints ready; awaiting OYF-approved text in `om`/`en`/`am`. |
| Saved Drafts (`/api/drafts` + `X-Resume-Token`) | **Complete and tested** | Rejects passwords/tokens, 100 KB cap, anonymous rate limit; resume token required (`tests/ops.test.js`). |
| Form 2: Graduates & Employment Support | **Complete and tested** | Conditional rules, `PATCH /graduates/me`, referral vs verified placement verified. |
| Form 3: CSO Founders Support | **Complete and tested** (guidance text **Blocked by OYF**) | 2+ founders, conditional registration, disclaimer verified; official legal guidance text awaits OYF approval. |
| Form 4: Volunteer Seasons & Opportunities | **Blocked by OYF approval or external information** | Endpoints ready; official seasonal dates/names await OYF approval. |
| Form 4: Registrations, Placements, Attendance, Certificates | **Complete and tested** | Supervision, confirmed hours, completion-before-certificate verified. |
| Private File Uploads & Downloads (`/api/files`) | **Complete and tested** | Magic bytes, UUID storage, entity-aware + office-scoped `authorizeFileAccess` verified. |
| Forms 5–10 (Membership, Events, Partnerships, Inquiries, Privacy, Newsletter) | **Complete and tested** | All 6 forms verified in `tests/forms-5-to-11-cms.test.js` & `tests/dashboards-and-files.test.js`. |
| Form 11: Reporting, Immutable Revisions & Dashboards/Export | **Complete and tested** (official templates **Blocked by OYF**) | Workflow, revisions, unique reach vs attendances, office/regional dashboards & CSV export verified. |
| Reporting Reminders, Overdue Escalation & Scheduler | **Complete and tested** (email needs OYF's SMTP details) | Upcoming / overdue / escalation to supervisor + regional office, sent once, emailed when SMTP is set, daily scheduler (`src/jobs/maintenance.js`). SMS is not built. |
| Multilingual CMS (`om`, `en`, `am`) & Editor/Approver Dashboards | **Complete and tested** | Editor != approver workflow, dashboards, and English fallback verified. |

## 3. Public Website Frontend & PWA

| Feature | Classification | Notes |
|---|---|---|
| Existing OYF Public Website (About, Projects, Gallery, Contact, Donate) | **Not implemented** | Separate frontend repository; integration contract in `docs/FRONTEND_PWA_INTEGRATION.md`. |
| Multilingual UI (`om`, `en`, `am`) & Installable PWA | **Not implemented** | Separate frontend repository; backend API & `no-store` headers ready. |

## 4. Operations & Go-Live Tooling (added 2026-12-01)

| Feature | Classification | Notes |
|---|---|---|
| Least-privilege DB accounts (`npm run db:grants`) | **Complete and tested** | App account is INSERT/SELECT only on `audit_logs`; verified by `prod:check` as the restricted user. Must be run on the real server. |
| Production readiness check (`npm run prod:check`) | **Complete and tested** | Flags weak secrets, privileged accounts without MFA, leftover test accounts, missing OYF data, audit-log privileges, stale backups. |
| Reference data import (`npm run import:reference`) | **Complete and tested** | Notices, volunteer seasons, indicators; idempotent; published notices never overwritten. Content itself is **Blocked by OYF**. |
| Scheduled cleanup of expired rows | **Complete and tested** | Part of the daily job; also `POST /api/system/cleanup-expired`. |
