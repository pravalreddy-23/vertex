-- VERTEX Events initial schema.
-- Apply manually through a reviewed Supabase migration workflow; this file is
-- intentionally not executed by the application or build.
--
-- This migration seeds the event only. It does not import or generate tickets.
-- Future import mapping: local "Available" -> GENERATED; local "Revoked" ->
-- REVOKED. Local storage is not authoritative. Preserve each existing public
-- ticket ID and exact QR payload when importing; encrypt the payload before
-- storage and SHA-256 hash its exact UTF-8 bytes for qr_token_hash.
--
-- Original QR payloads are bearer credentials. The application-encryption key
-- must live only in a trusted Edge Function secret/KMS, never in this database
-- or browser code. Use versioned authenticated encryption (for example,
-- AES-256-GCM) so a trusted admin export function can recover the exact payload.
-- Scanner clients receive neither ciphertext nor token hashes.
--
-- First-admin bootstrap (operator-only; do not run from the browser):
-- 1. Create/invite the intended user through the Supabase Auth dashboard or a
--    trusted identity workflow; verify the identity and require MFA. Keep
--    public sign-up disabled. Do not set a default password.
-- 2. As the trusted project owner in the Supabase SQL Editor, replace
--    <AUTH_USER_UUID> below with that user's verified auth.users.id and run:
--
--    BEGIN;
--    INSERT INTO public.profiles (id)
--    VALUES ('<AUTH_USER_UUID>'::uuid)
--    ON CONFLICT (id) DO NOTHING;
--
--    INSERT INTO public.event_memberships
--      (event_id, user_id, role, created_by)
--    SELECT e.id, '<AUTH_USER_UUID>'::uuid, 'ADMIN', NULL
--    FROM public.events AS e
--    WHERE e.slug = 'christmas-after-dark'
--    ON CONFLICT (event_id, user_id) DO NOTHING;
--    COMMIT;
--
-- 3. Verify exactly one intended ADMIN membership exists. Remove no bootstrap
--    function: this procedure is a one-time operator action, not a public API.
--    Never expose the service-role key. Membership writes are denied to browser
--    roles; future staff provisioning must use a separately reviewed,
--    authenticated server-side operation that creates the staff profile before
--    granting event membership.
--
-- The authenticated, event-scoped redemption RPC below is the only browser-role
-- ticket state transition. The frontend scanner remains disabled until its
-- integration and security tests are complete. Any future sale transition must
-- lock the ticket and conditionally change only GENERATED to SOLD.

BEGIN;

CREATE SCHEMA vertex_private AUTHORIZATION postgres;

REVOKE ALL ON SCHEMA vertex_private FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA vertex_private TO authenticated;

CREATE TYPE public.event_member_role AS ENUM ('ADMIN', 'SCANNER');
CREATE TYPE public.ticket_status AS ENUM ('GENERATED', 'SOLD', 'USED', 'REVOKED');
CREATE TYPE public.scan_result AS ENUM (
  'APPROVED',
  'ALREADY_USED',
  'INVALID',
  'REVOKED'
);

CREATE TABLE public.events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug = lower(btrim(slug)) AND slug <> ''),
  name text NOT NULL CHECK (btrim(name) <> ''),
  event_date date NOT NULL,
  timezone text NOT NULL CHECK (btrim(timezone) <> ''),
  is_active boolean NOT NULL DEFAULT true,
  entry_enabled boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.profiles (
  id uuid PRIMARY KEY REFERENCES auth.users (id) ON DELETE CASCADE,
  display_name text CHECK (display_name IS NULL OR btrim(display_name) <> ''),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.event_memberships (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE CASCADE,
  role public.event_member_role NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  created_by uuid REFERENCES auth.users (id) ON DELETE SET NULL,
  CONSTRAINT event_memberships_one_role_per_event UNIQUE (event_id, user_id),
  CONSTRAINT event_memberships_profile_fk
    FOREIGN KEY (user_id) REFERENCES public.profiles (id) ON DELETE CASCADE,
  CONSTRAINT event_memberships_no_self_grant CHECK (created_by IS NULL OR created_by <> user_id)
);

CREATE TABLE public.ticket_batches (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  batch_number integer NOT NULL CHECK (batch_number > 0),
  quantity integer NOT NULL CHECK (quantity > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ticket_batches_event_batch_unique UNIQUE (event_id, batch_number),
  CONSTRAINT ticket_batches_id_event_unique UNIQUE (id, event_id)
);

CREATE TABLE public.tickets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  public_ticket_id text NOT NULL UNIQUE CHECK (btrim(public_ticket_id) <> ''),
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  batch_id uuid NOT NULL,
  qr_payload_ciphertext bytea NOT NULL CHECK (octet_length(qr_payload_ciphertext) > 0),
  qr_token_hash bytea NOT NULL UNIQUE CHECK (octet_length(qr_token_hash) = 32),
  status public.ticket_status NOT NULL DEFAULT 'GENERATED',
  generated_at timestamptz NOT NULL DEFAULT now(),
  sold_at timestamptz,
  used_at timestamptz,
  revoked_at timestamptz,
  redeemed_by_staff_id uuid REFERENCES public.profiles (id) ON DELETE RESTRICT,
  buyer_name text CHECK (buyer_name IS NULL OR btrim(buyer_name) <> ''),
  buyer_phone text CHECK (buyer_phone IS NULL OR btrim(buyer_phone) <> ''),
  CONSTRAINT tickets_id_event_unique UNIQUE (id, event_id),
  CONSTRAINT tickets_batch_event_fk
    FOREIGN KEY (batch_id, event_id)
    REFERENCES public.ticket_batches (id, event_id)
    ON DELETE RESTRICT,
  CONSTRAINT tickets_generated_after_creation CHECK (sold_at IS NULL OR sold_at >= generated_at),
  CONSTRAINT tickets_used_after_generation
    CHECK (
      used_at IS NULL
      OR (
        used_at >= generated_at
        AND (sold_at IS NULL OR used_at >= sold_at)
      )
    ),
  CONSTRAINT tickets_revoked_after_creation
    CHECK (revoked_at IS NULL OR revoked_at >= COALESCE(sold_at, generated_at)),
  CONSTRAINT tickets_status_timestamps_consistent CHECK (
    (status = 'GENERATED'
      AND sold_at IS NULL AND used_at IS NULL AND revoked_at IS NULL
      AND redeemed_by_staff_id IS NULL)
    OR
    (status = 'SOLD'
      AND sold_at IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL
      AND redeemed_by_staff_id IS NULL)
    OR
    (status = 'USED'
      AND used_at IS NOT NULL AND revoked_at IS NULL
      AND redeemed_by_staff_id IS NOT NULL)
    OR
    (status = 'REVOKED'
      AND revoked_at IS NOT NULL AND used_at IS NULL
      AND redeemed_by_staff_id IS NULL)
  )
);

CREATE TABLE public.scan_logs (
  scan_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id uuid NOT NULL REFERENCES public.events (id) ON DELETE RESTRICT,
  ticket_id uuid,
  staff_user_id uuid NOT NULL REFERENCES auth.users (id) ON DELETE RESTRICT,
  result public.scan_result NOT NULL,
  scanned_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT scan_logs_ticket_event_fk
    FOREIGN KEY (ticket_id, event_id)
    REFERENCES public.tickets (id, event_id)
    ON DELETE RESTRICT
);

CREATE INDEX event_memberships_user_event_idx
  ON public.event_memberships (user_id, event_id);
CREATE INDEX ticket_batches_event_created_idx
  ON public.ticket_batches (event_id, created_at DESC);
CREATE INDEX tickets_event_status_generated_idx
  ON public.tickets (event_id, status, generated_at DESC);
CREATE INDEX tickets_batch_id_idx ON public.tickets (batch_id);
CREATE INDEX tickets_redeemed_by_staff_idx
  ON public.tickets (redeemed_by_staff_id)
  WHERE redeemed_by_staff_id IS NOT NULL;
CREATE INDEX scan_logs_event_scanned_idx
  ON public.scan_logs (event_id, scanned_at DESC);
CREATE INDEX scan_logs_ticket_idx
  ON public.scan_logs (ticket_id)
  WHERE ticket_id IS NOT NULL;
CREATE INDEX scan_logs_staff_scanned_idx
  ON public.scan_logs (staff_user_id, scanned_at DESC);

COMMENT ON COLUMN public.tickets.qr_payload_ciphertext IS
  'Versioned application-encrypted original QR payload. Decryption keys belong only in a trusted server/Edge Function secret store.';
COMMENT ON COLUMN public.events.entry_enabled IS
  'Admin-controlled event-day scan gate. Redemption requires both is_active and entry_enabled.';
COMMENT ON COLUMN public.tickets.qr_token_hash IS
  'Unique SHA-256 digest of the exact UTF-8 QR payload; never store the raw credential in scan_logs.';
COMMENT ON COLUMN public.tickets.redeemed_by_staff_id IS
  'Authenticated staff profile that performed the successful atomic redemption; set only by trusted server logic.';
COMMENT ON TABLE public.scan_logs IS
  'Append-only entry-attempt audit. Browser roles receive no insert, update, or delete privileges.';

-- This narrowly scoped helper is required by RLS policies on event_memberships.
-- It reads only the caller's own event role. Fixed search_path and qualified
-- references prevent object-shadowing; the trusted postgres owner bypasses RLS,
-- avoiding recursive policy evaluation.
CREATE FUNCTION vertex_private.has_event_role(
  p_event_id uuid,
  p_role public.event_member_role
)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.event_memberships AS membership
    WHERE membership.event_id = p_event_id
      AND membership.user_id = (SELECT auth.uid())
      AND membership.role = p_role
  );
$function$;

ALTER FUNCTION vertex_private.has_event_role(uuid, public.event_member_role) OWNER TO postgres;
REVOKE ALL ON FUNCTION vertex_private.has_event_role(uuid, public.event_member_role)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION vertex_private.has_event_role(uuid, public.event_member_role)
  TO authenticated;

-- A trusted scanner adapter hashes the exact QR payload bytes with SHA-256
-- before calling this RPC. Raw QR credentials never enter the database or logs.
-- GENERATED and SOLD are both eligible; SOLD remains sales-tracking metadata.
-- The event and ticket row locks serialize entry closure and concurrent scans.
-- Ticket mutation and scan-log insertion run in the same RPC transaction.
CREATE FUNCTION public.redeem_ticket(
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
      -- Capture time only after the row lock is acquired. A sale update that
      -- commits while this scan waits is therefore reflected in sold_at.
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

ALTER TABLE public.events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.events FORCE ROW LEVEL SECURITY;
ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE public.event_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_memberships FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ticket_batches FORCE ROW LEVEL SECURITY;
ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tickets FORCE ROW LEVEL SECURITY;
ALTER TABLE public.scan_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.scan_logs FORCE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE
  public.events,
  public.profiles,
  public.event_memberships,
  public.ticket_batches,
  public.tickets,
  public.scan_logs
FROM PUBLIC, anon, authenticated;

REVOKE USAGE ON TYPE public.event_member_role, public.ticket_status, public.scan_result
  FROM PUBLIC, anon, authenticated;
GRANT USAGE ON TYPE public.event_member_role, public.ticket_status, public.scan_result
  TO authenticated;

GRANT SELECT ON TABLE public.events TO authenticated;
GRANT UPDATE (entry_enabled) ON TABLE public.events TO authenticated;
GRANT SELECT (id, display_name, created_at) ON TABLE public.profiles TO authenticated;
GRANT SELECT (id, event_id, user_id, role, created_at, created_by)
  ON TABLE public.event_memberships TO authenticated;
GRANT SELECT ON TABLE public.ticket_batches TO authenticated;
GRANT SELECT (
  id,
  public_ticket_id,
  event_id,
  batch_id,
  status,
  generated_at,
  sold_at,
  used_at,
  revoked_at,
  redeemed_by_staff_id,
  buyer_name,
  buyer_phone
) ON TABLE public.tickets TO authenticated;
GRANT SELECT (scan_id, event_id, ticket_id, staff_user_id, result, scanned_at)
  ON TABLE public.scan_logs TO authenticated;

-- No INSERT, UPDATE, or DELETE grants or policies are created for browser roles.
-- All anonymous access and all unlisted authenticated access remain denied.
CREATE POLICY events_read_members
  ON public.events FOR SELECT TO authenticated
  USING (
    vertex_private.has_event_role(id, 'ADMIN'::public.event_member_role)
    OR vertex_private.has_event_role(id, 'SCANNER'::public.event_member_role)
  );

CREATE POLICY events_admin_toggle_entry
  ON public.events FOR UPDATE TO authenticated
  USING (vertex_private.has_event_role(id, 'ADMIN'::public.event_member_role))
  WITH CHECK (vertex_private.has_event_role(id, 'ADMIN'::public.event_member_role));

CREATE POLICY profiles_read_self
  ON public.profiles FOR SELECT TO authenticated
  USING (id = (SELECT auth.uid()));

CREATE POLICY event_memberships_read_self_or_admin
  ON public.event_memberships FOR SELECT TO authenticated
  USING (
    user_id = (SELECT auth.uid())
    OR vertex_private.has_event_role(event_id, 'ADMIN'::public.event_member_role)
  );

CREATE POLICY ticket_batches_read_admin
  ON public.ticket_batches FOR SELECT TO authenticated
  USING (vertex_private.has_event_role(event_id, 'ADMIN'::public.event_member_role));

CREATE POLICY tickets_read_admin
  ON public.tickets FOR SELECT TO authenticated
  USING (vertex_private.has_event_role(event_id, 'ADMIN'::public.event_member_role));

CREATE POLICY scan_logs_read_admin
  ON public.scan_logs FOR SELECT TO authenticated
  USING (vertex_private.has_event_role(event_id, 'ADMIN'::public.event_member_role));

INSERT INTO public.events (slug, name, event_date, timezone, is_active, entry_enabled)
VALUES (
  'christmas-after-dark',
  'Christmas After Dark',
  DATE '2026-12-26',
  'Asia/Kolkata',
  true,
  false
);

COMMIT;
