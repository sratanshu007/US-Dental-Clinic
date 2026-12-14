"use client";

import { useState } from "react";
import { api } from "@/lib/api";
import { ErrorBox } from "@/components/ui";

/** Upload a CSV exported from the practice software. Columns: first_name, last_name, phone, email, last_visit, sms_ok, call_ok. */
export default function PatientImport({ onDone }: { onDone?: (r: any) => void }) {
  const [csv, setCsv] = useState("");
  const [fileName, setFileName] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [result, setResult] = useState<any>(null);

  async function run() {
    setBusy(true); setErr(null);
    try {
      const r = await api("/api/patients/import", { body: { csv, consentConfirmed: consent } });
      setResult(r); onDone?.(r);
    } catch (e: any) { setErr(e.message); } finally { setBusy(false); }
  }

  return (
    <div>
      <p className="small muted">
        Export patients from your practice software as a CSV with columns <code>first_name, last_name, phone, email, last_visit, sms_ok, call_ok</code>.
        Only phone is required. <code>last_visit</code> (YYYY-MM-DD or MM/DD/YYYY) powers recall calls. Up to 5,000 rows per file.
      </p>
      <input type="file" accept=".csv,text/csv" onChange={async (e) => {
        const f = e.target.files?.[0]; if (!f) return;
        if (f.size > 3_000_000) { setErr("File is too big (max 3 MB). Split it into smaller files."); return; }
        setFileName(f.name); setCsv(await f.text()); setResult(null);
      }} />
      <div className="field" style={{ marginTop: 10 }}>
        <label className="check"><input type="checkbox" checked={consent} onChange={(e) => setConsent(e.target.checked)} />
          These patients agreed to receive calls/texts from our clinic where the file says <code>call_ok</code> / <code>sms_ok</code> = yes. (Unchecked: we import names, phones and last visits only — no consent.)</label>
      </div>
      <ErrorBox error={err} />
      <button className="primary" disabled={!csv || busy} onClick={run}>{busy ? "Importing…" : `Import ${fileName || "CSV"}`}</button>
      {result && (
        <p className="small" style={{ marginTop: 10 }}>
          ✅ {result.created} new, {result.updated} updated, {result.skipped} skipped
          {result.skippedRows?.length ? ` (rows ${result.skippedRows.slice(0, 10).map((r: any) => r.row ?? r).join(", ")}${result.skippedRows.length > 10 ? "…" : ""}: missing or invalid phone)` : ""}.
        </p>
      )}
    </div>
  );
}
