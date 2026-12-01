-- Limit event entry opening/closing to event ADMINs with an AAL2 session.
-- Migration 001 is already deployed; do not edit or re-run it.

BEGIN;

ALTER POLICY events_admin_toggle_entry
  ON public.events
  USING (
    vertex_private.has_event_role(id, 'ADMIN'::public.event_member_role)
    AND COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
  )
  WITH CHECK (
    vertex_private.has_event_role(id, 'ADMIN'::public.event_member_role)
    AND COALESCE((SELECT auth.jwt() ->> 'aal'), '') = 'aal2'
  );

COMMIT;
