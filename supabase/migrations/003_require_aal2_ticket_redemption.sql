-- Require a current AAL2 session for every ticket redemption.
-- Apply only after reviewing this upgrade for the deployed schema.

BEGIN;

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
  v_staff_id uuid;
  v_ticket_id uuid;
  v_public_ticket_id text;
  v_ticket_status public.ticket_status;
  v_result public.scan_result;
  v_scan_id uuid;
  v_scanned_at timestamptz;
BEGIN
  v_staff_id := (SELECT auth.uid());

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
  FROM public.events AS ev
  WHERE ev.id = p_event_id
    AND ev.is_active
    AND ev.entry_enabled
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Event entry is not enabled';
  END IF;

  IF p_qr_token_hash IS NOT NULL AND octet_length(p_qr_token_hash) = 32 THEN
    SELECT ticket.id, ticket.public_ticket_id, ticket.status
      INTO v_ticket_id, v_public_ticket_id, v_ticket_status
    FROM public.tickets AS ticket
    WHERE ticket.event_id = p_event_id
      AND ticket.qr_token_hash = p_qr_token_hash
    FOR UPDATE;

    IF NOT FOUND THEN
      v_scanned_at := clock_timestamp();
      v_result := 'INVALID';
    ELSE
      v_scanned_at := clock_timestamp();

      IF v_ticket_status IN ('GENERATED', 'SOLD') THEN
        UPDATE public.tickets AS ticket
        SET status = 'USED',
            used_at = v_scanned_at,
            redeemed_by_staff_id = v_staff_id
        WHERE ticket.id = v_ticket_id
          AND ticket.status IN ('GENERATED', 'SOLD')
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
    END IF;
  ELSE
    v_scanned_at := clock_timestamp();
    v_result := 'INVALID';
  END IF;

  INSERT INTO public.scan_logs (
    event_id,
    ticket_id,
    staff_user_id,
    result,
    scanned_at
  )
  VALUES (
    p_event_id,
    v_ticket_id,
    v_staff_id,
    v_result,
    v_scanned_at
  )
  RETURNING public.scan_logs.scan_id INTO v_scan_id;

  RETURN QUERY
  SELECT v_scan_id, v_result, v_public_ticket_id, v_ticket_status, v_scanned_at;
END;
$function$;

ALTER FUNCTION public.redeem_ticket(uuid, bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_ticket(uuid, bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_ticket(uuid, bytea)
  TO authenticated;

-- The frontend calls this versioned entry point so it fails closed until this
-- AAL2-enforcing migration has been applied.
CREATE FUNCTION public.redeem_ticket_aal2(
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
LANGUAGE sql
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT *
  FROM public.redeem_ticket(p_event_id, p_qr_token_hash);
$function$;

ALTER FUNCTION public.redeem_ticket_aal2(uuid, bytea) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.redeem_ticket_aal2(uuid, bytea)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.redeem_ticket_aal2(uuid, bytea)
  TO authenticated;

COMMIT;
