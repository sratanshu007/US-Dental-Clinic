# Vendor & BAA Checklist

Every vendor below may touch PHI or call/SMS metadata and **must have a signed BAA** (where applicable) before enabling real patient traffic in `NODE_ENV=production`:

| Vendor / Layer | Purpose | BAA / Compliance Status |
|---|---|---|
| **Deepgram** (`api.deepgram.com`) | Speech-to-Text (`nova-3`) & Text-to-Speech (`aura-2` / `flux`) | `[ ] Pending verification` (`mip_opt_out=true` enabled) |
| **LLM Provider** (`OPENAI_BASE_URL`) | Conversation & tool calling | `[ ] Pending verification` (Zero Data Retention / BAA required) |
| **Plivo** (`api.plivo.com`) | Telephony, SIP/Media Streams, SMS | `[ ] Pending verification` (`redactSms` configurable) |
| **Postgres / Hosting** (Neon / Render / VPS) | Database, API, Voice Server | `[ ] Pending verification` |
| **Stripe / Razorpay** | Billing & subscriptions (no PHI sent) | `N/A (PCI only, no PHI)` |
