-- 0034_remote_tunnel_consent_proof.sql
-- Customer must prove identity (PPPoE password) before receiving the agent token.
-- Counts password attempts per session so short passwords cannot be brute-forced.

ALTER TABLE remote_router_sessions
  ADD COLUMN IF NOT EXISTS verify_attempts int NOT NULL DEFAULT 0;
