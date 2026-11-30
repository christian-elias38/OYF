-- 002_profiles.sql : youth profile (Form 1), consents, assisted registration, files, drafts, references

CREATE TABLE notice_versions (
  id           BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  notice_code  VARCHAR(40) NOT NULL COMMENT 'privacy, accuracy, processing, media_use, updates, referrals, membership_obligations ...',
  version      VARCHAR(20) NOT NULL,
  language     ENUM('om','en','am') NOT NULL,
  body         MEDIUMTEXT NOT NULL,
  published_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_notice (notice_code, version, language)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Reference numbers such as OYF-YTH-2026-000123. Use:
--   INSERT INTO reference_counters (prefix, year, last_number) VALUES (?, ?, LAST_INSERT_ID(1))
--   ON DUPLICATE KEY UPDATE last_number = LAST_INSERT_ID(last_number + 1);  -- then read LAST_INSERT_ID()
CREATE TABLE reference_counters (
  prefix     VARCHAR(20) NOT NULL,
  year       SMALLINT UNSIGNED NOT NULL,
  last_number INT UNSIGNED NOT NULL DEFAULT 0,
  PRIMARY KEY (prefix, year)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Metadata only. The file itself lives in the private upload folder, never in the database or a public folder.
CREATE TABLE files (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  file_uuid          CHAR(36) NOT NULL,
  owner_entity_type  VARCHAR(40) NOT NULL COMMENT 'profile, graduate_registration, cso_application, report, content_item ...',
  owner_entity_id    BIGINT UNSIGNED NOT NULL,
  purpose            VARCHAR(60) NOT NULL COMMENT 'cv, certificate, bylaws, registration_evidence, report_evidence ...',
  original_name      VARCHAR(255) NOT NULL,
  stored_name        VARCHAR(100) NOT NULL COMMENT 'Random name on disk',
  mime_type          VARCHAR(100) NOT NULL,
  size_bytes         BIGINT UNSIGNED NOT NULL,
  sha256             CHAR(64) NOT NULL,
  scan_status        ENUM('pending','clean','infected','skipped') NOT NULL DEFAULT 'pending',
  is_private         TINYINT(1) NOT NULL DEFAULT 1,
  uploaded_by_user_id BIGINT UNSIGNED NULL,
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  deleted_at         DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_files_uuid (file_uuid),
  KEY idx_files_owner (owner_entity_type, owner_entity_id),
  CONSTRAINT fk_files_user FOREIGN KEY (uploaded_by_user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE profiles (
  id                  BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_code        VARCHAR(30) NOT NULL COMMENT 'Unique profile ID shown to people, e.g. OYF-P-2026-000123',
  reference_no        VARCHAR(30) NOT NULL COMMENT 'Registration acknowledgment reference',
  -- Identity
  full_name           VARCHAR(190) NOT NULL,
  additional_name     VARCHAR(190) NULL,
  birth_date          DATE NOT NULL COMMENT 'Always stored as Gregorian',
  birth_calendar      ENUM('ethiopian','gregorian') NOT NULL COMMENT 'Calendar the person used when entering the date',
  birth_date_entered  VARCHAR(20) NOT NULL COMMENT 'Exactly what was entered, e.g. 2003-09-14 (Ethiopian)',
  age_at_registration TINYINT UNSIGNED NOT NULL,
  sex                 ENUM('female','male','prefer_not_to_say') NULL,
  -- Location (no GPS, no house number)
  region_id           BIGINT UNSIGNED NOT NULL,
  zone_city_id        BIGINT UNSIGNED NOT NULL,
  woreda_id           BIGINT UNSIGNED NOT NULL,
  kebele_id           BIGINT UNSIGNED NOT NULL,
  locality_note       VARCHAR(255) NULL,
  -- Contact arrangement (email / personal smartphone never compulsory)
  contact_arrangement ENUM('own_phone','shared_phone','email','office_followup') NOT NULL,
  preferred_language  ENUM('om','en','am') NOT NULL,
  -- Background
  education_level     ENUM('no_formal','primary','lower_secondary','grade_12','tvet','diploma','bachelor',
                           'postgraduate_diploma','master','professional_qualification','phd','other') NOT NULL,
  activity_status     ENUM('student','employed','self_employed','unemployed_seeking','unemployed_not_seeking',
                           'volunteering','other') NOT NULL,
  skills              TEXT NULL,
  service_interests   JSON NULL,
  accessibility_support TEXT NULL,
  -- System record
  form_version        VARCHAR(20) NOT NULL,
  source              ENUM('self','assisted') NOT NULL,
  registered_office_id BIGINT UNSIGNED NULL,
  review_status       ENUM('submitted','under_review','information_needed','verified','closed') NOT NULL DEFAULT 'submitted',
  created_at          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at          DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  deleted_at          DATETIME(3) NULL COMMENT 'Soft delete; real deletion follows the approved retention rules',
  PRIMARY KEY (id),
  UNIQUE KEY uq_profiles_code (profile_code),
  UNIQUE KEY uq_profiles_reference (reference_no),
  KEY idx_profiles_location (zone_city_id, woreda_id, kebele_id),
  KEY idx_profiles_office (registered_office_id, created_at),
  KEY idx_profiles_name_birth (full_name, birth_date),
  KEY idx_profiles_status (review_status),
  CONSTRAINT fk_profiles_region FOREIGN KEY (region_id) REFERENCES locations (id),
  CONSTRAINT fk_profiles_zone FOREIGN KEY (zone_city_id) REFERENCES locations (id),
  CONSTRAINT fk_profiles_woreda FOREIGN KEY (woreda_id) REFERENCES locations (id),
  CONSTRAINT fk_profiles_kebele FOREIGN KEY (kebele_id) REFERENCES locations (id),
  CONSTRAINT fk_profiles_office FOREIGN KEY (registered_office_id) REFERENCES offices (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Deliberately NOT unique on (type, value): a shared phone must never merge two people.
CREATE TABLE profile_contacts (
  id            BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_id    BIGINT UNSIGNED NOT NULL,
  contact_type  ENUM('phone','email') NOT NULL,
  value         VARCHAR(190) NOT NULL,
  is_shared     TINYINT(1) NOT NULL DEFAULT 0,
  owner_note    VARCHAR(100) NULL COMMENT 'e.g. family phone, kebele office',
  is_primary    TINYINT(1) NOT NULL DEFAULT 0,
  verified_at   DATETIME(3) NULL,
  created_at    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_pc_profile (profile_id),
  KEY idx_pc_lookup (contact_type, value),
  CONSTRAINT fk_pc_profile FOREIGN KEY (profile_id) REFERENCES profiles (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Each declaration / permission is its own row so optional choices stay separate and unticked by default.
CREATE TABLE consents (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_id        BIGINT UNSIGNED NOT NULL,
  consent_type      ENUM('accuracy_declaration','privacy_notice','processing','updates','media_use','referrals') NOT NULL,
  granted           TINYINT(1) NOT NULL,
  notice_version_id BIGINT UNSIGNED NULL,
  recorded_via      ENUM('self','assisted','paper') NOT NULL DEFAULT 'self',
  recorded_at       DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  withdrawn_at      DATETIME(3) NULL,
  PRIMARY KEY (id),
  KEY idx_consents_profile (profile_id, consent_type),
  CONSTRAINT fk_consents_profile FOREIGN KEY (profile_id) REFERENCES profiles (id) ON DELETE CASCADE,
  CONSTRAINT fk_consents_notice FOREIGN KEY (notice_version_id) REFERENCES notice_versions (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE assisted_registrations (
  id                    BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_id            BIGINT UNSIGNED NOT NULL,
  officer_user_id       BIGINT UNSIGNED NOT NULL,
  office_id             BIGINT UNSIGNED NOT NULL,
  assisted_at           DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  confirmation_method   ENUM('read_back','entry_shown','signed_paper','thumbprint_witnessed') NOT NULL,
  reason                VARCHAR(255) NOT NULL,
  language_used         ENUM('om','en','am') NOT NULL,
  authorization_recorded TINYINT(1) NOT NULL DEFAULT 0,
  acknowledgment_issued_at DATETIME(3) NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_assisted_profile (profile_id),
  KEY idx_assisted_office (office_id, assisted_at),
  CONSTRAINT fk_ar_profile FOREIGN KEY (profile_id) REFERENCES profiles (id),
  CONSTRAINT fk_ar_officer FOREIGN KEY (officer_user_id) REFERENCES users (id),
  CONSTRAINT fk_ar_office FOREIGN KEY (office_id) REFERENCES offices (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE profile_history (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_id         BIGINT UNSIGNED NOT NULL,
  changed_by_user_id BIGINT UNSIGNED NULL,
  change_type        ENUM('created','updated','correction_requested','correction_applied','status_changed','merged') NOT NULL,
  changes            JSON NULL COMMENT 'Old/new values of changed fields',
  reason             VARCHAR(500) NULL,
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_ph_profile (profile_id, created_at),
  CONSTRAINT fk_ph_profile FOREIGN KEY (profile_id) REFERENCES profiles (id) ON DELETE CASCADE,
  CONSTRAINT fk_ph_user FOREIGN KEY (changed_by_user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Possible duplicates are FLAGGED for a human, never merged automatically.
CREATE TABLE duplicate_flags (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  profile_id         BIGINT UNSIGNED NOT NULL,
  matched_profile_id BIGINT UNSIGNED NOT NULL,
  reasons            JSON NOT NULL COMMENT 'e.g. ["same_name_birthdate","shared_phone"]',
  status             ENUM('open','confirmed_duplicate','not_duplicate') NOT NULL DEFAULT 'open',
  reviewed_by        BIGINT UNSIGNED NULL,
  reviewed_at        DATETIME(3) NULL,
  note               VARCHAR(500) NULL,
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_dup_pair (profile_id, matched_profile_id),
  KEY idx_dup_status (status),
  CONSTRAINT fk_dup_profile FOREIGN KEY (profile_id) REFERENCES profiles (id) ON DELETE CASCADE,
  CONSTRAINT fk_dup_matched FOREIGN KEY (matched_profile_id) REFERENCES profiles (id) ON DELETE CASCADE,
  CONSTRAINT fk_dup_reviewer FOREIGN KEY (reviewed_by) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- One generic history table for every workflow (profiles, graduates, CSO, volunteers, membership, inquiries ...)
CREATE TABLE status_history (
  id                 BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  entity_type        VARCHAR(40) NOT NULL,
  entity_id          BIGINT UNSIGNED NOT NULL,
  from_status        VARCHAR(40) NULL,
  to_status          VARCHAR(40) NOT NULL,
  changed_by_user_id BIGINT UNSIGNED NULL,
  note               VARCHAR(500) NULL,
  created_at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  KEY idx_sh_entity (entity_type, entity_id, created_at),
  CONSTRAINT fk_sh_user FOREIGN KEY (changed_by_user_id) REFERENCES users (id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Saved drafts (signed-in users, or anonymous with a resume token whose hash is stored here).
CREATE TABLE drafts (
  id                BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  user_id           BIGINT UNSIGNED NULL,
  form_code         VARCHAR(30) NOT NULL,
  resume_token_hash CHAR(64) NULL,
  data              JSON NOT NULL,
  expires_at        DATETIME(3) NOT NULL,
  created_at        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (id),
  UNIQUE KEY uq_drafts_token (resume_token_hash),
  KEY idx_drafts_user (user_id, form_code),
  KEY idx_drafts_expires (expires_at),
  CONSTRAINT fk_drafts_user FOREIGN KEY (user_id) REFERENCES users (id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Retried submissions (flaky connections / PWA) return the first result instead of creating duplicates.
CREATE TABLE idempotency_keys (
  id              BIGINT UNSIGNED NOT NULL AUTO_INCREMENT,
  scope           VARCHAR(80) NOT NULL COMMENT 'e.g. POST /api/profiles',
  key_hash        CHAR(64) NOT NULL,
  request_hash    CHAR(64) NOT NULL,
  state           ENUM('in_progress','completed') NOT NULL DEFAULT 'in_progress',
  response_status SMALLINT UNSIGNED NULL,
  response_body   JSON NULL,
  created_at      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  expires_at      DATETIME(3) NOT NULL,
  PRIMARY KEY (id),
  UNIQUE KEY uq_idem (scope, key_hash),
  KEY idx_idem_expires (expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- Now that profiles exist, link accounts and activation tokens to them.
ALTER TABLE users ADD CONSTRAINT fk_users_profile FOREIGN KEY (profile_id) REFERENCES profiles (id);
ALTER TABLE account_tokens ADD CONSTRAINT fk_at_profile FOREIGN KEY (profile_id) REFERENCES profiles (id) ON DELETE CASCADE;
