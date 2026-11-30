-- 001_core.sql : locations, offices, users, roles, permissions, sessions, account tokens
-- Conventions: BIGINT UNSIGNED ids, utf8mb4, all DATETIME values are stored in UTC.

CREATE TABLE locations (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  parent_id   BIGINT UNSIGNED NULL,
  level       ENUM('region','zone','city_admin','woreda','kebele') NOT NULL,
  code        VARCHAR(30) NOT NULL COMMENT 'Stable OYF-approved code. Never reuse.',
  name_om     VARCHAR(150) NULL,
  name_en     VARCHAR(150) NOT NULL,
  name_am     VARCHAR(150) NULL,
  status      ENUM('approved','pending','retired') NOT NULL DEFAULT 'pending',
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_locations_code (code),
  KEY idx_locations_parent (parent_id, level, status),
  CONSTRAINT fk_locations_parent FOREIGN KEY (parent_id) REFERENCES locations (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE offices (
  id               BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code             VARCHAR(30) NOT NULL,
  name             VARCHAR(190) NOT NULL,
  office_type      ENUM('head_office','regional','zone','city','woreda') NOT NULL,
  location_id      BIGINT UNSIGNED NULL,
  parent_office_id BIGINT UNSIGNED NULL COMMENT 'Reporting line: city/zone office -> regional office',
  status           ENUM('active','inactive') NOT NULL DEFAULT 'active',
  created_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_offices_code (code),
  KEY idx_offices_parent (parent_office_id),
  CONSTRAINT fk_offices_location FOREIGN KEY (location_id) REFERENCES locations (id),
  CONSTRAINT fk_offices_parent FOREIGN KEY (parent_office_id) REFERENCES offices (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE users (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_uuid          CHAR(36) NOT NULL,
  user_type          ENUM('staff','participant') NOT NULL,
  login_id           VARCHAR(190) NOT NULL COMMENT 'Email or chosen username. Participants need no email/phone.',
  email              VARCHAR(190) NULL,
  phone              VARCHAR(30) NULL COMMENT 'NOT unique: phones can be shared.',
  password_hash      VARCHAR(255) NULL COMMENT 'NULL until the account is activated.',
  full_name          VARCHAR(190) NOT NULL,
  preferred_language ENUM('om','en','am') NOT NULL DEFAULT 'en',
  status             ENUM('invited','active','locked','disabled') NOT NULL DEFAULT 'invited',
  mfa_enabled        TINYINT(1) NOT NULL DEFAULT 0,
  mfa_secret_enc     VARCHAR(512) NULL COMMENT 'Encrypted TOTP secret. Never store it in plain text.',
  failed_login_count SMALLINT UNSIGNED NOT NULL DEFAULT 0,
  locked_until       DATETIME(3) NULL,
  last_login_at      DATETIME(3) NULL,
  password_changed_at DATETIME(3) NULL,
  profile_id         BIGINT UNSIGNED NULL COMMENT 'Participant accounts link to their youth profile (FK added in 002).',
  primary_office_id  BIGINT UNSIGNED NULL,
  created_by         BIGINT UNSIGNED NULL,
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_users_uuid (user_uuid),
  UNIQUE KEY uq_users_login (login_id),
  KEY idx_users_email (email),
  KEY idx_users_office (primary_office_id),
  CONSTRAINT fk_users_office FOREIGN KEY (primary_office_id) REFERENCES offices (id),
  CONSTRAINT fk_users_created_by FOREIGN KEY (created_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE roles (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code        VARCHAR(40) NOT NULL,
  name        VARCHAR(100) NOT NULL,
  description VARCHAR(255) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_roles_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE permissions (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  code        VARCHAR(60) NOT NULL,
  description VARCHAR(255) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_permissions_code (code)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE role_permissions (
  role_id       BIGINT UNSIGNED NOT NULL,
  permission_id BIGINT UNSIGNED NOT NULL,
  PRIMARY KEY (role_id, permission_id),
  CONSTRAINT fk_rp_role FOREIGN KEY (role_id) REFERENCES roles (id) ON DELETE CASCADE,
  CONSTRAINT fk_rp_permission FOREIGN KEY (permission_id) REFERENCES permissions (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- A user can hold a role for one office (officer/supervisor) or for a whole area (regional).
CREATE TABLE user_roles (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id           BIGINT UNSIGNED NOT NULL,
  role_id           BIGINT UNSIGNED NOT NULL,
  office_id         BIGINT UNSIGNED NULL COMMENT 'Assigned office (officers, supervisors)',
  scope_location_id BIGINT UNSIGNED NULL COMMENT 'Assigned area (regional officers/leadership)',
  granted_by        BIGINT UNSIGNED NULL,
  created_at        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_user_roles_user (user_id),
  KEY idx_user_roles_office (office_id),
  CONSTRAINT fk_ur_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_ur_role FOREIGN KEY (role_id) REFERENCES roles (id),
  CONSTRAINT fk_ur_office FOREIGN KEY (office_id) REFERENCES offices (id),
  CONSTRAINT fk_ur_scope FOREIGN KEY (scope_location_id) REFERENCES locations (id),
  CONSTRAINT fk_ur_granted_by FOREIGN KEY (granted_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Separately assigned authority, e.g. letting a named IT admin approve a report.
-- The brief: IT has NO report-approval authority by default, only through an explicit, reasoned, logged grant.
CREATE TABLE user_permission_grants (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id       BIGINT UNSIGNED NOT NULL,
  permission_id BIGINT UNSIGNED NOT NULL,
  office_id     BIGINT UNSIGNED NULL,
  reason        VARCHAR(255) NOT NULL,
  granted_by    BIGINT UNSIGNED NOT NULL,
  granted_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  revoked_at    DATETIME(3) NULL,
  revoked_by    BIGINT UNSIGNED NULL,
  PRIMARY KEY (id),
  KEY idx_upg_user (user_id, revoked_at),
  CONSTRAINT fk_upg_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_upg_permission FOREIGN KEY (permission_id) REFERENCES permissions (id),
  CONSTRAINT fk_upg_office FOREIGN KEY (office_id) REFERENCES offices (id),
  CONSTRAINT fk_upg_granted_by FOREIGN KEY (granted_by) REFERENCES users (id),
  CONSTRAINT fk_upg_revoked_by FOREIGN KEY (revoked_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One-time tokens: account activation (incl. office-issued codes), password reset, email verification.
CREATE TABLE account_tokens (
  id          BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id     BIGINT UNSIGNED NULL,
  profile_id  BIGINT UNSIGNED NULL COMMENT 'For office-registered participants who have no account yet (FK added in 002).',
  purpose     ENUM('activation','password_reset','email_verify') NOT NULL,
  token_hash  CHAR(64) NOT NULL COMMENT 'SHA-256 of the token. The raw token is never stored.',
  expires_at  DATETIME(3) NOT NULL,
  used_at     DATETIME(3) NULL,
  created_by  BIGINT UNSIGNED NULL,
  created_at  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_account_tokens_hash (token_hash),
  KEY idx_account_tokens_user (user_id),
  CONSTRAINT fk_at_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE,
  CONSTRAINT fk_at_created_by FOREIGN KEY (created_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Session store (same layout the express-mysql-session package expects).
CREATE TABLE sessions (
  session_id VARCHAR(128) NOT NULL,
  expires    INT UNSIGNED NOT NULL,
  data       MEDIUMTEXT NULL,
  PRIMARY KEY (session_id),
  KEY idx_sessions_expires (expires)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin;
