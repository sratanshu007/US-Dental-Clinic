# Compliance Design Notes (Configurable — Not Legal Advice)

These mechanisms are **configurable and designed to support** US healthcare/telephony workflows. Legal sign-off is required before production use (see `docs/OPEN_QUESTIONS.md`).

- **TCPA Calling Window (`C-1`)**: `clampCallingWindow()` enforces a conservative 08:00–21:00 local envelope; clinics can narrow it further via `callingHoursStart` / `callingHoursEnd`.
- **Consent Ledger (`C-2`, `C-3`)**: `consent_events` records `GRANT` / `REVOKE` events with source, channel, and text shown, and is excluded from `purgeOldData`.
- **Opt-Out Scope & Keywords (`C-4`, `C-5`)**: `STOP`, `STOPALL`, `UNSUBSCRIBE`, `END`, `QUIT`, `OPTOUT`, `REVOKE`, and exact `CANCEL` trigger `phone_optouts` across all patient records sharing the phone number within the clinic, and cancel pending `outbound_tasks`.
- **Neutral Outbound Opener (`C-7`)**: Outbound calls do not state the patient's name until `verify_caller` (first name + DOB) succeeds.
- **After-Hours Transfer & Emergency Triage (`C-10`, `C-11`)**: `transfer_requested` checks clinic `businessHours` before returning a transfer number; emergency keywords trigger an immediate 911 instruction in code.
- **PHI-Free Logging**: LLM error logs (`voice/src/llm.ts`) log HTTP status + `x-request-id` only, never caller speech or response bodies.
