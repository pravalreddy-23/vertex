BEGIN;

-- Review-only migration draft. No ticket rows are updated by this migration.
ALTER TABLE public.tickets
  DROP CONSTRAINT tickets_status_timestamps_consistent;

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
      AND revoked_at IS NOT NULL
      AND (
        (used_at IS NULL
          AND redeemed_by_staff_id IS NULL
          AND scanner_link_id IS NULL)
        OR
        (used_at IS NOT NULL
          AND revoked_at >= used_at
          AND ((redeemed_by_staff_id IS NOT NULL AND scanner_link_id IS NULL)
            OR (redeemed_by_staff_id IS NULL AND scanner_link_id IS NOT NULL)))
      ))
  );

CREATE OR REPLACE FUNCTION public.admin_revoke_ticket_atomic(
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
  v_used_at timestamptz;
  v_revoked_at timestamptz;
BEGIN
  IF COALESCE((SELECT auth.role()), '') <> 'service_role' THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Service role required';
  END IF;
  SELECT ticket.id, ticket.status, ticket.generated_at, ticket.sold_at, ticket.used_at, ticket.revoked_at
    INTO v_id, v_status, v_generated_at, v_sold_at, v_used_at, v_revoked_at
  FROM public.tickets AS ticket
  WHERE ticket.event_id = p_event_id
    AND ticket.public_ticket_id = p_public_ticket_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = 'P0002', MESSAGE = 'Ticket not found';
  END IF;

  IF v_status IN ('GENERATED', 'SOLD', 'USED') THEN
    v_revoked_at := GREATEST(
      clock_timestamp(),
      v_generated_at,
      COALESCE(v_sold_at, v_generated_at),
      COALESCE(v_used_at, v_generated_at)
    );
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
  SELECT count(ticket.id) AS total_tickets,
         count(ticket.id) FILTER (WHERE ticket.status IN ('GENERATED', 'SOLD')) AS available_tickets,
         count(ticket.id) FILTER (WHERE ticket.status = 'USED') AS used_tickets,
         count(ticket.id) FILTER (WHERE ticket.status = 'REVOKED'),
         (
           SELECT count(*)
           FROM public.scan_logs AS log
           WHERE log.event_id = p_event_id
             AND log.result = 'APPROVED'
             AND EXISTS (
               SELECT 1
               FROM public.tickets AS redeemed_ticket
               WHERE redeemed_ticket.id = log.ticket_id
                 AND redeemed_ticket.event_id = log.event_id
                 AND redeemed_ticket.status = 'USED'
             )
         ),
         event.entry_enabled
  FROM public.events AS event
  LEFT JOIN public.tickets AS ticket ON ticket.event_id = event.id
  WHERE event.id = p_event_id
  GROUP BY event.entry_enabled;
END;
$function$;

CREATE OR REPLACE FUNCTION public.get_organizer_dashboard_stats(p_session_hash bytea)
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
  SELECT count(ticket.id) AS total_tickets,
         count(ticket.id) FILTER (WHERE ticket.status IN ('GENERATED', 'SOLD')) AS unused_tickets,
         count(ticket.id) FILTER (WHERE ticket.status = 'USED') AS used_tickets
  FROM public.tickets AS ticket
  WHERE ticket.event_id = v_event_id;
END;
$function$;

ALTER FUNCTION public.admin_revoke_ticket_atomic(uuid, text) OWNER TO postgres;
ALTER FUNCTION public.get_event_dashboard_stats(uuid) OWNER TO postgres;
ALTER FUNCTION public.get_organizer_dashboard_stats(bytea) OWNER TO postgres;

REVOKE ALL ON FUNCTION public.admin_revoke_ticket_atomic(uuid, text)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_event_dashboard_stats(uuid)
  FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.get_organizer_dashboard_stats(bytea)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.admin_revoke_ticket_atomic(uuid, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.get_event_dashboard_stats(uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_organizer_dashboard_stats(bytea) TO service_role;

COMMIT;
