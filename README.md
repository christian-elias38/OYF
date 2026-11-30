# OYF_DATABASE Backend (Node.js + Express + MySQL)

Database and API for the Oromia Youth Federation website. 

## 1. Run it on your computer

Requirements: Node.js 20+, MySQL 8.

```bash
# 1. install packages
npm install

# 2. create the database and an app user (in the MySQL shell)
#    CREATE DATABASE oyf_database CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
#    CREATE USER 'oyf_app'@'localhost' IDENTIFIED BY 'your-password';
#    GRANT ALL ON oyf_database.* TO 'oyf_app'@'localhost';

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
| `migrations/` | Database schema (`001`–`006`), applied in order by `npm run migrate`. Never edit an applied file: add a new `007_...sql` instead. |
| `scripts/` | `migrate.js`, `seed.js`, `create-admin.js`, `import-locations.js`, `backup.js`, `restore.js` |
| `src/config/` | `env.js` (validated settings), `db.js` (MySQL pool + `withTransaction`) |
| `src/middleware/` | Auth/RBAC, signed DB sessions + CSRF, error handler, idempotency, multipart upload, Zod validation |
| `src/modules/` | 15 API feature routers (locations, auth, users, drafts, profiles, graduates, cso, volunteers, files, membership, events, inquiries, reporting, cms, audit) |
| `docs/` | Handover, audit, API reference, database schema, security, testing, and frontend/PWA integration contract |
| `uploads/` | Private files. In production keep this OUTSIDE the web root |

## 3. Schema overview (56 tables)

- **Core:** `locations` (region > zone/city > woreda > kebele, one self-linked table), `offices`, `users`, `roles`, `permissions`, `user_roles`, `user_permission_grants`, `account_tokens`, `sessions`
- **Form 1:** `profiles`, `profile_contacts`, `consents`, `assisted_registrations`, `profile_history`, `duplicate_flags`
- **Forms 2-10:** graduates (`graduate_registrations`, `qualifications`, `graduate_outcomes`), CSO (`cso_applications`, `cso_founders`), volunteers (`volunteer_*`), membership (`org_applications`), `events`, `event_registrations`, `partnership_inquiries`, `inquiries`, `privacy_requests`, `newsletter_subscriptions`
- **Form 11:** `reporting_periods`, `report_templates`, `indicators`, `reports`, `report_revisions`, `report_indicator_values`, `report_actions`, `report_approvals`, `report_reminders`, `activity_participations`
- **Shared:** `files`, `drafts`, `idempotency_keys`, `reference_counters`, `status_history`, `content_*` (CMS), `audit_logs`


