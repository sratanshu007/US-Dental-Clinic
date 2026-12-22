"use client";

import Link from "next/link";
import { Suspense, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { addDays, api, fmtDate, fmtDateTime, fmtPhone, fmtTime, patientName, todayISO } from "@/lib/api";
import BookingModal, { type BookingPrefill } from "@/components/BookingModal";
import FilterBar, { useFilters } from "@/components/FilterBar";
import { Avatar, Badge, ErrorBox, Loading, Modal, useApi } from "@/components/ui";

const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;

function minutesBetween(startAt: string, endAt: string): number {
  return Math.max(15, Math.round((new Date(endAt).getTime() - new Date(startAt).getTime()) / 60_000));
}

function localDateISO(isoTs: string, tz?: string): string {
  return new Date(isoTs).toLocaleDateString("en-CA", { timeZone: tz });
}

function localMinOfDay(isoTs: string, tz?: string): number {
  const hhmm = new Date(isoTs).toLocaleTimeString("en-GB", {
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: tz,
  });
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function toMin(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

function formatMinLabel(totalMin: number): string {
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  const ap = h >= 12 ? "PM" : "AM";
  const h12 = h % 12 || 12;
  return m === 0 ? `${h12} ${ap}` : `${h12}:${String(m).padStart(2, "0")} ${ap}`;
}

function mondayOfWeek(dateIso: string): string {
  const d = new Date(`${dateIso}T12:00:00Z`);
  const diff = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - diff);
  return d.toISOString().slice(0, 10);
}

function Appointments() {
  const params = useSearchParams();
  const settings = useApi<any>("/api/settings");
  const tz = settings.data?.clinic.timezone as string | undefined;

  const [date, setDate] = useState<string>("");
  const [view, setView] = useState<"schedule" | "list" | "week" | "waitlist">("schedule");

  const [newBooking, setNewBooking] = useState<{ open: boolean; prefill?: BookingPrefill } | null>(
    params.get("new") === "1" ? { open: true } : null,
  );
  const [showBlock, setShowBlock] = useState(false);
  const [showWaitAdd, setShowWaitAdd] = useState(false);
  const [resched, setResched] = useState<any | null>(null);
  const [cancelTarget, setCancelTarget] = useState<any | null>(null);
  const [drawerAppt, setDrawerAppt] = useState<any | null>(null);

  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pmsFilterOnly, setPmsFilterOnly] = useState(false);

  const [blockForm, setBlockForm] = useState({ date: "", providerId: "", startTime: "13:00", endTime: "14:00", reason: "Lunch" });
  const [waitForm, setWaitForm] = useState({ phone: "", firstName: "", lastName: "", serviceId: "", preferredDate: "", notes: "" });

  useEffect(() => {
    if (tz && !date) {
      const today = todayISO(tz);
      setDate(today);
      setBlockForm((b) => ({ ...b, date: b.date || today }));
    }
  }, [tz, date]);

  useEffect(() => {
    if (date) setBlockForm((b) => ({ ...b, date }));
  }, [date]);

  const weekStart = date ? mondayOfWeek(date) : "";
  const weekEnd = weekStart ? addDays(weekStart, 6) : "";
  const to = date ? (view === "week" ? addDays(date, 6) : date) : "";

  const f = useFilters();
  const weekCountsRes = useApi<any[]>(weekStart ? `/api/appointments?from=${weekStart}&to=${weekEnd}` : null);
  const baseList = useApi<any[]>(date ? `/api/appointments?from=${date}&to=${to}` : null);
  const list = useApi<any[]>(date ? `/api/appointments?from=${date}&to=${to}${f.query ? `&${f.query}` : ""}` : null);
  const blocks = useApi<any[]>(date ? `/api/blocks?from=${date}&to=${to}` : null);
  const waitlist = useApi<any[]>("/api/waitlist");

  const reloadAll = async (silent = false) => {
    await Promise.all([
      list.reload({ silent }),
      baseList.reload({ silent }),
      weekCountsRes.reload({ silent }),
      blocks.reload({ silent }),
      waitlist.reload({ silent }),
    ]);
  };

  // Silent 15-second live polling so AI call bookings arrive automatically
  useEffect(() => {
    if (!date) return;
    const t = setInterval(() => {
      if (!newBooking?.open && !showBlock && !showWaitAdd && !resched && !cancelTarget) {
        void reloadAll(true);
      }
    }, 15_000);
    return () => clearInterval(t);
  }, [date, newBooking, showBlock, showWaitAdd, resched, cancelTarget]); // eslint-disable-line react-hooks/exhaustive-deps

  // Keyboard shortcuts on Appointments: ArrowLeft / ArrowRight to step days, T for Today
  useEffect(() => {
    if (!tz || !date) return;
    const onKey = (e: KeyboardEvent) => {
      if (newBooking?.open || showBlock || showWaitAdd || resched || cancelTarget || drawerAppt) return;
      const tag = (e.target as HTMLElement | null)?.tagName ?? "";
      if (/INPUT|SELECT|TEXTAREA/.test(tag)) return;
      if (e.key === "ArrowLeft") setDate((d) => addDays(d, -1));
      else if (e.key === "ArrowRight") setDate((d) => addDays(d, 1));
      else if (e.key.toLowerCase() === "t") setDate(todayISO(tz));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [tz, date, newBooking, showBlock, showWaitAdd, resched, cancelTarget, drawerAppt]);

  // Keep open drawer synchronized with refreshed data
  useEffect(() => {
    if (!drawerAppt || !list.data) return;
    const updated = list.data.find((x) => x.id === drawerAppt.id);
    if (updated) setDrawerAppt(updated);
  }, [list.data, drawerAppt]);

  async function setStatus(id: string, status: string) {
    setBusyId(id);
    setError(null);
    try {
      await api(`/api/appointments/${id}/status`, { method: "PATCH", body: { status } });
      await reloadAll(true);
      if (cancelTarget?.id === id) setCancelTarget(null);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusyId(null);
    }
  }

  async function addBlock(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api("/api/blocks", {
        method: "POST",
        body: {
          providerId: blockForm.providerId || null,
          date: blockForm.date || date,
          startTime: blockForm.startTime,
          endTime: blockForm.endTime,
          reason: blockForm.reason,
        },
      });
      setShowBlock(false);
      await reloadAll(true);
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function removeBlock(id: string) {
    setError(null);
    try {
      await api(`/api/blocks/${id}`, { method: "DELETE" });
      await reloadAll(true);
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function addWait(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    try {
      await api("/api/waitlist", {
        method: "POST",
        body: {
          phone: waitForm.phone,
          firstName: waitForm.firstName,
          lastName: waitForm.lastName || undefined,
          serviceId: waitForm.serviceId || null,
          preferredDate: waitForm.preferredDate || null,
          notes: waitForm.notes || undefined,
        },
      });
      setWaitForm({ phone: "", firstName: "", lastName: "", serviceId: "", preferredDate: "", notes: "" });
      setShowWaitAdd(false);
      await waitlist.reload();
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function removeWait(id: string) {
    setError(null);
    try {
      await api(`/api/waitlist/${id}`, { method: "DELETE" });
      await waitlist.reload();
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function retryPms(id: string) {
    setBusyId(id);
    setError(null);
    try {
      const r = await api<any>(`/api/appointments/${id}/retry-pms`, { method: "POST" });
      if (!r.ok) throw new Error(r.error || "PMS retry failed");
      await reloadAll(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusyId(null);
    }
  }

  const summaryRows = useMemo(() => baseList.data ?? list.data ?? [], [baseList.data, list.data]);
  const stats = useMemo(() => {
    const active = summaryRows.filter((a) => !["CANCELLED", "RESCHEDULED"].includes(a.status));
    return {
      total: active.length,
      confirmed: active.filter((a) => a.status === "CONFIRMED").length,
      waiting: active.filter((a) => a.status === "BOOKED").length,
      came: active.filter((a) => a.status === "SHOWED").length,
      noShow: active.filter((a) => a.status === "NO_SHOW").length,
      pmsFailed: active.filter((a) => a.pmsSyncStatus === "FAILED" || a.pmsSyncStatus === "TIMED_OUT").length,
    };
  }, [summaryRows]);

  const displayedRows = useMemo(() => {
    const rows = list.data ?? [];
    return pmsFilterOnly ? rows.filter((a) => a.pmsSyncStatus === "FAILED" || a.pmsSyncStatus === "TIMED_OUT") : rows;
  }, [list.data, pmsFilterOnly]);

  // Weekly strip days + active visit counts per day
  const weekStripDays = useMemo(() => {
    if (!weekStart) return [];
    const rows = weekCountsRes.data ?? [];
    return Array.from({ length: 7 }, (_, i) => {
      const dIso = addDays(weekStart, i);
      const count = rows.filter(
        (a) => !["CANCELLED", "RESCHEDULED"].includes(a.status) && localDateISO(a.startAt, tz) === dIso,
      ).length;
      const dt = new Date(`${dIso}T12:00:00Z`);
      return {
        iso: dIso,
        wk: dt.toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" }),
        dayNum: dt.getUTCDate(),
        count,
      };
    });
  }, [weekStart, weekCountsRes.data, tz]);

  const blockConflicts = useMemo(() => {
    if (!showBlock || !summaryRows.length || !tz) return 0;
    const bDate = blockForm.date || date;
    return summaryRows.filter((a) => {
      if (["CANCELLED", "RESCHEDULED"].includes(a.status)) return false;
      if (blockForm.providerId && a.provider?.id && a.provider.id !== blockForm.providerId) return false;
      if (localDateISO(a.startAt, tz) !== bDate) return false;
      const hhmm = new Date(a.startAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: tz });
      return hhmm >= blockForm.startTime && hhmm < blockForm.endTime;
    }).length;
  }, [showBlock, blockForm, date, summaryRows, tz]);

  if (!settings.data || !date) return <Loading />;
  const { services, providers, clinic } = settings.data;
  const activeProviders = (providers as any[]).filter((p) => p.active);
  const today = todayISO(tz);
  const waitlistCount = waitlist.data?.length ?? 0;
  const unassignedAppts = displayedRows.filter((a) => !a.provider?.id);

  function filterByStatus(status: string) {
    setPmsFilterOnly(false);
    if (view === "waitlist") setView("list");
    f.set("status", f.values.status === status ? "" : status);
  }

  // Schedule Grid computation (30-min intervals across active dentist columns)
  const renderScheduleGrid = () => {
    const dt = new Date(`${date}T12:00:00Z`);
    const dayKey = DAY_KEYS[dt.getUTCDay()];
    const hoursWin = clinic.businessHours?.[dayKey]?.[0] as [string, string] | undefined;
    const isClosed = !hoursWin;
    const openMin = hoursWin ? toMin(hoursWin[0]) : 8 * 60;
    const closeMin = hoursWin ? toMin(hoursWin[1]) : 17 * 60;

    const liveDayAppts = displayedRows.filter((a) => !["CANCELLED", "RESCHEDULED"].includes(a.status));
    const apptStarts = liveDayAppts.map((a) => localMinOfDay(a.startAt, tz));
    const apptEnds = liveDayAppts.map((a) => localMinOfDay(a.startAt, tz) + minutesBetween(a.startAt, a.endAt));

    const firstMin = Math.floor(Math.min(openMin, ...(apptStarts.length ? apptStarts : [openMin])) / 60) * 60;
    const lastMin = Math.ceil(Math.max(closeMin, ...(apptEnds.length ? apptEnds : [closeMin])) / 60) * 60;
    const totalRows = Math.max(1, (lastMin - firstMin) / 30);

    const cols = [
      ...activeProviders.map((p) => ({ id: p.id as string, name: p.name as string, isUnassigned: false })),
      ...(unassignedAppts.length > 0 ? [{ id: "__unassigned__", name: "Any / Unassigned", isUnassigned: true }] : []),
    ];
    if (cols.length === 0) cols.push({ id: "__unassigned__", name: "Clinic schedule", isUnassigned: true });

    const nowMin = date === today ? localMinOfDay(new Date().toISOString(), tz) : null;
    const showNowLine = nowMin !== null && nowMin >= firstMin && nowMin <= lastMin;
    const nowTopPx = showNowLine ? 42 + ((nowMin! - firstMin) / 30) * 40 : 0;

    return (
      <div className="sch-wrap">
        <div
          className="sch"
          style={{
            gridTemplateColumns: `68px repeat(${cols.length}, minmax(220px, 1fr))`,
            gridTemplateRows: `42px repeat(${totalRows}, 40px)`,
          }}
        >
          <div className="sch-h" style={{ justifyContent: "flex-end", color: "var(--muted)", fontSize: 11 }}>Time</div>
          {cols.map((col, ci) => (
            <div key={col.id} className="sch-h" style={{ gridColumn: ci + 2, gridRow: 1 }}>
              <span>{col.name}</span>
              {!col.isUnassigned && (
                <button
                  type="button"
                  className="small"
                  onClick={() => setNewBooking({ open: true, prefill: { providerId: col.id } })}
                >
                  + Book
                </button>
              )}
            </div>
          ))}

          {Array.from({ length: totalRows }, (_, r) => {
            const slotMin = firstMin + r * 30;
            const slotHHMM = `${String(Math.floor(slotMin / 60)).padStart(2, "0")}:${String(slotMin % 60).padStart(2, "0")}`;
            const isPastToday = date < today || (date === today && nowMin !== null && slotMin <= nowMin);
            return (
              <div key={`r-${r}`} style={{ display: "contents" }}>
                <div className="sch-t" style={{ gridRow: r + 2 }}>
                  {r % 2 === 0 ? formatMinLabel(slotMin) : ""}
                </div>
                {cols.map((col, ci) => {
                  const outsideHours = isClosed || slotMin < openMin || slotMin >= closeMin;
                  const filteredOut = !col.isUnassigned && f.values.providerId && f.values.providerId !== col.id;
                  const blockedHere = (blocks.data ?? []).some((b) => {
                    if (b.providerId && b.providerId !== col.id) return false;
                    const bs = localMinOfDay(b.startAt, tz);
                    const be = localMinOfDay(b.endAt, tz);
                    return slotMin >= bs && slotMin < be;
                  });
                  const disabled = col.isUnassigned || outsideHours || isPastToday || blockedHere || !!filteredOut;
                  return (
                    <button
                      key={`c-${ci}-${r}`}
                      type="button"
                      className="sch-slot"
                      style={{ gridRow: r + 2, gridColumn: ci + 2 }}
                      disabled={disabled}
                      onClick={() =>
                        setNewBooking({
                          open: true,
                          prefill: { providerId: col.isUnassigned ? null : col.id, preferredDate: date, preferredTime: slotHHMM },
                        })
                      }
                    >
                      {disabled ? "" : `+ ${formatMinLabel(slotMin)}`}
                    </button>
                  );
                })}
              </div>
            );
          })}

          {/* Blocked time cards */}
          {cols.map((col, ci) =>
            (blocks.data ?? [])
              .filter((b) => !col.isUnassigned && (!b.providerId || b.providerId === col.id))
              .map((b) => {
                const bs = Math.max(firstMin, localMinOfDay(b.startAt, tz));
                const be = Math.min(lastMin, localMinOfDay(b.endAt, tz));
                if (be <= bs) return null;
                const rStart = Math.floor((bs - firstMin) / 30);
                const rSpan = Math.max(1, Math.ceil((be - bs) / 30));
                return (
                  <div
                    key={`blk-${col.id}-${b.id}`}
                    className="sch-block"
                    style={{ gridRow: `${rStart + 2} / span ${rSpan}`, gridColumn: ci + 2 }}
                  >
                    <span><b>{fmtTime(b.startAt, tz)}–{fmtTime(b.endAt, tz)}</b> · {b.reason}</span>
                    <button type="button" onClick={() => removeBlock(b.id)} aria-label="Remove block" style={{ border: 0, background: "none", padding: 0, color: "inherit", fontWeight: 700 }}>×</button>
                  </div>
                );
              }),
          )}

          {/* Appointment cards */}
          {cols.map((col, ci) => {
            const colAppts = liveDayAppts.filter((a) => (col.isUnassigned ? !a.provider?.id : a.provider?.id === col.id));
            return colAppts.map((a, idx) => {
              const sMin = localMinOfDay(a.startAt, tz);
              const dur = minutesBetween(a.startAt, a.endAt);
              const rStart = Math.max(0, Math.floor((sMin - firstMin) / 30));
              const rSpan = Math.max(1, Math.min(Math.ceil(dur / 30), totalRows - rStart));
              // Detect sibling overlap within same column & hour slot so multi-capacity slots split cleanly
              const siblings = colAppts.filter((other) => {
                const os = localMinOfDay(other.startAt, tz);
                const oe = os + minutesBetween(other.startAt, other.endAt);
                return sMin < oe && os < sMin + dur;
              });
              const overlapStyle: React.CSSProperties =
                siblings.length > 1
                  ? {
                      width: `calc(${100 / siblings.length}% - 8px)`,
                      marginLeft: `calc(${(siblings.indexOf(a) * 100) / siblings.length}% + 4px)`,
                    }
                  : {};
              return (
                <button
                  key={`${a.id}-${idx}`}
                  type="button"
                  className={`sch-ev ${a.status}`}
                  style={{ gridRow: `${rStart + 2} / span ${rSpan}`, gridColumn: ci + 2, ...overlapStyle }}
                  onClick={() => setDrawerAppt(a)}
                >
                  <div className="row" style={{ width: "100%", justifyContent: "space-between", gap: 6, flexWrap: "nowrap" }}>
                    <b className="num" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {fmtTime(a.startAt, tz)} · {patientName(a.patient)}
                    </b>
                    {a.patient.isNew && <span className="badge NEW" style={{ fontSize: 10, padding: "1px 6px" }}>new</span>}
                  </div>
                  <div className="small muted" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: "100%" }}>
                    {a.service?.name ?? a.reason ?? "Visit"}
                    {a.pmsSyncStatus === "FAILED" || a.pmsSyncStatus === "TIMED_OUT" ? " · PMS failed" : ""}
                  </div>
                </button>
              );
            });
          })}

          {showNowLine && <div className="sch-now" style={{ top: nowTopPx }} title={`Current time (${fmtTime(new Date().toISOString(), tz)})`} />}
        </div>
        {isClosed && (
          <div className="empty" style={{ borderTop: "1px solid var(--line-soft)" }}>
            Clinic hours are closed on this day (editable in <Link href="/settings?tab=hours">Settings → Hours</Link>).
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 10 }}>
            <h1 style={{ margin: 0 }}>Appointments</h1>
            <span className="live-pill" style={{ fontSize: 11.5 }}>
              <span className="pulse-dot" />
              Auto-syncs · {tz?.replace("America/", "").replace("_", " ")}
            </span>
          </div>
          <div className="muted" style={{ marginTop: 3 }}>
            {view === "waitlist"
              ? "Call or book waitlist patients as soon as openings appear."
              : view === "week"
                ? `7-day schedule starting ${fmtDate(`${date}T12:00:00Z`, tz)} · Click any row for actions & patient check.`
                : `${new Date(`${date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC" })} · Click an empty slot to book, or a visit to check in.`}
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Link className="btn btn-secondary" href="/slots">Slots</Link>
          <button type="button" onClick={() => window.print()}>Print</button>
          <button type="button" onClick={() => setShowBlock(true)}>+ Block time</button>
          <button type="button" className="primary" onClick={() => setNewBooking({ open: true })}>+ New appointment</button>
        </div>
      </div>

      {view !== "waitlist" && (
        <div className="appt-kpis" style={{ marginBottom: 14 }}>
          <button type="button" className={`card appt-kpi ${!f.values.status && !pmsFilterOnly ? "on" : ""}`} onClick={() => { setPmsFilterOnly(false); f.set("status", ""); }}>
            <div className="k">{view === "week" ? "Scheduled (7d)" : "Scheduled"}</div>
            <div className="v">{stats.total}</div>
          </button>
          <button type="button" className={`card appt-kpi ${f.values.status === "BOOKED" ? "on" : ""}`} onClick={() => filterByStatus("BOOKED")}>
            <div className="k">Needs confirm</div>
            <div className="v" style={{ color: "var(--blue)" }}>{stats.waiting}</div>
          </button>
          <button type="button" className={`card appt-kpi ${f.values.status === "CONFIRMED" ? "on" : ""}`} onClick={() => filterByStatus("CONFIRMED")}>
            <div className="k">Confirmed</div>
            <div className="v" style={{ color: "var(--brand)" }}>{stats.confirmed}</div>
          </button>
          <button type="button" className={`card appt-kpi ${f.values.status === "SHOWED" ? "on" : ""}`} onClick={() => filterByStatus("SHOWED")}>
            <div className="k">Checked in</div>
            <div className="v" style={{ color: "var(--green)" }}>{stats.came}</div>
          </button>
          <button type="button" className={`card appt-kpi ${f.values.status === "NO_SHOW" ? "on" : ""}`} onClick={() => filterByStatus("NO_SHOW")}>
            <div className="k">No-shows</div>
            <div className="v" style={{ color: stats.noShow > 0 ? "var(--red)" : "var(--ink)" }}>{stats.noShow}</div>
          </button>
          {stats.pmsFailed > 0 && (
            <button type="button" className={`card appt-kpi warn-kpi ${pmsFilterOnly ? "on" : ""}`} onClick={() => { setView("list"); setPmsFilterOnly((x) => !x); }}>
              <div className="k">PMS failed</div>
              <div className="v" style={{ color: "var(--red)" }}>{stats.pmsFailed}</div>
            </button>
          )}
        </div>
      )}

      {/* Quick Date Jump + Mode Switcher Toolbar */}
      <div className="row" style={{ justifyContent: "space-between", marginBottom: 12, gap: 10 }}>
        {view !== "waitlist" ? (
          <div className="row" style={{ gap: 8 }}>
            <div className="seg-toggle" title="Quick date jump">
              <button type="button" onClick={() => setDate(addDays(date, -7))}>-1W</button>
              <button type="button" className={date === today ? "on" : ""} onClick={() => setDate(today)}>Today</button>
              <button type="button" className={date === addDays(today, 1) ? "on" : ""} onClick={() => setDate(addDays(today, 1))}>Tomorrow</button>
              <button type="button" onClick={() => setDate(addDays(date, 7))}>+1W</button>
            </div>
            <input type="date" value={date} onChange={(e) => e.target.value && setDate(e.target.value)} style={{ width: 158, padding: "6px 10px" }} aria-label="Jump to date" />
          </div>
        ) : <div />}

        <div className="seg-toggle">
          <button type="button" className={view === "schedule" ? "on" : ""} onClick={() => setView("schedule")}>Schedule</button>
          <button type="button" className={view === "list" ? "on" : ""} onClick={() => setView("list")}>List</button>
          <button type="button" className={view === "week" ? "on" : ""} onClick={() => setView("week")}>7 days</button>
          <button type="button" className={view === "waitlist" ? "on" : ""} onClick={() => setView("waitlist")}>
            Waitlist{waitlistCount > 0 && <span className="dot" style={{ background: "#0d7a6f", marginLeft: 5 }}>{waitlistCount}</span>}
          </button>
        </div>
      </div>

      {/* 7-Day Interactive Week Strip */}
      {view !== "waitlist" && view !== "week" && (
        <div className="wk">
          <button type="button" className="small" aria-label="Previous day" onClick={() => setDate(addDays(date, -1))}>‹</button>
          <div className="days">
            {weekStripDays.map((d) => (
              <button
                key={d.iso}
                type="button"
                className={d.iso === date ? "on" : d.iso === today ? "now" : ""}
                onClick={() => setDate(d.iso)}
              >
                {d.wk}
                <b>{d.dayNum}</b>
                <span>{d.count ? `${d.count} visit${d.count > 1 ? "s" : ""}` : "—"}</span>
              </button>
            ))}
          </div>
          <button type="button" className="small" aria-label="Next day" onClick={() => setDate(addDays(date, 1))}>›</button>
        </div>
      )}

      <ErrorBox error={error || list.error || waitlist.error} />

      {view === "waitlist" ? (
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div className="row" style={{ justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid var(--line-soft)" }}>
            <div>
              <h2 style={{ margin: 0 }}>Priority waitlist ({waitlistCount})</h2>
              <div className="small muted">Call or book directly when a slot opens — booking marks the waitlist entry done automatically.</div>
            </div>
            <button type="button" className="primary" onClick={() => setShowWaitAdd(true)}>+ Add to waitlist</button>
          </div>
          {waitlist.loading && !waitlist.data ? <Loading /> : !waitlist.data?.length ? (
            <div className="empty-state">
              <b style={{ fontSize: 14 }}>No patients on the waitlist</b>
              <div className="small muted">Add callers who want an earlier opening or specific day.</div>
              <button type="button" className="primary small" style={{ marginTop: 6 }} onClick={() => setShowWaitAdd(true)}>+ Add patient</button>
            </div>
          ) : (
            <table>
              <thead>
                <tr><th>Patient</th><th>Phone</th><th>Service needed</th><th>Preferred day</th><th>Notes</th><th style={{ textAlign: "right" }}>Actions</th></tr>
              </thead>
              <tbody>
                {waitlist.data.map((w) => (
                  <tr key={w.id}>
                    <td>
                      {w.patient ? (
                        <div className="row" style={{ gap: 8 }}>
                          <Avatar name={patientName(w.patient)} size={28} />
                          <Link href={`/patients/${w.patient.id}`} style={{ fontWeight: 600 }}>{patientName(w.patient)}</Link>
                        </div>
                      ) : "—"}
                    </td>
                    <td className="num">{w.patient ? fmtPhone(w.patient.phone) : "—"}</td>
                    <td>{w.serviceName ?? <span className="muted">Any service</span>}</td>
                    <td>{w.preferredDate ? <span className="badge">{fmtDate(`${w.preferredDate}T12:00:00`, tz)}</span> : <span className="muted">Any day</span>}</td>
                    <td className="muted">{w.notes || "—"}</td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
                        <button
                          type="button"
                          className="small primary"
                          onClick={() =>
                            setNewBooking({
                              open: true,
                              prefill: {
                                patientId: w.patient?.id,
                                phone: w.patient?.phone ?? "",
                                firstName: w.patient?.firstName ?? "",
                                lastName: w.patient?.lastName ?? "",
                                smsConsent: w.patient?.smsConsent ?? true,
                                callConsent: w.patient?.callConsent ?? true,
                                serviceId: w.serviceId ?? null,
                                preferredDate: w.preferredDate ?? null,
                                reason: w.notes ?? undefined,
                                waitlistId: w.id,
                              },
                            })
                          }
                        >
                          Book slot
                        </button>
                        {w.patient?.id && (
                          <Link className="btn small" href={`/messages?patientId=${w.patient.id}`}>Text</Link>
                        )}
                        <button type="button" className="small" onClick={() => removeWait(w.id)}>Remove</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ) : (
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <FilterBar
            values={f.values} onChange={(k, v) => { setPmsFilterOnly(false); f.set(k, v); }} onClear={() => { setPmsFilterOnly(false); f.clear(); }} active={f.active || pmsFilterOnly} shown={displayedRows.length}
            defs={[
              { key: "q", type: "search", label: "Search patient, phone, service" },
              { key: "status", type: "select", label: "All statuses", options: [["OPEN", "Waiting / not marked"], ["BOOKED", "Booked"], ["CONFIRMED", "Confirmed"], ["SHOWED", "Came"], ["NO_SHOW", "No-show"], ["CANCELLED", "Cancelled"], ["RESCHEDULED", "Rescheduled"]] },
              { key: "providerId", type: "select", label: "All dentists", options: providers.map((p: any) => [p.id, p.name]) },
              { key: "source", type: "select", label: "Booked by: anyone", options: [["AI", "AI receptionist"], ["STAFF", "Staff"]] },
            ]}
          />
          {list.loading && !list.data ? (
            <Loading />
          ) : view === "schedule" ? (
            renderScheduleGrid()
          ) : displayedRows.length === 0 ? (
            <div className="empty-state">
              <b style={{ fontSize: 14 }}>{pmsFilterOnly || f.active ? "No appointments match these filters" : "No appointments on this day"}</b>
              <div className="small muted">Book a new patient visit or click any open slot in Schedule view.</div>
              <div className="row" style={{ marginTop: 6 }}>
                <button type="button" className="primary small" onClick={() => setNewBooking({ open: true })}>+ New appointment</button>
                {(f.active || pmsFilterOnly) && <button type="button" className="small" onClick={() => { setPmsFilterOnly(false); f.clear(); }}>Clear filters</button>}
              </div>
            </div>
          ) : (
            <table>
              <thead>
                <tr><th>Time</th><th>Patient</th><th>Visit &amp; dentist</th><th>Source &amp; sync</th><th>Status</th><th style={{ textAlign: "right" }}>Quick actions</th></tr>
              </thead>
              <tbody>
                {displayedRows.map((a) => {
                  const open = a.status === "BOOKED" || a.status === "CONFIRMED";
                  const dur = minutesBetween(a.startAt, a.endAt);
                  return (
                    <tr key={a.id} className="clickable" onClick={() => setDrawerAppt(a)}>
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        {view === "week" && <span className="appt-day-tag">{fmtDate(a.startAt, tz)}</span>}
                        <b>{fmtTime(a.startAt, tz)}</b>
                        <div className="small muted">{dur}m</div>
                      </td>
                      <td>
                        <div className="row" style={{ gap: 9, flexWrap: "nowrap" }}>
                          <Avatar name={patientName(a.patient)} size={30} />
                          <div style={{ minWidth: 0 }}>
                            <div className="row" style={{ gap: 6 }}>
                              <span style={{ fontWeight: 600 }}>{patientName(a.patient)}</span>
                              {a.patient.isNew && <span className="badge NEW" style={{ fontSize: 10.5 }}>new</span>}
                              {a.patient.smsOptOut && <span className="badge warn" style={{ fontSize: 10.5 }} title="Patient opted out of texts">no SMS</span>}
                            </div>
                            <div className="small muted num">{fmtPhone(a.patient.phone)}</div>
                          </div>
                        </div>
                      </td>
                      <td>
                        <div style={{ fontWeight: 500 }}>{a.service?.name ?? <span className="muted">{a.reason ?? "—"}</span>}</div>
                        <div className="small muted">{a.provider?.name ?? "Any dentist"}</div>
                      </td>
                      <td>
                        <span className="badge">{a.source === "STAFF" ? "Staff" : a.source === "SMS" ? "Text" : "AI call"}</span>
                        {a.pmsSyncStatus === "PENDING_SYNC" && <div className="small muted" style={{ marginTop: 3 }}>Syncing PMS…</div>}
                        {a.pmsSyncStatus === "CONFIRMED" && a.pmsForeignId && <div className="small" style={{ color: "#15803d", marginTop: 3 }}>PMS #{a.pmsForeignId}</div>}
                        {(a.pmsSyncStatus === "FAILED" || a.pmsSyncStatus === "TIMED_OUT") && (
                          <div className="small" style={{ color: "#b91c1c", marginTop: 3 }} title={a.pmsError || "Sync failed"} onClick={(e) => e.stopPropagation()}>
                            PMS failed{" "}
                            <button type="button" className="small link" disabled={busyId === a.id} onClick={() => retryPms(a.id)}>Retry</button>
                          </div>
                        )}
                      </td>
                      <td><Badge value={a.status} /></td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                        {open && (
                          <div className="row" style={{ justifyContent: "flex-end", gap: 5 }}>
                            {a.status === "BOOKED" && (
                              <button type="button" className="small" disabled={busyId === a.id} onClick={() => setStatus(a.id, "CONFIRMED")}>Confirm</button>
                            )}
                            <button type="button" className="small green" disabled={busyId === a.id} onClick={() => setStatus(a.id, "SHOWED")}>Came</button>
                            <button type="button" className="small red" disabled={busyId === a.id} onClick={() => setStatus(a.id, "NO_SHOW")}>No-show</button>
                            <button type="button" className="small" onClick={() => setResched(a)}>Move</button>
                            <button type="button" className="small" disabled={busyId === a.id} onClick={() => setCancelTarget(a)}>Cancel</button>
                          </div>
                        )}
                        {(a.status === "SHOWED" || a.status === "NO_SHOW") && (
                          <button type="button" className="small link" disabled={busyId === a.id} onClick={() => setStatus(a.id, "BOOKED")}>Undo status</button>
                        )}
                        {(a.status === "CANCELLED" || a.status === "RESCHEDULED") && (
                          <button
                            type="button"
                            className="small"
                            onClick={() =>
                              setNewBooking({
                                open: true,
                                prefill: {
                                  patientId: a.patient.id,
                                  phone: a.patient.phone,
                                  firstName: a.patient.firstName ?? "",
                                  lastName: a.patient.lastName ?? "",
                                  smsConsent: a.patient.smsConsent,
                                  callConsent: a.patient.callConsent,
                                  serviceId: a.service?.id ?? null,
                                  providerId: a.provider?.id ?? null,
                                  reason: a.reason ?? undefined,
                                },
                              })
                            }
                          >
                            Rebook
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}

      {drawerAppt && (
        <>
          <div className="drawer-back" onClick={() => setDrawerAppt(null)} />
          <aside className="drawer" aria-label="Appointment details">
            <div className="dh">
              <div className="row" style={{ justifyContent: "space-between", alignItems: "flex-start" }}>
                <div className="row" style={{ gap: 12 }}>
                  <Avatar name={patientName(drawerAppt.patient)} size={42} />
                  <div>
                    <div className="row" style={{ gap: 6 }}>
                      <h2 style={{ margin: 0, fontSize: 18 }}>{patientName(drawerAppt.patient)}</h2>
                      {drawerAppt.patient.isNew && <span className="badge NEW">new</span>}
                    </div>
                    <div className="small muted num" style={{ marginTop: 2 }}>
                      {fmtPhone(drawerAppt.patient.phone)}{drawerAppt.patient.email ? ` · ${drawerAppt.patient.email}` : ""}
                    </div>
                  </div>
                </div>
                <button type="button" className="small" onClick={() => setDrawerAppt(null)}>Close</button>
              </div>
            </div>
            <div className="db" style={{ display: "grid", gap: 16, alignContent: "start" }}>
              <div className="card" style={{ padding: 14 }}>
                <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
                  <div>
                    <div className="small muted">Appointment</div>
                    <b style={{ fontSize: 15 }}>{fmtDateTime(drawerAppt.startAt, tz)}</b>
                  </div>
                  <Badge value={drawerAppt.status} />
                </div>
                <div className="kv-list" style={{ marginTop: 8, paddingTop: 10 }}>
                  <div className="kv-row"><span>Service</span><span>{drawerAppt.service?.name ?? drawerAppt.reason ?? "Standard visit"}</span></div>
                  <div className="kv-row"><span>Dentist</span><span>{drawerAppt.provider?.name ?? "Any dentist"}</span></div>
                  <div className="kv-row"><span>Duration</span><span>{minutesBetween(drawerAppt.startAt, drawerAppt.endAt)} min</span></div>
                  <div className="kv-row"><span>Booked via</span><span>{drawerAppt.source === "STAFF" ? "Front desk staff" : drawerAppt.source === "SMS" ? "SMS" : "AI receptionist"}</span></div>
                  <div className="kv-row"><span>Text reminder</span><span>{drawerAppt.reminderSentAt ? `Sent ${fmtDateTime(drawerAppt.reminderSentAt, tz)}` : "Not sent yet"}</span></div>
                  {drawerAppt.pmsSyncStatus && (
                    <div className="kv-row">
                      <span>PMS sync</span>
                      <span>
                        {drawerAppt.pmsSyncStatus === "CONFIRMED"
                          ? `Synced${drawerAppt.pmsForeignId ? ` (#${drawerAppt.pmsForeignId})` : ""}`
                          : drawerAppt.pmsSyncStatus.replace("_", " ").toLowerCase()}
                      </span>
                    </div>
                  )}
                </div>
                {(drawerAppt.pmsSyncStatus === "FAILED" || drawerAppt.pmsSyncStatus === "TIMED_OUT") && (
                  <div className="alert" style={{ marginTop: 12, marginBottom: 0 }}>
                    <div><b>PMS sync issue:</b> {drawerAppt.pmsError || "Failed to sync to practice software."}</div>
                    <button type="button" className="small" style={{ marginTop: 8 }} disabled={busyId === drawerAppt.id} onClick={() => retryPms(drawerAppt.id)}>
                      Retry PMS sync
                    </button>
                  </div>
                )}
              </div>

              <div className="card" style={{ padding: 14 }}>
                <h3 style={{ marginTop: 0 }}>Front-desk patient check</h3>
                <div className="kv-list" style={{ marginTop: 6, paddingTop: 8 }}>
                  <div className="kv-row"><span>Date of birth</span><span>{drawerAppt.patient.dateOfBirth || "Not on file"}</span></div>
                  <div className="kv-row"><span>Insurance</span><span>{drawerAppt.patient.insurance || "Not recorded"}</span></div>
                  <div className="kv-row">
                    <span>Texts</span>
                    <span>{drawerAppt.patient.smsOptOut ? <span style={{ color: "var(--red)" }}>Opted out (STOP)</span> : drawerAppt.patient.smsConsent ? "Agreed" : "No consent"}</span>
                  </div>
                  <div className="kv-row">
                    <span>Automated calls</span>
                    <span>{drawerAppt.patient.callOptOut ? <span style={{ color: "var(--red)" }}>Opted out</span> : drawerAppt.patient.callConsent ? "Agreed" : "No consent"}</span>
                  </div>
                </div>
              </div>

              <div style={{ display: "grid", gap: 8 }}>
                {(drawerAppt.status === "BOOKED" || drawerAppt.status === "CONFIRMED") && (
                  <div className="grid k2" style={{ gap: 8 }}>
                    <button type="button" className="green" disabled={busyId === drawerAppt.id} onClick={() => setStatus(drawerAppt.id, "SHOWED")}>Mark came</button>
                    <button type="button" className="red" disabled={busyId === drawerAppt.id} onClick={() => setStatus(drawerAppt.id, "NO_SHOW")}>Mark no-show</button>
                    {drawerAppt.status === "BOOKED" && (
                      <button type="button" disabled={busyId === drawerAppt.id} onClick={() => setStatus(drawerAppt.id, "CONFIRMED")}>Confirm visit</button>
                    )}
                    <button type="button" onClick={() => setResched(drawerAppt)}>Reschedule</button>
                    <button type="button" onClick={() => setCancelTarget(drawerAppt)}>Cancel visit</button>
                  </div>
                )}
                {(drawerAppt.status === "SHOWED" || drawerAppt.status === "NO_SHOW") && (
                  <button type="button" onClick={() => setStatus(drawerAppt.id, "BOOKED")}>Undo check-in status</button>
                )}
                <div className="grid k2" style={{ gap: 8 }}>
                  <Link className="btn btn-secondary" style={{ justifyContent: "center" }} href={`/messages?patientId=${drawerAppt.patient.id}`}>
                    Message patient
                  </Link>
                  <Link className="btn primary" style={{ justifyContent: "center" }} href={`/patients/${drawerAppt.patient.id}`}>
                    Full patient profile →
                  </Link>
                </div>
              </div>
            </div>
          </aside>
        </>
      )}

      {cancelTarget && (
        <Modal title="Cancel appointment" onClose={() => setCancelTarget(null)}>
          <p style={{ marginTop: 0 }}>
            Cancel <b>{patientName(cancelTarget.patient)}</b> on <b>{fmtDateTime(cancelTarget.startAt, tz)}</b>? The slot will immediately reopen for the AI receptionist and staff.
          </p>
          <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
            <button type="button" onClick={() => setCancelTarget(null)}>Keep appointment</button>
            <button type="button" className="red" disabled={busyId === cancelTarget.id} onClick={() => setStatus(cancelTarget.id, "CANCELLED")}>
              {busyId === cancelTarget.id ? "Cancelling…" : "Yes, cancel appointment"}
            </button>
          </div>
        </Modal>
      )}

      {showBlock && (
        <Modal title="Block schedule time" onClose={() => setShowBlock(false)}>
          <form onSubmit={addBlock}>
            <div className="row" style={{ gap: 6, marginBottom: 12 }}>
              <button type="button" className="chip" onClick={() => setBlockForm({ ...blockForm, startTime: "13:00", endTime: "14:00", reason: "Lunch" })}>Lunch 1–2 PM</button>
              <button type="button" className="chip" onClick={() => setBlockForm({ ...blockForm, startTime: "08:00", endTime: "12:00", reason: "Morning off" })}>Morning off</button>
              <button type="button" className="chip" onClick={() => setBlockForm({ ...blockForm, startTime: "13:00", endTime: "17:00", reason: "Afternoon off" })}>Afternoon off</button>
            </div>
            <div className="grid k2">
              <div className="field">
                <label>Date</label>
                <input type="date" required value={blockForm.date} onChange={(e) => setBlockForm({ ...blockForm, date: e.target.value })} />
              </div>
              <div className="field">
                <label>Dentist</label>
                <select value={blockForm.providerId} onChange={(e) => setBlockForm({ ...blockForm, providerId: e.target.value })}>
                  <option value="">All dentists</option>
                  {activeProviders.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </div>
            </div>
            <div className="grid k2">
              <div className="field"><label>From</label><input type="time" required value={blockForm.startTime} onChange={(e) => setBlockForm({ ...blockForm, startTime: e.target.value })} /></div>
              <div className="field"><label>To</label><input type="time" required value={blockForm.endTime} onChange={(e) => setBlockForm({ ...blockForm, endTime: e.target.value })} /></div>
            </div>
            <div className="field"><label>Reason</label><input value={blockForm.reason} onChange={(e) => setBlockForm({ ...blockForm, reason: e.target.value })} placeholder="Lunch / Staff meeting / Off" /></div>
            {blockConflicts > 0 && (
              <div className="alert">Warning: {blockConflicts} existing appointment{blockConflicts > 1 ? "s" : ""} already overlap this window.</div>
            )}
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setShowBlock(false)}>Cancel</button>
              <button type="submit" className="primary">Save block</button>
            </div>
          </form>
        </Modal>
      )}

      {showWaitAdd && (
        <Modal title="Add patient to waitlist" onClose={() => setShowWaitAdd(false)}>
          <form onSubmit={addWait}>
            <div className="field"><label>Phone *</label><input required value={waitForm.phone} onChange={(e) => setWaitForm({ ...waitForm, phone: e.target.value })} placeholder="(210) 555-0142" /></div>
            <div className="grid k2">
              <div className="field"><label>First name *</label><input required value={waitForm.firstName} onChange={(e) => setWaitForm({ ...waitForm, firstName: e.target.value })} /></div>
              <div className="field"><label>Last name</label><input value={waitForm.lastName} onChange={(e) => setWaitForm({ ...waitForm, lastName: e.target.value })} /></div>
            </div>
            <div className="grid k2">
              <div className="field">
                <label>Service needed</label>
                <select value={waitForm.serviceId} onChange={(e) => setWaitForm({ ...waitForm, serviceId: e.target.value })}>
                  <option value="">Any service</option>
                  {services.filter((s: any) => s.active).map((s: any) => <option key={s.id} value={s.id}>{s.name}</option>)}
                </select>
              </div>
              <div className="field"><label>Preferred date</label><input type="date" value={waitForm.preferredDate} onChange={(e) => setWaitForm({ ...waitForm, preferredDate: e.target.value })} /></div>
            </div>
            <div className="field"><label>Notes</label><input value={waitForm.notes} onChange={(e) => setWaitForm({ ...waitForm, notes: e.target.value })} placeholder="Morning only, prefers Dr. Lopez…" /></div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setShowWaitAdd(false)}>Cancel</button>
              <button type="submit" className="primary">Add to waitlist</button>
            </div>
          </form>
        </Modal>
      )}

      {newBooking?.open && (
        <BookingModal
          tz={tz!}
          services={services}
          providers={providers}
          initialDate={date}
          prefill={newBooking.prefill}
          onClose={() => setNewBooking(null)}
          onDone={() => { setNewBooking(null); void reloadAll(true); }}
        />
      )}
      {resched && (
        <BookingModal
          tz={tz!}
          services={services}
          providers={providers}
          initialDate={date}
          reschedule={{ id: resched.id, serviceId: resched.service?.id, providerId: resched.provider?.id, patientName: patientName(resched.patient) }}
          onClose={() => setResched(null)}
          onDone={() => { setResched(null); void reloadAll(true); }}
        />
      )}
    </>
  );
}

export default function Page() {
  return <Suspense><Appointments /></Suspense>;
}
