# OYF Database Documentation (MySQL 8 — 56 Tables)

**Engine:** MySQL 8 (`InnoDB`, `utf8mb4_unicode_ci` / `utf8mb4_bin` on `sessions`, UTC `DATETIME(3)`)  
**Migrations:** `migrations/001_core.sql` through `migrations/006_session_user_id.sql`  
**Verified Count:** **55 application tables + 1 `schema_migrations` tracking table = 56 tables total**

---

## 1. Accurate Table Inventory (56 Total)

1. **Migration Tracking (1):** `schema_migrations`
2. **Core, Auth & RBAC (10):** `locations` (hierarchical self-referencing `region -> zone/city_admin -> woreda -> kebele`), `offices`, `users`, `roles`, `permissions`, `role_permissions`, `user_roles`, `user_permission_grants` (requires `reason`), `account_tokens`, `sessions` (with `user_id` index from `006_session_user_id.sql`).
3. **Form 1 & Shared Infrastructure (12):** `notice_versions`, `reference_counters`, `files`, `profiles` (Gregorian `birth_date` + `birth_calendar` + `birth_date_entered`), `profile_contacts` (non-unique), `consents`, `assisted_registrations`, `profile_history`, `duplicate_flags` (human review queue), `status_history`, `drafts`, `idempotency_keys`.
4. **Forms 2–10 (18):**
   - Form 2: `graduate_registrations`, `qualifications`, `graduate_outcomes` (`outcome_type` + `verified`).
   - Form 3: `cso_applications`, `cso_founders`.
   - Form 4: `volunteer_seasons`, `volunteer_opportunities`, `volunteer_registrations`, `volunteer_placements`, `volunteer_attendance`, `volunteer_certificates`.
   - Form 5: `org_applications`.
   - Form 6: `events`, `event_registrations`.
   - Forms 7–10: `partnership_inquiries`, `inquiries`, `privacy_requests`, `newsletter_subscriptions`.
5. **Form 11 Reporting (11):** `indicators` (`count_basis` + `aggregation`), `report_templates`, `template_indicators`, `reporting_periods`, `reports`, `report_revisions` (immutable), `report_indicator_values`, `report_actions`, `report_approvals`, `report_reminders`, `activity_participations`.
6. **CMS & Audit (4):** `content_items`, `content_versions`, `content_translations` (`om`, `en`, `am`), `audit_logs` (append-only).

**Total:** `1 + 10 + 12 + 18 + 11 + 4 = 56 tables`.

---

## 2. Major Relationships & Indexing Strategy

```mermaid
erDiagram
  locations ||--o{ locations : parent_id
  locations ||--o{ offices : location_id
  offices ||--o{ users : primary_office_id
  users ||--o{ user_roles : user_id
  roles ||--o{ user_roles : role_id
  users ||--o{ user_permission_grants : user_id
  users ||--o{ sessions : user_id
  profiles ||--o{ profile_contacts : profile_id
  profiles ||--o{ consents : profile_id
  profiles ||--o{ duplicate_flags : profile_id
  profiles ||--o| graduate_registrations : profile_id
  graduate_registrations ||--o{ qualifications : graduate_registration_id
  graduate_registrations ||--o{ graduate_outcomes : graduate_registration_id
  profiles ||--o{ volunteer_registrations : profile_id
  volunteer_registrations ||--o{ volunteer_placements : registration_id
  volunteer_placements ||--o{ volunteer_attendance : placement_id
  offices ||--o{ reports : office_id
  reporting_periods ||--o{ reports : period_id
  report_templates ||--o{ reports : template_id
  reports ||--o{ report_revisions : report_id
  content_items ||--o{ content_versions : content_item_id
  content_versions ||--o{ content_translations : version_id
```

- **Key Indexes (`EXPLAIN` Verified):** `idx_profiles_location` (`zone_city_id, woreda_id, kebele_id`), `idx_audit_action` (`action, occurred_at`), `idx_reports_status` (`status, period_id`), `idx_sessions_user` (`user_id`), `idx_pc_lookup` (`contact_type, value` — non-unique so shared phones never merge profiles).
