"use client";

import { useRouter } from "next/navigation";
import { api, fmtDateTime, fmtPhone, patientName, session } from "@/lib/api";
import FilterBar, { useFilters } from "@/components/FilterBar";
import { useState } from "react";
import PatientImport from "@/components/PatientImport";
import { Avatar, ErrorBox, Loading, Modal, useApi } from "@/components/ui";

export default function Patients() {
  const router = useRouter();
  const f = useFilters();
  const { data, error, loading, reload } = useApi<any[]>(`/api/patients${f.query ? `?${f.query}` : ""}`);
  const [importing, setImporting] = useState(false);
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState({ phone: "", firstName: "", lastName: "", dateOfBirth: "" });
  const [saveErr, setSaveErr] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const isOwner = session.user?.role !== "CLINIC_STAFF";

  async function addPatient(e: React.FormEvent) {
    e.preventDefault();
    setSaving(true);
    setSaveErr(null);
    try {
      await api("/api/patients", {
        method: "POST",
        body: {
          phone: form.phone,
          firstName: form.firstName,
          lastName: form.lastName || undefined,
          dateOfBirth: form.dateOfBirth || undefined,
          smsConsent: true,
          callConsent: true,
        },
      });
      setForm({ phone: "", firstName: "", lastName: "", dateOfBirth: "" });
      setAdding(false);
      await reload();
    } catch (err: any) {
      setSaveErr(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <>
      <div className="page-head"><div><h1>Patients</h1><div className="muted">All patients.</div></div>
        <div className="row" style={{ gap: 8 }}>
          {isOwner && <button onClick={() => setImporting(true)}>Import CSV</button>}
          <button className="primary" onClick={() => setAdding(true)}>+ Add patient</button>
        </div>
      </div>
      {importing && <Modal title="Import patients" onClose={() => setImporting(false)}><PatientImport onDone={() => reload()} /></Modal>}
      {adding && (
        <Modal title="Add patient" onClose={() => setAdding(false)}>
          <ErrorBox error={saveErr} />
          <form onSubmit={addPatient}>
            <div className="field"><label>Phone *</label><input required value={form.phone} onChange={(e) => setForm({ ...form, phone: e.target.value })} placeholder="(210) 555-0142" /></div>
            <div className="grid k2">
              <div className="field"><label>First name *</label><input required value={form.firstName} onChange={(e) => setForm({ ...form, firstName: e.target.value })} /></div>
              <div className="field"><label>Last name</label><input value={form.lastName} onChange={(e) => setForm({ ...form, lastName: e.target.value })} /></div>
            </div>
            <div className="field"><label>Date of birth</label><input value={form.dateOfBirth} onChange={(e) => setForm({ ...form, dateOfBirth: e.target.value })} placeholder="MM/DD/YYYY" /></div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setAdding(false)}>Cancel</button>
              <button type="submit" className="primary" disabled={saving}>{saving ? "Saving…" : "Save"}</button>
            </div>
          </form>
        </Modal>
      )}
      <ErrorBox error={error} />
      <div className="card" style={{ padding: 0 }}>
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
          <table>
            <thead><tr><th>Name</th><th>Phone</th><th>Texts</th><th>Calls</th><th>Next visit</th></tr></thead>
            <tbody>
              {data.map((p) => (
                <tr key={p.id} className="clickable" onClick={() => router.push(`/patients/${p.id}`)}>
                  <td><div className="row" style={{ gap: 8 }}><Avatar name={patientName(p)} size={28} /> {patientName(p)} {p.isNew && <span className="badge">new</span>}</div></td>
                  <td>{fmtPhone(p.phone)}</td>
                  <td>{p.smsOptOut ? <span className="badge NO_SHOW">opted out</span> : p.smsConsent ? "Yes" : "No"}</td>
                  <td>{p.callConsent ? "Yes" : "No"}</td>
                  <td className="muted">{p.nextAppointmentAt ? fmtDateTime(p.nextAppointmentAt) : "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
