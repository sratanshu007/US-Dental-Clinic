// Single owner for outbound_tasks.status transitions (P0-7).
import { and, eq, inArray } from "drizzle-orm";
import { db, schema } from "../db";
import { notifyClinic } from "./notify";

export type OutboundTask = typeof schema.outboundTasks.$inferSelect;
export type TaskStatus = "PENDING" | "IN_PROGRESS" | "DONE" | "FAILED" | "CANCELLED";

/** Cancel pending outbound tasks tied to an appointment (e.g. on cancellation or reschedule). */
export async function cancelOpenTasks(appointmentId: string, tx: Pick<typeof db, "update"> = db) {
  await tx
    .update(schema.outboundTasks)
    .set({ status: "CANCELLED" })
    .where(and(eq(schema.outboundTasks.appointmentId, appointmentId), inArray(schema.outboundTasks.status, ["PENDING"])));
}

export async function transitionTask(
  id: string,
  from: TaskStatus[],
  to: TaskStatus,
  patch: Partial<Pick<OutboundTask, "attempts" | "nextAttemptAt" | "lastError">> = {},
): Promise<OutboundTask | null> {
  const [row] = await db
    .update(schema.outboundTasks)
    .set({ status: to, ...patch, updatedAt: new Date() })
    .where(and(eq(schema.outboundTasks.id, id), inArray(schema.outboundTasks.status, from)))
    .returning();
  if (!row) {
    console.warn(`[tasks] illegal task transition ignored: ${id} ${from.join("|")} -> ${to}`);
  }
  return row ?? null;
}

export async function retryOrFail(
  task: Pick<OutboundTask, "id" | "clinicId" | "attempts" | "maxAttempts" | "status">,
  reason: string,
  delayMs = 15 * 60_000,
): Promise<OutboundTask | null> {
  if (task.attempts >= task.maxAttempts) {
    const failed = await transitionTask(
      task.id,
      ["PENDING", "IN_PROGRESS"],
      "FAILED",
      { lastError: reason },
    );
    if (failed) {
      await notifyClinic(
        task.clinicId,
        "SYSTEM",
        "Outbound task failed",
        `An automated outreach task reached max attempts (${task.maxAttempts}): ${reason}.`,
        "/calls",
      ).catch(() => {});
    }
    return failed;
  }
  return transitionTask(
    task.id,
    ["PENDING", "IN_PROGRESS"],
    "PENDING",
    { lastError: reason, nextAttemptAt: new Date(Date.now() + delayMs) },
  );
}
