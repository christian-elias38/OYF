# OYF Backend — Testing Guide

**Test Runner:** Vitest (`vitest run`) + Supertest  
**Command:** `npm test`

---

## 1. Test Suites (6 Files, 29 Tests)

| File | Tests | Scope Covered |
|---|---|---|
| `tests/utils.test.js` | 11 | Ethiopian/Gregorian date conversion (leap years, Pagume 6, completion years), HMAC signing, AES-256-GCM, TOTP MFA, canonical JSON, file magic-byte detection. |
| `tests/app.test.js` | 3 | JSON 404 handling, `Cache-Control: no-store` / `Pragma: no-cache`, `401` on unauthenticated protected routes. |
| `tests/auth-rbac.test.js` | 4 | User creation & activation, login/MFA setup & verify, 5-attempt lockout & recovery, password reset & MFA reset session revocation, `/offices/mine` scope, `it_admin` zero `report:*` rule, reasoned `user_permission_grants`, `audit-logs` query validation. |
| `tests/forms-1-to-4.test.js` | 5 | Hierarchical location validation, Form 1 (18–35 age, Ethiopian calendar, `office_followup`, shared phone `duplicate_flags`, `Idempotency-Key` replay, correction workflow), Form 2 (conditional graduate rules, referral vs placement), Form 3 (2+ founders, disclaimer), Form 4 (supervision, confirmed hours, completion-before-certificate). |
| `tests/forms-5-to-11-cms.test.js` | 3 | Private file BOLA denial, Form 5 directory gating, Form 6 waitlisting, Forms 7–8, Form 9 identity-verification gate, Form 10 opt-in/unsubscribe, Form 11 immutable report revisions & CSV export, CMS editor != approver & English fallback. |
| `tests/dashboards-and-files.test.js` | 3 | Forms 6–10 edge/error validation, disguised HTML upload rejection, UUID traversal rejection, file deletion, IT / CMS Editor / CMS Approver / Office dashboard RBAC. |

## 2. Database Isolation
Integration tests run against the configured MySQL 8 database in `.env`, create uniquely suffixed records (`Date.now().toString(36)`), and clean up all created rows and uploaded test files in `afterAll`.
