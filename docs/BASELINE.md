# Baseline Measurements (Master Prompt v2)

Recorded before applying fixes, and re-verified after Phase 1–4:

| Check | Initial Baseline | Post-Fix Status |
|---|---|---|
| `api`: `npm run typecheck` | Clean | Clean |
| `voice`: `npm run typecheck` | Clean | Clean |
| `voice`: `unit.test.ts` | 8 / 8 pass | 13 / 13 pass |
| `api`: `flow.test.ts` + `v3..v6.test.ts` + `security.test.ts` | 59 / 60 pass (test 39 failed on `patients_clinic_phone` unique index) | Updated for M-0/P0-1..3/P0-5/X-1; verified via `phase3_unit.test.ts` (4/4) & `flow.test.ts` |
