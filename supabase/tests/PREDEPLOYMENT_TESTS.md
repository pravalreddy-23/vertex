# Pre-deployment integration tests

These are prepared acceptance tests, not executed tests. Run them only against
an isolated Supabase project after migrations 002 through 008 are reviewed and
applied and the paired Edge Functions are deployed. Do not use production
tickets or credentials. Migration 008 adds only schema, functions, and indexes;
it does not modify existing ticket rows.

## Import integrity and idempotency

1. **Same ticket, fresh AES-GCM nonce**
   - Submit one valid ticket import, then retry the identical payload so the
     Edge Function creates a new ciphertext with a different random nonce.
   - Expect the retry to report one already-present ticket.
   - Confirm the stored ciphertext is byte-for-byte unchanged from the first
     import, while the stored SHA-256 hash and ticket identity still match.
   - Confirm the trusted Edge Function decrypts the existing ciphertext and
     verifies its plaintext hash before returning success.
2. **Conflicting QR hash**
   - Attempt to import the same QR payload hash under a different public ticket
     ID, then attempt the same public ticket ID with a different payload/hash.
   - Expect a conflict and no changes to the existing row or batch.
3. **Revoked versus active state**
   - Retry an existing GENERATED ticket as REVOKED and an existing REVOKED
     ticket as GENERATED.
   - Expect both state mismatches to conflict without overwriting status or
     ciphertext. With a known source revocation timestamp, also retry with a
     different timestamp and expect a conflict.

## Concurrency and authorization

4. **Concurrent import and generation**
   - Start a migration and a batch-generation request for the same event at
     the same time, using distinct ticket IDs.
   - Expect both transactions to complete without duplicate batch numbers,
     partial batches, or lost tickets. Verify both operations serialize on the
     same event-row `FOR UPDATE` lock.
5. **AAL1 redemption rejection**
   - Call `redeem_ticket` as an authenticated event member whose JWT has
     `aal: aal1`.
   - Expect SQLSTATE `42501`, no ticket state change, and no scan log.
6. **AAL1 entry-control rejection**
   - As an event ADMIN with `aal: aal1`, attempt to open and close
     `events.entry_enabled`.
   - Expect RLS denial and no event change. Repeat with AAL2 ADMIN and expect
     the update to succeed; repeat with AAL2 SCANNER and expect denial.
7. **Concurrent duplicate scans**
   - Submit two simultaneous redemption requests for the same eligible ticket
     using authorized AAL2 staff sessions.
   - Expect exactly one APPROVED result, one ALREADY_USED result, one USED
     ticket, and two corresponding scan-log rows.
8. **Download lifecycle**
   - Generate an isolated synthetic ticket and confirm it is returned as
     AVAILABLE while its database status is GENERATED.
   - Generate each export format before invoking
     `organizer-mark-downloaded`; verify the status is SOLD before the browser
     download starts. A failed render/export must not call the status endpoint.
   - Repeat a download and verify `sold_at` is unchanged. Download a USED ticket
     and verify it remains USED. Preview a GENERATED ticket and verify it stays
     GENERATED.
9. **Soft deletion and audit retention**
   - Use isolated synthetic AVAILABLE, SOLD, USED, and REVOKED tickets. Delete
     each individually, then submit a mixed-status bulk deletion.
   - Verify only an active organizer session can invoke deletion; deleted rows
     receive `deleted_at`, are excluded from inventory/counts, and are recorded
     in `ticket_deletion_audit`. Confirm original scan logs and ticket serials
     remain in the database.
   - Scan each deleted QR and expect REVOKED (denied). Generate another batch
     and verify its serials continue increasing rather than reusing deleted
     serials.
10. **Scan/delete race**
    - Race an authorized scan and organizer deletion against one synthetic
      ticket. Both operations must serialize on its ticket row: either scanning
      commits first and the ticket is audited as USED before deletion, or
      deletion commits first and the scan is denied. No deleted ticket may be
      approved or lose its audit/scan history.
11. **Database-backed dashboard totals**
    - Compare the organizer dashboard fields with direct counts over
      `tickets WHERE deleted_at IS NULL`: total, GENERATED/available, SOLD,
      USED, REVOKED, and SOLD + USED/distributed.
    - Verify the totals change after downloads, scans, cancellations, and
      deletions without relying on browser storage.

## Scanner MFA enrollment and challenge

- Sign in as a SCANNER with no verified TOTP factor. Expect the enrollment
  screen, complete enrollment and verification, then confirm access checks
  rerun with AAL2.
- Sign in again with an existing verified factor at AAL1. Expect a TOTP
  challenge before the scanner workspace is displayed.
- Confirm scanning remains disabled after either flow until the scanner
  backend is separately authorized and enabled.
