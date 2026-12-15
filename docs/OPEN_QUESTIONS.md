# Open Questions for Legal Counsel

1. **TCPA & State Calling Windows**: Confirm whether 08:00–20:00 (stricter state rules, e.g., FL/OK/WA) vs. 08:00–21:00 federal TCPA should be the default envelope, and whether Sunday/state-holiday blocks are required.
2. **Two-Party Recording Consent States**: Confirm exact per-state AI + recording disclosure wording and whether `recordOnlyAfterDisclosure` buffer-discard is required before playing the disclosure.
3. **Consent Retention Period**: `consent_events` is excluded from `purgeOldData`; confirm exact statutory retention duration (e.g., 4–7 years) and whether `calls.from_number`/`to_number` should be redacted after `retentionDays`.
4. **Missed-Call Text-Back**: Confirm whether automated missed-call SMS to an unconsented inbound caller requires prior express consent or falls under transactional/inquiry response, and approve exact STOP/HELP wording.
5. **10DLC / Toll-Free Verification**: Confirm carrier campaign registration is complete for every clinic sender number before enabling SMS in production.
6. **Review Gating (`services/reviews.ts`)**: Confirm whether `maybeAskForReview` should invite all surveyed patients equally to comply with FTC consumer-review rules.
