# OYF Database Documentation (MySQL 8 — 56 Tables)

**Engine:** MySQL 8 (`InnoDB`, `utf8mb4_unicode_ci`, UTC `DATETIME(3)`)  
**Migrations:** `migrations/001_core.sql` through `migrations/006_session_user_id.sql`

---

## Table Groups (56 Total)

1. **Migration Tracking (1):** `schema_migrations`.
2. **Core, Auth & RBAC (9):** `locations` (hierarchical self-referencing `region -> zone/city_admin -> woreda -> kebele`), `offices`, `users`, `roles`, `permissions`, `role_permissions`, `user_roles`, `user_permission_grants` (requires `reason`), `account_tokens`, `sessions` (with `user_id` index from `006_session_user_id.sql`). *(10 tables)*
3. **Form 1 & Shared Infrastructure (10):** `notice_versions`, `reference_counters`, `files`, `profiles` (Gregorian `birth_date` + `birth_calendar` + `birth_date_entered`), `profile_contacts` (non-unique), `consents`, `assisted_registrations`, `profile_history`, `duplicate_flags` (human review queue), `status_history`, `drafts`, `idempotency_keys`. *(12 tables)*
4. **Forms 2–10 (16):**
   - Form 2: `graduate_registrations`, `qualifications`, `graduate_outcomes` (`outcome_type` + `verified`).
   - Form 3: `cso_applications`, `cso_founders`.
   - Form 4: `volunteer_seasons`, `volunteer_opportunities`, `volunteer_registrations`, `volunteer_placements`, `volunteer_attendance`, `volunteer_certificates`.
   - Form 5: `org_applications`.
   - Form 6: `events`, `event_registrations`.
   - Forms 7–10: `partnership_inquiries`, `inquiries`, `privacy_requests`, `newsletter_subscriptions`. *(18 tables)*
5. **Form 11 Reporting (11):** `indicators` (`count_basis` + `aggregation`), `report_templates`, `template_indicators`, `reporting_periods`, `reports`, `report_revisions` (immutable), `report_indicator_values`, `report_actions`, `report_approvals`, `report_reminders`, `activity_participations`.
6. **CMS & Audit (4):** `content_items`, `content_versions`, `content_translations` (`om`, `en`, `am`), `audit_logs` (append-only).

**Total:** 1 + 10 + 12 + 18 + 11 + 4 = **56 tables**.
