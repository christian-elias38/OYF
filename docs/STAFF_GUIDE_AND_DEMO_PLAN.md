# OYF Staff User Guide & Demonstration Plan

---

## 1. Staff Roles & Workflows
- **Organizational Admin (`org_admin`):** Full platform administration; rotates handover password and enables TOTP MFA immediately (`POST /api/auth/mfa/setup` + `enable`).
- **IT Administrator (`it_admin`):** Manages users, roles, MFA resets, session revocation, locations, and views `GET /api/admin/dashboard/it` & `/api/audit-logs`. **Has no `report:*` permissions** unless granted explicitly with a written reason.
- **Zone/City Officer (`zone_city_officer`):** Performs assisted youth registration (`POST /api/profiles` with `source: 'assisted'`), reviews office duplicate flags (`/api/duplicates`), prepares/submits Form 11 reports, and views office dashboard.
- **Zone/City Supervisor (`zone_city_supervisor`):** Reviews office reports (`POST /api/reports/:id/review-local`), returns for correction or forwards to regional review.
- **Regional Officer (`regional_officer`):** Manages indicators, templates, periods, approves/locks/reopens reports, manages graduate/CSO/volunteer/membership reviews, and views consolidated regional dashboard & CSV exports.
- **CMS Editor (`editor`) & Approver (`approver`):** Editor drafts and submits multilingual content (`om`/`en`/`am`); Approver reviews and publishes (`GET /api/cms/dashboard/editor`, `GET /api/cms/dashboard/approver`).

---

## 2. Organizational Demonstration Plan
1. **Auth, MFA & IT Separation:** Log in as `org_admin`, create a `zone_city_officer` and an `it_admin`, activate accounts, enable TOTP MFA, show `it_admin` denied on `/api/reports`, then demonstrate reasoned `user_permission_grants` + audit log entry.
2. **Form 1 & Duplicates:** Submit Form 1 with Ethiopian birth date (18–35), submit assisted registration with shared family phone, show `duplicate_flags` created without auto-merging, and demonstrate correction request/approval.
3. **Forms 2–4:** Register graduate, record referral vs verified placement; submit 2-founder CSO guidance request; log volunteer attendance, confirm hours, complete placement, and issue certificate.
4. **Forms 5–10 & Private Files:** Approve membership + directory listing; test event waitlisting; verify privacy request identity gate; demonstrate private file download authorization.
5. **Form 11 & CMS:** Submit monthly report, return for revision (showing immutable `report_revisions`), forward, approve, lock, reopen with reason, and export CSV; draft content as `editor` and publish as `approver`.
