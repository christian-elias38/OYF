# OYF Platform — Implementation Roadmap & Checklist

**Last Updated:** 2026-11-30

## Phase 1: Security & Authorization Hardening (Completed)
- [x] Entity-aware + office-scoped private file authorization (`src/modules/files/files.routes.js`).
- [x] Office & regional scope enforcement across profiles, duplicates, graduates, membership, inquiries, reporting, dashboards, and `/api/offices/mine`.
- [x] Session tracking (`006_session_user_id.sql`), session revocation on password reset/change, disable/lock, MFA reset, `logout-all`, and 5-attempt MFA lockout.

## Phase 2: Brief Validation & Endpoint Completeness (Completed)
- [x] Form 1: 18–35 inclusive age rule, anonymous draft cleanup, `/profiles/me/correction-request`, `/profiles/:id/correction`.
- [x] Form 2: Conditional post-secondary/Grade 12/not-working rules, `PATCH /graduates/me`, `POST /graduates/me/qualifications`.
- [x] Form 3: `team_size >= 2`, `founders.length >= 2`, conditional registration fields, guidance disclaimer.
- [x] Form 4: `available_from <= available_to`, open opportunity check, verified completion + confirmed hours gate for certificates.
- [x] Forms 6–10: Date range, contact, FK pre-checks, email validation, Zod query schemas.

## Phase 3: Automated Integration & Regression Test Suite (Completed)
- [x] 6 test files, 29 tests passing (`npm test`) against live MySQL 8.

## Phase 4: OYF Content & Data Dependencies (Blocked on OYF)
- [ ] Import official OYF 6-zone / 8-city gazetteer (`npm run import:locations`).
- [ ] Seed OYF-approved `notice_versions`, CSO legal guidance text, volunteer seasonal dates/names, and official reporting indicators/templates.
- [ ] Enable TOTP MFA on `admin@oyf.org.et` (`id=1`) and remove dev test accounts before production.

## Phase 5: Frontend & PWA Integration (Separate Repository)
- [ ] Integrate the public OYF website frontend & PWA using `docs/FRONTEND_PWA_INTEGRATION.md`, retaining About Us, Projects, Gallery, Contact, Donate, and social links.

## Phase 6: Staging Verification & Handover
- [ ] Execute `npm run backup` + `node scripts/restore.js <dir> --confirm` drill on staging.
- [ ] Apply least-privilege MySQL grants (`audit_logs` restricted to `SELECT, INSERT`).
