# OYF Backend — API Reference

**Base URL:** `/api`  
**Headers on all responses:** `Cache-Control: no-store`, `Pragma: no-cache`  
**Error Format:** `{ "error": { "code": "ERROR_CODE", "message": "...", "details": [...] } }`  
**Auth:** `oyf_sid` `HttpOnly` signed session cookie (`credentials: 'include'`).

---

## 1. Health, Locations & Offices
- `GET /api/health` — DB connectivity check (`SELECT 1`).
- `GET /api/locations` — List approved locations (`?parent_id=&level=&q=&status=`).
- `POST /api/locations` (`location:manage`) — Create location with parent-child level validation.
- `PATCH /api/locations/:id` (`location:manage`) — Update names/status.
- `POST /api/locations/import` (`location:manage`) — Bulk upsert up to 10,000 locations.
- `GET /api/offices` — List active offices (all for `location:manage`).
- `GET /api/offices/mine` (auth) — List offices within current user's assigned scope.
- `POST /api/offices`, `PATCH /api/offices/:id` (`location:manage`).

## 2. Auth, Sessions & MFA
- `POST /api/auth/login` — `{ login_id, password }` -> `{ mfaRequired, user }`.
- `POST /api/auth/mfa/verify` — `{ code }` -> completes MFA login (5-attempt lockout).
- `POST /api/auth/logout`, `POST /api/auth/logout-all` (auth).
- `GET /api/auth/me` (auth) — Current user profile, roles, and effective permissions.
- `POST /api/auth/mfa/setup`, `POST /api/auth/mfa/enable`, `POST /api/auth/mfa/disable` (auth).
- `POST /api/auth/activate` — `{ token, password, login_id? }` (staff invite or participant activation code).
- `POST /api/auth/password-reset/request`, `POST /api/auth/password-reset/confirm` (revokes sessions).
- `POST /api/auth/password/change` (auth, revokes other sessions).

## 3. Users & RBAC (`user:manage`)
- `GET /api/users` (`?limit=&offset=&status=&user_type=&q=`), `POST /api/users`
- `POST /api/users/:id/roles`, `DELETE /api/users/:id/roles/:assignmentId`
- `POST /api/users/:id/grants` (requires `reason`), `DELETE /api/users/:id/grants/:grantId`
- `PATCH /api/users/:id/status` (`active` | `locked` | `disabled`; revokes sessions on lock/disable)
- `POST /api/users/:id/mfa-reset`, `POST /api/users/:id/sessions/revoke`, `POST /api/users/:id/reissue-activation`

## 4. Drafts & Forms 1–10
- **Drafts:** `GET/POST /api/drafts`, `GET/PUT/DELETE /api/drafts/:id` (supports `X-Resume-Token`).
- **Form 1 (Profiles & Duplicates):** `GET /api/notices/current`, `POST /api/notices`, `POST /api/profiles` (`Idempotency-Key`, `source: 'self'|'assisted'`), `GET/PATCH /api/profiles/me`, `POST /api/profiles/me/correction-request`, `GET /api/profiles`, `GET /api/profiles/:id`, `PATCH /api/profiles/:id/status`, `PATCH /api/profiles/:id/correction`, `GET/PATCH /api/duplicates`.
- **Form 2 (Graduates):** `POST /api/graduates`, `GET/PATCH /api/graduates/me`, `POST /api/graduates/me/qualifications`, `GET /api/graduates`, `GET /api/graduates/:id`, `PATCH /api/graduates/:id/status`, `PATCH /api/graduates/:id/qualifications/:qualId/verify`, `POST /api/graduates/:id/outcomes`, `PATCH /api/graduates/:id/outcomes/:outcomeId/verify`.
- **Form 3 (CSO):** `POST /api/cso-applications`, `GET /api/cso-applications`, `GET /api/cso-applications/:id`, `PATCH /api/cso-applications/:id/status`.
- **Form 4 (Volunteers):** `GET/POST /api/volunteer-seasons`, `GET/POST/PATCH /api/volunteer-opportunities`, `POST /api/volunteers`, `GET /api/volunteers/me`, `POST /api/volunteers/:id/withdraw` (owning participant withdraws non-completed registration), `GET /api/volunteers`, `GET/PATCH /api/volunteers/:id`, `POST /api/volunteers/:id/placements`, `PATCH /api/volunteer-placements/:placementId/status`, `POST /api/volunteer-placements/:placementId/attendance`, `POST /api/volunteer-attendance/:attId/confirm`, `POST /api/volunteers/:id/certificate`.
- **Files:** `POST /api/files`, `GET /api/files/:uuid`, `GET /api/files/:uuid/download`, `DELETE /api/files/:uuid`.
- **Form 5 (Membership):** `POST /api/membership-applications` (supports `submit: false` for draft), `GET /api/membership-applications`, `GET /api/membership-applications/:id`, `PATCH /api/membership-applications/:id` (applicant updates `draft` or `information_needed`, or sets `submit: true` with both declarations accepted), `PATCH /api/membership-applications/:id/status`, `PATCH /api/membership-applications/:id/directory`, `GET /api/public/member-directory`.
- **Form 6 (Events):** `GET/POST/PATCH /api/events`, `POST /api/events/:id/register`, `GET /api/events/:id/registrations`, `PATCH /api/event-registrations/:regId/status`.
- **Forms 7–10:** `/api/partnerships`, `/api/inquiries`, `/api/privacy-requests` (+ `/:id/verify-identity`), `/api/newsletter/subscribe|unsubscribe|subscriptions`.

## 5. Form 11 Reporting, CMS & Dashboards
- **Reporting:** `/api/reporting/indicators`, `/api/reporting/templates`, `/api/reporting/periods`, `/api/reports` (+ `submit`, `review-local`, `review-regional`, `lock`, `reopen`), `/api/reporting/participations`, `POST /api/reporting/reminders/run`, `GET /api/reporting/reminders`, `GET /api/reporting/dashboard/office/:officeId`, `GET /api/reporting/dashboard/regional`, `GET /api/reporting/export?format=csv|json`.
- **CMS:** `GET /api/public/content`, `GET /api/public/content/:type/:slug`, `/api/cms/items` (+ `versions`, `submit`, `review`, `archive`), `GET /api/cms/dashboard/editor`, `GET /api/cms/dashboard/approver`.
- **IT & Audit:** `GET /api/audit-logs`, `GET /api/admin/dashboard/it`, `POST /api/system/cleanup-expired`.
