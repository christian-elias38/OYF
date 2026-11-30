-- 005_cms_audit.sql : staff-editable CMS (draft -> approval -> publish) and the audit log

CREATE TABLE content_items (
  id                   BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  content_type         ENUM('page','publication','project','opportunity','donor_info','policy','plan','public_result','news') NOT NULL,
  slug                 VARCHAR(150) NOT NULL,
  status               ENUM('draft','pending_approval','published','archived') NOT NULL DEFAULT 'draft',
  current_version_id   BIGINT UNSIGNED NULL,
  published_version_id BIGINT UNSIGNED NULL,
  created_by           BIGINT UNSIGNED NOT NULL,
  created_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_content_slug (content_type, slug),
  KEY idx_content_status (content_type, status),
  CONSTRAINT fk_ci_creator FOREIGN KEY (created_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE content_versions (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  content_item_id BIGINT UNSIGNED NOT NULL,
  version_no      INT UNSIGNED NOT NULL,
  attachment_file_id BIGINT UNSIGNED NULL,
  status          ENUM('draft','submitted','approved','rejected') NOT NULL DEFAULT 'draft',
  created_by      BIGINT UNSIGNED NOT NULL,
  approved_by     BIGINT UNSIGNED NULL COMMENT 'Editor and approver are different permissions',
  approved_at     DATETIME(3) NULL,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_cv_version (content_item_id, version_no),
  CONSTRAINT fk_cv_item FOREIGN KEY (content_item_id) REFERENCES content_items (id) ON DELETE CASCADE,
  CONSTRAINT fk_cv_file FOREIGN KEY (attachment_file_id) REFERENCES files (id),
  CONSTRAINT fk_cv_creator FOREIGN KEY (created_by) REFERENCES users (id),
  CONSTRAINT fk_cv_approver FOREIGN KEY (approved_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE content_translations (
  id         BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  version_id BIGINT UNSIGNED NOT NULL,
  language   ENUM('om','en','am') NOT NULL,
  title      VARCHAR(255) NOT NULL,
  summary    VARCHAR(500) NULL,
  body       MEDIUMTEXT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_ct (version_id, language),
  CONSTRAINT fk_ct_version FOREIGN KEY (version_id) REFERENCES content_versions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

ALTER TABLE content_items
  ADD CONSTRAINT fk_ci_current FOREIGN KEY (current_version_id) REFERENCES content_versions (id),
  ADD CONSTRAINT fk_ci_published FOREIGN KEY (published_version_id) REFERENCES content_versions (id);

-- Append-only. The application only ever INSERTs here. (The DB user in production should have no UPDATE/DELETE on it.)
CREATE TABLE audit_logs (
  id             BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  occurred_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  actor_user_id  BIGINT UNSIGNED NULL,
  actor_role     VARCHAR(40) NULL,
  action         VARCHAR(80) NOT NULL COMMENT 'login, login_failed, export, file_download, report_approve, data_repair ...',
  entity_type    VARCHAR(40) NULL,
  entity_id      BIGINT UNSIGNED NULL,
  office_id      BIGINT UNSIGNED NULL,
  ip_address     VARCHAR(45) NULL,
  user_agent     VARCHAR(255) NULL,
  details        JSON NULL COMMENT 'Never put personal data or secrets in here',
  PRIMARY KEY (id),
  KEY idx_audit_time (occurred_at),
  KEY idx_audit_actor (actor_user_id, occurred_at),
  KEY idx_audit_entity (entity_type, entity_id),
  KEY idx_audit_action (action, occurred_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
