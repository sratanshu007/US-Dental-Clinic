"use client";

import { useEffect, useState } from "react";
import { addDays, api, fmtDate, fmtPhone, fmtTime, patientName, todayISO } from "@/lib/api";
import { usPhoneError } from "@/lib/validate";
import { Avatar, ErrorBox, Field, Modal } from "./ui";

export interface BookingPrefill {
  patientId?: string;
  phone?: string;
  firstName?: string;
  lastName?: string;
  reason?: string;
  smsConsent?: boolean;
  callConsent?: boolean;
  serviceId?: string | null;
  providerId?: string | null;
  waitlistId?: string;
  preferredDate?: string | null;
  preferredTime?: string | null; // "HH:mm" in clinic local time
}

interface Props {
  tz: string;
  services: { id: string; name: string; durationMin: number; active: boolean }[];
  providers: { id: string; name: string; active: boolean }[];
  initialDate?: string;
  prefill?: BookingPrefill;
  /** When set, the modal reschedules this appointment instead of creating a new one. */
  reschedule?: { id: string; serviceId?: string | null; providerId?: string | null; patientName: string };
  onClose: () => void;
  onDone: () => void;
}

export default function BookingModal({ tz, services, providers, initialDate, prefill, reschedule, onClose, onDone }: Props) {
  const today = todayISO(tz);
  const startDay = prefill?.preferredDate && prefill.preferredDate >= today ? prefill.preferredDate : (initialDate && initialDate >= today ? initialDate : today);

  const [date, setDate] = useState(startDay);
  const [serviceId, setServiceId] = useState(reschedule?.serviceId ?? prefill?.serviceId ?? "");
  const [providerId, setProviderId] = useState(reschedule?.providerId ?? prefill?.providerId ?? "");
  const [slots, setSlots] = useState<any[] | null>(null);
  const [slot, setSlot] = useState<string | null>(null);

  const [lookup, setLookup] = useState("");
  const [matches, setMatches] = useState<any[]>([]);
  const [searching, setSearching] = useState(false);
  const [pickedPatient, setPickedPatient] = useState<any | null>(
    prefill?.phone ? { id: prefill.patientId, firstName: prefill.firstName ?? "", lastName: prefill.lastName ?? "", phone: prefill.phone } : null,
  );

  const [form, setForm] = useState({
    phone: prefill?.phone ?? "",
    firstName: prefill?.firstName ?? "",
    lastName: prefill?.lastName ?? "",
    reason: prefill?.reason ?? "",
    smsConsent: prefill?.smsConsent ?? true,
    callConsent: prefill?.callConsent ?? true,
  });
  const [error, setError] = useState<string | null>(null);
  const [touched, setTouched] = useState<{ phone?: boolean; firstName?: boolean }>({});
  const [submitted, setSubmitted] = useState(false);
  const [busy, setBusy] = useState(false);

  const phoneErr = !reschedule && (form.phone || touched.phone || submitted) ? usPhoneError(form.phone, true, "Phone number") : null;
  const firstErr = !reschedule && (form.firstName || touched.firstName || submitted) && !form.firstName.trim() ? "First name is required" : null;

  useEffect(() => {
    setSlots(null);
    setSlot(null);
    const q = new URLSearchParams({ date });
    if (serviceId) q.set("serviceId", serviceId);
    if (providerId) q.set("providerId", providerId);
    api<any[]>(`/api/availability?${q}`)
      .then((rows) => {
        setSlots(rows);
        if (prefill?.preferredTime && date === startDay) {
          const match = rows.find((s) => {
            const hhmm = new Date(s.startAt).toLocaleTimeString("en-GB", {
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
              timeZone: tz,
            });
            return hhmm === prefill.preferredTime;
          });
          if (match) setSlot(match.startAt);
        }
      })
      .catch((e) => setError(e.message));
  }, [date, serviceId, providerId, tz, startDay, prefill?.preferredTime]);

  // Live debounced patient lookup for existing clinic patients
  useEffect(() => {
    const q = lookup.trim();
    if (reschedule || q.length < 2) {
      setMatches([]);
      return;
    }
    const t = setTimeout(() => {
      setSearching(true);
      api<any[]>(`/api/patients?q=${encodeURIComponent(q)}`)
        .then((rows) => setMatches(rows.slice(0, 6)))
        .catch(() => setMatches([]))
        .finally(() => setSearching(false));
    }, 240);
    return () => clearTimeout(t);
  }, [lookup, reschedule]);

  function choosePatient(p: any) {
    setPickedPatient(p);
    setLookup("");
    setMatches([]);
    setForm((prev) => ({
      ...prev,
      phone: p.phone,
      firstName: p.firstName ?? "",
      lastName: p.lastName ?? "",
      smsConsent: p.smsConsent ?? true,
      callConsent: p.callConsent ?? true,
    }));
  }

  function clearPicked() {
    setPickedPatient(null);
    setForm({ phone: "", firstName: "", lastName: "", reason: "", smsConsent: true, callConsent: true });
  }

  async function save() {
    setSubmitted(true);
    if (!reschedule) {
      const pErr = usPhoneError(form.phone, true, "Phone number");
      const fErr = form.firstName.trim() ? null : "First name is required";
      if (pErr || fErr) {
        return setError("Please fix the highlighted patient fields below.");
      }
    }
    if (!slot) return setError("Pick an available time slot above");
    setBusy(true);
    setError(null);
    try {
      if (reschedule) {
        await api(`/api/appointments/${reschedule.id}/reschedule`, { body: { startAt: slot } });
      } else {
        await api("/api/appointments", {
          body: {
            ...form,
            startAt: slot,
            serviceId: serviceId || undefined,
            providerId: providerId || undefined,
            lastName: form.lastName || undefined,
            reason: form.reason || undefined,
            waitlistId: prefill?.waitlistId || undefined,
          },
        });
      }
      onDone();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  }

  const tomorrow = addDays(today, 1);
  const plus2 = addDays(today, 2);

  return (
    <Modal title={reschedule ? `Reschedule — ${reschedule.patientName}` : prefill?.waitlistId ? "Book from waitlist" : "New appointment"} onClose={onClose}>
      <ErrorBox error={error} />

      {!reschedule && (
        <div className="patient-lookup-box">
          {pickedPatient ? (
            <div className="picked-patient">
              <div className="row" style={{ gap: 10 }}>
                <Avatar name={patientName(pickedPatient)} size={32} />
                <div>
                  <div style={{ fontWeight: 700, fontSize: 13.5 }}>{patientName(pickedPatient)}</div>
                  <div className="small muted">{fmtPhone(pickedPatient.phone)}</div>
                </div>
              </div>
              {!prefill?.waitlistId && (
                <button type="button" className="small" onClick={clearPicked}>Switch / new patient</button>
              )}
            </div>
          ) : (
            <div style={{ position: "relative" }}>
              <label>Find existing patient (or enter details below)</label>
              <input
                value={lookup}
                onChange={(e) => setLookup(e.target.value)}
                placeholder="Search by full name or phone…"
                autoComplete="off"
              />
              {searching && <div className="small muted" style={{ marginTop: 4 }}>Searching patients…</div>}
              {matches.length > 0 && (
                <div className="lookup-menu">
                  {matches.map((p) => (
                    <button key={p.id} type="button" className="lookup-item" onClick={() => choosePatient(p)}>
                      <div className="row" style={{ gap: 8 }}>
                        <Avatar name={patientName(p)} size={26} />
                        <div style={{ textAlign: "left" }}>
                          <div style={{ fontWeight: 600, fontSize: 13 }}>{patientName(p)}</div>
                          <div className="small muted">{fmtPhone(p.phone)}</div>
                        </div>
                      </div>
                      {p.nextAppointmentAt && (
                        <span className="small muted">Next: {fmtDate(p.nextAppointmentAt, tz)}</span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      <div className="row" style={{ gap: 6, marginBottom: 10 }}>
        <button type="button" className={`chip ${date === today ? "on" : ""}`} onClick={() => setDate(today)}>Today</button>
        <button type="button" className={`chip ${date === tomorrow ? "on" : ""}`} onClick={() => setDate(tomorrow)}>Tomorrow</button>
        <button type="button" className={`chip ${date === plus2 ? "on" : ""}`} onClick={() => setDate(plus2)}>{fmtDate(`${plus2}T12:00:00`, tz)}</button>
      </div>

      <div className="grid k3">
        <div className="field">
          <label>Date</label>
          <input type="date" value={date} min={today} onChange={(e) => setDate(e.target.value)} />
        </div>
        <div className="field">
          <label>Service</label>
          <select value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
            <option value="">Standard visit</option>
            {services.filter((s) => s.active).map((s) => <option key={s.id} value={s.id}>{s.name} ({s.durationMin}m)</option>)}
          </select>
        </div>
        <div className="field">
          <label>Dentist</label>
          <select value={providerId} onChange={(e) => setProviderId(e.target.value)}>
            <option value="">Any dentist</option>
            {providers.filter((p) => p.active).map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
      </div>

      <div className="row" style={{ justifyContent: "space-between", marginBottom: 6 }}>
        <label style={{ margin: 0 }}>Available times ({fmtDate(`${date}T12:00:00`, tz)})</label>
        {slots && <span className="small muted">{slots.length} open</span>}
      </div>
      <div className="slots" style={{ marginBottom: 14, maxHeight: 165, overflowY: "auto" }}>
        {slots === null ? (
          <span className="muted small">Checking live availability…</span>
        ) : slots.length === 0 ? (
          <span className="muted small">No open times on this day — try Tomorrow or another dentist.</span>
        ) : (
          slots.map((s) => (
            <button
              key={s.startAt}
              type="button"
              className={`slot ${slot === s.startAt ? "sel" : ""}`}
              onClick={() => setSlot(s.startAt)}
              title={s.providerName ?? ""}
            >
              <span>{fmtTime(s.startAt, tz)}</span>
              {!providerId && s.providerName && (
                <small style={{ display: "block", fontSize: 10, fontWeight: 500, opacity: 0.78 }}>{s.providerName.replace(/^Dr\.\s*/i, "Dr. ")}</small>
              )}
            </button>
          ))
        )}
      </div>

      {!reschedule && (
        <>
          <div className="grid k3">
            <Field label="Phone *" error={phoneErr}>
              <input value={form.phone} onBlur={() => setTouched((t) => ({ ...t, phone: true }))} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="(210) 555-0142" />
            </Field>
            <Field label="First name *" error={firstErr}>
              <input value={form.firstName} onBlur={() => setTouched((t) => ({ ...t, firstName: true }))} onChange={(e) => setForm({ ...form, firstName: e.target.value })} />
            </Field>
            <Field label="Last name">
              <input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />
            </Field>
          </div>
          <div className="field"><label>Visit note / reason</label><input value={form.reason} maxLength={200} onChange={(e) => setForm({ ...form, reason: e.target.value })} placeholder="cleaning, tooth pain, checkup…" /></div>
          <div className="row" style={{ marginBottom: 14 }}>
            <label className="check"><input type="checkbox" checked={form.smsConsent} onChange={(e) => setForm({ ...form, smsConsent: e.target.checked })} /> Agreed to text reminders</label>
            <label className="check"><input type="checkbox" checked={form.callConsent} onChange={(e) => setForm({ ...form, callConsent: e.target.checked })} /> Agreed to automated calls</label>
          </div>
        </>
      )}

      <div className="row" style={{ justifyContent: "flex-end" }}>
        <button type="button" onClick={onClose}>Cancel</button>
        <button type="button" className="primary" disabled={busy} onClick={save}>
          {busy ? "Saving…" : reschedule ? "Move appointment" : "Book appointment"}
        </button>
      </div>
    </Modal>
  );
}
