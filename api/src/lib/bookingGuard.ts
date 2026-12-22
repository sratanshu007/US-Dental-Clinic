export interface BookingGuardInput {
  upcomingForPatient: number;
  upcomingForPhone: number;
  maxUpcomingPerPhone: number;
  additionalVisit?: boolean;
}

export type BookingGuardVerdict =
  | { ok: true }
  | { ok: false; reason: "duplicate" | "limit" };

/** Pure decision rule preventing silent duplicate bookings and phone-line flooding. */
export function evaluateBookingRules(input: BookingGuardInput): BookingGuardVerdict {
  if (input.upcomingForPatient > 0 && !input.additionalVisit) {
    return { ok: false, reason: "duplicate" };
  }
  if (input.upcomingForPhone >= input.maxUpcomingPerPhone) {
    return { ok: false, reason: "limit" };
  }
  return { ok: true };
}
