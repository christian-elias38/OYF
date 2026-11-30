-- 006_session_user_id.sql : track user_id on sessions for targeted session revocation
ALTER TABLE sessions
  ADD COLUMN user_id BIGINT UNSIGNED NULL AFTER session_id,
  ADD KEY idx_sessions_user (user_id);
