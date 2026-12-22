"use client";

import Link from "next/link";
import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { addDays, api, fmtDate, fmtPhone, fmtTime, patientName, todayISO } from "@/lib/api";
import BookingModal from "@/components/BookingModal";
import FilterBar, { useFilters } from "@/components/FilterBar";
import { Badge, ErrorBox, Loading, Modal, useApi } from "@/components/ui";

function Appointments() {
  const params = useSearchParams();
  const settings = useApi<any>("/api/settings");
  const tz = settings.data?.clinic.timezone as string | undefined;
  const [date, setDate] = useState<string>("");
  const [range, setRange] = useState<"day" | "week">("day");
  const [view, setView] = useState<"list" | "doctor" | "waitlist">("list");
  const [showNew, setShowNew] = useState(params.get("new") === "1");
  const [showBlock, setShowBlock] = useState(false);
  const [showWaitAdd, setShowWaitAdd] = useState(false);
  const [resched, setResched] = useState<any | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [blockForm, setBlockForm] = useState({ providerId: "", startTime: "13:00", endTime: "14:00", reason: "Lunch" });
  const [waitForm, setWaitForm] = useState({ phone: "", firstName: "", lastName: "", preferredDate: "", notes: "" });

  useEffect(() => {
    if (tz && !date) setDate(todayISO(tz));
  }, [tz, date]);

  const to = date ? (range === "day" ? date : addDays(date, 6)) : "";
  const f = useFilters();
  const list = useApi<any[]>(date ? `/api/appointments?from=${date}&to=${to}${f.query ? `&${f.query}` : ""}` : null);
  const blocks = useApi<any[]>(date ? `/api/blocks?from=${date}&to=${to}` : null);
  const waitlist = useApi<any[]>(view === "waitlist" ? "/api/waitlist" : null);

  async function setStatus(id: string, status: string) {
    setBusyId(id);
    setError(null);
    try {
      await api(`/api/appointments/${id}/status`, { method: "PATCH", body: { status } });
      await list.reload();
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
        body: { providerId: blockForm.providerId || null, date, startTime: blockForm.startTime, endTime: blockForm.endTime, reason: blockForm.reason },
      });
      setShowBlock(false);
      await blocks.reload();
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function removeBlock(id: string) {
    setError(null);
    try {
      await api(`/api/blocks/${id}`, { method: "DELETE" });
      await blocks.reload();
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
          preferredDate: waitForm.preferredDate || null,
          notes: waitForm.notes || undefined,
        },
      });
      setWaitForm({ phone: "", firstName: "", lastName: "", preferredDate: "", notes: "" });
      setShowWaitAdd(false);
      await waitlist.reload();
    } catch (e: any) {
      setError(e.message);
    }
  }

  async function removeWait(id: string) {
    await api(`/api/waitlist/${id}`, { method: "DELETE" });
    await waitlist.reload();
  }

  async function retryPms(id: string) {
    setBusyId(id);
    setError(null);
    try {
      const r = await api<any>(`/api/appointments/${id}/retry-pms`, { method: "POST" });
      if (!r.ok) throw new Error(r.error || "PMS retry failed");
      await list.reload();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusyId(null);
    }
  }

  if (!settings.data || !date) return <Loading />;
  const { services, providers } = settings.data;
  const activeProviders = (providers as any[]).filter((p) => p.active);
  const now = Date.now();

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Appointments</h1>
          <div className="muted">Book, mark came/no-show, or block time.</div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <button onClick={() => setShowBlock(true)}>+ Block time</button>
          <button className="primary" onClick={() => setShowNew(true)}>+ New appointment</button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row" style={{ flexWrap: "wrap", gap: 8 }}>
          {view !== "waitlist" && (
            <>
              <button onClick={() => setDate(addDays(date, range === "day" ? -1 : -7))}>←</button>
              <input type="date" value={date} onChange={(e) => setDate(e.target.value)} style={{ width: 170 }} />
              <button onClick={() => setDate(addDays(date, range === "day" ? 1 : 7))}>→</button>
              <button onClick={() => setDate(todayISO(tz))}>Today</button>
              <select value={range} onChange={(e) => setRange(e.target.value as "day" | "week")} style={{ width: 110 }}>
                <option value="day">Day</option>
                <option value="week">7 days</option>
              </select>
            </>
          )}
          <div className="grow" />
          <div className="row" style={{ gap: 6 }}>
            <button className={view === "list" ? "primary" : ""} onClick={() => setView("list")}>List</button>
            <button className={view === "doctor" ? "primary" : ""} onClick={() => { setView("doctor"); setRange("day"); }}>By doctor</button>
            <button className={view === "waitlist" ? "primary" : ""} onClick={() => setView("waitlist")}>Waitlist</button>
          </div>
        </div>

        {view !== "waitlist" && blocks.data && blocks.data.length > 0 && (
          <div className="row" style={{ marginTop: 10, gap: 6, flexWrap: "wrap" }}>
            <span className="small muted">Blocked:</span>
            {blocks.data.map((b) => (
              <span key={b.id} className="badge" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                {b.providerName} · {fmtTime(b.startAt, tz)}–{fmtTime(b.endAt, tz)} ({b.reason})
                <button type="button" onClick={() => removeBlock(b.id)} style={{ border: 0, background: "none", cursor: "pointer", padding: 0, fontWeight: 700 }}>×</button>
              </span>
            ))}
          </div>
        )}
      </div>

      <ErrorBox error={error || list.error || waitlist.error} />

      {view === "waitlist" ? (
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
            <h2>Waitlist</h2>
            <button className="primary" onClick={() => setShowWaitAdd(true)}>+ Add to waitlist</button>
          </div>
          {waitlist.loading && !waitlist.data ? <Loading /> : !waitlist.data?.length ? (
            <div className="empty">No patients waiting.</div>
          ) : (
            <table>
              <thead>
                <tr><th>Patient</th><th>Phone</th><th>Preferred day</th><th>Notes</th><th style={{ textAlign: "right" }}>Actions</th></tr>
              </thead>
              <tbody>
                {waitlist.data.map((w) => (
                  <tr key={w.id}>
                    <td>{w.patient ? <Link href={`/patients/${w.patient.id}`}>{patientName(w.patient)}</Link> : "—"}</td>
                    <td>{w.patient ? fmtPhone(w.patient.phone) : "—"}</td>
                    <td>{w.preferredDate || "Any day"}</td>
                    <td className="muted">{w.notes || "—"}</td>
                    <td style={{ textAlign: "right" }}>
                      <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
                        <button className="small primary" onClick={() => setShowNew(true)}>Book</button>
                        <button className="small" onClick={() => removeWait(w.id)}>Remove</button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ) : view === "doctor" ? (
        <div className="grid" style={{ gridTemplateColumns: `repeat(${Math.max(1, activeProviders.length)}, minmax(240px, 1fr))`, gap: 12 }}>
          {(activeProviders.length ? activeProviders : [{ id: null, name: "All appointments" }]).map((doc) => {
            const docAppts = (list.data ?? []).filter((a) => doc.id === null ? true : (a.provider?.id === doc.id || !a.provider));
            return (
              <div key={doc.id ?? "all"} className="card">
                <h2 style={{ marginBottom: 10 }}>{doc.name}</h2>
                {docAppts.length === 0 ? (
                  <div className="empty">No bookings</div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                    {docAppts.map((a) => {
                      const started = new Date(a.startAt).getTime() <= now;
                      const open = a.status === "BOOKED" || a.status === "CONFIRMED";
                      return (
                        <div key={a.id} style={{ padding: 10, border: "1px solid var(--border, #e5e7eb)", borderRadius: 8 }}>
                          <div className="row" style={{ justifyContent: "space-between" }}>
                            <b>{fmtTime(a.startAt, tz)}</b>
                            <Badge value={a.status} />
                          </div>
                          <div style={{ marginTop: 4 }}>
                            <Link href={`/patients/${a.patient.id}`}>{patientName(a.patient)}</Link>
                          </div>
                          <div className="small muted">{a.service?.name ?? a.reason ?? "Visit"}</div>
                          {open && (
                            <div className="row" style={{ gap: 6, marginTop: 8 }}>
                              {started ? (
                                <>
                                  <button className="small green" disabled={busyId === a.id} onClick={() => setStatus(a.id, "SHOWED")}>Came</button>
                                  <button className="small red" disabled={busyId === a.id} onClick={() => setStatus(a.id, "NO_SHOW")}>No-show</button>
                                </>
                              ) : (
                                <>
                                  <button className="small" onClick={() => setResched(a)}>Move</button>
                                  <button className="small" disabled={busyId === a.id} onClick={() => confirm("Cancel this appointment?") && setStatus(a.id, "CANCELLED")}>Cancel</button>
                                </>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="card" style={{ padding: 0 }}>
          <FilterBar
            values={f.values} onChange={f.set} onClear={f.clear} active={f.active} shown={list.data?.length}
            defs={[
              { key: "q", type: "search", label: "Search patient, phone, service" },
              { key: "status", type: "select", label: "All statuses", options: [["OPEN", "Waiting / not marked"], ["BOOKED", "Booked"], ["CONFIRMED", "Confirmed"], ["SHOWED", "Came"], ["NO_SHOW", "No-show"], ["CANCELLED", "Cancelled"], ["RESCHEDULED", "Rescheduled"]] },
              { key: "providerId", type: "select", label: "All dentists", options: providers.map((p: any) => [p.id, p.name]) },
              { key: "source", type: "select", label: "Booked by: anyone", options: [["AI", "AI receptionist"], ["STAFF", "Staff"]] },
            ]}
          />
          {list.loading && !list.data ? <Loading /> : !list.data?.length ? (
            <div className="empty">No appointments match.</div>
          ) : (
            <table>
              <thead>
                <tr><th>Time</th><th>Patient</th><th>Service</th><th>Dentist</th><th>Booked by</th><th>Status</th><th style={{ textAlign: "right" }}>Mark</th></tr>
              </thead>
              <tbody>
                {list.data.map((a) => {
                  const started = new Date(a.startAt).getTime() <= now;
                  const open = a.status === "BOOKED" || a.status === "CONFIRMED";
                  return (
                    <tr key={a.id}>
                      <td style={{ whiteSpace: "nowrap" }}>
                        {range === "week" && <div className="small muted">{fmtDate(a.startAt, tz)}</div>}
                        <b>{fmtTime(a.startAt, tz)}</b>
                      </td>
                      <td>
                        <Link href={`/patients/${a.patient.id}`}>{patientName(a.patient)}</Link>
                        {a.patient.isNew && <span className="badge" style={{ marginLeft: 6 }}>new</span>}
                        <div className="small muted">{fmtPhone(a.patient.phone)}</div>
                      </td>
                      <td>{a.service?.name ?? <span className="muted">{a.reason ?? "—"}</span>}</td>
                      <td>{a.provider?.name ?? "—"}</td>
                      <td><span className="small">{a.source === "STAFF" ? "Staff" : a.source === "SMS" ? "Text" : "AI"}</span></td>
                      <td>
                        <Badge value={a.status} />
                        {a.pmsSyncStatus === "PENDING_SYNC" && <div className="small muted">Syncing to PMS…</div>}
                        {a.pmsSyncStatus === "CONFIRMED" && a.pmsForeignId && <div className="small" style={{ color: "#15803d" }}>PMS #{a.pmsForeignId}</div>}
                        {(a.pmsSyncStatus === "FAILED" || a.pmsSyncStatus === "TIMED_OUT") && (
                          <div className="small" style={{ color: "#b91c1c" }} title={a.pmsError || "Sync failed"}>
                            PMS failed{" "}
                            <button type="button" className="small link" disabled={busyId === a.id} onClick={() => retryPms(a.id)}>Retry</button>
                          </div>
                        )}
                      </td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        {open && (
                          <div className="row" style={{ justifyContent: "flex-end", gap: 6 }}>
                            {started ? (
                              <>
                                <button className="small green" disabled={busyId === a.id} onClick={() => setStatus(a.id, "SHOWED")}>Came</button>
                                <button className="small red" disabled={busyId === a.id} onClick={() => setStatus(a.id, "NO_SHOW")}>No-show</button>
                              </>
                            ) : (
                              <>
                                <button className="small" onClick={() => setResched(a)}>Reschedule</button>
                                <button className="small" disabled={busyId === a.id} onClick={() => confirm("Cancel this appointment?") && setStatus(a.id, "CANCELLED")}>Cancel</button>
                              </>
                            )}
                          </div>
                        )}
                        {(a.status === "SHOWED" || a.status === "NO_SHOW") && (
                          <button className="small link" onClick={() => setStatus(a.id, "BOOKED")}>Undo</button>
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

      {showBlock && (
        <Modal title="Block time" onClose={() => setShowBlock(false)}>
          <form onSubmit={addBlock}>
            <div className="field">
              <label>Dentist</label>
              <select value={blockForm.providerId} onChange={(e) => setBlockForm({ ...blockForm, providerId: e.target.value })}>
                <option value="">All dentists</option>
                {activeProviders.map((p: any) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
            <div className="grid k2">
              <div className="field"><label>From</label><input type="time" required value={blockForm.startTime} onChange={(e) => setBlockForm({ ...blockForm, startTime: e.target.value })} /></div>
              <div className="field"><label>To</label><input type="time" required value={blockForm.endTime} onChange={(e) => setBlockForm({ ...blockForm, endTime: e.target.value })} /></div>
            </div>
            <div className="field"><label>Reason</label><input value={blockForm.reason} onChange={(e) => setBlockForm({ ...blockForm, reason: e.target.value })} placeholder="Lunch / Off" /></div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setShowBlock(false)}>Cancel</button>
              <button type="submit" className="primary">Save block</button>
            </div>
          </form>
        </Modal>
      )}

      {showWaitAdd && (
        <Modal title="Add to waitlist" onClose={() => setShowWaitAdd(false)}>
          <form onSubmit={addWait}>
            <div className="field"><label>Phone *</label><input required value={waitForm.phone} onChange={(e) => setWaitForm({ ...waitForm, phone: e.target.value })} placeholder="(210) 555-0142" /></div>
            <div className="grid k2">
              <div className="field"><label>First name *</label><input required value={waitForm.firstName} onChange={(e) => setWaitForm({ ...waitForm, firstName: e.target.value })} /></div>
              <div className="field"><label>Last name</label><input value={waitForm.lastName} onChange={(e) => setWaitForm({ ...waitForm, lastName: e.target.value })} /></div>
            </div>
            <div className="grid k2">
              <div className="field"><label>Preferred date</label><input type="date" value={waitForm.preferredDate} onChange={(e) => setWaitForm({ ...waitForm, preferredDate: e.target.value })} /></div>
              <div className="field"><label>Notes</label><input value={waitForm.notes} onChange={(e) => setWaitForm({ ...waitForm, notes: e.target.value })} placeholder="Morning only" /></div>
            </div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setShowWaitAdd(false)}>Cancel</button>
              <button type="submit" className="primary">Add</button>
            </div>
          </form>
        </Modal>
      )}

      {showNew && (
        <BookingModal tz={tz!} services={services} providers={providers} onClose={() => setShowNew(false)} onDone={() => { setShowNew(false); list.reload(); }} />
      )}
      {resched && (
        <BookingModal
          tz={tz!} services={services} providers={providers}
          reschedule={{ id: resched.id, serviceId: resched.service?.id, providerId: resched.provider?.id, patientName: patientName(resched.patient) }}
          onClose={() => setResched(null)} onDone={() => { setResched(null); list.reload(); }}
        />
      )}
    </>
  );
}

export default function Page() {
  return <Suspense><Appointments /></Suspense>;
}
