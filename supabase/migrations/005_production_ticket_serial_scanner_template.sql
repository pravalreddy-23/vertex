-- Pending production backend correction. Migration 001 remains unchanged.

BEGIN;

ALTER TABLE public.tickets
  ADD COLUMN IF NOT EXISTS serial_number bigint;

ALTER TABLE public.scan_logs
  ADD COLUMN IF NOT EXISTS scanner_link_id uuid,
  ALTER COLUMN staff_user_id DROP NOT NULL;

CREATE TABLE IF NOT EXISTS public.ticket_templates (
  event_id uuid PRIMARY KEY REFERENCES public.events (id) ON DELETE CASCADE,
  artwork_path text,
  artwork_width integer CHECK (artwork_width IS NULL OR artwork_width > 0),
  artwork_height integer CHECK (artwork_height IS NULL OR artwork_height > 0),
  artwork_fit text NOT NULL DEFAULT 'contain' CHECK (artwork_fit IN ('contain', 'cover')),
  export_resolution integer NOT NULL DEFAULT 1920 CHECK (export_resolution IN (1920, 3840)),
  qr_placement jsonb NOT NULL DEFAULT '{"x":0.78,"y":0.58,"size":0.42,"background":true}'::jsonb,
  serial_placement jsonb NOT NULL DEFAULT '{"x":0.08,"y":0.56,"fontSize":24,"color":"#111111","fontWeight":600,"alignment":"left","letterSpacing":1,"prefix":true,"background":false}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.scanner_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  label text CHECK (label IS NULL OR btrim(label) <> ''),
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_by uuid REFERENCES public.profiles (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  exchange_window_started_at timestamptz,
  exchanges_in_window smallint NOT NULL DEFAULT 0 CHECK (exchanges_in_window BETWEEN 0 AND 20),
  CONSTRAINT scanner_links_id_event_unique UNIQUE (id, event_id),
  CONSTRAINT scanner_links_expiry_valid CHECK (expires_at > created_at)
);

CREATE TABLE IF NOT EXISTS public.scanner_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  scanner_link_id uuid NOT NULL REFERENCES public.scanner_links (id) ON DELETE CASCADE,
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  session_hash bytea NOT NULL UNIQUE CHECK (octet_length(session_hash) = 32),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  rate_window_started_at timestamptz,
  requests_in_window smallint NOT NULL DEFAULT 0 CHECK (requests_in_window BETWEEN 0 AND 121),
  CONSTRAINT scanner_sessions_link_event_fk
    FOREIGN KEY (scanner_link_id, event_id)
    REFERENCES public.scanner_links (id, event_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS scanner_links_event_expiry_idx
  ON public.scanner_links (event_id, expires_at)
  WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS scanner_sessions_link_expiry_idx
  ON public.scanner_sessions (scanner_link_id, expires_at)
  WHERE revoked_at IS NULL;

ALTER TABLE public.tickets
  ADD COLUMN IF NOT EXISTS scanner_link_id uuid
    REFERENCES public.scanner_links (id) ON DELETE RESTRICT;
ALTER TABLE public.tickets
  ADD CONSTRAINT tickets_scanner_link_event_fk
    FOREIGN KEY (scanner_link_id, event_id)
    REFERENCES public.scanner_links (id, event_id) ON DELETE RESTRICT;

ALTER TABLE public.scan_logs
  ADD CONSTRAINT scan_logs_scanner_link_fk
  FOREIGN KEY (scanner_link_id) REFERENCES public.scanner_links (id) ON DELETE RESTRICT;
ALTER TABLE public.scan_logs
  ADD CONSTRAINT scan_logs_scanner_link_event_fk
  FOREIGN KEY (scanner_link_id, event_id)
  REFERENCES public.scanner_links (id, event_id) ON DELETE RESTRICT;

ALTER TABLE public.scan_logs
  ALTER COLUMN result TYPE text USING result::text,
  ADD CONSTRAINT scan_logs_result_valid
    CHECK (result IN ('APPROVED', 'ALREADY_USED', 'INVALID', 'REVOKED', 'ENTRY_CLOSED', 'RATE_LIMITED'));

ALTER TABLE public.scan_logs
  ADD CONSTRAINT scan_logs_authorization_source_check CHECK (
    (staff_user_id IS NOT NULL AND scanner_link_id IS NULL)
    OR (staff_user_id IS NULL AND scanner_link_id IS NOT NULL)
  );

ALTER TABLE public.tickets
  DROP CONSTRAINT IF EXISTS tickets_status_timestamps_consistent;

ALTER TABLE public.tickets
  ADD CONSTRAINT tickets_status_timestamps_consistent CHECK (
    (status = 'GENERATED'
      AND sold_at IS NULL AND used_at IS NULL AND revoked_at IS NULL
      AND redeemed_by_staff_id IS NULL AND scanner_link_id IS NULL)
    OR
    (status = 'SOLD'
      AND sold_at IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL
      AND redeemed_by_staff_id IS NULL AND scanner_link_id IS NULL)
    OR
    (status = 'USED'
      AND used_at IS NOT NULL AND revoked_at IS NULL
      AND ((redeemed_by_staff_id IS NOT NULL AND scanner_link_id IS NULL)
        OR (redeemed_by_staff_id IS NULL AND scanner_link_id IS NOT NULL)))
    OR
    (status = 'REVOKED'
      AND revoked_at IS NOT NULL AND used_at IS NULL
      AND redeemed_by_staff_id IS NULL AND scanner_link_id IS NULL)
  );

WITH current_max AS (
  SELECT event_id, COALESCE(MAX(serial_number), 0) + 1 AS next_serial
  FROM public.tickets
  GROUP BY event_id
),
unassigned AS (
  SELECT ticket.id,
         COALESCE(current_max.next_serial, 1)
           + row_number() OVER (
               PARTITION BY ticket.event_id
               ORDER BY ticket.generated_at, ticket.public_ticket_id, ticket.id
             ) - 1 AS assigned_serial
  FROM public.tickets AS ticket
  LEFT JOIN current_max ON current_max.event_id = ticket.event_id
  WHERE ticket.serial_number IS NULL
)
UPDATE public.tickets AS ticket
SET serial_number = unassigned.assigned_serial
FROM unassigned
WHERE ticket.id = unassigned.id;

ALTER TABLE public.tickets
  ALTER COLUMN serial_number SET NOT NULL,
  ADD CONSTRAINT tickets_serial_positive CHECK (serial_number > 0);

CREATE UNIQUE INDEX IF NOT EXISTS tickets_event_serial_unique
  ON public.tickets (event_id, serial_number);

CREATE FUNCTION public.assign_ticket_serial_number()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF NEW.serial_number IS NULL THEN
    PERFORM 1
    FROM public.events AS event
    WHERE event.id = NEW.event_id
    FOR UPDATE;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
    END IF;

    SELECT COALESCE(max(ticket.serial_number), 0) + 1
    INTO NEW.serial_number
    FROM public.tickets AS ticket
    WHERE ticket.event_id = NEW.event_id;
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.assign_ticket_serial_number() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.assign_ticket_serial_number()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assign_ticket_serial_number() TO service_role;

CREATE TRIGGER tickets_assign_serial_number
  BEFORE INSERT ON public.tickets
  FOR EACH ROW
  EXECUTE FUNCTION public.assign_ticket_serial_number();

ALTER TABLE public.ticket_templates ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scanner_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scanner_sessions ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.ticket_templates, public.scanner_links, public.scanner_sessions
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.ticket_templates, public.scanner_links, public.scanner_sessions
  TO service_role;

INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
VALUES (
  'vertex-ticket-artwork',
  'vertex-ticket-artwork',
  false,
  10485760,
  ARRAY['image/png', 'image/jpeg', 'image/webp']
)
ON CONFLICT (id) DO UPDATE
SET name = EXCLUDED.name,
    public = false,
    file_size_limit = EXCLUDED.file_size_limit,
    allowed_mime_types = EXCLUDED.allowed_mime_types;

CREATE FUNCTION vertex_private.can_manage_ticket_artwork(p_event_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
     AND vertex_private.has_event_role(p_event_id, 'ADMIN'::public.event_member_role);
$function$;

ALTER FUNCTION vertex_private.can_manage_ticket_artwork(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION vertex_private.can_manage_ticket_artwork(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION vertex_private.can_manage_ticket_artwork(uuid)
  TO authenticated;

CREATE POLICY ticket_artwork_admin_select
  ON storage.objects FOR SELECT TO authenticated
  USING (
    bucket_id = 'vertex-ticket-artwork'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN vertex_private.can_manage_ticket_artwork((storage.foldername(name))[1]::uuid)
      ELSE false
    END
  );
CREATE POLICY ticket_artwork_admin_insert
  ON storage.objects FOR INSERT TO authenticated
  WITH CHECK (
    bucket_id = 'vertex-ticket-artwork'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN vertex_private.can_manage_ticket_artwork((storage.foldername(name))[1]::uuid)
      ELSE false
    END
  );
CREATE POLICY ticket_artwork_admin_update
  ON storage.objects FOR UPDATE TO authenticated
  USING (
    bucket_id = 'vertex-ticket-artwork'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN vertex_private.can_manage_ticket_artwork((storage.foldername(name))[1]::uuid)
      ELSE false
    END
  )
  WITH CHECK (
    bucket_id = 'vertex-ticket-artwork'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN vertex_private.can_manage_ticket_artwork((storage.foldername(name))[1]::uuid)
      ELSE false
    END
  );
CREATE POLICY ticket_artwork_admin_delete
  ON storage.objects FOR DELETE TO authenticated
  USING (
    bucket_id = 'vertex-ticket-artwork'
    AND CASE
      WHEN (storage.foldername(name))[1] ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      THEN vertex_private.can_manage_ticket_artwork((storage.foldername(name))[1]::uuid)
      ELSE false
    END
  );

-- Direct browser access is denied. AAL2 Edge Functions use the service role.
COMMENT ON TABLE public.scanner_links IS
  'Private staff scanner authorization. Only SHA-256 token hashes are stored.';
COMMENT ON TABLE public.scanner_sessions IS
  'Short-lived restricted scanner sessions. Only SHA-256 session hashes are stored.';

CREATE OR REPLACE FUNCTION public.admin_create_ticket_batch_atomic(
  p_event_id uuid,
  p_tickets jsonb
)
RETURNS TABLE (
  batch_id uuid,
  batch_number integer,
  generated_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_ticket record;
  v_batch_id uuid;
  v_batch_number integer;
  v_generated_at timestamptz;
  v_quantity integer;
  v_next_serial bigint;
  v_ordinal integer := 0;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_event_id IS NULL OR p_tickets IS NULL
     OR jsonb_typeof(p_tickets) <> 'array'
     OR jsonb_array_length(p_tickets) < 1
     OR jsonb_array_length(p_tickets) > 500 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid ticket batch';
  END IF;

  PERFORM 1 FROM public.events AS event
  WHERE event.id = p_event_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_tickets) AS item(
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text
    )
    WHERE item.public_ticket_id IS NULL OR btrim(item.public_ticket_id) = ''
       OR item.qr_payload_ciphertext IS NULL
       OR item.qr_token_hash IS NULL OR item.qr_token_hash !~ '^[0-9a-f]{64}$'
       OR CASE
         WHEN item.qr_payload_ciphertext ~ '^[A-Za-z0-9+/]+={0,2}$'
          AND length(item.qr_payload_ciphertext) >= 40
          AND length(item.qr_payload_ciphertext) % 4 = 0
         THEN octet_length(decode(item.qr_payload_ciphertext, 'base64')) < 29
           OR get_byte(decode(item.qr_payload_ciphertext, 'base64'), 0) <> 1
         ELSE true
       END
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid generated ticket data';
  END IF;

  IF (
    SELECT count(*) <> count(DISTINCT item.public_ticket_id)
    FROM jsonb_to_recordset(p_tickets) AS item(
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text
    )
  ) OR (
    SELECT count(*) <> count(DISTINCT item.qr_token_hash)
    FROM jsonb_to_recordset(p_tickets) AS item(
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Duplicate ticket ID or QR hash in batch';
  END IF;

  SELECT count(*)::integer INTO v_quantity FROM jsonb_array_elements(p_tickets);
  SELECT COALESCE(max(batch.batch_number), 0) + 1 INTO v_batch_number
  FROM public.ticket_batches AS batch
  WHERE batch.event_id = p_event_id;
  SELECT COALESCE(max(ticket.serial_number), 0) + 1 INTO v_next_serial
  FROM public.tickets AS ticket
  WHERE ticket.event_id = p_event_id;
  v_generated_at := clock_timestamp();

  INSERT INTO public.ticket_batches (event_id, batch_number, quantity)
  VALUES (p_event_id, v_batch_number, v_quantity)
  RETURNING id INTO v_batch_id;

  FOR v_ticket IN
    SELECT item.public_ticket_id,
           item.qr_payload_ciphertext,
           item.qr_token_hash
    FROM jsonb_to_recordset(p_tickets) AS item(
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text
    )
    ORDER BY item.public_ticket_id
  LOOP
    v_ordinal := v_ordinal + 1;
    INSERT INTO public.tickets (
      public_ticket_id,
      serial_number,
      event_id,
      batch_id,
      qr_payload_ciphertext,
      qr_token_hash,
      status,
      generated_at
    )
    VALUES (
      v_ticket.public_ticket_id,
      v_next_serial + v_ordinal - 1,
      p_event_id,
      v_batch_id,
      decode(v_ticket.qr_payload_ciphertext, 'base64'),
      decode(v_ticket.qr_token_hash, 'hex'),
      'GENERATED',
      v_generated_at
    );
  END LOOP;

  RETURN QUERY SELECT v_batch_id, v_batch_number, v_generated_at;
END;
$function$;

ALTER FUNCTION public.admin_create_ticket_batch_atomic(uuid, jsonb) OWNER TO postgres;

CREATE FUNCTION public.exchange_scanner_link_session(
  p_link_token_hash bytea,
  p_session_hash bytea
)
RETURNS TABLE (
  scanner_link_id uuid,
  event_id uuid,
  expires_at timestamptz,
  rate_limited boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_link public.scanner_links%ROWTYPE;
  v_now timestamptz;
  v_session_expiry timestamptz;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_link_token_hash IS NULL OR octet_length(p_link_token_hash) <> 32
     OR p_session_hash IS NULL OR octet_length(p_session_hash) <> 32 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid scanner credentials';
  END IF;

  SELECT link.* INTO v_link
  FROM public.scanner_links AS link
  WHERE link.token_hash = p_link_token_hash
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Scanner access unavailable';
  END IF;

  v_now := clock_timestamp();
  IF v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Scanner access unavailable';
  END IF;

  IF v_link.exchange_window_started_at IS NULL
     OR v_now >= v_link.exchange_window_started_at + interval '1 hour' THEN
    UPDATE public.scanner_links
    SET exchange_window_started_at = v_now,
        exchanges_in_window = 1
    WHERE id = v_link.id;
  ELSIF v_link.exchanges_in_window >= 20 THEN
    RETURN QUERY SELECT v_link.id, v_link.event_id, NULL::timestamptz, true;
    RETURN;
  ELSE
    UPDATE public.scanner_links
    SET exchanges_in_window = exchanges_in_window + 1
    WHERE id = v_link.id;
  END IF;

  v_session_expiry := LEAST(v_now + interval '12 hours', v_link.expires_at);
  INSERT INTO public.scanner_sessions (
    scanner_link_id, event_id, session_hash, expires_at
  )
  VALUES (
    v_link.id, v_link.event_id, p_session_hash, v_session_expiry
  );

  RETURN QUERY SELECT v_link.id, v_link.event_id, v_session_expiry, false;
END;
$function$;

ALTER FUNCTION public.exchange_scanner_link_session(bytea, bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.exchange_scanner_link_session(bytea, bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.exchange_scanner_link_session(bytea, bytea)
  TO service_role;

CREATE FUNCTION public.redeem_ticket_with_scanner_session(
  p_session_hash bytea,
  p_qr_token_hash bytea
)
RETURNS TABLE (
  result text,
  serial_number bigint,
  scanned_at timestamptz,
  original_scan_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_session public.scanner_sessions%ROWTYPE;
  v_link public.scanner_links%ROWTYPE;
  v_ticket public.tickets%ROWTYPE;
  v_result text;
  v_scanned_at timestamptz;
  v_entry_open boolean := false;
  v_ticket_found boolean := false;
  v_request_count integer;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_session_hash IS NULL OR octet_length(p_session_hash) <> 32
     OR p_qr_token_hash IS NULL OR octet_length(p_qr_token_hash) <> 32 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid scanner request';
  END IF;

  SELECT session.* INTO v_session
  FROM public.scanner_sessions AS session
  WHERE session.session_hash = p_session_hash
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Scanner access unavailable';
  END IF;
  IF v_session.revoked_at IS NOT NULL OR v_session.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Scanner access unavailable';
  END IF;

  SELECT link.* INTO v_link
  FROM public.scanner_links AS link
  WHERE link.id = v_session.scanner_link_id
    AND link.event_id = v_session.event_id
  FOR SHARE;
  IF NOT FOUND OR v_link.revoked_at IS NOT NULL
     OR v_link.expires_at <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Scanner access unavailable';
  END IF;

  SELECT event.is_active AND event.entry_enabled INTO v_entry_open
  FROM public.events AS event
  WHERE event.id = v_session.event_id
  FOR SHARE;
  IF NOT FOUND THEN
    v_entry_open := false;
  END IF;

  IF v_entry_open THEN
    SELECT ticket.* INTO v_ticket
    FROM public.tickets AS ticket
    WHERE ticket.event_id = v_session.event_id
      AND ticket.qr_token_hash = p_qr_token_hash
    FOR UPDATE;
    v_ticket_found := FOUND;
  END IF;

  v_scanned_at := clock_timestamp();
  IF v_ticket_found THEN
    v_scanned_at := GREATEST(
      v_scanned_at,
      v_ticket.generated_at,
      COALESCE(v_ticket.sold_at, v_ticket.generated_at),
      CASE WHEN v_ticket.status = 'USED' THEN v_ticket.used_at ELSE v_ticket.generated_at END
    );
  END IF;

  IF v_session.revoked_at IS NOT NULL OR v_session.expires_at <= v_scanned_at
     OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_scanned_at THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Scanner access unavailable';
  END IF;

  IF v_session.rate_window_started_at IS NULL
     OR v_scanned_at >= v_session.rate_window_started_at + interval '1 minute' THEN
    v_request_count := 1;
    UPDATE public.scanner_sessions
    SET rate_window_started_at = v_scanned_at,
        requests_in_window = 1
    WHERE id = v_session.id;
  ELSE
    v_request_count := v_session.requests_in_window + 1;
    UPDATE public.scanner_sessions
    SET requests_in_window = LEAST(v_request_count, 121)
    WHERE id = v_session.id;
  END IF;

  IF v_request_count > 120 THEN
    v_result := 'RATE_LIMITED';
  ELSIF NOT v_entry_open THEN
    v_result := 'ENTRY_CLOSED';
  ELSIF NOT v_ticket_found THEN
    v_result := 'INVALID';
  ELSIF v_ticket.status = 'REVOKED' THEN
    v_result := 'REVOKED';
  ELSIF v_ticket.status = 'USED' THEN
    v_result := 'ALREADY_USED';
  ELSIF v_ticket.status IN ('GENERATED', 'SOLD') THEN
    UPDATE public.tickets
    SET status = 'USED',
        used_at = v_scanned_at,
        redeemed_by_staff_id = NULL,
        scanner_link_id = v_session.scanner_link_id
    WHERE id = v_ticket.id
      AND status IN ('GENERATED', 'SOLD')
      AND used_at IS NULL
      AND v_scanned_at >= generated_at
      AND (sold_at IS NULL OR v_scanned_at >= sold_at);
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'Ticket state changed during redemption';
    END IF;
    v_result := 'APPROVED';
  ELSE
    v_result := 'INVALID';
  END IF;

  INSERT INTO public.scan_logs (
    event_id, ticket_id, staff_user_id, scanner_link_id, result, scanned_at
  )
  VALUES (
    v_session.event_id,
    v_ticket.id,
    NULL,
    v_session.scanner_link_id,
    v_result::text,
    v_scanned_at
  );

  RETURN QUERY
  SELECT v_result::text,
         CASE WHEN v_result = 'INVALID' AND v_ticket.id IS NULL THEN NULL ELSE v_ticket.serial_number END,
         v_scanned_at,
         CASE WHEN v_result = 'ALREADY_USED' THEN v_ticket.used_at ELSE NULL END;
END;
$function$;

ALTER FUNCTION public.redeem_ticket_with_scanner_session(bytea, bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_ticket_with_scanner_session(bytea, bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_ticket_with_scanner_session(bytea, bytea)
  TO service_role;

CREATE OR REPLACE FUNCTION public.redeem_ticket(
  p_event_id uuid,
  p_qr_token_hash bytea
)
RETURNS TABLE (
  scan_id uuid,
  result public.scan_result,
  public_ticket_id text,
  status public.ticket_status,
  scanned_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_staff_id uuid := (SELECT auth.uid());
  v_ticket_id uuid;
  v_public_ticket_id text;
  v_ticket_status public.ticket_status;
  v_generated_at timestamptz;
  v_sold_at timestamptz;
  v_result public.scan_result;
  v_scan_id uuid;
  v_scanned_at timestamptz;
BEGIN
  IF v_staff_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Authentication required';
  END IF;
  IF COALESCE((SELECT auth.jwt() ->> 'aal'), '') <> 'aal2' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'AAL2 authentication required';
  END IF;
  IF p_event_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;
  IF NOT (
    vertex_private.has_event_role(p_event_id, 'ADMIN'::public.event_member_role)
    OR vertex_private.has_event_role(p_event_id, 'SCANNER'::public.event_member_role)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'User is not assigned to this event';
  END IF;

  PERFORM 1
  FROM public.events AS event
  WHERE event.id = p_event_id
    AND event.is_active
    AND event.entry_enabled
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event entry is not enabled';
  END IF;

  IF p_qr_token_hash IS NOT NULL AND octet_length(p_qr_token_hash) = 32 THEN
    SELECT ticket.id, ticket.public_ticket_id, ticket.status, ticket.generated_at, ticket.sold_at
      INTO v_ticket_id, v_public_ticket_id, v_ticket_status, v_generated_at, v_sold_at
    FROM public.tickets AS ticket
    WHERE ticket.event_id = p_event_id
      AND ticket.qr_token_hash = p_qr_token_hash
    FOR UPDATE;

    IF FOUND THEN
      v_scanned_at := GREATEST(
        clock_timestamp(),
        v_generated_at,
        COALESCE(v_sold_at, v_generated_at)
      );
      IF v_ticket_status IN ('GENERATED', 'SOLD') THEN
        UPDATE public.tickets AS ticket
        SET status = 'USED',
            used_at = v_scanned_at,
            redeemed_by_staff_id = v_staff_id,
            scanner_link_id = NULL
        WHERE ticket.id = v_ticket_id
          AND ticket.status IN ('GENERATED', 'SOLD')
          AND ticket.used_at IS NULL
          AND v_scanned_at >= ticket.generated_at
          AND (ticket.sold_at IS NULL OR v_scanned_at >= ticket.sold_at)
        RETURNING ticket.id, ticket.public_ticket_id, ticket.status
          INTO v_ticket_id, v_public_ticket_id, v_ticket_status;
        IF NOT FOUND THEN
          RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'Ticket state changed during redemption';
        END IF;
        v_result := 'APPROVED';
      ELSIF v_ticket_status = 'USED' THEN
        v_result := 'ALREADY_USED';
      ELSIF v_ticket_status = 'REVOKED' THEN
        v_result := 'REVOKED';
      ELSE
        v_result := 'INVALID';
      END IF;
    ELSE
      v_scanned_at := clock_timestamp();
      v_result := 'INVALID';
    END IF;
  ELSE
    v_scanned_at := clock_timestamp();
    v_result := 'INVALID';
  END IF;

  INSERT INTO public.scan_logs (event_id, ticket_id, staff_user_id, scanner_link_id, result, scanned_at)
  VALUES (p_event_id, v_ticket_id, v_staff_id, NULL, v_result::text, v_scanned_at)
  RETURNING public.scan_logs.scan_id INTO v_scan_id;

  RETURN QUERY SELECT v_scan_id, v_result, v_public_ticket_id, v_ticket_status, v_scanned_at;
END;
$function$;

ALTER FUNCTION public.redeem_ticket(uuid, bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_ticket(uuid, bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_ticket(uuid, bytea)
  TO authenticated;

DROP FUNCTION public.redeem_ticket_aal2(uuid, bytea);

CREATE FUNCTION public.redeem_ticket_aal2(
  p_event_id uuid,
  p_qr_token_hash bytea
)
RETURNS TABLE (
  scan_id uuid,
  result public.scan_result,
  public_ticket_id text,
  serial_number bigint,
  status public.ticket_status,
  scanned_at timestamptz
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT scan.scan_id,
         scan.result,
         scan.public_ticket_id,
         ticket.serial_number,
         scan.status,
         scan.scanned_at
  FROM public.redeem_ticket(p_event_id, p_qr_token_hash) AS scan
  LEFT JOIN public.tickets AS ticket
    ON ticket.event_id = p_event_id
   AND ticket.public_ticket_id = scan.public_ticket_id;
$function$;

ALTER FUNCTION public.redeem_ticket_aal2(uuid, bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_ticket_aal2(uuid, bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_ticket_aal2(uuid, bytea)
  TO authenticated;

GRANT SELECT (serial_number) ON public.tickets TO authenticated;

COMMIT;
