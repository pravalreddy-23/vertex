BEGIN;

CREATE TABLE public.organizer_links (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
  label text CHECK (label IS NULL OR btrim(label) <> ''),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  exchange_window_started_at timestamptz,
  exchanges_in_window smallint NOT NULL DEFAULT 0 CHECK (exchanges_in_window BETWEEN 0 AND 20),
  CONSTRAINT organizer_links_expiry_valid CHECK (expires_at > created_at),
  CONSTRAINT organizer_links_id_event_unique UNIQUE (id, event_id)
);

CREATE TABLE public.organizer_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organizer_link_id uuid NOT NULL,
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  session_hash bytea NOT NULL UNIQUE CHECK (octet_length(session_hash) = 32),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT organizer_sessions_link_event_fk
    FOREIGN KEY (organizer_link_id, event_id)
    REFERENCES public.organizer_links (id, event_id) ON DELETE CASCADE
);

CREATE TABLE public.ticket_serial_counters (
  event_id uuid PRIMARY KEY REFERENCES public.events (id) ON DELETE RESTRICT,
  next_serial bigint NOT NULL CHECK (next_serial > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO public.ticket_serial_counters (event_id, next_serial)
SELECT event.id, COALESCE(MAX(ticket.serial_number), 0) + 1
FROM public.events AS event
LEFT JOIN public.tickets AS ticket ON ticket.event_id = event.id
GROUP BY event.id
ON CONFLICT (event_id) DO NOTHING;

CREATE TABLE public.ticket_generation_requests (
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  request_id uuid NOT NULL,
  batch_id uuid NOT NULL,
  quantity integer NOT NULL CHECK (quantity BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (event_id, request_id),
  CONSTRAINT ticket_generation_requests_batch_event_fk
    FOREIGN KEY (batch_id, event_id)
    REFERENCES public.ticket_batches (id, event_id) ON DELETE RESTRICT
);

CREATE INDEX organizer_links_event_expiry_idx
  ON public.organizer_links (event_id, expires_at)
  WHERE revoked_at IS NULL;
CREATE INDEX organizer_sessions_link_expiry_idx
  ON public.organizer_sessions (organizer_link_id, expires_at)
  WHERE revoked_at IS NULL;

ALTER TABLE public.organizer_links ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.organizer_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_serial_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_generation_requests ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.organizer_links, public.organizer_sessions,
  public.ticket_serial_counters, public.ticket_generation_requests
  FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.organizer_links, public.organizer_sessions,
  public.ticket_serial_counters, public.ticket_generation_requests
  TO service_role;

CREATE OR REPLACE FUNCTION public.assign_ticket_serial_number()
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

    INSERT INTO public.ticket_serial_counters (event_id, next_serial)
    VALUES (NEW.event_id, 1)
    ON CONFLICT (event_id) DO NOTHING;

    UPDATE public.ticket_serial_counters
    SET next_serial = next_serial + 1,
        updated_at = clock_timestamp()
    WHERE event_id = NEW.event_id
    RETURNING next_serial - 1 INTO NEW.serial_number;
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.assign_ticket_serial_number() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.assign_ticket_serial_number()
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.assign_ticket_serial_number() TO service_role;

CREATE FUNCTION public.exchange_organizer_link_session(
  p_link_token_hash bytea,
  p_session_hash bytea
)
RETURNS TABLE (
  organizer_link_id uuid,
  event_id uuid,
  expires_at timestamptz,
  rate_limited boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_link public.organizer_links%ROWTYPE;
  v_now timestamptz;
  v_session_expiry timestamptz;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_link_token_hash IS NULL OR octet_length(p_link_token_hash) <> 32
     OR p_session_hash IS NULL OR octet_length(p_session_hash) <> 32 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid organizer credentials';
  END IF;

  SELECT link.* INTO v_link
  FROM public.organizer_links AS link
  WHERE link.token_hash = p_link_token_hash
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  v_now := clock_timestamp();
  IF v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  IF v_link.exchange_window_started_at IS NULL
     OR v_now >= v_link.exchange_window_started_at + interval '1 hour' THEN
    UPDATE public.organizer_links
    SET exchange_window_started_at = v_now,
        exchanges_in_window = 1
    WHERE id = v_link.id;
  ELSIF v_link.exchanges_in_window >= 20 THEN
    RETURN QUERY SELECT v_link.id, v_link.event_id, NULL::timestamptz, true;
    RETURN;
  ELSE
    UPDATE public.organizer_links
    SET exchanges_in_window = exchanges_in_window + 1
    WHERE id = v_link.id;
  END IF;

  v_session_expiry := LEAST(v_now + interval '12 hours', v_link.expires_at);
  INSERT INTO public.organizer_sessions (
    organizer_link_id, event_id, session_hash, expires_at
  )
  VALUES (
    v_link.id, v_link.event_id, p_session_hash, v_session_expiry
  );
  RETURN QUERY SELECT v_link.id, v_link.event_id, v_session_expiry, false;
END;
$function$;

ALTER FUNCTION public.exchange_organizer_link_session(bytea, bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.exchange_organizer_link_session(bytea, bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.exchange_organizer_link_session(bytea, bytea)
  TO service_role;

CREATE FUNCTION public.get_organizer_session_context(p_session_hash bytea)
RETURNS TABLE (organizer_link_id uuid, event_id uuid, session_id uuid)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_session_hash IS NULL OR octet_length(p_session_hash) <> 32 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid organizer session';
  END IF;

  RETURN QUERY
  SELECT session.organizer_link_id, session.event_id, session.id
  FROM public.organizer_sessions AS session
  JOIN public.organizer_links AS link
    ON link.id = session.organizer_link_id
   AND link.event_id = session.event_id
  WHERE session.session_hash = p_session_hash
    AND session.revoked_at IS NULL
    AND session.expires_at > clock_timestamp()
    AND link.revoked_at IS NULL
    AND link.expires_at > clock_timestamp();
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;
END;
$function$;

ALTER FUNCTION public.get_organizer_session_context(bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_organizer_session_context(bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_organizer_session_context(bytea)
  TO service_role;

CREATE FUNCTION public.organizer_generate_ticket_batch_atomic(
  p_event_id uuid,
  p_session_hash bytea,
  p_request_id uuid,
  p_tickets jsonb
)
RETURNS TABLE (
  batch_id uuid,
  batch_number integer,
  generated_at timestamptz,
  quantity integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_session public.organizer_sessions%ROWTYPE;
  v_link public.organizer_links%ROWTYPE;
  v_existing public.ticket_generation_requests%ROWTYPE;
  v_ticket record;
  v_event_active boolean;
  v_now timestamptz;
  v_quantity integer;
  v_batch_id uuid;
  v_batch_number integer;
  v_generated_at timestamptz;
  v_first_serial bigint;
  v_ordinal integer := 0;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_event_id IS NULL OR p_session_hash IS NULL OR octet_length(p_session_hash) <> 32
     OR p_request_id IS NULL OR p_tickets IS NULL
     OR jsonb_typeof(p_tickets) <> 'array'
     OR jsonb_array_length(p_tickets) < 1
     OR jsonb_array_length(p_tickets) > 500 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid ticket batch';
  END IF;

  SELECT session.* INTO v_session
  FROM public.organizer_sessions AS session
  WHERE session.session_hash = p_session_hash
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  SELECT link.* INTO v_link
  FROM public.organizer_links AS link
  WHERE link.id = v_session.organizer_link_id
    AND link.event_id = v_session.event_id
  FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  SELECT event.is_active INTO v_event_active
  FROM public.events AS event
  WHERE event.id = p_event_id
    AND event.id = v_session.event_id
  FOR UPDATE;
  IF NOT FOUND OR NOT v_event_active THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is unavailable';
  END IF;

  v_now := clock_timestamp();
  IF v_session.revoked_at IS NOT NULL OR v_session.expires_at <= v_now
     OR v_link.revoked_at IS NOT NULL OR v_link.expires_at <= v_now THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  v_quantity := jsonb_array_length(p_tickets);
  SELECT request.* INTO v_existing
  FROM public.ticket_generation_requests AS request
  WHERE request.event_id = p_event_id
    AND request.request_id = p_request_id
  FOR UPDATE;
  IF FOUND THEN
    IF v_existing.quantity <> v_quantity THEN
      RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Idempotency key reused with a different quantity';
    END IF;
    RETURN QUERY
    SELECT batch.id, batch.batch_number, batch.created_at, v_existing.quantity
    FROM public.ticket_batches AS batch
    WHERE batch.id = v_existing.batch_id
      AND batch.event_id = p_event_id;
    RETURN;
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

  INSERT INTO public.ticket_serial_counters (event_id, next_serial)
  VALUES (p_event_id, 1)
  ON CONFLICT (event_id) DO NOTHING;
  SELECT counter.next_serial INTO v_first_serial
  FROM public.ticket_serial_counters AS counter
  WHERE counter.event_id = p_event_id
  FOR UPDATE;
  IF v_first_serial > 9223372036854775807 - v_quantity THEN
    RAISE EXCEPTION USING ERRCODE = '22003', MESSAGE = 'Ticket serial range exhausted';
  END IF;
  UPDATE public.ticket_serial_counters
  SET next_serial = next_serial + v_quantity,
      updated_at = v_now
  WHERE event_id = p_event_id;

  SELECT COALESCE(max(batch.batch_number), 0) + 1
  INTO v_batch_number
  FROM public.ticket_batches AS batch
  WHERE batch.event_id = p_event_id;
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
      public_ticket_id, serial_number, event_id, batch_id,
      qr_payload_ciphertext, qr_token_hash, status, generated_at
    )
    VALUES (
      v_ticket.public_ticket_id,
      v_first_serial + v_ordinal - 1,
      p_event_id,
      v_batch_id,
      decode(v_ticket.qr_payload_ciphertext, 'base64'),
      decode(v_ticket.qr_token_hash, 'hex'),
      'GENERATED',
      v_generated_at
    );
  END LOOP;

  INSERT INTO public.ticket_generation_requests (event_id, request_id, batch_id, quantity)
  VALUES (p_event_id, p_request_id, v_batch_id, v_quantity);

  RETURN QUERY SELECT v_batch_id, v_batch_number, v_generated_at, v_quantity;
END;
$function$;

ALTER FUNCTION public.organizer_generate_ticket_batch_atomic(uuid, bytea, uuid, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.organizer_generate_ticket_batch_atomic(uuid, bytea, uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.organizer_generate_ticket_batch_atomic(uuid, bytea, uuid, jsonb)
  TO service_role;

CREATE FUNCTION public.get_organizer_dashboard_stats(p_session_hash bytea)
RETURNS TABLE (total_tickets bigint, unused_tickets bigint, used_tickets bigint)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_event_id uuid;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_session_hash IS NULL OR octet_length(p_session_hash) <> 32 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid organizer session';
  END IF;

  SELECT session.event_id INTO v_event_id
  FROM public.organizer_sessions AS session
  JOIN public.organizer_links AS link
    ON link.id = session.organizer_link_id
   AND link.event_id = session.event_id
  WHERE session.session_hash = p_session_hash
    AND session.revoked_at IS NULL
    AND session.expires_at > v_now
    AND link.revoked_at IS NULL
    AND link.expires_at > v_now;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  RETURN QUERY
  SELECT count(ticket.id),
         count(ticket.id) FILTER (WHERE ticket.status IN ('GENERATED', 'SOLD')),
         count(ticket.id) FILTER (WHERE ticket.status = 'USED')
  FROM public.tickets AS ticket
  WHERE ticket.event_id = v_event_id;
END;
$function$;

ALTER FUNCTION public.get_organizer_dashboard_stats(bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_organizer_dashboard_stats(bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_organizer_dashboard_stats(bytea)
  TO service_role;

CREATE OR REPLACE FUNCTION public.redeem_ticket_with_scanner_session(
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
  v_event_active boolean := false;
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

  SELECT event.is_active INTO v_event_active
  FROM public.events AS event
  WHERE event.id = v_session.event_id
  FOR SHARE;
  IF NOT FOUND THEN
    v_event_active := false;
  END IF;

  IF v_event_active THEN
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
  ELSIF NOT v_event_active THEN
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
    v_session.event_id, v_ticket.id, NULL, v_session.scanner_link_id, v_result::text, v_scanned_at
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

REVOKE ALL ON FUNCTION public.admin_create_ticket_batch_atomic(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;
