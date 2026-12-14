// Google review request: after a 4 or 5 star rating, patients who agreed to texts get the clinic's review link.
import { eq } from "drizzle-orm";
import { db, schema } from "../db";
import type { Clinic } from "../db/schema";
import { features } from "./plans";
import { sendSms } from "./sms";

export async function maybeAskForReview(clinic: Clinic, patientId: string, rating: number | null | undefined): Promise<boolean> {
  if (!features(clinic).reviewLinks || !clinic.googleReviewUrl || rating === null || rating === undefined || rating < 4) return false;
  const patient = await db.query.patients.findFirst({ where: eq(schema.patients.id, patientId) });
  if (!patient) return false;
  const r = await sendSms(clinic, patient, `${clinic.name}: thank you! If you have a moment, a quick Google review helps others find us: ${clinic.googleReviewUrl}`, "REVIEW");
  return r.sent;
}
