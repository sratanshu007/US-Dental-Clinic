"use client";

import Link from "next/link";
import { FormEvent, useEffect, useState } from "react";
import { api } from "@/lib/api";
import { Badge, ErrorBox, Loading, Modal, useApi } from "@/components/ui";

interface BookingSummary {
  id: string;
  patientId: string;
  patientName: string;
  source: string;
  status: string;
  startAt: string;
}

interface SlotRow {
  id: string;
  clinicId: string;
  date: string;
  time: string;
  timeLabel: string;
  when: string;
  startAt: string;
  endAt: string;
  capacity: number;
  booked: number;
  left: number;
  isOpen: boolean;
  isPast: boolean;
  status: "available" | "full" | "closed";
  bookings: BookingSummary[];
}

interface DayTab {
  date: string;
  label: string;
  dayShort: string;
  dateShort: string;
  totalSlots: number;
  totalCapacity: number;
  booked: number;
  left: number;
}

interface SlotsResponse {
  clinic: { id: string; name: string; timezone: string; slotMinutes: number };
  today: string;
  maxDate: string;
  windowDays: number;
  date: string;
  days: DayTab[];
  stats: { slots: number; capacity: number; booked: number; available: number };
  slots: SlotRow[];
  aiPreview: {
    slots: Array<{ slot_id: string; time: string; time_label: string; left: number }>;
    sampleSentence: string;
  };
}

export default function SlotsPage() {
  const [selectedDate, setSelectedDate] = useState<string>("");
  const url = selectedDate ? `/api/slots?date=${selectedDate}` : "/api/slots";
  const { data, error, loading, reload } = useApi<SlotsResponse>(url);

  const [newDate, setNewDate] = useState<string>("");
  const [newTime, setNewTime] = useState<string>("09:00");
  const [newCapacity, setNewCapacity] = useState<number>(2);
  const [formError, setFormError] = useState<string | null>(null);
  const [formOk, setFormOk] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const [actionError, setActionError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkCapacity, setBulkCapacity] = useState<number>(2);

  const [confirmDeleteSlot, setConfirmDeleteSlot] = useState<SlotRow | null>(null);

  useEffect(() => {
    if (data?.date && !selectedDate) {
      setSelectedDate(data.date);
    }
    if (data?.date && !newDate) {
      setNewDate(data.date);
    }
  }, [data?.date, selectedDate, newDate]);

  function selectDay(iso: string) {
    setSelectedDate(iso);
    setNewDate(iso);
    setFormError(null);
    setFormOk(null);
    setActionError(null);
  }

  async function handleAddSlot(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    setFormOk(null);

    if (!newDate) {
      setFormError("Pick a date for the slot.");
      return;
    }
    if (!newTime) {
      setFormError("Enter a start time (HH:MM).");
      return;
    }
    if (!Number.isInteger(newCapacity) || newCapacity < 1 || newCapacity > 20) {
      setFormError("Patients allowed must be between 1 and 20.");
      return;
    }

    setSubmitting(true);
    try {
      const created = await api<SlotRow>("/api/slots", {
        method: "POST",
        body: { date: newDate, time: newTime, capacity: newCapacity },
      });
      setFormOk(`Added ${created.timeLabel} on ${created.date} (${created.capacity} allowed).`);
      if (created.date !== selectedDate) setSelectedDate(created.date);
      await reload();
    } catch (err: any) {
      setFormError(err?.message || "Could not add slot.");
    } finally {
      setSubmitting(false);
    }
  }

  async function patchSlot(slot: SlotRow, patch: { capacity?: number; isOpen?: boolean }) {
    setActionError(null);
    setBusyId(slot.id);
    try {
      await api(`/api/slots/${slot.id}`, { method: "PATCH", body: patch });
      await reload();
    } catch (err: any) {
      setActionError(err?.message || "Could not update slot.");
    } finally {
      setBusyId(null);
    }
  }

  async function runBulk(action: "open_all" | "close_all" | "set_capacity") {
    if (!data) return;
    setActionError(null);
    if (action === "set_capacity" && (!Number.isInteger(bulkCapacity) || bulkCapacity < 1 || bulkCapacity > 20)) {
      setActionError("Enter a number between 1 and 20 before clicking Apply.");
      return;
    }
    setBulkBusy(true);
    try {
      await api("/api/slots/bulk", {
        method: "POST",
        body: {
          date: data.date,
          action,
          ...(action === "set_capacity" ? { capacity: bulkCapacity } : {}),
        },
      });
      await reload();
    } catch (err: any) {
      setActionError(err?.message || "Bulk update failed.");
    } finally {
      setBulkBusy(false);
    }
  }

  async function handleDelete(slot: SlotRow, confirmed = false) {
    setActionError(null);
    if (slot.booked > 0 && !confirmed) {
      setConfirmDeleteSlot(slot);
      return;
    }
    setBusyId(slot.id);
    try {
      await api(`/api/slots/${slot.id}${confirmed ? "?confirm=true" : ""}`, { method: "DELETE" });
      setConfirmDeleteSlot(null);
      await reload();
    } catch (err: any) {
      if (!confirmed && err?.status === 409) {
        setConfirmDeleteSlot(slot);
      } else {
        setActionError(err?.message || "Could not delete slot.");
      }
    } finally {
      setBusyId(null);
    }
  }

  if (loading && !data) return <Loading />;
  if (error && !data) return <ErrorBox error={error} />;
  if (!data) return null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Slots</h1>
          <div className="muted">
            Create open time slots and control how many patients can book each time. The AI receptionist offers only these open slots ({data.clinic.timezone}).
          </div>
        </div>
        <Link href="/settings" className="btn small">Change {data.windowDays}-day range in Settings</Link>
      </div>

      {/* 4 stat cards for the selected day */}
      <div className="grid k4" style={{ marginBottom: 16 }}>
        <div className="card stat">
          <div className="label">Slots</div>
          <div className="value">{data.stats.slots}</div>
          <div className="hint">{data.date}</div>
        </div>
        <div className="card stat">
          <div className="label">Total capacity</div>
          <div className="value">{data.stats.capacity}</div>
          <div className="hint">Patients allowed</div>
        </div>
        <div className="card stat">
          <div className="label">Booked</div>
          <div className="value">{data.stats.booked}</div>
          <div className="hint">Active seats taken</div>
        </div>
        <div className="card stat">
          <div className="label">Still available</div>
          <div className="value" style={{ color: "var(--brand)" }}>{data.stats.available}</div>
          <div className="hint">Open seats left</div>
        </div>
      </div>

      {/* Day tabs for next N days */}
      <div className="day-tabs" role="tablist" aria-label="Next days">
        {data.days.map((d) => {
          const active = d.date === data.date;
          return (
            <button
              key={d.date}
              type="button"
              role="tab"
              aria-selected={active}
              className={`day-tab ${active ? "on" : ""}`}
              onClick={() => selectDay(d.date)}
            >
              <span className="dt-top">{d.dayShort} · {d.dateShort}</span>
              <span className="dt-sub">{d.left} left</span>
            </button>
          );
        })}
      </div>

      <ErrorBox error={actionError || error} />

      <div className="slots-layout">
        {/* Left: Toolbar + Day slots table */}
        <div className="card" style={{ padding: 0 }}>
          <div className="filters" style={{ justifyContent: "space-between" }}>
            <div className="row" style={{ gap: 8 }}>
              <button type="button" className="small" disabled={bulkBusy || !data.slots.length} onClick={() => runBulk("open_all")}>
                Open all
              </button>
              <button type="button" className="small" disabled={bulkBusy || !data.slots.length} onClick={() => runBulk("close_all")}>
                Close all
              </button>
            </div>
            <div className="row" style={{ gap: 6 }}>
              <label htmlFor="bulk-cap" style={{ margin: 0 }}>Set every slot to</label>
              <input
                id="bulk-cap"
                type="number"
                min={1}
                max={20}
                value={bulkCapacity}
                onChange={(e) => setBulkCapacity(Number(e.target.value))}
                style={{ width: 64, padding: "4px 8px" }}
                aria-label="Set every slot capacity"
              />
              <button type="button" className="small primary" disabled={bulkBusy || !data.slots.length} onClick={() => runBulk("set_capacity")}>
                Apply
              </button>
            </div>
          </div>

          {!data.slots.length ? (
            <div className="empty">No slots on this day. Add one using the form.</div>
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Patients allowed</th>
                    <th>Booked</th>
                    <th>Left</th>
                    <th>Status</th>
                    <th>Open</th>
                    <th style={{ textAlign: "right" }}>Delete</th>
                  </tr>
                </thead>
                <tbody>
                  {data.slots.map((slot) => {
                    const busy = busyId === slot.id;
                    const minCap = Math.max(1, slot.booked);
                    return (
                      <tr key={slot.id}>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <b>{slot.timeLabel}</b>
                          {slot.isPast && <span className="badge" style={{ marginLeft: 6 }}>Past</span>}
                        </td>
                        <td>
                          <div className="stepper" role="group" aria-label={`Patients allowed for ${slot.timeLabel}`}>
                            <button
                              type="button"
                              aria-label={`Decrease patients allowed for ${slot.timeLabel}`}
                              disabled={busy || slot.capacity <= minCap}
                              onClick={() => patchSlot(slot, { capacity: slot.capacity - 1 })}
                              title={slot.capacity <= slot.booked ? `Cannot go below ${slot.booked} booked` : "Decrease"}
                            >
                              −
                            </button>
                            <span>{slot.capacity}</span>
                            <button
                              type="button"
                              aria-label={`Increase patients allowed for ${slot.timeLabel}`}
                              disabled={busy || slot.capacity >= 20}
                              onClick={() => patchSlot(slot, { capacity: slot.capacity + 1 })}
                              title={slot.capacity >= 20 ? "Max 20 per slot" : "Increase"}
                            >
                              +
                            </button>
                          </div>
                        </td>
                        <td>
                          <div><b>{slot.booked}</b></div>
                          {slot.bookings.length > 0 && (
                            <div className="slot-bookings">
                              {slot.bookings.map((b) => {
                                const who = b.source === "STAFF" ? "Staff" : b.source === "SMS" ? "Text" : "AI";
                                return (
                                  <Link
                                    key={b.id}
                                    href={`/patients/${b.patientId}`}
                                    className={`slot-chip ${b.source === "STAFF" ? "staff" : ""}`}
                                    title={`${b.patientName} (${who} · ${b.status})`}
                                  >
                                    {b.patientName} · {who}
                                  </Link>
                                );
                              })}
                            </div>
                          )}
                        </td>
                        <td><b>{slot.left}</b></td>
                        <td>
                          <Badge value={slot.status.toUpperCase()} />
                        </td>
                        <td>
                          <button
                            type="button"
                            role="switch"
                            aria-checked={slot.isOpen}
                            aria-label={`Toggle open for ${slot.timeLabel}`}
                            disabled={busy}
                            className={`toggle ${slot.isOpen ? "on" : ""}`}
                            onClick={() => patchSlot(slot, { isOpen: !slot.isOpen })}
                          />
                        </td>
                        <td style={{ textAlign: "right" }}>
                          <button
                            type="button"
                            className="small red"
                            disabled={busy}
                            onClick={() => handleDelete(slot, false)}
                          >
                            Delete
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Right: Add a slot + AI Preview */}
        <div className="grid" style={{ gap: 16 }}>
          <div className="card">
            <h2>Add a slot</h2>
            {formOk && <div className="ok">{formOk}</div>}
            <ErrorBox error={formError} />
            <form onSubmit={handleAddSlot}>
              <div className="field">
                <label htmlFor="slot-date">Date</label>
                <input
                  id="slot-date"
                  type="date"
                  min={data.today}
                  max={data.maxDate}
                  value={newDate}
                  onChange={(e) => setNewDate(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="slot-time">Time</label>
                <input
                  id="slot-time"
                  type="time"
                  value={newTime}
                  onChange={(e) => setNewTime(e.target.value)}
                  required
                />
              </div>
              <div className="field">
                <label htmlFor="slot-capacity">Patients allowed</label>
                <input
                  id="slot-capacity"
                  type="number"
                  min={1}
                  max={20}
                  value={newCapacity}
                  onChange={(e) => setNewCapacity(Number(e.target.value))}
                  required
                />
                <div className="small muted" style={{ marginTop: 6 }}>
                  Patients allowed is how many patients can book the same time. For example, 2 means two patients can both be booked at 10:00 AM.
                </div>
              </div>
              <button type="submit" className="primary" disabled={submitting} style={{ width: "100%", justifyContent: "center" }}>
                {submitting ? "Adding..." : "Add slot"}
              </button>
            </form>
          </div>

          <div className="card">
            <h2>What the AI offers callers</h2>
            <div className="small muted" style={{ marginBottom: 10 }}>
              Open future slots on {data.date} with seats left:
            </div>
            {data.aiPreview.slots.length === 0 ? (
              <div className="small muted">No open slots left on {data.date}. Callers will be offered another day.</div>
            ) : (
              <div className="slots">
                {data.aiPreview.slots.map((s) => (
                  <span key={s.slot_id} className="slot">
                    {s.time_label} <span className="muted small">({s.left} left)</span>
                  </span>
                ))}
              </div>
            )}
            <div className="ai-quote">
              <div className="small muted" style={{ marginBottom: 4 }}>Sample AI response:</div>
              &ldquo;{data.aiPreview.sampleSentence}&rdquo;
            </div>
          </div>
        </div>
      </div>

      {confirmDeleteSlot && (
        <Modal title="Delete booked slot?" onClose={() => setConfirmDeleteSlot(null)}>
          <p style={{ marginTop: 0 }}>
            The slot on <b>{confirmDeleteSlot.date}</b> at <b>{confirmDeleteSlot.timeLabel}</b> currently has{" "}
            <b>{confirmDeleteSlot.booked} booked appointment{confirmDeleteSlot.booked === 1 ? "" : "s"}</b>.
          </p>
          <p className="muted">
            Deleting this slot will mark {confirmDeleteSlot.booked === 1 ? "that appointment" : "those appointments"} as{" "}
            <b>Needs reschedule</b> and create a clinic notification so staff can follow up.
          </p>
          <div className="row" style={{ justifyContent: "flex-end", marginTop: 16 }}>
            <button type="button" onClick={() => setConfirmDeleteSlot(null)}>Keep slot</button>
            <button
              type="button"
              className="red"
              disabled={busyId === confirmDeleteSlot.id}
              onClick={() => handleDelete(confirmDeleteSlot, true)}
            >
              {busyId === confirmDeleteSlot.id ? "Deleting..." : "Delete slot & mark Needs reschedule"}
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}
