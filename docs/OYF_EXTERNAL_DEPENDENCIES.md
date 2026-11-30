# OYF Official External Dependencies (Phase 8)

The following items require official OYF approval, content, or external repositories and **must not be invented**:

| # | Dependency | Current State in Repo | Import / Admin Workflow Ready? |
|---|---|---|---|
| 1 | **Approved 6 Zones & 8 Cities Location Gazetteer** (plus Woredas & Kebeles in `om`/`en`/`am`) | Only `data/locations.sample.json` (7 dev rows) is loaded. | Yes — `npm run import:locations -- <file.csv\|json>` or `POST /api/locations/import`. |
| 2 | **Approved Notice Versions (`om`, `en`, `am`)** (privacy, accuracy, processing, media_use, updates, referrals, membership_obligations) | `notice_versions` table is empty. | Yes — `POST /api/notices` (`content:approve` or `system:manage`). |
| 3 | **Approved CSO Legal Guidance** (Oromia CSO framework text & `legal_guidance_version`) | Not published. | Yes — `cso_applications.legal_guidance_version` + CMS `policy` items. |
| 4 | **Volunteer Seasonal Dates & Local Names (`om`, `en`, `am`)** | `volunteer_seasons` table is empty. | Yes — `POST /api/volunteer-seasons` (`volunteer:manage`). |
| 5 | **Approved Reporting Indicators & Templates** (daily, weekly, monthly, quarterly, annual + deadlines) | Tables `indicators`, `report_templates`, `reporting_periods` are empty. | Yes — `/api/reporting/indicators`, `/api/reporting/templates`, `/api/reporting/periods`. |
| 6 | **Public Website Frontend & PWA Repository** | Separate project (not in `oyf-backend-phase1`). | Integration contract documented in `docs/FRONTEND_PWA_INTEGRATION.md`. |
| 7 | **SharePoint Reporting-System Decision** | Pending OYF decision on whether SharePoint integration/export is required alongside Form 11. | CSV/JSON export (`GET /api/reporting/export`) is ready. |
| 8 | **Data Retention & Deletion Policy** | Soft-delete (`profiles.deleted_at`, `files.deleted_at`) + expired-token/draft cleanup implemented. | Final retention periods await OYF sign-off. |
