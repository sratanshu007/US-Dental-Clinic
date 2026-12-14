"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { api, todayISO } from "@/lib/api";
import { ErrorBox, Loading, useApi } from "@/components/ui";

interface SlotItem {
  id: string;
  date: string;
  time: string;
  capacity: number;
  isOpen: boolean;
  bookedCount: number;
  availableCount: number;
}

interface DayBucket {
  date: string;
  slots: SlotItem[];
  totalCapacity: number;
  bookedCount: number;
  availableCount: number;
}

interface SlotsPayload {
  timezone: string;
  slotMinutes: number;
  days: DayBucket[];
}

function formatTime12(hhmm: string): string {
  const [hStr, mStr] = hhmm.split(":");
  const h = Number(hStr);
  const suffix = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 === 0 ? 12 : h % 12;
  return `${String(h12).padStart(2, "0")}:${mStr} ${suffix}`;
}

function formatDayPill(iso: string, isToday: boolean): string {
  const [y, m, d] = iso.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const mon = dt.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const wk = isToday ? "Today" : dt.toLocaleString("en-US", { weekday: "short", timeZone: "UTC" });
  return `${wk} · ${mon} ${d}`;
}

export default function SlotsPage() {
  const settings = useApi<any>("/api/settings");
  const tz = settings.data?.clinic.timezone as string | undefined;
  const [fromDate, setFromDate] = useState("");
  const [selectedDate, setSelectedDate] = useState("");

  useEffect(() => {
    if (tz && !fromDate) {
      const today = todayISO(tz);
      setFromDate(today);
      setSelectedDate(today);
    }
  }, [tz, fromDate]);

  const slotsRes = useApi<SlotsPayload>(fromDate ? `/api/slots?from=${fromDate}&days=7` : null);

  // Add slot form
  const [newDate, setNewDate] = useState("");
  const [newTime, setNewTime] = useState("09:00 AM");
  const [newCapacity, setNewCapacity] = useState("2");
  const [bulkCapacity, setBulkCapacity] = useState("2");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (selectedDate) setNewDate(selectedDate);
  }, [selectedDate]);

  async function addSlot(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api("/api/slots", {
        method: "POST",
        body: {
          date: newDate || selectedDate,
          time: newTime,
          capacity: Math.max(1, Number(newCapacity) || 2),
          isOpen: true,
        },
      });
      if (newDate && newDate !== selectedDate) {
        if (slotsRes.data?.days.some((d) => d.date === newDate)) setSelectedDate(newDate);
      }
      await slotsRes.reload();
    } catch (e: any) {
      setErr(e.message || "Failed to add slot");
    } finally {
      setBusy(false);
    }
  }

  async function toggleOpen(slot: SlotItem) {
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/slots/${slot.id}`, { method: "PATCH", body: { isOpen: !slot.isOpen } });
      await slotsRes.reload();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function updateCapacity(slot: SlotItem, delta: number) {
    const next = Math.max(1, slot.capacity + delta);
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/slots/${slot.id}`, { method: "PATCH", body: { capacity: next } });
      await slotsRes.reload();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function removeSlot(slot: SlotItem) {
    setBusy(true);
    setErr(null);
    try {
      await api(`/api/slots/${slot.id}`, { method: "DELETE" });
      await slotsRes.reload();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  async function runBulk(action: "open_all" | "close_all" | "set_capacity") {
    if (!selectedDate) return;
    setBusy(true);
    setErr(null);
    try {
      await api("/api/slots/bulk", {
        method: "POST",
        body: {
          date: selectedDate,
          action,
          ...(action === "set_capacity" ? { capacity: Math.max(1, Number(bulkCapacity) || 2) } : {}),
        },
      });
      await slotsRes.reload();
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusy(false);
    }
  }

  if (!settings.data || !slotsRes.data || !selectedDate) return <Loading />;

  const days = slotsRes.data.days;
  const activeDay = days.find((d) => d.date === selectedDate) ?? days[0];
  const daySlots = activeDay?.slots ?? [];

  return (
    <div style={{ display: "grid", gap: 18 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12, flexWrap: "wrap" }}>
        <div>
          <h1 style={{ margin: 0, fontSize: 26 }}>Slots</h1>
          <p className="muted" style={{ margin: "4px 0 0" }}>
            Create open time slots and control how many patients can book each time. The AI receptionist offers only these open slots ({slotsRes.data.timezone}).
          </p>
        </div>
        <Link href="/settings" className="btn btn-secondary">
          Change 7-day range in Settings
        </Link>
      </div>

      <ErrorBox error={err || slotsRes.error || null} />

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
        <div className="card" style={{ padding: 16 }}>
          <div className="muted" style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5 }}>SLOTS</div>
          <div style={{ fontSize: 28, fontWeight: 800, marginTop: 4 }}>{daySlots.length}</div>
          <div className="muted" style={{ fontSize: 12 }}>{activeDay.date}</div>
        </div>
        <div className="card" style={{ padding: 16 }}>
          <div className="muted" style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5 }}>TOTAL CAPACITY</div>
          <div style={{ fontSize: 28, fontWeight: 800, marginTop: 4 }}>{activeDay.totalCapacity}</div>
          <div className="muted" style={{ fontSize: 12 }}>Patients allowed</div>
        </div>
        <div className="card" style={{ padding: 16 }}>
          <div className="muted" style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5 }}>BOOKED</div>
          <div style={{ fontSize: 28, fontWeight: 800, marginTop: 4 }}>{activeDay.bookedCount}</div>
          <div className="muted" style={{ fontSize: 12 }}>Active seats taken</div>
        </div>
        <div className="card" style={{ padding: 16 }}>
          <div className="muted" style={{ fontSize: 11, fontWeight: 700, letterSpacing: 0.5 }}>STILL AVAILABLE</div>
          <div style={{ fontSize: 28, fontWeight: 800, marginTop: 4, color: "#0f766e" }}>{activeDay.availableCount}</div>
          <div className="muted" style={{ fontSize: 12 }}>Open seats left</div>
        </div>
      </div>

      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {days.map((d, idx) => {
          const on = d.date === activeDay.date;
          return (
            <button
              key={d.date}
              type="button"
              onClick={() => setSelectedDate(d.date)}
              style={{
                padding: "9px 14px",
                borderRadius: 10,
                border: on ? "1px solid #0f766e" : "1px solid #e2e8f0",
                background: on ? "#0f766e" : "#ffffff",
                color: on ? "#ffffff" : "#0f172a",
                textAlign: "left",
                cursor: "pointer",
                minWidth: 115,
              }}
            >
              <div style={{ fontWeight: 700, fontSize: 13 }}>{formatDayPill(d.date, idx === 0)}</div>
              <div style={{ fontSize: 11, opacity: on ? 0.9 : 0.65 }}>{d.availableCount} left</div>
            </button>
          );
        })}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.8fr) minmax(290px, 1fr)", gap: 16, alignItems: "start" }}>
        <div className="card" style={{ padding: 16, display: "grid", gap: 14 }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <div style={{ display: "flex", gap: 8 }}>
              <button type="button" className="btn btn-secondary" disabled={busy || !daySlots.length} onClick={() => runBulk("open_all")}>
                Open all
              </button>
              <button type="button" className="btn btn-secondary" disabled={busy || !daySlots.length} onClick={() => runBulk("close_all")}>
                Close all
              </button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span className="muted" style={{ fontSize: 13 }}>Set every slot to</span>
              <input
                type="number"
                min={1}
                max={50}
                value={bulkCapacity}
                onChange={(e) => setBulkCapacity(e.target.value)}
                style={{ width: 62, padding: "6px 8px", borderRadius: 8, border: "1px solid #cbd5e1" }}
              />
              <button
                type="button"
                className="btn"
                style={{ background: "#0f766e", color: "#fff" }}
                disabled={busy || !daySlots.length}
                onClick={() => runBulk("set_capacity")}
              >
                Apply
              </button>
            </div>
          </div>

          {!daySlots.length ? (
            <div className="muted" style={{ textAlign: "center", padding: "32px 12px" }}>
              No slots on this day. Add one using the form.
            </div>
          ) : (
            <div style={{ display: "grid", gap: 10 }}>
              {daySlots.map((s) => (
                <div
                  key={s.id}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    padding: "12px 14px",
                    borderRadius: 10,
                    border: "1px solid #e2e8f0",
                    background: s.isOpen ? "#ffffff" : "#f8fafc",
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                    <div style={{ fontWeight: 700, fontSize: 15, minWidth: 80 }}>{formatTime12(s.time)}</div>
                    <button
                      type="button"
                      onClick={() => toggleOpen(s)}
                      disabled={busy}
                      style={{
                        padding: "4px 10px",
                        borderRadius: 999,
                        border: "none",
                        fontSize: 12,
                        fontWeight: 700,
                        cursor: "pointer",
                        background: s.isOpen ? "#dcfce7" : "#fee2e2",
                        color: s.isOpen ? "#166534" : "#991b1b",
                      }}
                    >
                      {s.isOpen ? "Open" : "Closed"}
                    </button>
                    <span className="muted" style={{ fontSize: 13 }}>
                      {s.bookedCount} / {s.capacity} booked ({s.availableCount} left)
                    </span>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <button type="button" className="btn btn-secondary" disabled={busy || s.capacity <= 1} onClick={() => updateCapacity(s, -1)}>
                      −
                    </button>
                    <span style={{ minWidth: 24, textAlign: "center", fontWeight: 700 }}>{s.capacity}</span>
                    <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => updateCapacity(s, 1)}>
                      +
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      disabled={busy}
                      onClick={() => removeSlot(s)}
                      style={{ color: "#b91c1c" }}
                    >
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: "grid", gap: 14 }}>
          <form onSubmit={addSlot} className="card" style={{ padding: 16, display: "grid", gap: 12 }}>
            <h3 style={{ margin: 0 }}>Add a slot</h3>
            <label style={{ display: "grid", gap: 4, fontSize: 13, fontWeight: 600 }}>
              Date
              <input
                type="date"
                value={newDate}
                onChange={(e) => setNewDate(e.target.value)}
                required
                style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #cbd5e1" }}
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 13, fontWeight: 600 }}>
              Time
              <input
                type="text"
                value={newTime}
                onChange={(e) => setNewTime(e.target.value)}
                placeholder="09:00 AM"
                required
                style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #cbd5e1" }}
              />
            </label>
            <label style={{ display: "grid", gap: 4, fontSize: 13, fontWeight: 600 }}>
              Patients allowed
              <input
                type="number"
                min={1}
                max={50}
                value={newCapacity}
                onChange={(e) => setNewCapacity(e.target.value)}
                required
                style={{ padding: "8px 10px", borderRadius: 8, border: "1px solid #cbd5e1" }}
              />
            </label>
            <p className="muted" style={{ margin: 0, fontSize: 12 }}>
              Patients allowed is how many patients can book the same time. For example, 2 means two patients can both be booked at 10:00 AM.
            </p>
            <button
              type="submit"
              className="btn"
              disabled={busy}
              style={{ background: "#0f766e", color: "#fff", padding: "10px 14px", fontWeight: 700 }}
            >
              {busy ? "Saving..." : "Add slot"}
            </button>
          </form>

          <div className="card" style={{ padding: 16, display: "grid", gap: 6 }}>
            <h3 style={{ margin: 0 }}>What the AI offers callers</h3>
            <p className="muted" style={{ margin: 0, fontSize: 13 }}>
              When any patient calls, the AI checks these open slots before booking. Closed or full slots are never offered or booked.
            </p>
          </div>
        </div>
      </div>
    </div>
  );
}
