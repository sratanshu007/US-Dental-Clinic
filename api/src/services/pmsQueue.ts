// Fire-and-forget hand-off to Open Dental sync (and async NexHealth cancellation).
import type { Clinic } from "../db/schema";

export function queuePmsPush(clinic: Pick<Clinic, "id" | "pmsType">, appointmentId: string, replacedId?: string) {
  if (clinic.pmsType === "NONE" || process.env.PMS_SYNC_INLINE === "false") return;
  if (clinic.pmsType === "NEXHEALTH") return; // Live NexHealth booking push runs inline in scheduling.ts
  setImmediate(() => {
    import("./pms")
      .then((m) => m.pushAppointment(clinic.id, appointmentId, replacedId))
      .catch((e) => console.error("[pms] push failed", (e as Error).message));
  });
}

export function queueNexhealthCancel(clinic: Clinic, pmsAppointmentId: string | null | undefined) {
  if (clinic.pmsType !== "NEXHEALTH" || !pmsAppointmentId || process.env.PMS_SYNC_INLINE === "false") return;
  setImmediate(() => {
    import("./nexhealth")
      .then((m) => m.cancelNexhealthAppointment(clinic, pmsAppointmentId))
      .catch((e) => console.error("[nexhealth] cancel failed", (e as Error).message));
  });
}
