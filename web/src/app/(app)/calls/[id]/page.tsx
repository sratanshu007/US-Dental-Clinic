"use client";

import Link from "next/link";
import { use, useState } from "react";
import { apiBlob, fmtDateTime, fmtPhone, patientName } from "@/lib/api";
import { ErrorBox, Loading, useApi } from "@/components/ui";

export default function CallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: c, error } = useApi<any>(`/api/calls/${id}`);
  if (!c) return error ? <ErrorBox error={error} /> : <Loading />;
  return (
    <>
      <div className="page-head">
        <div>
          <Link href="/calls" className="small">← Calls</Link>
          <h1>{c.direction === "INBOUND" ? "Incoming call" : "AI outbound call"}</h1>
          <div className="muted">
            {fmtDateTime(c.startedAt)} · {c.durationSec ? `${Math.round(c.durationSec / 60)} min` : "—"} · {fmtPhone(c.direction === "INBOUND" ? c.fromNumber : c.toNumber)}
          </div>
        </div>
      </div>
      <div className="grid k2">
        <div className="card">
          <h2>Summary</h2>
          <p>{c.summary ?? <span className="muted">No summary.</span>}</p>
          <div className="small muted">Result: {c.outcome ?? "—"}</div>
          {c.patient && <p>Patient: <Link href={`/patients/${c.patient.id}`}>{patientName(c.patient)}</Link></p>}
        </div>
        {(c.hasRecording || c.needsReview) && (
          <div className="card">
            {c.hasRecording && <Recording id={c.id} seconds={c.recordingSeconds} />}
            {c.needsReview && (
              <div className="alert" style={{ marginTop: c.hasRecording ? 12 : 0 }}>
                <b>Needs review.</b> {qualityText(c.quality)} Listen to the call and tell your Deific Digital contact if the AI got something wrong.
              </div>
            )}
          </div>
        )}
        <div className="card">
          <h2>Transcript</h2>
          {c.transcript ? <div className="transcript">{c.transcript}</div> : <div className="muted">No transcript (may have been deleted after the retention period).</div>}
        </div>
      </div>
    </>
  );
}

function qualityText(q: Record<string, number> | null): string {
  if (!q) return "";
  const parts = [
    q.toolFailures ? `${q.toolFailures} schedule lookup(s) failed` : "",
    q.responseFailures ? `${q.responseFailures} reply error(s)` : "",
    q.slowReplies ? `${q.slowReplies} slow repl${q.slowReplies > 1 ? "ies" : "y"} (longest ${Math.round((q.maxReplyMs ?? 0) / 100) / 10}s)` : "",
    q.slowTools ? `${q.slowTools} slow lookup(s)` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(", ") + "." : "";
}

/** The recording is fetched with the user's login (not a public link) and played from memory. */
function Recording({ id, seconds }: { id: string; seconds?: number | null }) {
  const [url, setUrl] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  async function load() {
    setBusy(true); setErr(null);
    try { setUrl(URL.createObjectURL(await apiBlob(`/api/calls/${id}/recording`))); }
    catch (e) { setErr((e as Error).message); }
    finally { setBusy(false); }
  }
  return (
    <div>
      <h2>Recording</h2>
      {url ? <audio controls autoPlay src={url} style={{ width: "100%" }} /> : (
        <button className="btn" onClick={load} disabled={busy}>{busy ? "Loading…" : `Play recording${seconds ? ` (${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")})` : ""}`}</button>
      )}
      {err && <div className="small" style={{ color: "var(--danger, #c00)" }}>{err}</div>}
      <div className="small muted" style={{ marginTop: 6 }}>Every play is recorded in the audit log.</div>
    </div>
  );
}
