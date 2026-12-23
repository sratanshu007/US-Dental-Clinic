"use client";

import Link from "next/link";
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { api, fmtDate, fmtPhone, fmtTime, patientName, session, todayISO } from "@/lib/api";
import { usPhoneError } from "@/lib/validate";
import BookingModal, { type BookingPrefill } from "@/components/BookingModal";
import ContactDrawer from "@/components/ContactDrawer";
import { Avatar, Badge, DashboardSkeleton, ErrorBox, Field, Modal, useApi } from "@/components/ui";

type DeskStage = "Arrived" | "In chair";
type QueueFilter = "all" | "open" | "in_office" | "done";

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
  if (hour < 12) return "Good morning";
  if (hour < 17) return "Good afternoon";
  return "Good evening";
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

function fmtDuration(sec?: number | null): string {
  if (!sec || sec <= 0) return "—";
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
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
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all");
  const [hoveredDay, setHoveredDay] = useState<string | null>(null);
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

  useEffect(() => {
    const t = setInterval(() => {
      setNowMs(Date.now());
      void reload({ silent: true });
    }, 30_000);
    return () => clearInterval(t);
  }, [reload]);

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
        status === "SHOWED"
          ? "Visit completed — marked Came"
          : status === "NO_SHOW"
          ? "Marked No-show"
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
  const last7: any[] = data.last7 ?? [];
  const recentCalls: any[] = data.recentCalls ?? [];
  const todayQueue: any[] = data.todayQueue ?? [];
  const urgentCalls: any[] = (data.urgentCalls ?? []).filter((c: any) => !desk.done[`call:${c.id}`]);
  const newLeads: any[] = crmEnabled ? (data.newLeadsList ?? []) : [];
  const tomorrowUnconfirmed: any[] = data.tomorrowUnconfirmed ?? [];
  const openTimesToday: any[] = data.openTimesToday ?? [];
  const waitlistItems: any[] = data.waitlistItems ?? [];

  const todoCount = urgentCalls.length + newLeads.length + tomorrowUnconfirmed.length;
  const callsHandled = Number(today.callsHandled ?? 0);
  const aiBooked = Number(today.newBookingsByAi ?? 0);
  const scheduledToday = Number(today.scheduled ?? 0);
  const showedToday = Number(today.showed ?? 0);
  const confirmedOrDoneCount = todayQueue.filter((a) => a.status === "CONFIRMED" || a.status === "SHOWED").length;
  const readyPct = scheduledToday > 0 ? Math.round((confirmedOrDoneCount / scheduledToday) * 100) : 0;

  const weekCalls = last7.reduce((s, d) => s + Number(d.callsHandled ?? 0), 0);
  const weekAiBooked = last7.reduce((s, d) => s + Number(d.newBookingsByAi ?? 0), 0);
  const weekShowed = last7.reduce((s, d) => s + Number(d.showed ?? 0), 0);
  const weekNoShow = last7.reduce((s, d) => s + Number(d.noShow ?? 0), 0);
  const weekAttendedPct = weekShowed + weekNoShow > 0 ? Math.round((weekShowed / (weekShowed + weekNoShow)) * 100) : null;
  const maxBar = Math.max(1, ...last7.map((d) => Number(d.scheduled ?? 0)));

  const queueCounts = {
    all: todayQueue.length,
    open: todayQueue.filter((a) => (a.status === "BOOKED" || a.status === "CONFIRMED") && !desk.stage[a.id]).length,
    in_office: todayQueue.filter((a) => (a.status === "BOOKED" || a.status === "CONFIRMED") && !!desk.stage[a.id]).length,
    done: todayQueue.filter((a) => a.status === "SHOWED" || a.status === "NO_SHOW").length,
  };

  const filteredQueue = todayQueue.filter((a) => {
    const open = a.status === "BOOKED" || a.status === "CONFIRMED";
    if (queueFilter === "open") return open && !desk.stage[a.id];
    if (queueFilter === "in_office") return open && !!desk.stage[a.id];
    if (queueFilter === "done") return !open;
    return true;
  });

  const todayDisplay = fmtDate(`${todayIso}T12:00:00Z`, tz);

  return (
    <div className="dash-compact">
      {!clinic.setupCompletedAt && session.user?.role !== "CLINIC_STAFF" && (
        <Link href="/setup" className="setup-banner">
          <div>
            <b style={{ display: "block", fontSize: 15 }}>Finish clinic onboarding so the AI can answer live calls</b>
            <span className="small">Set office hours, services, doctors, and call forwarding in under 10 minutes.</span>
          </div>
          <span className="btn primary small">Resume setup →</span>
        </Link>
      )}

      {/* Top Page Header */}
      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 10, marginBottom: 4 }}>
            <h1 style={{ margin: 0 }}>{greetingForTz(tz)}, {session.user?.name?.split(" ")[0] || "Front Desk"}</h1>
            <span className={`live-pill ${clinic.aiEnabled ? "" : "paused"}`}>
              <span className="pulse-dot" />
              {clinic.aiEnabled ? "AI Receptionist Live" : "AI Paused"}
            </span>
          </div>
          <div className="muted">
            {clinic.name} · {todayDisplay} · AI line {fmtPhone(clinic.aiPhoneNumber)}
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Link className="btn" href="/appointments">Full schedule</Link>
          <button className="primary" onClick={() => setBooking({ open: true })}>
            + New appointment
          </button>
        </div>
      </div>

      <ErrorBox error={actionErr} />

      {/* 4 Live KPI Cards */}
      <div className="grid k4 dash-kpi-grid">
        <Link href="/appointments" className="card stat accent-teal interactive" style={{ color: "inherit", textDecoration: "none" }}>
          <div className="stat-top">
            <span className="label">Today&apos;s visits</span>
            <span className="stat-icon teal" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
            </span>
          </div>
          <div className="stat-mid">
            <span className="value">{scheduledToday}</span>
            <span className="kpi-chip teal">{showedToday} came</span>
          </div>
          <div className="kpi-progress"><span style={{ width: `${scheduledToday ? Math.min(100, Math.round((showedToday / scheduledToday) * 100)) : 0}%` }} /></div>
          <div className="hint"><span>{queueCounts.in_office} in office · {queueCounts.open} waiting</span><span>→</span></div>
        </Link>

        <Link href="/calls" className="card stat accent-green interactive" style={{ color: "inherit", textDecoration: "none" }}>
          <div className="stat-top">
            <span className="label">AI calls &amp; bookings</span>
            <span className="stat-icon green" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z" /></svg>
            </span>
          </div>
          <div className="stat-mid">
            <span className="value">{callsHandled}</span>
            <span className="kpi-chip green">{aiBooked} booked by AI</span>
          </div>
          <div className="hint"><span>{today.pmsFallbackFailed ? `${today.pmsFallbackFailed} PMS retry needed` : "Today's phone activity"}</span><span>→</span></div>
        </Link>

        <Link href="/appointments" className="card stat accent-blue interactive" style={{ color: "inherit", textDecoration: "none" }}>
          <div className="stat-top">
            <span className="label">Visit confirmation</span>
            <span className="stat-icon blue" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><polyline points="20 6 9 17 4 12" /></svg>
            </span>
          </div>
          <div className="stat-mid">
            <span className="value">{readyPct}%</span>
            <span className={`kpi-chip ${tomorrowUnconfirmed.length > 0 ? "red" : "green"}`}>
              {tomorrowUnconfirmed.length > 0 ? `${tomorrowUnconfirmed.length} unconfirmed tmrw` : "Tomorrow ready"}
            </span>
          </div>
          <div className="kpi-progress"><span style={{ width: `${readyPct}%` }} /></div>
          <div className="hint"><span>{confirmedOrDoneCount} of {scheduledToday} ready today</span><span>→</span></div>
        </Link>

        <Link href={crmEnabled ? "/crm" : "/slots"} className="card stat accent-red interactive" style={{ color: "inherit", textDecoration: "none" }}>
          <div className="stat-top">
            <span className="label">{crmEnabled ? "Inquiries & follow-ups" : "Open times today"}</span>
            <span className="stat-icon red" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>
            </span>
          </div>
          <div className="stat-mid">
            <span className="value">{crmEnabled ? Number(data.openLeads ?? 0) : openTimesToday.length}</span>
            <span className={`kpi-chip ${(crmEnabled ? Number(data.crm?.tasksOverdue ?? 0) : todoCount) > 0 ? "red" : ""}`}>
              {crmEnabled
                ? `${Number(data.crm?.tasksOverdue ?? 0)} overdue`
                : `${waitlistItems.length} waitlist`}
            </span>
          </div>
          <div className="hint">
            <span>
              {crmEnabled
                ? `$${Number(data.crm?.openPipeline ?? 0).toLocaleString()} active pipeline`
                : `${today.avgRating ? `${today.avgRating} ★ avg rating` : "Open slots ready to fill"}`}
            </span>
            <span>→</span>
          </div>
        </Link>
      </div>

      {/* Patient Quick Finder + Front Desk Bar */}
      <div className="card dash-search-bar">
        <div className="row" style={{ gap: 10 }}>
          <div className="fd-find-wrap" ref={findWrapRef}>
            <input
              aria-label="Find a patient"
              placeholder="Search patient by name or phone (e.g. Andrew or (213)...)"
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
                      <div className="row" style={{ gap: 8 }}>
                        <Avatar name={patientName(p)} size={26} />
                        <span>{patientName(p)}</span>
                      </div>
                      <span className="small muted num">{fmtPhone(p.phone)}</span>
                    </button>
                  ))
                )}
              </div>
            )}
          </div>
          <button className="primary" onClick={() => setBooking({ open: true })}>Book visit</button>
          {crmEnabled ? (
            <button onClick={() => setShowNewInquiry(true)}>+ Add inquiry</button>
          ) : (
            <Link className="btn" href="/patients">Patients</Link>
          )}
          <Link className="btn" href={clinic.aiEnabled ? "/calls" : "/settings?tab=clinic"}>
            {clinic.aiEnabled ? "Call log" : "Enable AI"}
          </Link>
        </div>
      </div>

      {/* Main Two-Column Bento Command Center */}
      <div className="dash-bento">
        {/* LEFT COLUMN: Today's Patient Check-in Queue + Urgent Front-Desk Actions */}
        <div className="dash-stack">
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div style={{ padding: "12px 16px 10px", borderBottom: "1px solid var(--line-soft)" }}>
              <div className="dash-card-head" style={{ marginBottom: 0 }}>
                <div className="row" style={{ gap: 8 }}>
                  <h2>Today&apos;s patient queue</h2>
                  <span className="badge num">{todayQueue.length}</span>
                </div>
                <div className="chips">
                  <button type="button" className={`chip ${queueFilter === "all" ? "on" : ""}`} onClick={() => setQueueFilter("all")}>All ({queueCounts.all})</button>
                  <button type="button" className={`chip ${queueFilter === "open" ? "on" : ""}`} onClick={() => setQueueFilter("open")}>Waiting ({queueCounts.open})</button>
                  <button type="button" className={`chip ${queueFilter === "in_office" ? "on" : ""}`} onClick={() => setQueueFilter("in_office")}>In office ({queueCounts.in_office})</button>
                  <button type="button" className={`chip ${queueFilter === "done" ? "on" : ""}`} onClick={() => setQueueFilter("done")}>Done ({queueCounts.done})</button>
                </div>
              </div>
            </div>

            {filteredQueue.length === 0 ? (
              <div className="empty-state" style={{ padding: "22px 16px" }}>
                <div className="empty-icon" aria-hidden>
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
                </div>
                <div style={{ fontWeight: 600 }}>
                  {todayQueue.length === 0 ? "No appointments on today's schedule yet" : "No patients in this filter"}
                </div>
                <div className="small muted">
                  {todayQueue.length === 0 ? "Book a walk-in or pick an open time slot on the right." : "Switch tabs above to view all visits today."}
                </div>
              </div>
            ) : (
              <div className="dash-scroll-queue">
                <table>
                  <thead>
                    <tr>
                      <th>Time</th>
                      <th>Patient</th>
                      <th>Pre-visit</th>
                      <th>Status</th>
                      <th style={{ textAlign: "right" }}>Next step</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredQueue.map((a) => {
                      const open = a.status === "BOOKED" || a.status === "CONFIRMED";
                      const stage = desk.stage[a.id];
                      const isDueOrPast = new Date(a.startAt).getTime() <= nowMs;
                      const nextLabel = !stage ? "Check in" : stage === "Arrived" ? "Seat patient" : "Complete";
                      const patient = a.patient;
                      return (
                        <tr key={a.id}>
                          <td className="num" style={{ whiteSpace: "nowrap" }}>
                            <b>{fmtTime(a.startAt, tz)}</b>
                          </td>
                          <td>
                            <div className="row" style={{ gap: 9, flexWrap: "nowrap" }}>
                              <Avatar name={patientName(patient)} size={30} />
                              <div style={{ minWidth: 0 }}>
                                {patient?.id ? (
                                  <Link href={`/patients/${patient.id}`} style={{ fontWeight: 700 }}>
                                    {patientName(patient)}
                                  </Link>
                                ) : (
                                  <b>{patientName(patient)}</b>
                                )}
                                <div className="small muted">
                                  {[a.service?.name || a.reason || "Visit", a.provider?.name].filter(Boolean).join(" · ")}
                                </div>
                              </div>
                            </div>
                          </td>
                          <td>
                            {open && (
                              <div className="row" style={{ gap: 5 }}>
                                {!patient?.insurance && (
                                  <span className="badge warn" title="Ask patient for insurance details at check-in">Ask insurance</span>
                                )}
                                <button
                                  type="button"
                                  className={desk.ins[a.id] ? "badge SHOWED" : "small"}
                                  style={desk.ins[a.id] ? { cursor: "pointer" } : undefined}
                                  onClick={() => togglePreVisit("ins", a.id, "Insurance marked verified")}
                                >
                                  {desk.ins[a.id] ? "Ins verified ✓" : "Verify ins"}
                                </button>
                                {patient?.isNew && (
                                  <button
                                    type="button"
                                    className={desk.forms[a.id] ? "badge SHOWED" : "small"}
                                    style={desk.forms[a.id] ? { cursor: "pointer" } : undefined}
                                    onClick={() => togglePreVisit("forms", a.id, "Forms marked received")}
                                  >
                                    {desk.forms[a.id] ? "Forms ✓" : "Forms"}
                                  </button>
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
                              <div className="quick-acts">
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
                                    disabled={busyId === a.id}
                                    onClick={() => void setApptStatus(a.id, "NO_SHOW")}
                                  >
                                    No-show
                                  </button>
                                )}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="card">
            <div className="dash-card-head" style={{ marginBottom: 6 }}>
              <div className="row" style={{ gap: 8 }}>
                <h2>Needs your action</h2>
                {todoCount > 0 && <span className="dot">{todoCount}</span>}
              </div>
              <span className="small muted">Callbacks, leads &amp; confirmations</span>
            </div>
            {todoCount === 0 ? (
              <div className="ok" style={{ marginBottom: 0, padding: "8px 12px" }}>All caught up — no pending callbacks or unconfirmed tomorrow visits.</div>
            ) : (
              <div className="dash-scroll-todo">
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
                      <button className="small" onClick={() => markTodoDone(`call:${c.id}`, "Call back marked done")}>Done</button>
                    </div>
                  </div>
                ))}

                {newLeads.map((l) => (
                  <div key={`lead-${l.id}`} className="todo">
                    <Badge value="APPT" label="New inquiry" />
                    <div>
                      <b>{l.name || fmtPhone(l.phone)}</b>
                      <div className="small muted">{l.interest || `${l.source} inquiry`} · {fmtPhone(l.phone)}</div>
                    </div>
                    <div className="row">
                      <button className="small primary" onClick={() => setLeadDrawerId(l.id)}>Open</button>
                    </div>
                  </div>
                ))}

                {tomorrowUnconfirmed.map((a) => (
                  <div key={`tom-${a.id}`} className="todo">
                    <Badge value="CANCELLED" label="Unconfirmed" />
                    <div>
                      <b>{patientName(a.patient)} — tomorrow {fmtTime(a.startAt, tz)}</b>
                      <div className="small muted">
                        {fmtPhone(a.patient?.phone)}
                        {(!a.patient?.smsConsent || a.patient?.smsOptOut) ? " · Call (no texts)" : ""}
                      </div>
                    </div>
                    <div className="row">
                      {a.patient?.phone && <a className="btn small" href={`tel:${a.patient.phone}`}>Call</a>}
                      <button className="small primary" disabled={busyId === a.id} onClick={() => void setApptStatus(a.id, "CONFIRMED")}>
                        Confirm
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT COLUMN: 7-Day Activity Chart + Recent AI Calls + Open Slots + Handover */}
        <div className="dash-stack">
          <div className="card">
            <div className="dash-card-head">
              <div>
                <h2>Last 7 days</h2>
                <div className="small muted">Attendance and AI bookings across the week</div>
              </div>
              <div className="row small muted" style={{ gap: 10 }}>
                <span><i className="legend-dot" style={{ background: "var(--green)" }} />Came</span>
                <span><i className="legend-dot" style={{ background: "var(--red-strong)" }} />No-show</span>
                <span><i className="legend-dot" style={{ background: "var(--line)" }} />Booked</span>
              </div>
            </div>

            {last7.length === 0 ? (
              <div className="empty">No chart history yet.</div>
            ) : (
              <>
                <div className="chart-wrap">
                  <div className="chart-y">
                    <span>{maxBar}</span>
                    <span>{Math.round(maxBar / 2)}</span>
                    <span>0</span>
                  </div>
                  <div className="bar">
                    {last7.map((d) => {
                      const total = Number(d.scheduled ?? 0);
                      const show = Number(d.showed ?? 0);
                      const no = Number(d.noShow ?? 0);
                      const totalPct = Math.round((total / maxBar) * 100);
                      const showPct = total > 0 ? Math.round((show / total) * 100) : 0;
                      const noPct = total > 0 ? Math.round((no / total) * 100) : 0;
                      const dayLabel = new Date(`${d.date}T12:00:00Z`).toLocaleDateString("en-US", { weekday: "short", timeZone: "UTC" });
                      const tipOpen = hoveredDay === d.date;
                      return (
                        <div
                          key={d.date}
                          onMouseEnter={() => setHoveredDay(d.date)}
                          onMouseLeave={() => setHoveredDay(null)}
                          onClick={() => router.push(`/reports?date=${d.date}`)}
                        >
                          {tipOpen && (
                            <div className="chart-tip">
                              <b>{d.date}</b>: {total} scheduled · {show} came · {no} no-show · {d.newBookingsByAi} AI
                            </div>
                          )}
                          <span className="bar-val">{total > 0 ? total : ""}</span>
                          <div className="bar-track">
                            <div className="col" style={{ height: `${Math.max(total > 0 ? 8 : 3, totalPct)}%` }}>
                              <div className="seg-show" style={{ height: `${showPct}%` }} />
                              <div className="seg-no" style={{ height: `${noPct}%` }} />
                            </div>
                          </div>
                          <span className="lbl">{dayLabel}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
                <div className="dash-submetrics">
                  <div className="metric-tile"><span className="small muted">7d Calls</span><b>{weekCalls}</b></div>
                  <div className="metric-tile"><span className="small muted">7d AI Booked</span><b>{weekAiBooked}</b></div>
                  <div className="metric-tile"><span className="small muted">Show Rate</span><b>{weekAttendedPct !== null ? `${weekAttendedPct}%` : "—"}</b></div>
                </div>
              </>
            )}
          </div>

          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div className="dash-card-head" style={{ padding: "12px 16px 8px", marginBottom: 0, borderBottom: "1px solid var(--line-soft)" }}>
              <h2>Recent AI calls</h2>
              <Link href="/calls" className="small">All calls →</Link>
            </div>
            {recentCalls.length === 0 ? (
              <div className="empty" style={{ padding: "18px 14px" }}>No calls logged yet.</div>
            ) : (
              <div className="call-feed dash-scroll-calls">
                {recentCalls.map((c) => (
                  <Link key={c.id} href={`/calls/${c.id}`} className="call-item">
                    <div className="row" style={{ gap: 10, minWidth: 0, flexWrap: "nowrap" }}>
                      <span className={`call-avatar-sm call-dir ${c.direction === "INBOUND" ? "in" : "out"}`} aria-hidden>
                        {c.direction === "INBOUND" ? "↙" : "↗"}
                      </span>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          {c.patient ? patientName(c.patient) : fmtPhone(c.direction === "INBOUND" ? c.fromNumber : c.toNumber)}
                        </div>
                        <div className="small muted num">
                          {fmtTime(c.startedAt, tz)} · {fmtDuration(c.durationSec)}
                        </div>
                      </div>
                    </div>
                    <div className="row" style={{ gap: 6 }}>
                      {!c.endedAt ? <span className="badge SHOWED">● Live</span> : c.outcome ? <Badge value={c.outcome} /> : <span className="badge">Ended</span>}
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </div>

          <div className="card">
            <div className="dash-card-head" style={{ marginBottom: 10 }}>
              <h2>Open times &amp; waitlist</h2>
              <Link href="/slots" className="small">Manage slots →</Link>
            </div>
            {openTimesToday.length > 0 ? (
              <div className="slots">
                {openTimesToday.map((s) => (
                  <button key={s.startAt} className="slot" onClick={() => openSlotBooking(s)}>
                    {fmtTime(s.startAt, tz)}
                  </button>
                ))}
              </div>
            ) : (
              <span className="small muted">No open times left today.</span>
            )}

            <h3 className="fd-subhead">Waiting list ({waitlistItems.length})</h3>
            {waitlistItems.length > 0 ? (
              <div className="dash-scroll-wait">
                {waitlistItems.map((w) => (
                  <div key={w.id} className="todo">
                    <div>
                      <b>{patientName(w.patient)}</b>
                      <div className="small muted">
                        {[w.serviceName, w.notes, w.preferredDate].filter(Boolean).join(" · ") || "Flexible time"}
                      </div>
                    </div>
                    <button className="small primary" onClick={() => openWaitlistBooking(w)}>
                      {w.status === "NOTIFIED" ? "Book" : "Offer time"}
                    </button>
                  </div>
                ))}
              </div>
            ) : (
              <div className="small muted" style={{ padding: "2px 0" }}>
                Waitlist empty. <Link href="/appointments">Open schedule</Link>
              </div>
            )}

            <h3 className="fd-subhead">Shift handover note</h3>
            <textarea
              aria-label="Shift handover note"
              placeholder="Notes for the next front-desk shift (saved on this computer)…"
              value={handoverNote}
              onChange={(e) => saveHandoverNote(e.target.value)}
              rows={2}
            />
          </div>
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
    </div>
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
  const [touched, setTouched] = useState<{ name?: boolean; phone?: boolean }>({});
  const [submitted, setSubmitted] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const nameErr = (form.name || touched.name || submitted) && !form.name.trim() ? "Patient or lead name is required" : null;
  const phoneErr = (form.phone || touched.phone || submitted) ? usPhoneError(form.phone, true, "Phone number") : null;

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    const ne = !form.name.trim() ? "Patient or lead name is required" : null;
    const pe = usPhoneError(form.phone, true, "Phone number");
    if (ne || pe) {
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
          <Field label="Name *" error={nameErr}>
            <input value={form.name} onBlur={() => setTouched((t) => ({ ...t, name: true }))} onChange={(e) => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="Phone *" error={phoneErr}>
            <input
              value={form.phone}
              placeholder="(210) 555-0100"
              onBlur={() => setTouched((t) => ({ ...t, phone: true }))}
              onChange={(e) => setForm({ ...form, phone: e.target.value })}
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
