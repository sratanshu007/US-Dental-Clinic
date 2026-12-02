-- Rollback for 0006_appointment_patient_name
ALTER TABLE "appointments" DROP COLUMN IF EXISTS "patient_name";
