# VERTEX Events

VERTEX Events is a React/Vite ticket workflow backed by Supabase: generate, store, download, scan, and mark passes as used.

## Local development

The browser uses only `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY`. Supabase service-role and QR-encryption secrets must remain in Edge Function secrets.

Run `npm.cmd run dev` from this workspace. The active organizer workflow uses a private organizer link; it does not use email/password, MFA, or event membership. The `/scan` route is separate and exchanges a scanner link for a scanner-only session.

Ticket batches accept 1–500 tickets, use unique encrypted QR credentials and sequential serial numbers, and are committed atomically with a retry key. Ticket artwork is stored in the private `vertex-ticket-artwork` bucket and shared through the saved template.

## Test backend

The isolated test project is `nzwzwmfruurhyexhdjbb`. Migrations 001–006 are applied there; migration 001 remains unchanged. This test deployment does not change production or import the legacy local tickets.

Required Edge Functions:

- `exchange-organizer-link`
- `organizer-dashboard`
- `upload-ticket-artwork`
- `admin-tickets`
- `generate-tickets`
- `export-tickets`
- `get-ticket-template`
- `save-ticket-template`
- `issue-scanner-link`
- `revoke-scanner-link`
- `exchange-scanner-link`
- `redeem-scanner`

Organizer and scanner endpoints use custom, restricted bearer sessions and perform server-side authorization. Their Edge gateway JWT verification is disabled to allow link exchange; this does not remove handler authorization. Service-role credentials are never sent to the browser.

Required Edge Function secret names:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `SUPABASE_PUBLISHABLE_KEY` or `SUPABASE_ANON_KEY`
- `QR_ENCRYPTION_KEY_B64`
- `APP_BASE_URL`

`APP_BASE_URL` must be a public HTTPS origin before scanner links can be shared with staff phones. `http://localhost:5173` is suitable only for local testing and cannot be opened on other devices.

## Checks

Run `npm.cmd run lint` and `npm.cmd run build`. Before any remote database or function operation, confirm the CLI target is the isolated test project. Never push migrations or deploy functions to production without explicit approval.

## Vercel deployment (test project only)

The repository includes Vercel SPA rewrites for `/dashboard`, `/generate`, `/tickets`, `/design`, `/scanner-access`, and `/scan`; Vercel builds with `npm run build` and serves `dist`.

1. Import this project into Vercel from its Git repository.
2. In Vercel Project Settings → Environment Variables, set `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` to the isolated test project's values. Set `VITE_ENABLE_LIVE_SCANNER=true` only while deploying against the test project. Do not configure production Supabase credentials.
3. Deploy a Preview build and verify it uses the test project before promoting or sharing it. The Supabase browser key is publishable; never add a service-role key to Vercel frontend variables.
4. After Vercel supplies the public HTTPS deployment URL, set the test project's Edge Function secret `APP_BASE_URL` to that origin. Newly issued staff links will then use the deployed `/scan` URL. Keep `APP_BASE_URL` off the frontend.
