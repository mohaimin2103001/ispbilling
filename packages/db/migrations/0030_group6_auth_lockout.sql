-- 0030_group6_auth_lockout.sql
-- 6.10 Auth lockout (5 wrong -> 15m soft lock + notify Super Admin -> 3 more -> hard lock),
-- device limit (max 5 distinct active devices on Merchant account), and login unlock helpers.

ALTER TABLE users
  ADD COLUMN IF NOT EXISTS failed_login_count integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS locked_until timestamptz,
  ADD COLUMN IF NOT EXISTS hard_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS lock_reason text;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS device_key text;

CREATE TABLE IF NOT EXISTS super_admin_notifications (
  id uuid PRIMARY KEY DEFAULT app_uuid_v7(),
  tenant_id uuid REFERENCES tenants(id) ON DELETE CASCADE,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  message text NOT NULL,
  read_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT, UPDATE ON super_admin_notifications TO isp_app;

CREATE OR REPLACE FUNCTION auth_get_lock_state(p_id uuid)
RETURNS TABLE (failed_login_count integer, locked_until timestamptz, hard_locked boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT u.failed_login_count, u.locked_until, u.hard_locked
  FROM users u WHERE u.id = p_id;
$$;

CREATE OR REPLACE FUNCTION auth_record_login_failure(p_id uuid)
RETURNS TABLE (
  failed_login_count integer,
  locked_until timestamptz,
  hard_locked boolean,
  soft_locked_now boolean,
  hard_locked_now boolean
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  v_user users%ROWTYPE;
  v_next integer;
  v_locked_until timestamptz;
  v_hard boolean;
  v_soft_now boolean := false;
  v_hard_now boolean := false;
  v_merchant RECORD;
BEGIN
  SELECT * INTO v_user FROM users WHERE id = p_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  v_next := COALESCE(v_user.failed_login_count, 0) + 1;
  v_locked_until := v_user.locked_until;
  v_hard := COALESCE(v_user.hard_locked, false);

  IF v_next = 5 AND NOT v_hard THEN
    v_locked_until := now() + interval '15 minutes';
    v_soft_now := true;
    INSERT INTO super_admin_notifications (tenant_id, user_id, kind, message)
    VALUES (v_user.tenant_id, v_user.id, 'auth_soft_lock',
      format('Account %s (%s) locked for 15 minutes after 5 failed password attempts.', v_user.email, v_user.role));
    IF v_user.role <> 'merchant' THEN
      FOR v_merchant IN SELECT id FROM users WHERE tenant_id = v_user.tenant_id AND role = 'merchant' AND active = true LOOP
        INSERT INTO employee_notifications (tenant_id, employee_id, actor_id, kind, amount_paisa, message)
        VALUES (v_user.tenant_id, v_merchant.id, v_user.id, 'auth_soft_lock', 0,
          format('%s (%s) locked 15m after 5 wrong passwords.', v_user.name, v_user.email));
      END LOOP;
    END IF;
  ELSIF v_next >= 8 THEN
    v_hard := true;
    v_hard_now := NOT COALESCE(v_user.hard_locked, false);
    INSERT INTO super_admin_notifications (tenant_id, user_id, kind, message)
    VALUES (v_user.tenant_id, v_user.id, 'auth_hard_lock',
      format('Account %s (%s) HARD LOCKED after 3 additional failed attempts. Super Admin or Merchant unlock required.', v_user.email, v_user.role));
    IF v_user.role <> 'merchant' THEN
      FOR v_merchant IN SELECT id FROM users WHERE tenant_id = v_user.tenant_id AND role = 'merchant' AND active = true LOOP
        INSERT INTO employee_notifications (tenant_id, employee_id, actor_id, kind, amount_paisa, message)
        VALUES (v_user.tenant_id, v_merchant.id, v_user.id, 'auth_hard_lock', 0,
          format('%s (%s) HARD LOCKED after repeated wrong passwords.', v_user.name, v_user.email));
      END LOOP;
    END IF;
  END IF;

  UPDATE users
  SET failed_login_count = v_next,
      locked_until = v_locked_until,
      hard_locked = v_hard,
      lock_reason = CASE WHEN v_hard THEN '8_failed_attempts' WHEN v_locked_until IS NOT NULL THEN '5_failed_attempts' ELSE lock_reason END
  WHERE id = p_id;

  RETURN QUERY SELECT v_next, v_locked_until, v_hard, v_soft_now, v_hard_now;
END;
$$;

CREATE OR REPLACE FUNCTION auth_reset_login_failures(p_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE users
  SET failed_login_count = 0, locked_until = NULL, hard_locked = false, lock_reason = NULL
  WHERE id = p_id;
$$;

CREATE OR REPLACE FUNCTION auth_unlock_user(p_id uuid)
RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE users
  SET failed_login_count = 0, locked_until = NULL, hard_locked = false, lock_reason = NULL
  WHERE id = p_id;
$$;

CREATE OR REPLACE FUNCTION auth_check_merchant_device_limit(p_user_id uuid, p_device_key text, p_limit integer DEFAULT 5)
RETURNS TABLE (allowed boolean, active_devices integer)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH active AS (
    SELECT DISTINCT COALESCE(device_key, ip_address::text || '|' || COALESCE(user_agent, '')) AS dk
    FROM sessions
    WHERE user_id = p_user_id AND expires_at > now()
  )
  SELECT
    (EXISTS (SELECT 1 FROM active WHERE dk = p_device_key) OR (SELECT COUNT(*)::int FROM active) < p_limit) AS allowed,
    (SELECT COUNT(*)::int FROM active) AS active_devices;
$$;

GRANT EXECUTE ON FUNCTION
  auth_get_lock_state(uuid),
  auth_record_login_failure(uuid),
  auth_reset_login_failures(uuid),
  auth_unlock_user(uuid),
  auth_check_merchant_device_limit(uuid, text, integer)
TO isp_app;
