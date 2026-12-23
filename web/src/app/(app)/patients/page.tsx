"use client";

import { useRouter } from "next/navigation";
import { api, fmtDateTime, fmtPhone, patientName, session } from "@/lib/api";
import { dobError, usPhoneError } from "@/lib/validate";
import FilterBar, { useFilters } from "@/components/FilterBar";
import { useState } from "react";
import PatientImport from "@/components/PatientImport";
import { Avatar, ErrorBox, Field, Loading, Modal, useApi } from "@/components/ui";

export default function Patients() {
  const router = useRouter();
  const f = useFilters();
  const { data, error, loading, reload } = useApi<any[]>(`/api/patients${f.query ? `?${f.query}` : ""}`);
  const [importing, setImporting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ phone: "", firstName: "", lastName: "", dateOfBirth: "", insurance: "" });
  const [touched, setTouched] = useState<{ phone?: boolean; firstName?: boolean; dateOfBirth?: boolean }>({});
  const [submitted, setSubmitted] = useState(false);
  const [serverErrs, setServerErrs] = useState<{ phone?: string | null; firstName?: string | null; dateOfBirth?: string | null }>({});
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const isOwner = session.user?.role !== "CLINIC_STAFF";

  const phoneErr = serverErrs.phone ?? ((form.phone || touched.phone || submitted) ? usPhoneError(form.phone, true, "Phone number") : null);
  const firstErr = serverErrs.firstName ?? ((form.firstName || touched.firstName || submitted) && !form.firstName.trim() ? "First name is required" : null);
  const dobErr = serverErrs.dateOfBirth ?? ((form.dateOfBirth || touched.dateOfBirth || submitted) ? dobError(form.dateOfBirth, false) : null);

  async function addPatient(e: React.FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    setSaveErr(null);
    setServerErrs({});
    const pErr = usPhoneError(form.phone, true, "Phone number");
    const fErr = form.firstName.trim() ? null : "First name is required";
    const dErr = dobError(form.dateOfBirth, false);
    if (pErr || fErr || dErr) {
      setSaveErr("Please fix the highlighted fields before saving.");
      return;
    }
    setSaving(true);
    try {
      await api("/api/patients", {
        method: "POST",
        body: {
          phone: form.phone.trim(),
          firstName: form.firstName.trim(),
          lastName: form.lastName.trim() || undefined,
          dateOfBirth: form.dateOfBirth || undefined,
          insurance: form.insurance.trim() || undefined,
          smsConsent: true,
          callConsent: true,
        },
      });
      setForm({ phone: "", firstName: "", lastName: "", dateOfBirth: "", insurance: "" });
      setTouched({});
      setSubmitted(false);
      setServerErrs({});
      setAdding(false);
      await reload();
    } catch (err: any) {
      if (/phone/i.test(err.message)) setServerErrs((fe) => ({ ...fe, phone: err.message }));
      if (/birth/i.test(err.message)) setServerErrs((fe) => ({ ...fe, dateOfBirth: err.message }));
      setSaveErr(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Patients</h1>
          <div className="muted">Directory, verification status, insurance &amp; outreach consent.</div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          {isOwner && <button onClick={() => setImporting(true)}>Import CSV</button>}
          <button className="primary" onClick={() => { setAdding(true); setTouched({}); setSubmitted(false); setServerErrs({}); setSaveErr(null); }}>+ Add patient</button>
        </div>
      </div>

      {importing && <Modal title="Import patients" onClose={() => setImporting(false)}><PatientImport onDone={() => reload()} /></Modal>}
      {adding && (
        <Modal title="Add patient" onClose={() => setAdding(false)}>
          <ErrorBox error={saveErr} />
          <form onSubmit={addPatient} noValidate>
            <Field label="Phone *" error={phoneErr} hint="10-digit US number">
              <input
                value={form.phone}
                onBlur={() => setTouched((t) => ({ ...t, phone: true }))}
                onChange={(e) => { setForm({ ...form, phone: e.target.value }); setServerErrs((fe) => ({ ...fe, phone: null })); }}
                placeholder="(210) 555-0142"
              />
            </Field>
            <div className="grid k2">
              <Field label="First name *" error={firstErr}>
                <input
                  value={form.firstName}
                  onBlur={() => setTouched((t) => ({ ...t, firstName: true }))}
                  onChange={(e) => { setForm({ ...form, firstName: e.target.value }); setServerErrs((fe) => ({ ...fe, firstName: null })); }}
                />
              </Field>
              <Field label="Last name">
                <input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />
              </Field>
            </div>
            <div className="grid k2">
              <Field label="Date of birth" error={dobErr}>
                <input
                  type="date"
                  value={form.dateOfBirth}
                  onBlur={() => setTouched((t) => ({ ...t, dateOfBirth: true }))}
                  onChange={(e) => { setForm({ ...form, dateOfBirth: e.target.value }); setServerErrs((fe) => ({ ...fe, dateOfBirth: null })); }}
                />
              </Field>
              <Field label="Insurance (optional)">
                <input
                  value={form.insurance}
                  onChange={(e) => setForm({ ...form, insurance: e.target.value })}
                  placeholder="Delta Dental PPO"
                />
              </Field>
            </div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setAdding(false)}>Cancel</button>
              <button type="submit" className="primary" disabled={saving}>{saving ? "Saving…" : "Save patient"}</button>
            </div>
          </form>
        </Modal>
      )}

      <ErrorBox error={error} />
      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        <FilterBar
          values={f.values} onChange={f.set} onClear={f.clear} active={f.active} shown={data?.length}
          defs={[
            { key: "q", type: "search", label: "Search name or phone" },
            { key: "type", type: "select", label: "New & existing", options: [["new", "New patients"], ["existing", "Existing patients"]] },
            { key: "consent", type: "select", label: "Any consent", options: [["all", "Texts + calls OK"], ["nosms", "No text consent"], ["nocall", "No call consent"], ["optout", "Opted out of texts"]] },
            { key: "upcoming", type: "select", label: "Next visit: any", options: [["yes", "Has upcoming visit"], ["no", "No upcoming visit"]] },
          ]}
        />
        {loading && !data ? <Loading /> : !data?.length ? <div className="empty">No patients found.</div> : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead><tr><th>Patient</th><th>Phone</th><th>Insurance</th><th>Texts</th><th>Calls</th><th>Next visit</th></tr></thead>
              <tbody>
                {data.map((p) => (
                  <tr key={p.id} className="clickable" onClick={() => router.push(`/patients/${p.id}`)}>
                    <td>
                      <div className="row" style={{ gap: 10 }}>
                        <Avatar name={patientName(p)} size={32} />
                        <div>
                          <div className="row" style={{ gap: 6 }}>
                            <b>{patientName(p)}</b>
                            {p.isNew && <span className="badge">new</span>}
                          </div>
                          {p.dateOfBirth && <div className="small muted">DOB on file</div>}
                        </div>
                      </div>
                    </td>
                    <td className="num">{fmtPhone(p.phone)}</td>
                    <td>{p.insurance ? <span>{p.insurance}</span> : <span className="small" style={{ color: "var(--amber)", fontWeight: 600 }}>Ask at visit</span>}</td>
                    <td>{p.smsOptOut ? <span className="badge NO_SHOW">opted out</span> : p.smsConsent ? <span className="badge SHOWED">Yes</span> : "No"}</td>
                    <td>{p.callOptOut || !p.callConsent ? "No" : <span className="badge SHOWED">Yes</span>}</td>
                    <td className="muted num">{p.nextAppointmentAt ? fmtDateTime(p.nextAppointmentAt) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  );
}
