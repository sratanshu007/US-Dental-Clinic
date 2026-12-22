"use client";

import Link from "next/link";
import { use, useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { api, fmtDateTime, fmtPhone, patientName } from "@/lib/api";
import BookingModal from "@/components/BookingModal";
import { Avatar, Badge, ErrorBox, Loading, Stars, useApi } from "@/components/ui";

export default function PatientPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const router = useRouter();
  const { data: p, error, reload } = useApi<any>(`/api/patients/${id}`);
  const settings = useApi<any>("/api/settings");
  const [form, setForm] = useState<any>(null);
  const [saved, setSaved] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busyAppt, setBusyAppt] = useState<string | null>(null);
  const [showBook, setShowBook] = useState(false);
  const [resched, setResched] = useState<any | null>(null);

  useEffect(() => {
    if (p) setForm({ firstName: p.firstName ?? "", lastName: p.lastName ?? "", email: p.email ?? "", notes: p.notes ?? "", smsConsent: p.smsConsent, callConsent: p.callConsent, smsOptOut: p.smsOptOut, callOptOut: p.callOptOut, dateOfBirth: p.dateOfBirth ?? "", insurance: p.insurance ?? "" });
  }, [p]);

  async function save() {
    setErr(null);
    try {
      await api(`/api/patients/${id}`, { method: "PATCH", body: { ...form, email: form.email || null, dateOfBirth: form.dateOfBirth || null, insurance: form.insurance || null } });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      await reload({ silent: true });
    } catch (e: any) {
      setErr(e.message);
    }
  }

  async function setApptStatus(apptId: string, status: string) {
    setBusyAppt(apptId);
    setErr(null);
    try {
      await api(`/api/appointments/${apptId}/status`, { method: "PATCH", body: { status } });
      await reload({ silent: true });
    } catch (e: any) {
      setErr(e.message);
    } finally {
      setBusyAppt(null);
    }
  }

  if (!p || !form) return error ? <ErrorBox error={error} /> : <Loading />;

  const tz = settings.data?.clinic.timezone;
  const services = settings.data?.services ?? [];
  const providers = settings.data?.providers ?? [];

  return (
    <>
      <div className="page-head">
        <div>
          <Link href="/patients" className="small" style={{ fontWeight: 600 }}>← Back to Patients</Link>
          <div className="row" style={{ gap: 12, marginTop: 6 }}>
            <Avatar name={patientName(p)} size={42} />
            <div>
              <div className="row" style={{ gap: 8 }}>
                <h1 style={{ margin: 0 }}>{patientName(p)}</h1>
                {p.isNew && <span className="badge NEW">new patient</span>}
                {p.smsOptOut && <span className="badge NO_SHOW">texts opted out</span>}
              </div>
              <div className="muted num" style={{ marginTop: 2 }}>{fmtPhone(p.phone)}{p.email ? ` · ${p.email}` : ""}</div>
            </div>
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          <Link className="btn btn-secondary" href={`/messages?patientId=${id}`}>Send text</Link>
          <button type="button" className="primary" onClick={() => setShowBook(true)} disabled={!settings.data}>+ Book appointment</button>
        </div>
      </div>

      <div className="grid k2" style={{ alignItems: "start" }}>
        <div className="card">
          <h2>Patient details &amp; consent</h2>
          <ErrorBox error={err} />
          {saved && <div className="ok">Saved patient record</div>}
          <div className="grid k2">
            <div className="field"><label>First name</label><input value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></div>
            <div className="field"><label>Last name</label><input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></div>
          </div>
          <div className="grid k2">
            <div className="field">
              <label>Date of birth (used to verify callers)</label>
              <input type="date" value={form.dateOfBirth} onChange={(e) => setForm({ ...form, dateOfBirth: e.target.value })} />
            </div>
            <div className="field"><label>Insurance (as the patient said it)</label><input value={form.insurance} onChange={(e) => setForm({ ...form, insurance: e.target.value })} placeholder="Delta Dental, member Jane Doe" /></div>
          </div>
          <div className="field"><label>Email</label><input value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} /></div>
          <div className="field"><label>Private notes (encrypted)</label><textarea value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} /></div>
          <div className="field">
            <label className="check"><input type="checkbox" checked={form.smsConsent} onChange={(e) => setForm({ ...form, smsConsent: e.target.checked })} /> Agreed to appointment texts</label>
            <label className="check"><input type="checkbox" checked={form.callConsent} onChange={(e) => setForm({ ...form, callConsent: e.target.checked })} /> Agreed to automated calls (no-show / feedback)</label>
            <label className="check"><input type="checkbox" checked={form.smsOptOut} onChange={(e) => setForm({ ...form, smsOptOut: e.target.checked })} /> Opted out of texts (replied STOP)</label>
            <label className="check"><input type="checkbox" checked={form.callOptOut} onChange={(e) => setForm({ ...form, callOptOut: e.target.checked, callConsent: e.target.checked ? false : form.callConsent })} /> Asked not to be called (automated calls stop)</label>
            {p.callConsentAt && <div className="small muted" style={{ marginTop: 6 }}>Call consent given {fmtDateTime(p.callConsentAt)} via {String(p.callConsentSource ?? "").replace("_", " ").toLowerCase()}</div>}
            {p.pmsPatNum && <div className="small muted">Open Dental patient #{p.pmsPatNum}</div>}
          </div>
          <button type="button" className="primary" onClick={save}>Save changes</button>
        </div>

        <div className="grid" style={{ gap: 16 }}>
          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div className="row" style={{ justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid var(--line-soft)" }}>
              <h2 style={{ margin: 0 }}>Appointments ({p.appointments.length})</h2>
              <button type="button" className="small primary" onClick={() => setShowBook(true)} disabled={!settings.data}>+ Book</button>
            </div>
            {p.appointments.length === 0 ? <div className="empty">No appointments yet</div> : (
              <table>
                <tbody>
                  {p.appointments.map((a: any) => {
                    const open = a.status === "BOOKED" || a.status === "CONFIRMED";
                    return (
                      <tr key={a.id}>
                        <td className="num">
                          <div style={{ fontWeight: 600 }}>{fmtDateTime(a.startAt)}</div>
                          <div className="small muted">{a.service?.name ?? a.reason ?? "Visit"}{a.provider?.name ? ` · ${a.provider.name}` : ""}</div>
                        </td>
                        <td><Badge value={a.status} /></td>
                        <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                          {open && (
                            <div className="row" style={{ justifyContent: "flex-end", gap: 4 }}>
                              {a.status === "BOOKED" && <button type="button" className="small" disabled={busyAppt === a.id} onClick={() => setApptStatus(a.id, "CONFIRMED")}>Confirm</button>}
                              <button type="button" className="small green" disabled={busyAppt === a.id} onClick={() => setApptStatus(a.id, "SHOWED")}>Came</button>
                              <button type="button" className="small red" disabled={busyAppt === a.id} onClick={() => setApptStatus(a.id, "NO_SHOW")}>No-show</button>
                              <button type="button" className="small" onClick={() => setResched(a)}>Move</button>
                            </div>
                          )}
                          {(a.status === "SHOWED" || a.status === "NO_SHOW") && (
                            <button type="button" className="small link" disabled={busyAppt === a.id} onClick={() => setApptStatus(a.id, "BOOKED")}>Undo</button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <div className="card">
            <h2>Feedback</h2>
            {p.feedback.length === 0 ? <div className="muted small">No feedback yet</div> : p.feedback.map((f: any) => (
              <div key={f.id} style={{ marginBottom: 10 }}>
                <Stars n={f.rating} /> <span className="small muted">{fmtDateTime(f.createdAt)} · {f.channel.toLowerCase()}</span>
                {f.comment && <div>{f.comment}</div>}
              </div>
            ))}
            <h2 style={{ marginTop: 18 }}>Calls</h2>
            {p.calls.length === 0 ? <div className="muted small">No calls yet</div> : (
              <table>
                <tbody>
                  {p.calls.map((c: any) => (
                    <tr key={c.id} className="clickable" onClick={() => router.push(`/calls/${c.id}`)}>
                      <td><span style={{ fontWeight: 600 }}>{fmtDateTime(c.startedAt)}</span></td>
                      <td><Badge value={c.direction} label={c.direction === "INBOUND" ? "incoming" : "AI outbound"} /></td>
                      <td>{c.outcome ? <Badge value={c.outcome} /> : <span className="muted">—</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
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
          reschedule={{ id: resched.id, serviceId: resched.service?.id, providerId: resched.provider?.id, patientName: patientName(p) }}
          onClose={() => setResched(null)}
          onDone={() => { setResched(null); void reload({ silent: true }); }}
        />
      )}
    </>
  );
}
