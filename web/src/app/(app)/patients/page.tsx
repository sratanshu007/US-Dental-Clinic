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
  const [fieldErrs, setFieldErrs] = useState<{ phone?: string | null; firstName?: string | null; dateOfBirth?: string | null }>({});
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const isOwner = session.user?.role !== "CLINIC_STAFF";

  function validateAdd() {
    const errs = {
      phone: usPhoneError(form.phone, true, "Phone number"),
      firstName: form.firstName.trim() ? null : "First name is required",
      dateOfBirth: dobError(form.dateOfBirth, false),
    };
    setFieldErrs(errs);
    return !errs.phone && !errs.firstName && !errs.dateOfBirth;
  }

  async function addPatient(e: React.FormEvent) {
    e.preventDefault();
    setSaveErr(null);
    if (!validateAdd()) {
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
      setFieldErrs({});
      setAdding(false);
      await reload();
    } catch (err: any) {
      if (/phone/i.test(err.message)) setFieldErrs((fe) => ({ ...fe, phone: err.message }));
      if (/birth/i.test(err.message)) setFieldErrs((fe) => ({ ...fe, dateOfBirth: err.message }));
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
          <button className="primary" onClick={() => { setAdding(true); setFieldErrs({}); setSaveErr(null); }}>+ Add patient</button>
        </div>
      </div>

      {importing && <Modal title="Import patients" onClose={() => setImporting(false)}><PatientImport onDone={() => reload()} /></Modal>}
      {adding && (
        <Modal title="Add patient" onClose={() => setAdding(false)}>
          <ErrorBox error={saveErr} />
          <form onSubmit={addPatient} noValidate>
            <Field label="Phone *" error={fieldErrs.phone} hint="10-digit US number">
              <input
                value={form.phone}
                onChange={(e) => { setForm({ ...form, phone: e.target.value }); setFieldErrs((fe) => ({ ...fe, phone: null })); }}
                placeholder="(210) 555-0142"
              />
            </Field>
            <div className="grid k2">
              <Field label="First name *" error={fieldErrs.firstName}>
                <input
                  value={form.firstName}
                  onChange={(e) => { setForm({ ...form, firstName: e.target.value }); setFieldErrs((fe) => ({ ...fe, firstName: null })); }}
                />
              </Field>
              <Field label="Last name">
                <input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} />
              </Field>
            </div>
            <div className="grid k2">
              <Field label="Date of birth" error={fieldErrs.dateOfBirth}>
                <input
                  type="date"
                  value={form.dateOfBirth}
                  onChange={(e) => { setForm({ ...form, dateOfBirth: e.target.value }); setFieldErrs((fe) => ({ ...fe, dateOfBirth: null })); }}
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
