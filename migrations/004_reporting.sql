-- 004_reporting.sql : Form 11 reporting (daily, weekly, monthly, quarterly, annual)

CREATE TABLE indicators (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code         VARCHAR(60) NOT NULL,
  name_om      VARCHAR(190) NULL,
  name_en      VARCHAR(190) NOT NULL,
  name_am      VARCHAR(190) NULL,
  unit         VARCHAR(40) NULL,
  count_basis  ENUM('unique_people','attendances','referrals','verified_placements','amount','other') NOT NULL
               COMMENT 'Defines WHAT is counted so daily/monthly/annual figures are never double counted',
  aggregation  ENUM('sum','latest','distinct_count','none') NOT NULL DEFAULT 'sum',
  status       ENUM('draft','approved','retired') NOT NULL DEFAULT 'draft',
  approved_by  BIGINT UNSIGNED NULL,
  approved_at  DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_indicators_code (code),
  CONSTRAINT fk_ind_approver FOREIGN KEY (approved_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Regional officials approve templates; a submitted report keeps the template VERSION it was filled in.
CREATE TABLE report_templates (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  period_type    ENUM('daily','weekly','monthly','quarterly','annual') NOT NULL,
  version        INT UNSIGNED NOT NULL,
  name           VARCHAR(190) NOT NULL,
  definition     JSON NOT NULL COMMENT 'Sections and fields of the narrative part of the report',
  status         ENUM('draft','approved','retired') NOT NULL DEFAULT 'draft',
  effective_from DATE NULL,
  approved_by    BIGINT UNSIGNED NULL,
  approved_at    DATETIME(3) NULL,
  created_by     BIGINT UNSIGNED NULL,
  created_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_rt_version (period_type, version),
  CONSTRAINT fk_rt_approver FOREIGN KEY (approved_by) REFERENCES users (id),
  CONSTRAINT fk_rt_creator FOREIGN KEY (created_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE template_indicators (
  template_id  BIGINT UNSIGNED NOT NULL,
  indicator_id BIGINT UNSIGNED NOT NULL,
  sort_order   SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  is_required  TINYINT(1) NOT NULL DEFAULT 1,
  PRIMARY KEY (template_id, indicator_id),
  CONSTRAINT fk_ti_template FOREIGN KEY (template_id) REFERENCES report_templates (id) ON DELETE CASCADE,
  CONSTRAINT fk_ti_indicator FOREIGN KEY (indicator_id) REFERENCES indicators (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Deadlines are approved by regional officials. Dates are stored Gregorian; the label shows the calendar used.
CREATE TABLE reporting_periods (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  period_type    ENUM('daily','weekly','monthly','quarterly','annual') NOT NULL,
  label          VARCHAR(80) NOT NULL,
  label_calendar ENUM('ethiopian','gregorian') NOT NULL,
  starts_on      DATE NOT NULL,
  ends_on        DATE NOT NULL,
  due_at         DATETIME(3) NOT NULL COMMENT 'UTC. Display in Africa/Addis_Ababa',
  status         ENUM('scheduled','open','closed') NOT NULL DEFAULT 'scheduled',
  created_by     BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_rp_span (period_type, starts_on, ends_on),
  KEY idx_rp_due (status, due_at),
  CONSTRAINT fk_rp_creator FOREIGN KEY (created_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE reports (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  reference_no        VARCHAR(30) NOT NULL,
  office_id           BIGINT UNSIGNED NOT NULL,
  period_id           BIGINT UNSIGNED NOT NULL,
  template_id         BIGINT UNSIGNED NOT NULL,
  responsible_user_id BIGINT UNSIGNED NOT NULL,
  status              ENUM('draft','submitted','local_review','regional_review','returned','approved','locked')
                      NOT NULL DEFAULT 'draft',
  current_revision_no INT UNSIGNED NOT NULL DEFAULT 1,
  submitted_at        DATETIME(3) NULL,
  approved_at         DATETIME(3) NULL,
  locked_at           DATETIME(3) NULL,
  created_at          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_reports_reference (reference_no),
  UNIQUE KEY uq_reports_office_period (office_id, period_id),
  KEY idx_reports_status (status, period_id),
  CONSTRAINT fk_reports_office FOREIGN KEY (office_id) REFERENCES offices (id),
  CONSTRAINT fk_reports_period FOREIGN KEY (period_id) REFERENCES reporting_periods (id),
  CONSTRAINT fk_reports_template FOREIGN KEY (template_id) REFERENCES report_templates (id),
  CONSTRAINT fk_reports_responsible FOREIGN KEY (responsible_user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Every edit after submission or reopening creates a NEW revision. Old revisions are never changed.
CREATE TABLE report_revisions (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_id     BIGINT UNSIGNED NOT NULL,
  revision_no   INT UNSIGNED NOT NULL,
  content       JSON NOT NULL COMMENT 'Narrative answers following the template definition',
  is_amendment  TINYINT(1) NOT NULL DEFAULT 0,
  change_reason VARCHAR(500) NULL COMMENT 'Required when reopening a locked report',
  created_by    BIGINT UNSIGNED NOT NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_rr_revision (report_id, revision_no),
  CONSTRAINT fk_rr_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE,
  CONSTRAINT fk_rr_creator FOREIGN KEY (created_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Plan versus achievement, one row per indicator per revision.
CREATE TABLE report_indicator_values (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_id    BIGINT UNSIGNED NOT NULL,
  revision_no  INT UNSIGNED NOT NULL,
  indicator_id BIGINT UNSIGNED NOT NULL,
  target_value DECIMAL(14,2) NULL,
  actual_value DECIMAL(14,2) NULL,
  note         VARCHAR(500) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_riv (report_id, revision_no, indicator_id),
  KEY idx_riv_indicator (indicator_id),
  CONSTRAINT fk_riv_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE,
  CONSTRAINT fk_riv_indicator FOREIGN KEY (indicator_id) REFERENCES indicators (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Challenges, corrective actions and next-period plans with responsible persons and due dates.
CREATE TABLE report_actions (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_id          BIGINT UNSIGNED NOT NULL,
  revision_no        INT UNSIGNED NOT NULL,
  action_type        ENUM('challenge','corrective_action','outstanding_action','next_plan') NOT NULL,
  description        TEXT NOT NULL,
  responsible_person VARCHAR(190) NULL,
  due_date           DATE NULL,
  status             ENUM('open','done','dropped') NOT NULL DEFAULT 'open',
  PRIMARY KEY (id),
  KEY idx_ra_report (report_id, revision_no),
  CONSTRAINT fk_ra_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE report_approvals (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  report_id   BIGINT UNSIGNED NOT NULL,
  revision_no INT UNSIGNED NOT NULL,
  stage       ENUM('local','regional') NOT NULL,
  decision    ENUM('forwarded','returned','approved') NOT NULL,
  decided_by  BIGINT UNSIGNED NOT NULL,
  comment     VARCHAR(1000) NULL,
  decided_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_rap_report (report_id, revision_no),
  CONSTRAINT fk_rap_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE CASCADE,
  CONSTRAINT fk_rap_user FOREIGN KEY (decided_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE report_reminders (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  office_id        BIGINT UNSIGNED NOT NULL,
  period_id        BIGINT UNSIGNED NOT NULL,
  reminder_type    ENUM('upcoming','overdue','escalation') NOT NULL,
  sent_to_user_id  BIGINT UNSIGNED NOT NULL,
  sent_at          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_rrem (office_id, period_id, reminder_type, sent_to_user_id),
  CONSTRAINT fk_rrem_office FOREIGN KEY (office_id) REFERENCES offices (id),
  CONSTRAINT fk_rrem_period FOREIGN KEY (period_id) REFERENCES reporting_periods (id),
  CONSTRAINT fk_rrem_user FOREIGN KEY (sent_to_user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Participations (attendances) are recorded separately from unique people:
-- unique reach = COUNT(DISTINCT profile_id); attendances = SUM(headcount).
CREATE TABLE activity_participations (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  office_id     BIGINT UNSIGNED NOT NULL,
  report_id     BIGINT UNSIGNED NULL,
  profile_id    BIGINT UNSIGNED NULL COMMENT 'NULL for anonymous group headcounts',
  activity_type VARCHAR(60) NOT NULL,
  activity_date DATE NOT NULL,
  headcount     INT UNSIGNED NOT NULL DEFAULT 1,
  recorded_by   BIGINT UNSIGNED NOT NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_ap_office_date (office_id, activity_date),
  KEY idx_ap_profile (profile_id),
  CONSTRAINT fk_ap_office FOREIGN KEY (office_id) REFERENCES offices (id),
  CONSTRAINT fk_ap_report FOREIGN KEY (report_id) REFERENCES reports (id) ON DELETE SET NULL,
  CONSTRAINT fk_ap_profile FOREIGN KEY (profile_id) REFERENCES profiles (id),
  CONSTRAINT fk_ap_user FOREIGN KEY (recorded_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
