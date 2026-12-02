import { Router } from "express";
import { z } from "zod";
import { audit } from "../lib/audit";
import { ah } from "../lib/http";
import { clinicScope, requireAuth } from "../middleware/auth";
import {
  bulkUpdateSlots,
  createSlot,
  deleteSlot,
  getSlotsPageData,
  updateSlot,
} from "../services/slots";

export const slotsRouter = Router();
slotsRouter.use(requireAuth);

const dateStr = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be YYYY-MM-DD");

slotsRouter.get("/", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const q = z.object({ date: dateStr.optional() }).parse(req.query);
  const data = await getSlotsPageData(clinicId, q.date);
  await audit(req, { action: "LIST_SLOTS", clinicId, meta: { date: data.date, count: data.slots.length } });
  res.json(data);
}));

slotsRouter.post("/", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    date: dateStr,
    time: z.string().min(4).max(8),
    capacity: z.coerce.number().int().min(1).max(20).default(1),
    isOpen: z.boolean().optional(),
  }).parse(req.body);
  const slot = await createSlot(clinicId, b);
  await audit(req, { action: "CREATE_SLOT", entity: "slot", entityId: slot.id, clinicId, meta: { date: slot.date, time: slot.time, capacity: slot.capacity } });
  res.status(201).json(slot);
}));

slotsRouter.post("/bulk", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    date: dateStr,
    action: z.enum(["open_all", "close_all", "set_capacity"]),
    capacity: z.coerce.number().int().min(1).max(20).optional(),
  }).parse(req.body);
  const out = await bulkUpdateSlots(clinicId, b);
  await audit(req, { action: "BULK_UPDATE_SLOTS", clinicId, meta: { date: b.date, action: b.action, capacity: b.capacity, updated: out.updated } });
  res.json(out);
}));

slotsRouter.patch("/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const b = z.object({
    capacity: z.coerce.number().int().min(1).max(20).optional(),
    isOpen: z.boolean().optional(),
    is_open: z.boolean().optional(),
  }).parse(req.body);
  const isOpen = b.isOpen ?? b.is_open;
  const slot = await updateSlot(clinicId, req.params.id, { capacity: b.capacity, isOpen });
  await audit(req, { action: "UPDATE_SLOT", entity: "slot", entityId: slot.id, clinicId, meta: { capacity: slot.capacity, isOpen: slot.isOpen } });
  res.json(slot);
}));

slotsRouter.delete("/:id", ah(async (req, res) => {
  const clinicId = clinicScope(req);
  const q = z.object({ confirm: z.enum(["true", "false"]).optional() }).parse(req.query);
  const confirm = q.confirm === "true" || req.body?.confirm === true;
  const out = await deleteSlot(clinicId, req.params.id, { confirm });
  await audit(req, { action: "DELETE_SLOT", entity: "slot", entityId: req.params.id, clinicId, meta: { affectedAppointments: out.affectedAppointments } });
  res.json(out);
}));
