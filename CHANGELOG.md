# Changelog

## v6.2 (Unreleased — Master Prompt v2 Hardening)

- **Phase 1 (Voice lifecycle & webhook trust)**: PHI-free LLM error logs (`voice/src/llm.ts`), greeting disclosure fix (`M-1`), `webhook_nonces` replay protection & rate limits (`X-1`, `M-6`), constructor-attached STT/TTS listeners + STT auto-reconnect + `SIGTERM` drain + `/plivo/fallback-xml` (`P0-4`, `P0-5`).
- **Phase 2 (Identity & shared phones)**: Non-unique `patients_clinic_phone_idx` (`M-0`), no auto-verify on booking existing patient (`P0-1`), `findPatientForPhone` / `createPatient` (`P0-2`), strict First Name + DOB with `verify_attempts` 24h cross-call lockout (`P0-3`), neutral `/calls/start` & updated prompt/tool schemas (`M-3`).
- **Phase 3 (Tools, jobs, scheduling & normalization)**: Sequential tool calls + `finish_reason` + `LLM_TOKEN_PARAM` (`P0-6`, `M-5`), `tasks.ts` single-writer + dispatch timeout (`P0-7`), atomic `FOR UPDATE SKIP LOCKED` reminder outbox (`P0-8`), SMS idempotency & no ghost patients (`X-2`, `X-3`), job advisory locks (`X-4`), year rollover + `after/before/time` + per-date managed slots + duplicate guard + post-commit `try/catch` (`S-1..S-11`), `normalizeDob` / NANP `normalizeUsPhone` / Unicode `sameName` (`N-1..N-3`).
- **Phase 4 (US compliance & humanlike voice)**: 08:00–21:00 calling window clamp (`C-1`), `consent_events` (`C-2/3`), `CANCEL` opt-out (`C-4`), `phone_optouts` across all patients on phone (`C-5`), neutral outbound opener + `verify_caller` (`C-7`), after-hours transfer guard (`C-10`), emergency 911 guard (`C-11`), `SentenceSplitter` abbreviations (`P1-2`), `toSpeech` (`P1-9`), `BACKCHANNEL` question guard (`P1-5`), synchronous barge-in history (`P1-6`), removed `[System:]` user injection (`P1-7`).

## v6.1 — 2026-12-07 (clinic admin mobile app)

- New tabs: **Today · Calls · Patients · Alerts · More**. Daily report and CRM open from More.
- Calls: today / 7 / 30 days, totals (calls, booked, minutes), search, filters (booked, needs review, AI called out).
  Call page: summary, outcome, "needs review" reason, **recording player** (streamed with the user's login, every play
  audit-logged), chat-style transcript, call back, open patient.
- Patients: search + filters (has a visit, new, no call consent). Patient page: call/text buttons, consent, insurance,
  notes, upcoming and past visits, calls, feedback, last visit.
- Feedback screen (average rating, low ratings highlighted), Plan & usage screen (minutes this month, what the plan
  includes with 🔒 for higher plans, setup progress). Payments and plan changes stay in the web dashboard.
- More: AI switches now include missed-call text-back, recall calls and Spanish, locked with "Upgrade" when the plan
  doesn't include them. Badges: calls needing review, CRM, low feedback this week.
- Push notifications open the matching screen (call, patient, feedback, plan).
- API: calls list accepts `purpose=RECALL`; patient data includes `lastVisitAt`.
- Mobile config: `extra.webUrl` in `mobile/app.json` (web dashboard address) next to `extra.apiUrl`. New dependency `expo-audio`.

## v6 — 2026-12-07

Pricing and plan limits (enforced in the API, shown in the apps)
- Starter **$499**/month: 1,500 min, 3 dentists, 24/7 answering, booking, reminders, missed-call text-back.
- Growth **$799**/month: 3,000 min, 6 dentists, + no-show rebooking, feedback calls, recall calls, Google review requests, CRM, Open Dental sync.
- Pro **$1,099**/month: 6,000 min, unlimited dentists, 5 extra numbers, + Spanish, priority support.
- Turning on a feature outside the plan returns 403 `PLAN_UPGRADE` with "included from the X plan"; background jobs
  check the plan too, so a downgrade switches features off without editing settings.

Recall calls (Growth+)
- Migration 0006: `patients.last_visit_at`, `recall_last_at`; `clinics.recall_enabled`, `recall_months`, `recall_daily_limit`.
- Hourly job: patients whose last visit is older than N months, with call consent, no future visit, no open task, not
  contacted in 30 days, up to the daily limit. SMS instead when they only agreed to texts (and the clinic allows it).
- Last visit is set when staff mark "Came" and from the patient import. New `RECALL` prompt with identity check and opt-out.

Patient CSV import
- `POST /api/patients/import` (owner): name, phone, email, last visit, sms_ok / call_ok. Consent is imported only when the
  owner confirms it. Audited. Web: Patients → Import CSV.

Spanish (Pro)
- `clinics.spanish_enabled`. The voice agent switches to `STT_LANGUAGE=multi` and the Aura-2 Spanish voice (`SPANISH_VOICE`,
  default `aura-2-selena-es`, which also speaks English), adds Spanish rules to the prompt and "Para español, puede hablar en español."

Razorpay subscriptions
- `POST /api/integrations/billing/razorpay {plan}` returns a Razorpay subscription link; `/webhooks/razorpay`
  (HMAC-SHA256 signature) keeps billing status in sync: active/charged → ACTIVE, pending/halted → PAST_DUE, cancelled/expired → CANCELED.

Setup wizard
- `/setup` page and `GET/PATCH /api/setup`, `POST /api/setup/10dlc`, `POST /api/setup/complete`: clinic details, hours,
  dentists & services, AI knowledge, follow-ups, patient import, phone forwarding guide, test call (ticks itself on the
  first call), 10DLC details (EIN kept out of general settings), plan & billing. Dashboard banner until finished.

## v5 — 2026-12-07

Voice agent
- Fix: a caller speaking during a schedule lookup no longer cancels it; the AI answers "I'm here, just checking"
  and the caller's words are added after the result (30 Nov test call: 17 s silence, then a loop).
- Fix: tool results are always saved in the conversation, so the AI can't lose track of a booking.
- Fix: a failed reply plays a short apology instead of silence.
- Lookup timeouts (`TOOL_TIMEOUT_MS`, 6 s; booking/reschedule/cancel 12 s). A timed-out booking is never reported as booked.
- New defaults for natural turn-taking: endpointing 600 ms, incomplete wait 1000 ms, "Mm-hmm" filler off, STT language `en`, temperature 0.4, max tokens 150.
- Call quality counters (reply times, failed/slow lookups) sent with each call.
- Call recording (both sides, one WAV), uploaded to the API at the end of the call.
- Prompt: "Listen first" rules, confirm before booking, only mention a text when one is sent, explain follow-up calls,
  clinic insurance list and booking rules. `DEMO_MODE=1` demo prompt.

API
- Migration 0005: `calls.quality_json`, `needs_review`, `recording_path`, `recording_seconds`;
  `clinics.insurance_accepted`, `clinic_rules`, `google_review_url`, `record_calls`, `missed_call_text_back`.
- `POST /internal/calls/:id/recording` (voice agent only), `GET /api/calls/:id/recording` (audited).
- Recordings encrypted with AES-256-GCM, path-traversal safe, purged with the retention period.
- Bad calls flagged `needsReview` + ops alert without patient data.
- `book_appointment` returns `confirmationText`.
- Google review text after 4–5 star feedback (call or SMS); missed-call text-back (setting, once a day per number).
- Plans: Starter 24/7, Pro $699.

Web
- Calls list: "review" badge. Call page: recording player (fetched with the user's login) and what went wrong.
- Settings: insurance accepted, booking rules, record calls, missed-call text-back, Google review link.

Deploy
- API image creates `/data/recordings`; production compose mounts a `recordings` volume; nightly backup syncs it to S3 (KMS).

Tests: API 54/54, voice 9/9 (new: v5.test.ts, recorder, prompts).
