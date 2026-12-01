-- Atomic service-side ticket migration and administrator inventory operations.
-- Do not apply until this migration and the paired Edge Functions are reviewed.
-- The Edge Functions verify the signed user JWT, event ADMIN membership, and
-- aal2 claims before using the server-only service-role key.
-- Public QR ciphertext layout: 0x01 || 12-byte random nonce || AES-256-GCM
-- ciphertext and 16-byte authentication tag. AAD is
-- "vertex-events:qr:v1:<event UUID>:<public ticket ID>".

BEGIN;

CREATE FUNCTION public.admin_get_import_ticket_candidates(
  p_event_id uuid,
  p_public_ticket_ids text[]
)
RETURNS TABLE (
  public_ticket_id text,
  event_id uuid,
  batch_number integer,
  qr_payload_ciphertext bytea,
  qr_token_hash_hex text,
  status public.ticket_status,
  generated_at timestamptz,
  revoked_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_event_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.events AS event WHERE event.id = p_event_id) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;
  IF p_public_ticket_ids IS NULL
     OR cardinality(p_public_ticket_ids) < 1
     OR cardinality(p_public_ticket_ids) > 5000
     OR array_position(p_public_ticket_ids, NULL::text) IS NOT NULL
     OR EXISTS (
       SELECT 1
       FROM unnest(p_public_ticket_ids) AS item(public_ticket_id)
       WHERE btrim(item.public_ticket_id) = ''
     )
     OR cardinality(p_public_ticket_ids) <> (
       SELECT count(DISTINCT item.public_ticket_id)::integer
       FROM unnest(p_public_ticket_ids) AS item(public_ticket_id)
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid import ticket identifiers';
  END IF;

  RETURN QUERY
  SELECT ticket.public_ticket_id,
         ticket.event_id,
         batch.batch_number,
         ticket.qr_payload_ciphertext,
         encode(ticket.qr_token_hash, 'hex'),
         ticket.status,
         ticket.generated_at,
         ticket.revoked_at
  FROM public.tickets AS ticket
  JOIN public.ticket_batches AS batch
    ON batch.id = ticket.batch_id
   AND batch.event_id = ticket.event_id
  WHERE ticket.event_id = p_event_id
    AND ticket.public_ticket_id = ANY (p_public_ticket_ids)
  ORDER BY ticket.public_ticket_id;
END;
$function$;

CREATE FUNCTION public.get_event_dashboard_stats(p_event_id uuid)
RETURNS TABLE (
  total_tickets bigint,
  available_tickets bigint,
  used_tickets bigint,
  revoked_tickets bigint,
  attendance_count bigint,
  entry_enabled boolean
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
BEGIN
  IF (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Authentication required';
  END IF;
  IF COALESCE((SELECT auth.jwt() ->> 'aal'), '') <> 'aal2' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'AAL2 authentication required';
  END IF;
  IF p_event_id IS NULL
     OR NOT EXISTS (SELECT 1 FROM public.events AS event WHERE event.id = p_event_id) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;
  IF NOT (
    vertex_private.has_event_role(p_event_id, 'ADMIN'::public.event_member_role)
    OR vertex_private.has_event_role(p_event_id, 'SCANNER'::public.event_member_role)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'User is not assigned to this event';
  END IF;

  RETURN QUERY
  SELECT count(ticket.id),
         count(ticket.id) FILTER (WHERE ticket.status IN ('GENERATED', 'SOLD')),
         count(ticket.id) FILTER (WHERE ticket.status = 'USED'),
         count(ticket.id) FILTER (WHERE ticket.status = 'REVOKED'),
         (
           SELECT count(*)
           FROM public.scan_logs AS log
           WHERE log.event_id = p_event_id
             AND log.result = 'APPROVED'
         ),
         event.entry_enabled
  FROM public.events AS event
  LEFT JOIN public.tickets AS ticket ON ticket.event_id = event.id
  WHERE event.id = p_event_id
  GROUP BY event.entry_enabled;
END;
$function$;

CREATE FUNCTION public.set_event_entry_enabled(
  p_event_id uuid,
  p_entry_enabled boolean
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_entry_enabled boolean;
  v_event_active boolean;
BEGIN
  IF (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Authentication required';
  END IF;
  IF COALESCE((SELECT auth.jwt() ->> 'aal'), '') <> 'aal2' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'AAL2 authentication required';
  END IF;
  IF p_event_id IS NULL OR p_entry_enabled IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event and entry state are required';
  END IF;
  IF NOT vertex_private.has_event_role(p_event_id, 'ADMIN'::public.event_member_role) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'An ADMIN membership for this event is required';
  END IF;

  SELECT event.is_active INTO v_event_active
  FROM public.events AS event
  WHERE event.id = p_event_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;
  IF p_entry_enabled AND NOT v_event_active THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'An inactive event cannot open entry';
  END IF;

  UPDATE public.events AS event
  SET entry_enabled = p_entry_enabled
  WHERE event.id = p_event_id
  RETURNING   (event.entry_enabled AND event.is_active) INTO v_entry_enabled;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;

  RETURN v_entry_enabled;
END;
$function$;

CREATE FUNCTION public.admin_import_tickets_atomic(
  p_event_id uuid,
  p_batches jsonb,
  p_tickets jsonb
)
RETURNS TABLE (
  inserted_count integer,
  already_present_count integer,
  total_count integer,
  batch_count integer
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_batch record;
  v_ticket record;
  v_batch_id uuid;
  v_batch_quantity integer;
  v_ticket_total integer;
  v_batch_total integer;
  v_inserted integer := 0;
  v_already_present integer := 0;
  v_rows integer;
  v_id_found boolean;
  v_hash_found boolean;
  v_by_id public.tickets%ROWTYPE;
  v_by_hash public.tickets%ROWTYPE;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_event_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;
  IF p_batches IS NULL OR p_tickets IS NULL
     OR jsonb_typeof(p_batches) <> 'array'
     OR jsonb_typeof(p_tickets) <> 'array'
     OR jsonb_array_length(p_tickets) = 0
     OR jsonb_array_length(p_tickets) > 5000 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid import dimensions';
  END IF;

  -- Match the event-row lock used by generation so batch numbers cannot race.
  PERFORM 1
  FROM public.events AS event
  WHERE event.id = p_event_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;

  SELECT count(*)::integer INTO v_ticket_total FROM jsonb_array_elements(p_tickets);
  SELECT count(*)::integer INTO v_batch_total FROM jsonb_array_elements(p_batches);
  IF v_batch_total = 0 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'At least one batch is required';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_batches) AS item(batch_number integer, quantity integer)
    WHERE item.batch_number IS NULL OR item.batch_number <= 0
       OR item.quantity IS NULL OR item.quantity <= 0
  ) OR (
    SELECT count(*) <> count(DISTINCT item.batch_number)
    FROM jsonb_to_recordset(p_batches) AS item(batch_number integer, quantity integer)
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid or duplicate batch data';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_tickets) AS item(
      batch_number integer,
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text,
      status text,
      generated_at timestamptz,
      revoked_at timestamptz,
      revocation_timestamp_known boolean
    )
    WHERE item.batch_number IS NULL OR item.batch_number <= 0
       OR item.public_ticket_id IS NULL OR btrim(item.public_ticket_id) = ''
       OR item.qr_payload_ciphertext IS NULL
       OR item.qr_token_hash IS NULL OR item.qr_token_hash !~ '^[0-9a-f]{64}$'
       OR item.status IS NULL OR item.status NOT IN ('GENERATED', 'REVOKED')
       OR item.generated_at IS NULL
       OR item.generated_at > clock_timestamp()
       OR item.revocation_timestamp_known IS NULL
       OR (item.status = 'GENERATED' AND item.revoked_at IS NOT NULL)
       OR (item.status = 'REVOKED' AND (
         item.revoked_at IS NULL
         OR item.revoked_at < item.generated_at
         OR item.revoked_at > clock_timestamp()
       ))
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid or unsupported ticket data';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_tickets) AS item(
      batch_number integer,
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text,
      status text,
      generated_at timestamptz,
      revoked_at timestamptz
    )
    WHERE CASE
      WHEN item.qr_payload_ciphertext ~ '^[A-Za-z0-9+/]+={0,2}$'
       AND length(item.qr_payload_ciphertext) >= 40
       AND length(item.qr_payload_ciphertext) % 4 = 0
      THEN octet_length(decode(item.qr_payload_ciphertext, 'base64')) < 29
        OR get_byte(decode(item.qr_payload_ciphertext, 'base64'), 0) <> 1
      ELSE true
    END
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid encrypted ticket data';
  END IF;

  IF (
    SELECT count(*) <> count(DISTINCT item.public_ticket_id)
    FROM jsonb_to_recordset(p_tickets) AS item(
      batch_number integer,
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text,
      status text,
      generated_at timestamptz,
      revoked_at timestamptz
    )
  ) OR (
    SELECT count(*) <> count(DISTINCT item.qr_token_hash)
    FROM jsonb_to_recordset(p_tickets) AS item(
      batch_number integer,
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text,
      status text,
      generated_at timestamptz,
      revoked_at timestamptz
    )
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Duplicate ticket ID or QR hash in import';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM jsonb_to_recordset(p_batches) AS batch(batch_number integer, quantity integer)
    FULL JOIN (
      SELECT item.batch_number, count(*)::integer AS quantity
      FROM jsonb_to_recordset(p_tickets) AS item(
        batch_number integer,
        public_ticket_id text,
        qr_payload_ciphertext text,
        qr_token_hash text,
        status text,
        generated_at timestamptz,
        revoked_at timestamptz
      )
      GROUP BY item.batch_number
    ) AS ticket_count USING (batch_number)
    WHERE batch.batch_number IS NULL
       OR ticket_count.batch_number IS NULL
       OR batch.quantity <> ticket_count.quantity
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Batch quantities do not match the ticket records';
  END IF;

  FOR v_batch IN
    SELECT item.batch_number, item.quantity
    FROM jsonb_to_recordset(p_batches) AS item(batch_number integer, quantity integer)
    ORDER BY item.batch_number
  LOOP
    INSERT INTO public.ticket_batches (event_id, batch_number, quantity)
    VALUES (p_event_id, v_batch.batch_number, v_batch.quantity)
    ON CONFLICT (event_id, batch_number) DO NOTHING;

    SELECT batch.id, batch.quantity
      INTO v_batch_id, v_batch_quantity
    FROM public.ticket_batches AS batch
    WHERE batch.event_id = p_event_id
      AND batch.batch_number = v_batch.batch_number
    FOR UPDATE;

    IF NOT FOUND OR v_batch_quantity <> v_batch.quantity THEN
      RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Conflicting existing ticket batch';
    END IF;
  END LOOP;

  FOR v_ticket IN
    SELECT item.batch_number,
           item.public_ticket_id,
           item.qr_payload_ciphertext,
           item.qr_token_hash,
           item.status,
           item.generated_at,
           item.revoked_at,
           item.revocation_timestamp_known
    FROM jsonb_to_recordset(p_tickets) AS item(
      batch_number integer,
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text,
      status text,
      generated_at timestamptz,
      revoked_at timestamptz,
      revocation_timestamp_known boolean
    )
    ORDER BY item.public_ticket_id
  LOOP
    SELECT batch.id INTO v_batch_id
    FROM public.ticket_batches AS batch
    WHERE batch.event_id = p_event_id
      AND batch.batch_number = v_ticket.batch_number;

    INSERT INTO public.tickets (
      public_ticket_id,
      event_id,
      batch_id,
      qr_payload_ciphertext,
      qr_token_hash,
      status,
      generated_at,
      revoked_at
    )
    VALUES (
      v_ticket.public_ticket_id,
      p_event_id,
      v_batch_id,
      decode(v_ticket.qr_payload_ciphertext, 'base64'),
      decode(v_ticket.qr_token_hash, 'hex'),
      v_ticket.status::public.ticket_status,
      v_ticket.generated_at,
      v_ticket.revoked_at
    )
    ON CONFLICT DO NOTHING;

    GET DIAGNOSTICS v_rows = ROW_COUNT;
    IF v_rows = 1 THEN
      v_inserted := v_inserted + 1;
    ELSE
      SELECT ticket.* INTO v_by_id
      FROM public.tickets AS ticket
      WHERE ticket.public_ticket_id = v_ticket.public_ticket_id
      FOR UPDATE;
      v_id_found := FOUND;

      SELECT ticket.* INTO v_by_hash
      FROM public.tickets AS ticket
      WHERE ticket.qr_token_hash = decode(v_ticket.qr_token_hash, 'hex')
      FOR UPDATE;
      v_hash_found := FOUND;

      IF NOT v_id_found
         OR NOT v_hash_found
         OR v_by_id.id <> v_by_hash.id
         OR v_by_id.event_id IS DISTINCT FROM p_event_id
         OR v_by_id.batch_id IS DISTINCT FROM v_batch_id
         OR v_by_id.public_ticket_id IS DISTINCT FROM v_ticket.public_ticket_id
         OR v_by_id.qr_token_hash IS DISTINCT FROM decode(v_ticket.qr_token_hash, 'hex')
         OR v_by_id.generated_at IS DISTINCT FROM v_ticket.generated_at
         OR v_by_id.status IS DISTINCT FROM v_ticket.status::public.ticket_status
         -- Older local revoked records have no source timestamp; never accept an active status.
         OR (
           v_ticket.revocation_timestamp_known
           AND v_by_id.revoked_at IS DISTINCT FROM v_ticket.revoked_at
         ) THEN
        RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Conflicting existing ticket ID or QR hash';
      END IF;
      v_already_present := v_already_present + 1;
    END IF;
  END LOOP;

  IF v_inserted + v_already_present <> v_ticket_total THEN
    RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'Import count verification failed';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.ticket_batches AS batch
    JOIN jsonb_to_recordset(p_batches) AS requested(batch_number integer, quantity integer)
      ON requested.batch_number = batch.batch_number
    LEFT JOIN public.tickets AS ticket
      ON ticket.batch_id = batch.id
     AND ticket.event_id = p_event_id
    WHERE batch.event_id = p_event_id
    GROUP BY batch.id, batch.quantity, requested.quantity
    HAVING count(ticket.id) <> batch.quantity
       OR batch.quantity <> requested.quantity
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '23505', MESSAGE = 'Imported batch inventory does not match its declared quantity';
  END IF;

  RETURN QUERY SELECT v_inserted, v_already_present, v_ticket_total, v_batch_total;
END;
$function$;

CREATE FUNCTION public.admin_create_ticket_batch_atomic(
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
  v_event_id uuid;
  v_batch_id uuid;
  v_batch_number integer;
  v_generated_at timestamptz;
  v_quantity integer;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_tickets IS NULL
     OR jsonb_typeof(p_tickets) <> 'array'
     OR jsonb_array_length(p_tickets) < 1
     OR jsonb_array_length(p_tickets) > 500 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Ticket quantity must be between 1 and 500';
  END IF;
  IF p_event_id IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event is required';
  END IF;

  SELECT event.id INTO v_event_id
  FROM public.events AS event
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
       OR item.qr_token_hash IS NULL OR item.qr_token_hash !~ '^[0-9a-f]{64}$'
       OR item.qr_payload_ciphertext IS NULL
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
  v_generated_at := clock_timestamp();

  INSERT INTO public.ticket_batches (event_id, batch_number, quantity)
  VALUES (p_event_id, v_batch_number, v_quantity)
  RETURNING id INTO v_batch_id;

  FOR v_ticket IN
    SELECT item.public_ticket_id, item.qr_payload_ciphertext, item.qr_token_hash
    FROM jsonb_to_recordset(p_tickets) AS item(
      public_ticket_id text,
      qr_payload_ciphertext text,
      qr_token_hash text
    )
    ORDER BY item.public_ticket_id
  LOOP
    INSERT INTO public.tickets (
      public_ticket_id,
      event_id,
      batch_id,
      qr_payload_ciphertext,
      qr_token_hash,
      status,
      generated_at
    )
    VALUES (
      v_ticket.public_ticket_id,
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

CREATE FUNCTION public.admin_mark_ticket_sold_atomic(
  p_event_id uuid,
  p_public_ticket_id text
)
RETURNS TABLE (
  public_ticket_id text,
  status public.ticket_status,
  sold_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_id uuid;
  v_status public.ticket_status;
  v_generated_at timestamptz;
  v_sold_at timestamptz;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  SELECT ticket.id, ticket.status, ticket.generated_at, ticket.sold_at
    INTO v_id, v_status, v_generated_at, v_sold_at
  FROM public.tickets AS ticket
  WHERE ticket.event_id = p_event_id
    AND ticket.public_ticket_id = p_public_ticket_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Ticket not found';
  END IF;

  IF v_status = 'GENERATED' THEN
    v_sold_at := GREATEST(clock_timestamp(), v_generated_at);
    UPDATE public.tickets AS ticket
    SET status = 'SOLD', sold_at = v_sold_at
    WHERE ticket.id = v_id;
  ELSIF v_status <> 'SOLD' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Ticket cannot be marked sold in its current state';
  END IF;

  RETURN QUERY
  SELECT ticket.public_ticket_id, ticket.status, ticket.sold_at
  FROM public.tickets AS ticket
  WHERE ticket.id = v_id;
END;
$function$;

CREATE FUNCTION public.admin_revoke_ticket_atomic(
  p_event_id uuid,
  p_public_ticket_id text
)
RETURNS TABLE (
  public_ticket_id text,
  status public.ticket_status,
  revoked_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_id uuid;
  v_status public.ticket_status;
  v_generated_at timestamptz;
  v_sold_at timestamptz;
  v_revoked_at timestamptz;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  SELECT ticket.id, ticket.status, ticket.generated_at, ticket.sold_at, ticket.revoked_at
    INTO v_id, v_status, v_generated_at, v_sold_at, v_revoked_at
  FROM public.tickets AS ticket
  WHERE ticket.event_id = p_event_id
    AND ticket.public_ticket_id = p_public_ticket_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Ticket not found';
  END IF;

  IF v_status IN ('GENERATED', 'SOLD') THEN
    v_revoked_at := GREATEST(clock_timestamp(), v_generated_at, COALESCE(v_sold_at, v_generated_at));
    UPDATE public.tickets AS ticket
    SET status = 'REVOKED', revoked_at = v_revoked_at
    WHERE ticket.id = v_id;
  ELSIF v_status <> 'REVOKED' THEN
    RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Ticket cannot be revoked in its current state';
  END IF;

  RETURN QUERY
  SELECT ticket.public_ticket_id, ticket.status, ticket.revoked_at
  FROM public.tickets AS ticket
  WHERE ticket.id = v_id;
END;
$function$;

ALTER FUNCTION public.admin_import_tickets_atomic(uuid, jsonb, jsonb) OWNER TO postgres;
ALTER FUNCTION public.admin_get_import_ticket_candidates(uuid, text[]) OWNER TO postgres;
ALTER FUNCTION public.get_event_dashboard_stats(uuid) OWNER TO postgres;
ALTER FUNCTION public.set_event_entry_enabled(uuid, boolean) OWNER TO postgres;
ALTER FUNCTION public.admin_create_ticket_batch_atomic(uuid, jsonb) OWNER TO postgres;
ALTER FUNCTION public.admin_mark_ticket_sold_atomic(uuid, text) OWNER TO postgres;
ALTER FUNCTION public.admin_revoke_ticket_atomic(uuid, text) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.admin_import_tickets_atomic(uuid, jsonb, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_get_import_ticket_candidates(uuid, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_event_dashboard_stats(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.set_event_entry_enabled(uuid, boolean)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_create_ticket_batch_atomic(uuid, jsonb)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_mark_ticket_sold_atomic(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_revoke_ticket_atomic(uuid, text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_import_tickets_atomic(uuid, jsonb, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_get_import_ticket_candidates(uuid, text[]) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_event_dashboard_stats(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.set_event_entry_enabled(uuid, boolean) TO authenticated;
GRANT EXECUTE ON FUNCTION public.admin_create_ticket_batch_atomic(uuid, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_mark_ticket_sold_atomic(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_revoke_ticket_atomic(uuid, text) TO service_role;
GRANT USAGE ON TYPE public.ticket_status TO service_role;

-- Edge Functions use the service-role client for event authorization and
-- ticket reads. BYPASSRLS does not replace SQL table privileges.
GRANT SELECT ON TABLE
  public.events,
  public.profiles,
  public.event_memberships,
  public.ticket_batches,
  public.tickets,
  public.scan_logs
TO service_role;

COMMIT;
