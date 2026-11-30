# OYF Public Website & PWA Integration Contract (Phases 3 & 4)

**Backend Repository:** `oyf-backend-phase1`  
**Frontend Repository Status:** **Separate project (not included in this repository).** Do not assume frontend integration is complete until the frontend repository is inspected and tested against this API.

---

## 1. Base URL, Environment, Auth, CORS & CSRF
- **Base URL:** `http://localhost:4000/api` (dev) / `https://oyf.org.et/api` (prod, proxied by Nginx).
- **CORS & Cookies:** `.env` `APP_ORIGIN` must list exact frontend origins (comma-separated). Every `fetch` / HTTP client call **must** set `credentials: 'include'` so the `HttpOnly`, `SameSite=Lax`, HMAC-signed `oyf_sid` cookie is transmitted.
- **CSRF Protection:** Cookie-authenticated `POST`, `PUT`, `PATCH`, and `DELETE` requests with an `Origin` header are rejected (`403`) unless `Origin` is in `APP_ORIGIN`.
- **Auth Flow:** `POST /api/auth/login` -> `{ mfaRequired, user }`. If `mfaRequired: true`, call `POST /api/auth/mfa/verify` with `{ code }` before accessing protected routes. Check session state on app boot with `GET /api/auth/me`.

---

## 2. Endpoint Access & Forms 1–11 Mapping

| Area | Public Endpoints | Authenticated / Role-Restricted Endpoints |
|---|---|---|
| **Locations & Offices** | `GET /api/locations`, `GET /api/offices` | `GET /api/offices/mine` (auth); `POST/PATCH /api/locations`, `POST /api/locations/import`, `POST/PATCH /api/offices` (`location:manage`) |
| **Drafts** | `POST /api/drafts`, `GET/PUT/DELETE /api/drafts/:id` (with `X-Resume-Token` for anonymous) | `GET /api/drafts` (auth user's drafts) |
| **Form 1 (Profiles)** | `GET /api/notices/current`, `POST /api/profiles` (`source: 'self'`) | `POST /api/profiles` (`source: 'assisted'`, `profile:create_assisted`), `GET/PATCH /api/profiles/me`, `POST /api/profiles/me/correction-request`, `GET /api/profiles`, `GET /api/profiles/:id`, `PATCH /api/profiles/:id/status|correction`, `GET/PATCH /api/duplicates` |
| **Form 2 (Graduates)** | — | `POST /api/graduates`, `GET/PATCH /api/graduates/me`, `POST /api/graduates/me/qualifications`, `GET /api/graduates`, `GET /api/graduates/:id`, `PATCH /api/graduates/:id/status`, `PATCH /api/graduates/:id/qualifications/:qualId/verify`, `POST /api/graduates/:id/outcomes`, `PATCH /api/graduates/:id/outcomes/:outcomeId/verify` |
| **Form 3 (CSO)** | `POST /api/cso-applications` | `GET /api/cso-applications`, `GET /api/cso-applications/:id`, `PATCH /api/cso-applications/:id/status` |
| **Form 4 (Volunteers)** | `GET /api/volunteer-seasons`, `GET /api/volunteer-opportunities` | `POST /api/volunteers`, `GET /api/volunteers/me`, `POST /api/volunteers/:id/withdraw`, `GET /api/volunteers`, `GET/PATCH /api/volunteers/:id`, `POST /api/volunteers/:id/placements`, `PATCH /api/volunteer-placements/:placementId/status`, `POST /api/volunteer-placements/:placementId/attendance`, `POST /api/volunteer-attendance/:attId/confirm`, `POST /api/volunteers/:id/certificate` |
| **Files** | `GET /api/files/:uuid`, `GET /api/files/:uuid/download` (only when `is_private = 0`) | `POST /api/files` (`multipart/form-data`), `GET /api/files/:uuid/download` (private: uploader, `org_admin`, or entity+office-scoped staff), `DELETE /api/files/:uuid` |
| **Form 5 (Membership)** | `POST /api/membership-applications`, `GET /api/public/member-directory` | `GET /api/membership-applications`, `GET/PATCH /api/membership-applications/:id`, `PATCH /api/membership-applications/:id/status|directory` |
| **Form 6 (Events)** | `GET /api/events`, `POST /api/events/:id/register` | `POST/PATCH /api/events`, `GET /api/events/:id/registrations`, `PATCH /api/event-registrations/:regId/status` |
| **Forms 7–10** | `POST /api/partnerships`, `POST /api/inquiries`, `POST /api/privacy-requests`, `POST /api/newsletter/subscribe|unsubscribe` | Staff management via `inquiry:handle` / `privacy_request:handle` |
| **Form 11 (Reporting)** | — | All `/api/reporting/*` routes require reporting permissions (`it_admin` has **none** by default); `GET /api/reporting/reminders` (auth) |
| **CMS** | `GET /api/public/content?lang=&content_type=`, `GET /api/public/content/:type/:slug?lang=` | `/api/cms/items*`, `GET /api/cms/dashboard/editor|approver` |

---

## 3. Request, Response & Validation Format
- **Example `POST /api/profiles` (Request):**
  `Headers: Content-Type: application/json`, `Idempotency-Key: <uuid>`
  `Body: { "full_name": "...", "birth_date_entered": "1995-05-15", "birth_calendar": "ethiopian", "region_id": 1, "zone_city_id": 2, "woreda_id": 3, "kebele_id": 4, "contact_arrangement": "office_followup", "preferred_language": "om", "education_level": "bachelor", "activity_status": "unemployed_seeking", "consents": { "accuracy_declaration": true, "privacy_notice": true, "processing": true, "updates": false, "media_use": false, "referrals": false } }`
- **Response (`201 Created`):** `{ "id": 12, "profile_code": "OYF-P-2026-000012", "reference_no": "OYF-YTH-2026-000012", "review_status": "submitted", "duplicate_flags_count": 0 }`
- **Validation Error (`422`):** `{ "error": { "code": "VALIDATION_FAILED", "message": "Some fields are invalid", "details": [{ "path": "birth_date_entered", "code": "custom", "message": "..." }] } }`

---

## 4. Language Support (`om`, `en`, `am`), Pagination & Idempotency
- **Multilingual:** Send `?lang=om|en|am` on CMS endpoints; send `preferred_language` / `language` on forms; map `error.code` and `details[].code` to Afaan Oromo, English, and Amharic UI strings (never invent official OYF legal notices).
- **Pagination & Filtering:** List endpoints accept `?limit=50&offset=0` (capped at 200, or 500 on `/api/audit-logs`) plus `?status=` and `?q=`.
- **Idempotency:** Attach `Idempotency-Key: <uuid>` on `POST` form submissions. Retries with the same payload return the cached response with `X-Idempotent-Replay: true`; different payloads return `409 IDEMPOTENCY_CONFLICT`.

---

## 5. PWA & Data Protection Requirements (Phase 4)
- **Installable PWA:** Responsive mobile-first UI, `manifest.webmanifest` with OYF icons/branding, `display: "standalone"`, update notification banner, connection-status indicator, and offline help page.
- **Strict No-Cache Rule:** Backend sets `Cache-Control: no-store` and `Pragma: no-cache` on every `/api/*` response. The Service Worker **must** use `NetworkOnly` for `/api/*` and **must never** cache personal profiles, reports, auth responses, or private file downloads.
- **No Sensitive Data in `localStorage`:** Store only non-sensitive UI preferences (e.g., selected language `om`/`en`/`am`) and anonymous draft `id` + `X-Resume-Token` (cleared on submit); never store passwords, personal profiles, or reports in `localStorage` or service-worker caches.
- **Public Website Preservation:** Retain existing About Us, Projects, Gallery, Contact, Donate, and social media links when integrating the frontend.
