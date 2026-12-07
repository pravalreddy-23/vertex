BEGIN;

ALTER TABLE public.tickets
  ADD COLUMN deleted_at timestamptz;

ALTER TABLE public.tickets
  ADD CONSTRAINT tickets_deleted_state_consistent CHECK (
    deleted_at IS NULL
    OR (
      status = 'REVOKED'
      AND deleted_at >= generated_at
      AND revoked_at IS NOT NULL
      AND revoked_at >= deleted_at
    )
  );

CREATE INDEX tickets_active_event_status_serial_idx
  ON public.tickets (event_id, status, serial_number)
  WHERE deleted_at IS NULL;

CREATE TABLE public.ticket_deletion_audit (
  ticket_id uuid PRIMARY KEY REFERENCES public.tickets (id) ON DELETE RESTRICT,
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  organizer_link_id uuid NOT NULL REFERENCES public.organizer_links (id) ON DELETE RESTRICT,
  public_ticket_id text NOT NULL,
  serial_number bigint NOT NULL,
  status_before public.ticket_status NOT NULL,
  sold_at timestamptz,
  used_at timestamptz,
  revoked_at timestamptz,
  deleted_at timestamptz NOT NULL
);

ALTER TABLE public.ticket_deletion_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_deletion_audit FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.ticket_deletion_audit FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.ticket_deletion_audit IS
  'Append-only audit of organizer soft deletions. Ticket rows and scan logs remain retained.';

CREATE FUNCTION public.organizer_mark_tickets_downloaded_atomic(
  p_session_hash bytea,
  p_public_ticket_ids text[]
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
  v_event_id uuid;
  v_session_expires_at timestamptz;
  v_link_expires_at timestamptz;
  v_ticket record;
  v_result_status public.ticket_status;
  v_result_sold_at timestamptz;
  v_count integer := 0;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_session_hash IS NULL OR octet_length(p_session_hash) <> 32 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid organizer session';
  END IF;
  IF p_public_ticket_ids IS NULL
     OR cardinality(p_public_ticket_ids) < 1
     OR cardinality(p_public_ticket_ids) > 5000
     OR array_position(p_public_ticket_ids, NULL::text) IS NOT NULL
     OR EXISTS (
       SELECT 1
       FROM unnest(p_public_ticket_ids) AS item(public_ticket_id)
       WHERE btrim(item.public_ticket_id) = ''
          OR length(item.public_ticket_id) > 256
     )
     OR cardinality(p_public_ticket_ids) <> (
       SELECT count(DISTINCT item.public_ticket_id)::integer
       FROM unnest(p_public_ticket_ids) AS item(public_ticket_id)
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid download ticket selection';
  END IF;

  SELECT session.event_id, session.expires_at, link.expires_at
    INTO v_event_id, v_session_expires_at, v_link_expires_at
  FROM public.organizer_sessions AS session
  JOIN public.organizer_links AS link
    ON link.id = session.organizer_link_id
   AND link.event_id = session.event_id
  WHERE session.session_hash = p_session_hash
    AND session.revoked_at IS NULL
    AND session.expires_at > v_now
    AND link.revoked_at IS NULL
    AND link.expires_at > v_now
  FOR SHARE OF session, link;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;
  v_now := clock_timestamp();
  IF v_session_expires_at <= v_now OR v_link_expires_at <= v_now THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  FOR v_ticket IN
    SELECT ticket.id, ticket.public_ticket_id, ticket.status, ticket.generated_at,
           ticket.sold_at, ticket.deleted_at
    FROM public.tickets AS ticket
    WHERE ticket.event_id = v_event_id
      AND ticket.public_ticket_id = ANY (p_public_ticket_ids)
    ORDER BY ticket.id
    FOR UPDATE
  LOOP
    v_count := v_count + 1;
    IF v_ticket.deleted_at IS NOT NULL
       OR v_ticket.status NOT IN ('GENERATED', 'SOLD', 'USED') THEN
      RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'Ticket cannot be downloaded in its current state';
    END IF;

    v_result_status := v_ticket.status;
    v_result_sold_at := v_ticket.sold_at;
    IF v_ticket.status = 'GENERATED' THEN
      UPDATE public.tickets AS ticket
      SET status = 'SOLD',
          sold_at = GREATEST(clock_timestamp(), v_ticket.generated_at)
      WHERE ticket.id = v_ticket.id
      RETURNING ticket.status, ticket.sold_at
        INTO v_result_status, v_result_sold_at;
    END IF;

    RETURN QUERY
    SELECT v_ticket.public_ticket_id, v_result_status, v_result_sold_at;
  END LOOP;

  IF v_count <> cardinality(p_public_ticket_ids) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'One or more tickets were not found';
  END IF;
END;
$function$;

CREATE FUNCTION public.organizer_delete_tickets_atomic(
  p_session_hash bytea,
  p_public_ticket_ids text[]
)
RETURNS TABLE (
  public_ticket_id text,
  serial_number bigint,
  status_before public.ticket_status,
  deleted_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
DECLARE
  v_event_id uuid;
  v_organizer_link_id uuid;
  v_session_expires_at timestamptz;
  v_link_expires_at timestamptz;
  v_ticket record;
  v_deleted_at timestamptz;
  v_count integer := 0;
  v_now timestamptz := clock_timestamp();
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  IF p_session_hash IS NULL OR octet_length(p_session_hash) <> 32 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid organizer session';
  END IF;
  IF p_public_ticket_ids IS NULL
     OR cardinality(p_public_ticket_ids) < 1
     OR cardinality(p_public_ticket_ids) > 5000
     OR array_position(p_public_ticket_ids, NULL::text) IS NOT NULL
     OR EXISTS (
       SELECT 1
       FROM unnest(p_public_ticket_ids) AS item(public_ticket_id)
       WHERE btrim(item.public_ticket_id) = ''
          OR length(item.public_ticket_id) > 256
     )
     OR cardinality(p_public_ticket_ids) <> (
       SELECT count(DISTINCT item.public_ticket_id)::integer
       FROM unnest(p_public_ticket_ids) AS item(public_ticket_id)
     ) THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid deletion ticket selection';
  END IF;

  SELECT session.event_id, session.organizer_link_id, session.expires_at, link.expires_at
    INTO v_event_id, v_organizer_link_id, v_session_expires_at, v_link_expires_at
  FROM public.organizer_sessions AS session
  JOIN public.organizer_links AS link
    ON link.id = session.organizer_link_id
   AND link.event_id = session.event_id
  WHERE session.session_hash = p_session_hash
    AND session.revoked_at IS NULL
    AND session.expires_at > v_now
    AND link.revoked_at IS NULL
    AND link.expires_at > v_now
  FOR SHARE OF session, link;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;
  v_now := clock_timestamp();
  IF v_session_expires_at <= v_now OR v_link_expires_at <= v_now THEN
    RAISE EXCEPTION USING ERRCODE = '28000', MESSAGE = 'Organizer access unavailable';
  END IF;

  FOR v_ticket IN
    SELECT ticket.id, ticket.public_ticket_id, ticket.serial_number, ticket.status,
           ticket.generated_at, ticket.sold_at, ticket.used_at, ticket.revoked_at
    FROM public.tickets AS ticket
    WHERE ticket.event_id = v_event_id
      AND ticket.public_ticket_id = ANY (p_public_ticket_ids)
      AND ticket.deleted_at IS NULL
    ORDER BY ticket.id
    FOR UPDATE
  LOOP
    v_count := v_count + 1;
    v_deleted_at := GREATEST(
      clock_timestamp(),
      v_ticket.generated_at,
      COALESCE(v_ticket.sold_at, v_ticket.generated_at),
      COALESCE(v_ticket.used_at, v_ticket.generated_at),
      COALESCE(v_ticket.revoked_at, v_ticket.generated_at)
    );

    INSERT INTO public.ticket_deletion_audit (
      ticket_id, event_id, organizer_link_id, public_ticket_id,
      serial_number, status_before, sold_at, used_at, revoked_at, deleted_at
    )
    VALUES (
      v_ticket.id, v_event_id, v_organizer_link_id, v_ticket.public_ticket_id,
      v_ticket.serial_number, v_ticket.status, v_ticket.sold_at,
      v_ticket.used_at, v_ticket.revoked_at, v_deleted_at
    );

    UPDATE public.tickets AS ticket
    SET status = 'REVOKED',
        revoked_at = v_deleted_at,
        deleted_at = v_deleted_at
    WHERE ticket.id = v_ticket.id
      AND ticket.deleted_at IS NULL;
    IF NOT FOUND THEN
      RAISE EXCEPTION USING ERRCODE = '40001', MESSAGE = 'Ticket state changed during deletion';
    END IF;

    RETURN QUERY
    SELECT v_ticket.public_ticket_id, v_ticket.serial_number,
           v_ticket.status, v_deleted_at;
  END LOOP;

  IF v_count <> cardinality(p_public_ticket_ids) THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'One or more tickets were not found';
  END IF;
END;
$function$;

ALTER FUNCTION public.organizer_mark_tickets_downloaded_atomic(bytea, text[]) OWNER TO postgres;
ALTER FUNCTION public.organizer_delete_tickets_atomic(bytea, text[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.organizer_mark_tickets_downloaded_atomic(bytea, text[])
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.organizer_delete_tickets_atomic(bytea, text[])
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.organizer_mark_tickets_downloaded_atomic(bytea, text[])
  TO service_role;
GRANT EXECUTE ON FUNCTION public.organizer_delete_tickets_atomic(bytea, text[])
  TO service_role;

DROP FUNCTION public.get_organizer_dashboard_stats(bytea);

CREATE FUNCTION public.get_organizer_dashboard_stats(p_session_hash bytea)
RETURNS TABLE (
  total_tickets bigint,
  available_tickets bigint,
  sold_tickets bigint,
  used_tickets bigint,
  revoked_tickets bigint,
  distributed_tickets bigint
)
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
         count(ticket.id) FILTER (WHERE ticket.status = 'GENERATED'),
         count(ticket.id) FILTER (WHERE ticket.status = 'SOLD'),
         count(ticket.id) FILTER (WHERE ticket.status = 'USED'),
         count(ticket.id) FILTER (WHERE ticket.status = 'REVOKED'),
         count(ticket.id) FILTER (WHERE ticket.status IN ('SOLD', 'USED'))
  FROM public.tickets AS ticket
  WHERE ticket.event_id = v_event_id
    AND ticket.deleted_at IS NULL;
END;
$function$;

ALTER FUNCTION public.get_organizer_dashboard_stats(bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_organizer_dashboard_stats(bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_organizer_dashboard_stats(bytea)
  TO service_role;

CREATE OR REPLACE FUNCTION public.get_event_dashboard_stats(p_event_id uuid)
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
         count(ticket.id) FILTER (WHERE ticket.status = 'GENERATED'),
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
  LEFT JOIN public.tickets AS ticket
    ON ticket.event_id = event.id
   AND ticket.deleted_at IS NULL
  WHERE event.id = p_event_id
  GROUP BY event.entry_enabled;
END;
$function$;

ALTER FUNCTION public.get_event_dashboard_stats(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_event_dashboard_stats(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_event_dashboard_stats(uuid)
  TO authenticated;

COMMIT;
