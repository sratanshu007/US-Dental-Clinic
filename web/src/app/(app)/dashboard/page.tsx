"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, fmtPhone, fmtTime, patientName, session, todayISO } from "@/lib/api";
import { usPhoneError } from "@/lib/validate";
import BookingModal, { type BookingPrefill } from "@/components/BookingModal";
import ContactDrawer from "@/components/ContactDrawer";
import { Badge, DashboardSkeleton, ErrorBox, Field, Modal, useApi } from "@/components/ui";

type DeskStage = "Arrived" | "In chair";

interface DeskState {
  stage: Record<string, DeskStage>;
  ins: Record<string, boolean>;
  forms: Record<string, boolean>;
  done: Record<string, boolean>;
}

const EMPTY_DESK: DeskState = { stage: {}, ins: {}, forms: {}, done: {} };
const INQUIRY_SOURCES = ["Walk-in", "AI call", "Website", "Google Ads", "Referral", "Other"];

function greetingForTz(tz?: string): string {
  const hour = Number(
    new Date().toLocaleTimeString("en-GB", { hour: "2-digit", hourCycle: "h23", timeZone: tz }),
  );
  if (hour < 12) return "Good morning 👋";
  if (hour < 17) return "Good afternoon 👋";
  return "Good evening 👋";
}

function readJsonStorage<T>(key: string | null, fallback: T): T {
  if (!key || typeof window === "undefined") return fallback;
  try {
    const raw = window.localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export default function DashboardPage() {
  const router = useRouter();
  const { data, error, loading, reload } = useApi<any>("/api/dashboard");
  const settings = useApi<any>("/api/settings");
  const crmEnabled = data?.plan?.features?.crm !== false;
  const owners = useApi<{ id: string; name: string }[]>(crmEnabled ? "/api/crm/owners" : null);

  const tz: string | undefined = data?.clinic?.timezone;
  const clinicId: string | undefined = data?.clinic?.id;
  const todayIso = useMemo(() => todayISO(tz), [tz]);
  const deskStorageKey = clinicId ? `dai.frontdesk.day.${clinicId}.${todayIso}` : null;
  const noteStorageKey = clinicId ? `dai.frontdesk.note.${clinicId}` : null;

  const [desk, setDesk] = useState<DeskState>(EMPTY_DESK);
  const [handoverNote, setHandoverNote] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [actionErr, setActionErr] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [booking, setBooking] = useState<{ open: boolean; prefill?: BookingPrefill } | null>(null);
  const [leadDrawerId, setLeadDrawerId] = useState<string | null>(null);
  const [showNewInquiry, setShowNewInquiry] = useState(false);

  const [findQuery, setFindQuery] = useState("");
  const [findResults, setFindResults] = useState<any[]>([]);
  const [findOpen, setFindOpen] = useState(false);
  const findWrapRef = useRef<HTMLDivElement | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (tz) session.setTz(tz);
  }, [tz]);

  useEffect(() => {
    if (!deskStorageKey) return;
    setDesk({ ...EMPTY_DESK, ...readJsonStorage<Partial<DeskState>>(deskStorageKey, {}) });
  }, [deskStorageKey]);

  useEffect(() => {
    if (!noteStorageKey) return;
    try {
      setHandoverNote(window.localStorage.getItem(noteStorageKey) ?? "");
    } catch {
      setHandoverNote("");
    }
  }, [noteStorageKey]);

  // Keep current time fresh for No-show button visibility and silent refresh
  useEffect(() => {
    const t = setInterval(() => {
      setNowMs(Date.now());
      void reload({ silent: true });
    }, 30_000);
    return () => clearInterval(t);
  }, [reload]);

  // Live debounced patient finder
  useEffect(() => {
    const q = findQuery.trim();
    if (q.length < 2) {
      setFindResults([]);
      return;
    }
    const timer = setTimeout(() => {
      api<any[]>(`/api/patients?q=${encodeURIComponent(q)}`)
        .then((rows) => setFindResults(rows.slice(0, 8)))
        .catch(() => setFindResults([]));
    }, 200);
    return () => clearTimeout(timer);
  }, [findQuery]);

  // Close patient search menu on outside click
  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (findWrapRef.current && !findWrapRef.current.contains(e.target as Node)) {
        setFindOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, []);

  function notify(msg: string) {
    setToast(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 3200);
  }

  function updateDesk(updater: (prev: DeskState) => DeskState) {
    setDesk((prev) => {
      const next = updater(prev);
      if (deskStorageKey && typeof window !== "undefined") {
        try {
          window.localStorage.setItem(deskStorageKey, JSON.stringify(next));
        } catch {
          /* ignore quota errors */
        }
      }
      return next;
    });
  }

  function togglePreVisit(group: "ins" | "forms", apptId: string, doneLabel: string) {
    const turningOn = !desk[group][apptId];
    updateDesk((prev) => {
      const copy = { ...prev[group] };
      if (turningOn) copy[apptId] = true;
      else delete copy[apptId];
      return { ...prev, [group]: copy };
    });
    if (turningOn) notify(doneLabel);
  }

  function markTodoDone(key: string, msg: string) {
    updateDesk((prev) => ({ ...prev, done: { ...prev.done, [key]: true } }));
    notify(msg);
  }

  function saveHandoverNote(value: string) {
    setHandoverNote(value);
    if (noteStorageKey && typeof window !== "undefined") {
      try {
        window.localStorage.setItem(noteStorageKey, value);
      } catch {
        /* ignore quota errors */
      }
    }
  }

  async function setApptStatus(apptId: string, status: "CONFIRMED" | "SHOWED" | "NO_SHOW") {
    setBusyId(apptId);
    setActionErr(null);
    try {
      await api(`/api/appointments/${apptId}/status`, { method: "PATCH", body: { status } });
      if (status === "SHOWED" || status === "NO_SHOW") {
        updateDesk((prev) => {
          if (!prev.stage[apptId]) return prev;
          const stage = { ...prev.stage };
          delete stage[apptId];
          return { ...prev, stage };
        });
      }
      await reload({ silent: true });
      notify(
        status === "SHOWED" ? "Visit completed — marked Came"
          : status === "NO_SHOW" ? "Marked No-show"
          : "Appointment confirmed",
      );
    } catch (e: any) {
      setActionErr(e.message);
    } finally {
      setBusyId(null);
    }
  }

  async function stepPatientQueue(appt: any) {
    const current = desk.stage[appt.id];
    if (current === "In chair") {
      await setApptStatus(appt.id, "SHOWED");
      return;
    }
    const nextStage: DeskStage = current === "Arrived" ? "In chair" : "Arrived";
    updateDesk((prev) => ({ ...prev, stage: { ...prev.stage, [appt.id]: nextStage } }));
    notify(`${patientName(appt.patient)}: ${nextStage}`);
  }

  function openSlotBooking(slot: { startAt: string; providerId?: string | null }) {
    const hhmm = new Date(slot.startAt).toLocaleTimeString("en-GB", {
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
      timeZone: tz,
    });
    setBooking({
      open: true,
      prefill: {
        preferredDate: todayIso,
        preferredTime: hhmm,
        providerId: slot.providerId ?? undefined,
      },
    });
  }

  function openWaitlistBooking(w: any) {
    const p = w.patient;
    setBooking({
      open: true,
      prefill: {
        patientId: p?.id,
        phone: p?.phone,
        firstName: p?.firstName ?? "",
        lastName: p?.lastName ?? "",
        smsConsent: p?.smsConsent ?? true,
        callConsent: p?.callConsent ?? true,
        serviceId: w.serviceId ?? undefined,
        waitlistId: w.id,
        preferredDate: w.preferredDate ?? undefined,
      },
    });
  }

  if (loading && !data) return <DashboardSkeleton />;
  if (error) return <ErrorBox error={error} />;
  if (!data) return null;

  const clinic = data.clinic;
  const today = data.today ?? {};
  const todayQueue: any[] = data.todayQueue ?? [];
  const urgentCalls: any[] = (data.urgentCalls ?? []).filter((c: any) => !desk.done[`call:${c.id}`]);
  const newLeads: any[] = crmEnabled ? (data.newLeadsList ?? []) : [];
  const tomorrowUnconfirmed: any[] = data.tomorrowUnconfirmed ?? [];
  const openTimesToday: any[] = data.openTimesToday ?? [];
  const waitlistItems: any[] = data.waitlistItems ?? [];

  const todoCount = urgentCalls.length + newLeads.length + tomorrowUnconfirmed.length;
  const callsHandled = Number(today.callsHandled ?? 0);
  const aiBooked = Number(today.newBookingsByAi ?? 0);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>{greetingForTz(tz)}</h1>
          <div className="muted">
            Here is what your AI receptionist did today at {clinic.name}.
          </div>
        </div>
        <button className="primary" onClick={() => setBooking({ open: true })}>
          + New appointment
        </button>
      </div>

      <ErrorBox error={actionErr} />

      {/* Live AI status bar */}
      <div className={`livebar ${clinic.aiEnabled ? "" : "paused"}`}>
        <div>
          <b className="livebar-title">
            {clinic.aiEnabled ? "Your AI receptionist is answering calls" : "Your AI receptionist is paused"}
          </b>
          <div className="livebar-sub">
            {callsHandled} {callsHandled === 1 ? "call" : "calls"} handled today,{" "}
            {aiBooked} {aiBooked === 1 ? "visit" : "visits"} booked.
          </div>
        </div>
        <Link className="btn livebar-cta" href={clinic.aiEnabled ? "/calls" : "/settings?tab=clinic"}>
          {clinic.aiEnabled ? "View AI calls" : "Enable AI line"}
        </Link>
      </div>

      {/* Patient finder & front-desk shortcuts */}
      <div className="card" style={{ marginBottom: 14 }}>
        <div className="row" style={{ gap: 10 }}>
          <div className="fd-find-wrap" ref={findWrapRef}>
            <input
              aria-label="Find a patient"
              placeholder="Find patient by name or phone"
              value={findQuery}
              onFocus={() => setFindOpen(true)}
              onChange={(e) => {
                setFindQuery(e.target.value);
                setFindOpen(true);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") setFindOpen(false);
                if (e.key === "Enter" && findResults.length > 0) {
                  setFindOpen(false);
                  router.push(`/patients/${findResults[0].id}`);
                }
              }}
            />
            {findOpen && findQuery.trim().length >= 2 && (
              <div className="fd-find-menu">
                {findResults.length === 0 ? (
                  <div className="small muted" style={{ padding: "8px 10px" }}>No matching patients found.</div>
                ) : (
                  findResults.map((p) => (
                    <button
                      key={p.id}
                      type="button"
                      className="fd-find-item"
                      onClick={() => {
                        setFindOpen(false);
                        router.push(`/patients/${p.id}`);
                      }}
                    >
                      <span>{patientName(p)}</span>
                      <span className="small muted">{fmtPhone(p.phone)}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
          <button className="primary" onClick={() => setBooking({ open: true })}>Book visit</button>
          {crmEnabled ? (
            <button onClick={() => setShowNewInquiry(true)}>Add inquiry</button>
          ) : (
            <Link className="btn" href="/crm">Add inquiry</Link>
          )}
          <Link className="btn" href="/appointments">Full schedule</Link>
        </div>
      </div>

      {/* Today's patient queue */}
      <div className="card" style={{ marginBottom: 14, overflowX: "auto" }}>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
          <h2 style={{ margin: 0 }}>Today’s patient queue</h2>
          <span className="small muted tnum">
            {todayQueue.length} {todayQueue.length === 1 ? "visit" : "visits"} today
          </span>
        </div>
        {todayQueue.length === 0 ? (
          <div className="empty">
            No appointments scheduled for today yet. Click <b>Book visit</b> or pick an open time below.
          </div>
        ) : (
          <table>
            <thead>
              <tr>
                <th>Time</th>
                <th>Patient</th>
                <th>Before the visit</th>
                <th>Status</th>
                <th style={{ textAlign: "right" }}>Next step</th>
              </tr>
            </thead>
            <tbody>
              {todayQueue.map((a) => {
                const open = a.status === "BOOKED" || a.status === "CONFIRMED";
                const stage = desk.stage[a.id];
                const isDueOrPast = new Date(a.startAt).getTime() <= nowMs;
                const nextLabel = !stage ? "Check in" : stage === "Arrived" ? "Seat patient" : "Complete visit";
                const patient = a.patient;
                return (
                  <tr key={a.id}>
                    <td style={{ whiteSpace: "nowrap" }}>
                      <b>{fmtTime(a.startAt, tz)}</b>
                    </td>
                    <td>
                      {patient?.id ? (
                        <Link href={`/patients/${patient.id}`} style={{ fontWeight: 700 }}>
                          {patientName(patient)}
                        </Link>
                      ) : (
                        <b>{patientName(patient)}</b>
                      )}
                      <div className="small muted">
                        {[a.service?.name || a.reason || "Visit", a.provider?.name].filter(Boolean).join(", ")}
                      </div>
                    </td>
                    <td>
                      {open && (
                        <div className="row" style={{ gap: 6 }}>
                          {!patient?.insurance && (
                            <span className="badge warn" title="Ask patient for insurance details at check-in">
                              Ask insurance
                            </span>
                          )}
                          {desk.ins[a.id] ? (
                            <button
                              type="button"
                              className="badge SHOWED"
                              style={{ cursor: "pointer" }}
                              title="Click to undo"
                              onClick={() => togglePreVisit("ins", a.id, "Insurance marked verified")}
                            >
                              Insurance verified
                            </button>
                          ) : (
                            <button
                              type="button"
                              className="small"
                              onClick={() => togglePreVisit("ins", a.id, "Insurance marked verified")}
                            >
                              Verify insurance
                            </button>
                          )}
                          {patient?.isNew && (
                            desk.forms[a.id] ? (
                              <button
                                type="button"
                                className="badge SHOWED"
                                style={{ cursor: "pointer" }}
                                title="Click to undo"
                                onClick={() => togglePreVisit("forms", a.id, "Forms marked received")}
                              >
                                Forms received
                              </button>
                            ) : (
                              <button
                                type="button"
                                className="small"
                                onClick={() => togglePreVisit("forms", a.id, "Forms marked received")}
                              >
                                Forms pending
                              </button>
                            )
                          )}
                        </div>
                      )}
                    </td>
                    <td>
                      {open ? (
                        stage === "Arrived" ? (
                          <Badge value="ARRIVED" label="Arrived" />
                        ) : stage === "In chair" ? (
                          <Badge value="IN_CHAIR" label="In chair" />
                        ) : (
                          <Badge value={a.status} />
                        )
                      ) : (
                        <Badge value={a.status} />
                      )}
                    </td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      {open && (
                        <>
                          <button
                            className="small primary"
                            disabled={busyId === a.id}
                            onClick={() => void stepPatientQueue(a)}
                          >
                            {busyId === a.id ? "Saving…" : nextLabel}
                          </button>
                          {!stage && isDueOrPast && (
                            <button
                              className="small red"
                              style={{ marginLeft: 6 }}
                              disabled={busyId === a.id}
                              onClick={() => void setApptStatus(a.id, "NO_SHOW")}
                            >
                              No-show
                            </button>
                          )}
                        </>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* Bottom two-column operational dock */}
      <div className="grid k2">
        <div className="card">
          <h2 style={{ marginBottom: 8 }}>Needs your action ({todoCount})</h2>
          {todoCount === 0 ? (
            <div className="small muted" style={{ padding: "8px 0" }}>All caught up.</div>
          ) : (
            <>
              {urgentCalls.map((c) => (
                <div key={`call-${c.id}`} className="todo">
                  <Badge value="NO_SHOW" label="Urgent" />
                  <div>
                    <b>Call back {c.patient ? patientName(c.patient) : fmtPhone(c.fromNumber)}</b>
                    <div className="small muted">
                      {c.summary || (c.outcome === "TRANSFERRED" ? "Transferred call — follow up with patient" : "Call flagged for staff review")}
                    </div>
                  </div>
                  <div className="row">
                    <Link className="btn small" href={`/calls/${c.id}`}>Read call</Link>
                    <button
                      className="small"
                      onClick={() => markTodoDone(`call:${c.id}`, "Call back marked done")}
                    >
                      Done
                    </button>
                  </div>
                </div>
              ))}

              {newLeads.map((l) => (
                <div key={`lead-${l.id}`} className="todo">
                  <Badge value="APPT" label="New lead" />
                  <div>
                    <b>{l.name || fmtPhone(l.phone)}</b>
                    <div className="small muted">{l.interest || `${l.source} inquiry`}</div>
                  </div>
                  <div className="row">
                    <button className="small" onClick={() => setLeadDrawerId(l.id)}>Open</button>
                  </div>
                </div>
              ))}

              {tomorrowUnconfirmed.map((a) => (
                <div key={`tom-${a.id}`} className="todo">
                  <Badge value="CANCELLED" label="Unconfirmed" />
                  <div>
                    <b>{patientName(a.patient)}, tomorrow {fmtTime(a.startAt, tz)}</b>
                    <div className="small muted">{fmtPhone(a.patient?.phone)}</div>
                  </div>
                  <div className="row">
                    {(!a.patient?.smsConsent || a.patient?.smsOptOut) && (
                      <span className="small muted">Call, no texts</span>
                    )}
                    <button
                      className="small"
                      disabled={busyId === a.id}
                      onClick={() => void setApptStatus(a.id, "CONFIRMED")}
                    >
                      Confirm
                    </button>
                  </div>
                </div>
              ))}
            </>
          )}
        </div>

        <div className="card">
          <h2 style={{ marginBottom: 10 }}>Open times today</h2>
          {openTimesToday.length > 0 ? (
            <div className="slots">
              {openTimesToday.map((s) => (
                <button
                  key={s.startAt}
                  className="small"
                  onClick={() => openSlotBooking(s)}
                >
                  {fmtTime(s.startAt, tz)}
                </button>
              ))}
            </div>
          ) : (
            <span className="small muted">No open times left today.</span>
          )}

          <h3 className="fd-subhead">Waiting list</h3>
          {waitlistItems.length > 0 ? (
            waitlistItems.map((w) => (
              <div key={w.id} className="todo">
                <div>
                  <b>{patientName(w.patient)}</b>
                  <div className="small muted">
                    {[w.serviceName, w.notes, w.preferredDate].filter(Boolean).join(", ") || "Flexible time"}
                  </div>
                </div>
                <div className="row">
                  {w.status === "NOTIFIED" ? (
                    <>
                      <span className="small muted">Offer sent</span>
                      <button className="small" onClick={() => openWaitlistBooking(w)}>Book</button>
                    </>
                  ) : (
                    <button className="small" onClick={() => openWaitlistBooking(w)}>Offer a time</button>
                  )}
                </div>
              </div>
            ))
          ) : (
            <div className="small muted" style={{ padding: "4px 0" }}>
              No patients on the waiting list. <Link href="/appointments">Open schedule</Link>
            </div>
          )}

          <h3 className="fd-subhead">Shift handover note</h3>
          <textarea
            aria-label="Shift handover note"
            placeholder="What should the next shift know?"
            value={handoverNote}
            onChange={(e) => saveHandoverNote(e.target.value)}
            rows={3}
          />
        </div>
      </div>

      {booking?.open && settings.data && (
        <BookingModal
          tz={settings.data.clinic.timezone}
          services={settings.data.services}
          providers={settings.data.providers}
          initialDate={todayIso}
          prefill={booking.prefill}
          onClose={() => setBooking(null)}
          onDone={() => {
            setBooking(null);
            void reload({ silent: true });
            notify("Appointment booked");
          }}
        />
      )}

      {leadDrawerId && (
        <ContactDrawer
          id={leadDrawerId}
          owners={owners.data ?? []}
          onClose={() => setLeadDrawerId(null)}
          onChanged={() => {
            void reload({ silent: true });
            window.dispatchEvent(new Event("crm-changed"));
          }}
        />
      )}

      {showNewInquiry && (
        <NewInquiryModal
          owners={owners.data ?? []}
          onClose={() => setShowNewInquiry(false)}
          onDone={(id) => {
            setShowNewInquiry(false);
            void reload({ silent: true });
            window.dispatchEvent(new Event("crm-changed"));
            setLeadDrawerId(id);
            notify("Inquiry added");
          }}
        />
      )}

      {toast && (
        <div
          role="status"
          style={{
            position: "fixed",
            right: 20,
            bottom: 20,
            background: "var(--brand)",
            color: "#fff",
            padding: "11px 16px",
            borderRadius: 12,
            boxShadow: "0 10px 26px rgba(0, 70, 60, 0.28)",
            zIndex: 60,
            fontSize: 13,
            fontWeight: 600,
          }}
        >
          {toast}
        </div>
      )}
    </>
  );
}

function NewInquiryModal({
  owners,
  onClose,
  onDone,
}: {
  owners: { id: string; name: string }[];
  onClose: () => void;
  onDone: (id: string) => void;
}) {
  const [form, setForm] = useState({
    name: "",
    phone: "",
    source: "Walk-in",
    value: "500",
    interest: "",
    ownerId: "",
  });
  const [err, setErr] = useState<string | null>(null);
  const [fieldErrs, setFieldErrs] = useState<{ name?: string | null; phone?: string | null }>({});
  const [saving, setSaving] = useState(false);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    const errs = {
      name: form.name.trim() ? null : "Patient or lead name is required",
      phone: usPhoneError(form.phone, true, "Phone number"),
    };
    setFieldErrs(errs);
    if (errs.name || errs.phone) {
      setErr("Please fix the highlighted fields.");
      return;
    }
    setSaving(true);
    setErr(null);
    try {
      const created = await api<{ id: string }>("/api/crm/leads", {
        body: {
          name: form.name.trim(),
          phone: form.phone.trim(),
          source: form.source,
          value: Math.max(0, Math.round(Number(form.value) || 0)),
          interest: form.interest.trim() || undefined,
          ownerId: form.ownerId || null,
        },
      });
      onDone(created.id);
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title="Add inquiry" onClose={onClose}>
      <ErrorBox error={err} />
      <form onSubmit={save} noValidate>
        <div className="grid k2">
          <Field label="Name *" error={fieldErrs.name}>
            <input value={form.name} onChange={(e) => { setForm({ ...form, name: e.target.value }); setFieldErrs((fe) => ({ ...fe, name: null })); }} />
          </Field>
          <Field label="Phone *" error={fieldErrs.phone}>
            <input
              value={form.phone}
              placeholder="(210) 555-0100"
              onChange={(e) => { setForm({ ...form, phone: e.target.value }); setFieldErrs((fe) => ({ ...fe, phone: null })); }}
            />
          </Field>
          <div className="field">
            <label>Source</label>
            <select value={form.source} onChange={(e) => setForm({ ...form, source: e.target.value })}>
              {INQUIRY_SOURCES.map((s) => (
                <option key={s} value={s}>{s}</option>
              ))}
            </select>
          </div>
          <div className="field">
            <label>Owner</label>
            <select value={form.ownerId} onChange={(e) => setForm({ ...form, ownerId: e.target.value })}>
              <option value="">Unassigned</option>
              {owners.map((o) => (
                <option key={o.id} value={o.id}>{o.name}</option>
              ))}
            </select>
          </div>
        </div>
        <div className="field">
          <label>Interested in</label>
          <input
            value={form.interest}
            placeholder="e.g. Invisalign, implants, teeth whitening"
            onChange={(e) => setForm({ ...form, interest: e.target.value })}
          />
        </div>
        <div className="row" style={{ justifyContent: "flex-end" }}>
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={saving}>
            {saving ? "Saving…" : "Create contact"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
