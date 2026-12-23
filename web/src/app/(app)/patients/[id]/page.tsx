"use client";

import Link from "next/link";
import { use, useEffect, useMemo, useState } from "react";
import { api, fmtDateTime, fmtPhone, fmtTime, patientName } from "@/lib/api";
import { dobError, emailError } from "@/lib/validate";
import BookingModal from "@/components/BookingModal";
import { ErrorBox, Field, Loading, useApi } from "@/components/ui";

function computeAge(dob?: string | null, tz?: string): number | null {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return null;
  const [y, m, d] = dob.split("-").map(Number);
  const nowStr = new Date().toLocaleDateString("en-CA", { timeZone: tz });
  const [ny, nm, nd] = nowStr.split("-").map(Number);
  let age = ny - y;
  if (nm < m || (nm === m && nd < d)) age -= 1;
  return age >= 0 && age < 130 ? age : null;
}

function fmtDob(dob?: string | null): string {
  if (!dob || !/^\d{4}-\d{2}-\d{2}$/.test(dob)) return dob || "Ask at visit";
  const [y, m, d] = dob.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

function dateTileParts(iso: string, tz?: string) {
  const dt = new Date(iso);
  return {
    weekday: dt.toLocaleDateString("en-US", { weekday: "short", timeZone: tz }),
    day: dt.toLocaleDateString("en-US", { day: "numeric", timeZone: tz }),
    month: dt.toLocaleDateString("en-US", { month: "short", timeZone: tz }),
  };
}

function shortMonthDay(iso: string, tz?: string): string {
  return new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: tz });
}

const VISIT_STATUS_META: Record<string, { label: string; bg: string; fg: string }> = {
  BOOKED: { label: "Waiting for patient to confirm", bg: "#fff5df", fg: "#7a4a00" },
  CONFIRMED: { label: "Confirmed", bg: "#e8f6ee", fg: "#15803d" },
  SHOWED: { label: "Patient came", bg: "#e8f6ee", fg: "#15803d" },
  NO_SHOW: { label: "Didn't come — AI will call to rebook", bg: "#fff0ed", fg: "#a8321c" },
  CANCELLED: { label: "Cancelled", bg: "#eef2f0", fg: "#4d5d58" },
  RESCHEDULED: { label: "Rescheduled", bg: "#eef2f0", fg: "#4d5d58" },
};

const CALL_OUTCOME_LABEL: Record<string, string> = {
  BOOKED: "Booked an appointment",
  RESCHEDULED: "Rescheduled an appointment",
  CANCELLED: "Cancelled an appointment",
  LEAD: "Left a new patient inquiry",
  TRANSFERRED: "Transferred to front desk",
  FEEDBACK: "Shared post-visit feedback",
  INFO: "Asked clinic questions",
  NO_ANSWER: "No answer",
};

export default function PatientPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: p, error, reload } = useApi<any>(`/api/patients/${id}`);
  const settings = useApi<any>("/api/settings");

  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<any>(null);
  const [fieldErrs, setFieldErrs] = useState<{ email?: string | null; dateOfBirth?: string | null }>({});
  const [saved, setSaved] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busyAppt, setBusyAppt] = useState<string | null>(null);
  const [busyConsent, setBusyConsent] = useState<"sms" | "call" | "stop" | null>(null);
  const [showBook, setShowBook] = useState(false);
  const [resched, setResched] = useState<any | null>(null);
  const [showAllVisits, setShowAllVisits] = useState(false);

  useEffect(() => {
    if (p) {
      setForm({
        firstName: p.firstName ?? "",
        lastName: p.lastName ?? "",
        email: p.email ?? "",
        notes: p.notes ?? "",
        smsConsent: p.smsConsent,
        callConsent: p.callConsent,
        smsOptOut: p.smsOptOut,
        callOptOut: p.callOptOut,
        dateOfBirth: p.dateOfBirth ?? "",
        insurance: p.insurance ?? "",
      });
    }
  }, [p]);

  const tz = settings.data?.clinic.timezone;
  const services = settings.data?.services ?? [];
  const providers = settings.data?.providers ?? [];

  const appts: any[] = useMemo(() => p?.appointments ?? [], [p?.appointments]);
  const calls: any[] = useMemo(() => p?.calls ?? [], [p?.calls]);
  const feedback: any[] = useMemo(() => p?.feedback ?? [], [p?.feedback]);

  const nextUpcoming = useMemo(() => {
    const open = appts
      .filter((a) => a.status === "BOOKED" || a.status === "CONFIRMED")
      .sort((a, b) => new Date(a.startAt).getTime() - new Date(b.startAt).getTime());
    return open[0] ?? appts[0] ?? null;
  }, [appts]);

  const quickLook = useMemo(() => {
    if (!p) return [];
    const items: { icon: string; tone: "ok-ic" | "warn-ic" | "teal-ic"; text: string }[] = [];
    if (nextUpcoming) {
      const visit = nextUpcoming.service?.name ?? nextUpcoming.reason ?? "dental visit";
      const channelText = nextUpcoming.source === "AI" ? "by phone with our AI" : "with your team";
      const pmsText =
        nextUpcoming.pmsSyncStatus === "SYNCED"
          ? " It is saved in your dental software too."
          : nextUpcoming.pmsSyncStatus === "FAILED"
          ? " Note: practice software sync failed — click Retry below."
          : "";
      items.push({
        icon: "✓",
        tone: "ok-ic",
        text: `${nextUpcoming.status === "CANCELLED" ? "Last visit cancelled:" : "Booked a"} ${visit.toLowerCase()} ${channelText}.${pmsText}`,
      });
    } else {
      items.push({
        icon: "i",
        tone: "teal-ic",
        text: "No visits booked right now. Use \"+ Book a visit\" above when the patient is ready.",
      });
    }

    if (p.dateOfBirth) {
      items.push({
        icon: "✓",
        tone: "ok-ic",
        text: "Name and birthday are verified on file, so the AI recognizes this patient when they call back.",
      });
    } else {
      items.push({
        icon: "!",
        tone: "warn-ic",
        text: "No birthday on file yet — ask at check-in so the AI can verify future schedule changes.",
      });
    }

    if (p.smsOptOut || p.callOptOut) {
      const parts = [
        p.smsOptOut ? "texts opted out" : "",
        p.callOptOut ? "automated reminder calls stopped" : "",
      ].filter(Boolean);
      items.push({
        icon: "!",
        tone: "warn-ic",
        text: `Outreach restricted: ${parts.join(" and ")}.`,
      });
    } else if (!p.insurance) {
      items.push({
        icon: "!",
        tone: "warn-ic",
        text: "Insurance details missing — ask at visit or confirm coverage before seating.",
      });
    } else {
      items.push({
        icon: "✓",
        tone: "ok-ic",
        text: `Insurance noted on file: ${p.insurance}.`,
      });
    }

    return items;
  }, [p, nextUpcoming]);

  const timeline = useMemo(() => {
    const events: { id: string; ts: number; icon: string; bg: string; fg: string; title: string; body: string; when: string; href?: string }[] = [];

    for (const c of calls) {
      const outcomeText = c.outcome ? CALL_OUTCOME_LABEL[c.outcome] ?? c.outcome : "Call connected";
      const isTransfer = c.outcome === "TRANSFERRED" || c.outcome === "NO_ANSWER";
      events.push({
        id: `call-${c.id}`,
        ts: new Date(c.startedAt).getTime(),
        icon: isTransfer ? "!" : "☎",
        bg: isTransfer ? "#fff5df" : "#e3f3ee",
        fg: isTransfer ? "#9a5b00" : "#00463c",
        title: c.direction === "INBOUND" ? "Called the clinic" : "AI placed a follow-up call",
        body: `${outcomeText}${c.durationSec ? ` (${Math.floor(c.durationSec / 60)}:${String(c.durationSec % 60).padStart(2, "0")})` : ""}.`,
        when: shortMonthDay(c.startedAt, tz),
        href: `/calls/${c.id}`,
      });
    }

    for (const a of appts) {
      const svc = a.service?.name ?? a.reason ?? "Visit";
      const doc = a.provider?.name ? ` with ${a.provider.name}` : "";
      if (a.reminderSentAt) {
        events.push({
          id: `rem-${a.id}`,
          ts: new Date(a.reminderSentAt).getTime(),
          icon: "✉",
          bg: "#e8f6ee",
          fg: "#15803d",
          title: "Sent reminder / confirmation text",
          body: `For ${svc} on ${fmtDateTime(a.startAt, tz)}.`,
          when: shortMonthDay(a.reminderSentAt, tz),
        });
      }
      events.push({
        id: `appt-${a.id}`,
        ts: new Date(a.startAt).getTime(),
        icon: a.status === "NO_SHOW" || a.status === "CANCELLED" ? "!" : "✓",
        bg: a.status === "NO_SHOW" ? "#fff0ed" : "#e8f6ee",
        fg: a.status === "NO_SHOW" ? "#a8321c" : "#15803d",
        title:
          a.status === "SHOWED"
            ? `Completed ${svc}`
            : a.status === "NO_SHOW"
            ? `Missed ${svc}`
            : a.status === "CANCELLED"
            ? `Cancelled ${svc}`
            : a.source === "AI"
            ? `Booked ${svc} by phone`
            : `Scheduled ${svc}`,
        body: `${fmtDateTime(a.startAt, tz)}${doc}.`,
        when: shortMonthDay(a.startAt, tz),
      });
    }

    for (const f of feedback) {
      events.push({
        id: `fb-${f.id}`,
        ts: new Date(f.createdAt).getTime(),
        icon: "★",
        bg: "#fff5df",
        fg: "#9a5b00",
        title: `Rated visit ${f.rating ?? "—"}/5`,
        body: f.comment || `Submitted via ${String(f.channel ?? "").toLowerCase()}.`,
        when: shortMonthDay(f.createdAt, tz),
      });
    }

    return events.sort((a, b) => b.ts - a.ts);
  }, [calls, appts, feedback, tz]);

  if (!p || !form) return error ? <ErrorBox error={error} /> : <Loading />;

  const fullName = patientName(p);
  const initials = fullName.split(" ").filter(Boolean).map((x) => x[0]).join("").slice(0, 2).toUpperCase() || "?";
  const age = computeAge(p.dateOfBirth, tz);
  const preferredDentist = nextUpcoming?.provider?.name ?? appts.find((a) => a.provider?.name)?.provider?.name ?? "Any dentist";

  function flashSaved(msg: string) {
    setSaved(msg);
    setTimeout(() => setSaved(null), 2600);
  }

  async function saveDetails(e: React.FormEvent) {
    e.preventDefault();
    const emErr = emailError(form.email ?? "", false);
    const dErr = dobError(form.dateOfBirth ?? "", false);
    setFieldErrs({ email: emErr, dateOfBirth: dErr });
    if (emErr || dErr) return;

    setErr(null);
    try {
      await api(`/api/patients/${id}`, {
        method: "PATCH",
        body: {
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim(),
          email: form.email.trim() || null,
          dateOfBirth: form.dateOfBirth || null,
          insurance: form.insurance.trim() || null,
          notes: form.notes,
        },
      });
      setEditing(false);
      flashSaved("Patient profile updated");
      await reload({ silent: true });
    } catch (ex: any) {
      setErr(ex.message);
    }
  }

  async function setApptStatus(apptId: string, status: string) {
    setBusyAppt(apptId);
    setErr(null);
    try {
      await api(`/api/appointments/${apptId}/status`, { method: "PATCH", body: { status } });
      await reload({ silent: true });
      flashSaved("Appointment updated");
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setBusyAppt(null);
    }
  }

  async function retryPms(apptId: string) {
    setBusyAppt(apptId);
    setErr(null);
    try {
      const r = await api<{ ok: boolean; error?: string }>(`/api/appointments/${apptId}/retry-pms`, { method: "POST" });
      if (!r.ok) setErr(r.error ?? "Practice software sync still failing");
      else flashSaved("Synced with practice software");
      await reload({ silent: true });
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setBusyAppt(null);
    }
  }

  async function toggleSmsConsent() {
    setBusyConsent("sms");
    setErr(null);
    const currentlyAllowed = p.smsConsent && !p.smsOptOut;
    try {
      await api(`/api/patients/${id}`, {
        method: "PATCH",
        body: currentlyAllowed
          ? { smsConsent: false }
          : { smsConsent: true, smsOptOut: false },
      });
      await reload({ silent: true });
      flashSaved(currentlyAllowed ? "Text messages turned off" : "Text messages turned on");
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setBusyConsent(null);
    }
  }

  async function toggleCallConsent() {
    setBusyConsent("call");
    setErr(null);
    const currentlyAllowed = p.callConsent && !p.callOptOut;
    try {
      await api(`/api/patients/${id}`, {
        method: "PATCH",
        body: currentlyAllowed
          ? { callConsent: false, callOptOut: true }
          : { callConsent: true, callOptOut: false },
      });
      await reload({ silent: true });
      flashSaved(currentlyAllowed ? "Reminder calls turned off" : "Reminder calls turned on");
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setBusyConsent(null);
    }
  }

  async function toggleStopAllOutreach() {
    const allStopped = p.smsOptOut && p.callOptOut;
    if (!allStopped && !window.confirm(`Stop all automated texts and reminder calls for ${fullName}? They can still call the clinic anytime.`)) {
      return;
    }
    setBusyConsent("stop");
    setErr(null);
    try {
      await api(`/api/patients/${id}`, {
        method: "PATCH",
        body: allStopped
          ? { smsOptOut: false, callOptOut: false, smsConsent: true, callConsent: true }
          : { smsOptOut: true, callOptOut: true, smsConsent: false, callConsent: false },
      });
      await reload({ silent: true });
      flashSaved(allStopped ? "Automated texts & calls re-enabled" : "Automated texts & calls stopped");
    } catch (ex: any) {
      setErr(ex.message);
    } finally {
      setBusyConsent(null);
    }
  }

  function downloadRecordCopy() {
    const payload = {
      exportedAt: new Date().toISOString(),
      patient: {
        name: fullName,
        phone: p.phone,
        email: p.email,
        dateOfBirth: p.dateOfBirth,
        insurance: p.insurance,
        newPatient: p.isNew,
        smsConsent: p.smsConsent && !p.smsOptOut,
        callConsent: p.callConsent && !p.callOptOut,
        notes: p.notes,
      },
      appointments: appts.map((a) => ({
        startAt: a.startAt,
        service: a.service?.name ?? a.reason,
        dentist: a.provider?.name,
        status: a.status,
      })),
      calls: calls.map((c) => ({
        startedAt: c.startedAt,
        direction: c.direction,
        outcome: c.outcome,
        durationSec: c.durationSec,
      })),
      feedback,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${fullName.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "patient"}-record.json`;
    a.click();
    URL.revokeObjectURL(url);
    flashSaved("Downloaded patient record copy");
  }

  const smsOn = p.smsConsent && !p.smsOptOut;
  const callOn = p.callConsent && !p.callOptOut;
  const focusStatusMeta = nextUpcoming ? VISIT_STATUS_META[nextUpcoming.status] ?? VISIT_STATUS_META.BOOKED : null;
  const tile = nextUpcoming ? dateTileParts(nextUpcoming.startAt, tz) : null;

  return (
    <div className="patient-stack">
      <Link href="/patients" style={{ fontSize: 15, fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 6, width: "fit-content" }}>
        ← All patients
      </Link>

      <ErrorBox error={err} />
      {saved && <div className="ok">{saved}</div>}

      {/* Top patient summary hero */}
      <section className="patient-hero">
        <div className="patient-avatar-lg">{initials}</div>
        <div style={{ flex: "1 1 260px", minWidth: 0 }}>
          <h1 className="patient-hero-title">{fullName}</h1>
          <div className="patient-hero-sub num">
            {fmtPhone(p.phone)}
            {age !== null ? ` · ${age} years old` : ""}
            {p.isNew ? " · New patient" : " · Returning patient"}
          </div>
        </div>
        <div className="row" style={{ gap: 10 }}>
          {p.phone && (
            <a className="btn" href={`tel:${p.phone}`} style={{ height: 46, padding: "0 20px" }}>
              Call patient
            </a>
          )}
          <button
            type="button"
            className="primary"
            style={{ height: 46, padding: "0 22px" }}
            onClick={() => setShowBook(true)}
            disabled={!settings.data}
          >
            + Book a visit
          </button>
        </div>
      </section>

      {/* Soft lime AI front-desk brief */}
      <section className="quicklook">
        <h2>Quick look</h2>
        <div className="quicklook-list">
          {quickLook.map((q, idx) => (
            <div className="quicklook-row" key={idx}>
              <span className={`ql-dot ${q.tone}`}>{q.icon}</span>
              <span>{q.text}</span>
            </div>
          ))}
        </div>
      </section>

      <div className="patient-cols">
        {/* Main Left Column: Next visit + Unified Timeline */}
        <div className="patient-col-main">
          <section className="card">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 14 }}>
              <h2 style={{ margin: 0 }}>{nextUpcoming && (nextUpcoming.status === "BOOKED" || nextUpcoming.status === "CONFIRMED") ? "Next visit" : "Latest visit"}</h2>
              {appts.length > 1 && (
                <button type="button" className="link small" onClick={() => setShowAllVisits((v) => !v)}>
                  {showAllVisits ? "Hide other visits" : `All visits (${appts.length})`}
                </button>
              )}
            </div>

            {!nextUpcoming || !tile || !focusStatusMeta ? (
              <div className="empty" style={{ padding: "20px 10px" }}>
                No appointments scheduled yet. Click <b>+ Book a visit</b> to add one.
              </div>
            ) : (
              <>
                <div style={{ display: "flex", gap: 18, alignItems: "center", flexWrap: "wrap" }}>
                  <div className="date-tile">
                    <div className="date-tile-sm">{tile.weekday}</div>
                    <div className="date-tile-num">{tile.day}</div>
                    <div className="date-tile-sm">{tile.month}</div>
                  </div>
                  <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                    <div style={{ fontFamily: "var(--font-display)", fontWeight: 700, fontSize: 22, lineHeight: 1.2 }}>
                      {fmtTime(nextUpcoming.startAt, tz)} · {nextUpcoming.service?.name ?? nextUpcoming.reason ?? "Visit"}
                    </div>
                    <div style={{ color: "var(--muted)", marginTop: 2 }}>
                      {nextUpcoming.provider?.name ? `with ${nextUpcoming.provider.name}` : "with any available dentist"}
                    </div>
                    <div style={{ marginTop: 8 }}>
                      <span
                        style={{
                          display: "inline-block",
                          fontSize: 13.5,
                          fontWeight: 600,
                          padding: "4px 12px",
                          borderRadius: 999,
                          background: focusStatusMeta.bg,
                          color: focusStatusMeta.fg,
                        }}
                      >
                        {focusStatusMeta.label}
                      </span>
                    </div>
                  </div>
                </div>

                {nextUpcoming.pmsSyncStatus === "FAILED" && (
                  <div className="alert" style={{ marginTop: 14, marginBottom: 0, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
                    <span>Practice software sync failed{nextUpcoming.pmsError ? `: ${nextUpcoming.pmsError}` : "."}</span>
                    <button type="button" className="small" disabled={busyAppt === nextUpcoming.id} onClick={() => retryPms(nextUpcoming.id)}>
                      Retry sync
                    </button>
                  </div>
                )}

                {nextUpcoming.status !== "CANCELLED" && nextUpcoming.status !== "RESCHEDULED" && (
                  <>
                    <div style={{ fontSize: 14, color: "var(--muted)", margin: "18px 0 10px", fontWeight: 500 }}>
                      What happened with this visit?
                    </div>
                    <div className="visit-actions-grid">
                      <button
                        type="button"
                        className={`visit-act-btn confirm${nextUpcoming.status === "CONFIRMED" ? " selected" : ""}`}
                        disabled={busyAppt === nextUpcoming.id}
                        onClick={() => setApptStatus(nextUpcoming.id, "CONFIRMED")}
                      >
                        <span>✓</span><span>Confirm</span>
                      </button>
                      <button
                        type="button"
                        className={`visit-act-btn came${nextUpcoming.status === "SHOWED" ? " selected" : ""}`}
                        disabled={busyAppt === nextUpcoming.id}
                        onClick={() => setApptStatus(nextUpcoming.id, "SHOWED")}
                      >
                        <span>✓</span><span>Patient came</span>
                      </button>
                      <button
                        type="button"
                        className={`visit-act-btn noshow${nextUpcoming.status === "NO_SHOW" ? " selected" : ""}`}
                        disabled={busyAppt === nextUpcoming.id}
                        onClick={() => setApptStatus(nextUpcoming.id, "NO_SHOW")}
                      >
                        <span>✕</span><span>Didn&apos;t come</span>
                      </button>
                      <button
                        type="button"
                        className="visit-act-btn move"
                        disabled={!settings.data || busyAppt === nextUpcoming.id}
                        onClick={() => setResched(nextUpcoming)}
                      >
                        <span>↻</span><span>Change time</span>
                      </button>
                    </div>
                    <div className="row" style={{ justifyContent: "space-between", marginTop: 12 }}>
                      {(nextUpcoming.status === "SHOWED" || nextUpcoming.status === "NO_SHOW" || nextUpcoming.status === "CONFIRMED") ? (
                        <button type="button" className="link small" disabled={busyAppt === nextUpcoming.id} onClick={() => setApptStatus(nextUpcoming.id, "BOOKED")}>
                          Reset to Waiting to confirm
                        </button>
                      ) : <span />}
                      <button type="button" className="link small" style={{ color: "var(--red)" }} disabled={busyAppt === nextUpcoming.id} onClick={() => setApptStatus(nextUpcoming.id, "CANCELLED")}>
                        Cancel visit
                      </button>
                    </div>
                  </>
                )}

                {showAllVisits && appts.length > 1 && (
                  <div style={{ marginTop: 16, borderTop: "1px solid var(--line-soft)", paddingTop: 10 }}>
                    <table>
                      <tbody>
                        {appts.map((a) => (
                          <tr key={a.id}>
                            <td className="num">
                              <div style={{ fontWeight: 600 }}>{fmtDateTime(a.startAt, tz)}</div>
                              <div className="small muted">{a.service?.name ?? a.reason ?? "Visit"}{a.provider?.name ? ` · ${a.provider.name}` : ""}</div>
                            </td>
                            <td style={{ textAlign: "right" }}>
                              <span className="badge">{VISIT_STATUS_META[a.status]?.label ?? a.status}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </section>

          <section className="card">
            <h2 style={{ marginBottom: 4 }}>What happened so far</h2>
            <div style={{ fontSize: 14, color: "var(--muted)", marginBottom: 10 }}>Newest first</div>
            {timeline.length === 0 ? (
              <div className="muted small" style={{ padding: "12px 0" }}>No calls, texts, or visits recorded yet.</div>
            ) : (
              timeline.slice(0, 10).map((item) => (
                <div className="tl-row" key={item.id}>
                  <span className="ql-dot" style={{ background: item.bg, color: item.fg }}>{item.icon}</span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div className="tl-row-title">
                      {item.href ? <Link href={item.href}>{item.title}</Link> : item.title}
                    </div>
                    <div className="tl-row-body">{item.body}</div>
                  </div>
                  <div className="tl-row-when">{item.when}</div>
                </div>
              ))
            )}
            {calls.length > 0 && (
              <Link href={`/calls/${calls[0].id}`} style={{ display: "inline-block", marginTop: 10, fontWeight: 600 }}>
                Listen to calls →
              </Link>
            )}
          </section>
        </div>

        {/* Side Right Column: About + Contact Preferences + More */}
        <div className="patient-col-side">
          <section className="card">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>About the patient</h2>
              <button type="button" className="small" onClick={() => { setEditing((v) => !v); setFieldErrs({}); }}>
                {editing ? "Cancel" : "Edit"}
              </button>
            </div>

            {!editing ? (
              <div>
                <div className="kv-line"><span>Full name</span><span>{fullName}</span></div>
                <div className="kv-line">
                  <span>Birthday</span>
                  <span style={!p.dateOfBirth ? { color: "var(--amber)", fontWeight: 600 } : undefined}>
                    {fmtDob(p.dateOfBirth)}
                  </span>
                </div>
                <div className="kv-line"><span>Phone</span><span className="num">{fmtPhone(p.phone)}</span></div>
                <div className="kv-line">
                  <span>Insurance</span>
                  <span style={!p.insurance ? { color: "var(--amber)", fontWeight: 600 } : undefined}>
                    {p.insurance || "Ask at visit"}
                  </span>
                </div>
                <div className="kv-line"><span>Email</span><span>{p.email || "—"}</span></div>
                <div className="kv-line"><span>Dentist</span><span>{preferredDentist}</span></div>
                {p.notes && <div className="kv-line"><span>Notes</span><span>{p.notes}</span></div>}
                {p.pmsPatNum && <div className="kv-line"><span>Open Dental ID</span><span className="num">#{p.pmsPatNum}</span></div>}
              </div>
            ) : (
              <form onSubmit={saveDetails} noValidate style={{ marginTop: 8 }}>
                <div className="grid k2" style={{ gap: 10 }}>
                  <Field label="First name">
                    <input value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} />
                  </Field>
                  <Field label="Last name">
                    <input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />
                  </Field>
                </div>
                <Field label="Date of birth" error={fieldErrs.dateOfBirth} hint="Used by AI to verify the caller">
                  <input type="date" value={form.dateOfBirth} onChange={(e) => { setForm({ ...form, dateOfBirth: e.target.value }); setFieldErrs((fe) => ({ ...fe, dateOfBirth: null })); }} />
                </Field>
                <Field label="Insurance">
                  <input value={form.insurance} onChange={(e) => setForm({ ...form, insurance: e.target.value })} placeholder="Delta Dental PPO, member Jane Doe" />
                </Field>
                <Field label="Email" error={fieldErrs.email}>
                  <input type="email" value={form.email} onChange={(e) => { setForm({ ...form, email: e.target.value }); setFieldErrs((fe) => ({ ...fe, email: null })); }} placeholder="patient@example.com" />
                </Field>
                <Field label="Private notes (encrypted)">
                  <textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
                </Field>
                <div className="row" style={{ justifyContent: "flex-end" }}>
                  <button type="button" onClick={() => setEditing(false)}>Cancel</button>
                  <button type="submit" className="primary">Save details</button>
                </div>
              </form>
            )}
          </section>

          <section className="card">
            <h2 style={{ marginBottom: 4 }}>Can we contact them?</h2>
            <div style={{ fontSize: 14, color: "var(--muted)", marginBottom: 10 }}>The patient chooses this</div>
            <div className="consent-row">
              <div>
                <div style={{ fontWeight: 500 }}>Text messages</div>
                {p.smsOptOut && <div className="small" style={{ color: "var(--red)" }}>Replied STOP</div>}
              </div>
              <button
                type="button"
                className={`consent-pill ${smsOn ? "yes" : "no"}`}
                disabled={busyConsent !== null}
                onClick={toggleSmsConsent}
              >
                {smsOn ? "Yes" : "No"}
              </button>
            </div>
            <div className="consent-row">
              <div>
                <div style={{ fontWeight: 500 }}>Reminder calls</div>
                {p.callConsentAt && (
                  <div className="small muted">
                    Set {shortMonthDay(p.callConsentAt, tz)} via {String(p.callConsentSource ?? "staff").replace("_", " ").toLowerCase()}
                  </div>
                )}
              </div>
              <button
                type="button"
                className={`consent-pill ${callOn ? "yes" : "no"}`}
                disabled={busyConsent !== null}
                onClick={toggleCallConsent}
              >
                {callOn ? "Yes" : "No"}
              </button>
            </div>
          </section>

          <section className="card">
            <h2 style={{ marginBottom: 12 }}>More</h2>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <button type="button" style={{ justifyContent: "flex-start", height: 44 }} onClick={downloadRecordCopy}>
                Give patient a copy of their record
              </button>
              <button
                type="button"
                className={p.smsOptOut && p.callOptOut ? "" : "red"}
                style={{ justifyContent: "flex-start", height: 44 }}
                disabled={busyConsent !== null}
                onClick={toggleStopAllOutreach}
              >
                {p.smsOptOut && p.callOptOut ? "Resume automated calls & texts" : "Stop automated calls & texts"}
              </button>
            </div>
          </section>
        </div>
      </div>

      {showBook && tz && (
        <BookingModal
          tz={tz}
          services={services}
          providers={providers}
          prefill={{
            patientId: p.id,
            phone: p.phone,
            firstName: p.firstName ?? "",
            lastName: p.lastName ?? "",
            smsConsent: p.smsConsent,
            callConsent: p.callConsent,
          }}
          onClose={() => setShowBook(false)}
          onDone={() => { setShowBook(false); void reload({ silent: true }); }}
        />
      )}
      {resched && tz && (
        <BookingModal
          tz={tz}
          services={services}
          providers={providers}
          reschedule={{ id: resched.id, serviceId: resched.service?.id, providerId: resched.provider?.id, patientName: fullName }}
          onClose={() => setResched(null)}
          onDone={() => { setResched(null); void reload({ silent: true }); }}
        />
      )}
    </div>
  );
}
