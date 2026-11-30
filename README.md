# OYF Backend (Node.js + Express + MySQL)

Database and API for the Oromia Youth Federation website. This is **Phase 1**: project setup + the complete database schema.

## 1. Run it on your computer

Requirements: Node.js 20+, MySQL 8.

```bash
# 1. install packages
npm install

# 2. create the database and an app user (in the MySQL shell)
#    CREATE DATABASE oyf CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
#    CREATE USER 'oyf_app'@'localhost' IDENTIFIED BY 'your-password';
#    GRANT ALL ON oyf.* TO 'oyf_app'@'localhost';

# 3. configure
cp .env.example .env        # then edit DB_PASSWORD and SESSION_SECRET

# 4. create the tables, roles/permissions, and the first admin
npm run migrate
npm run seed
ADMIN_PASSWORD='a-long-password-12+' npm run create-admin -- admin@oyf.org.et "Full Name"

# 5. start
npm run dev                 # http://localhost:4000/api/health
npm test
```

## 2. Folder map

| Path | What it is |
|---|---|
| `migrations/` | Database schema, applied in order by `npm run migrate`. Never edit an applied file: add a new `006_...sql` instead. |
| `scripts/` | `migrate.js`, `seed.js` (roles and permissions), `create-admin.js` |
| `src/config/` | `env.js` (validated settings), `db.js` (MySQL pool + `withTransaction`) |
| `src/middleware/` | Error handler now; auth, RBAC and validation come next |
| `src/modules/` | One folder per feature (added phase by phase) |
| `uploads/` | Private files. In production keep this OUTSIDE the web root |

## 3. Schema overview (56 tables)

- **Core:** `locations` (region > zone/city > woreda > kebele, one self-linked table), `offices`, `users`, `roles`, `permissions`, `user_roles`, `user_permission_grants`, `account_tokens`, `sessions`
- **Form 1:** `profiles`, `profile_contacts`, `consents`, `assisted_registrations`, `profile_history`, `duplicate_flags`
- **Forms 2-10:** graduates (`graduate_registrations`, `qualifications`, `graduate_outcomes`), CSO (`cso_applications`, `cso_founders`), volunteers (`volunteer_*`), membership (`org_applications`), `events`, `event_registrations`, `partnership_inquiries`, `inquiries`, `privacy_requests`, `newsletter_subscriptions`
- **Form 11:** `reporting_periods`, `report_templates`, `indicators`, `reports`, `report_revisions`, `report_indicator_values`, `report_actions`, `report_approvals`, `report_reminders`, `activity_participations`
- **Shared:** `files`, `drafts`, `idempotency_keys`, `reference_counters`, `status_history`, `content_*` (CMS), `audit_logs`

## 4. Rules the schema already enforces (from the brief)

- Phone numbers are **not unique**, so a shared phone never merges two people. Possible duplicates go to `duplicate_flags` for a human.
- Dates are stored Gregorian, together with the calendar the person used and exactly what they typed.
- IT admin has **no** `report:*` permission. Extra authority is only given through `user_permission_grants` (with a reason, logged).
- Referrals and verified placements are separate (`graduate_outcomes.outcome_type` + `verified`).
- A report keeps its template version; every change after submission creates a new `report_revisions` row.
- Every API response under `/api` is `Cache-Control: no-store`, so the PWA never caches personal data.

## 5. Git (first commit)

```bash
git init
git add .
git commit -m "Phase 1: project setup and database schema"
git branch -M main
git remote add origin <your-repo-url>
git push -u origin main
```
`.env` and `uploads/` are already in `.gitignore`. Never commit them.

## 6. Next phases

2. Locations import (OYF-approved list) + auth (login, sessions, MFA, activation, RBAC middleware)
3. Form 1: youth registration, assisted registration, drafts, duplicates, idempotency
4. Forms 2-4 (graduates, CSO, volunteers)
5. Forms 5-10 and file uploads
6. Reporting (Form 11)
7. CMS and public content
8. Hardening, backups, deployment, handover docs
