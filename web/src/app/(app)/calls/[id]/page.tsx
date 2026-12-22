"use client";

import Link from "next/link";
import { use, useMemo, useState } from "react";
import { api, fmtDateTime, fmtPhone, patientName } from "@/lib/api";
import BookingModal from "@/components/BookingModal";
import { Avatar, Badge, ErrorBox, Loading, Modal, useApi } from "@/components/ui";

interface Turn {
  speaker: "ai" | "caller";
  text: string;
}

function parseTranscript(raw: string): Turn[] {
  const turns: Turn[] = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const aiMatch = /^AI:\s*(.*)$/i.exec(trimmed);
    const callerMatch = /^Caller:\s*(.*)$/i.exec(trimmed);
    if (aiMatch) {
      turns.push({ speaker: "ai", text: aiMatch[1] });
    } else if (callerMatch) {
      turns.push({ speaker: "caller", text: callerMatch[1] });
    } else if (turns.length) {
      turns[turns.length - 1].text += `\n${trimmed}`;
    }
  }
  return turns;
}

function fmtDuration(sec?: number | null): string {
  if (!sec || sec <= 0) return "—";
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export default function CallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: c, error } = useApi<any>(`/api/calls/${id}`);
  const settings = useApi<any>("/api/settings");
  const [copied, setCopied] = useState(false);
  const [showBook, setShowBook] = useState(false);
  const [showWait, setShowWait] = useState(false);
  const [waitNotes, setWaitNotes] = useState("");
  const [waitMsg, setWaitMsg] = useState<string | null>(null);
  const [waitErr, setWaitErr] = useState<string | null>(null);

  const turns = useMemo(() => (c?.transcript ? parseTranscript(c.transcript) : []), [c?.transcript]);

  if (!c) return error ? <ErrorBox error={error} /> : <Loading />;

  const callerLabel = c.patient ? patientName(c.patient) : "Caller";
  const callerPhone = c.direction === "INBOUND" ? c.fromNumber : c.toNumber;
  const phoneStr = fmtPhone(callerPhone);
  const tz = settings.data?.clinic.timezone;
  const services = settings.data?.services ?? [];
  const providers = settings.data?.providers ?? [];

  async function addCallToWaitlist(e: React.FormEvent) {
    e.preventDefault();
    setWaitErr(null);
    try {
      await api("/api/waitlist", {
        method: "POST",
        body: {
          phone: callerPhone,
          firstName: c.patient?.firstName || "Caller",
          lastName: c.patient?.lastName || undefined,
          notes: waitNotes || c.summary?.slice(0, 180) || "From call log",
        },
      });
      setShowWait(false);
      setWaitMsg("Added caller to waitlist.");
    } catch (err: any) {
      setWaitErr(err.message);
    }
  }

  async function copyTranscript() {
    if (!c?.transcript) return;
    try {
      await navigator.clipboard.writeText(c.transcript);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      /* ignore clipboard failures */
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <Link href="/calls" className="small" style={{ display: "inline-flex", alignItems: "center", gap: 4, marginBottom: 8, fontWeight: 600 }}>
            ← Back to Calls
          </Link>
          <div className="row" style={{ gap: 10 }}>
            <h1 style={{ margin: 0 }}>{c.direction === "INBOUND" ? "Incoming call" : "AI outbound call"}</h1>
            <Badge value={c.direction} label={c.direction === "INBOUND" ? "Inbound" : "AI Outbound"} />
            {c.outcome ? <Badge value={c.outcome} /> : !c.endedAt ? <span className="badge SHOWED">● Live</span> : null}
          </div>
          <div className="muted" style={{ marginTop: 4, fontVariantNumeric: "tabular-nums" }}>
            {fmtDateTime(c.startedAt)} · Duration {fmtDuration(c.durationSec)} · {phoneStr}
          </div>
        </div>
        <div className="row" style={{ gap: 8 }}>
          {c.patient?.id && (
            <Link className="btn btn-secondary" href={`/messages?patientId=${c.patient.id}`}>Text caller</Link>
          )}
          <button type="button" onClick={() => setShowWait(true)}>+ Add to waitlist</button>
          <button type="button" className="primary" onClick={() => setShowBook(true)} disabled={!settings.data}>+ Book appointment</button>
        </div>
      </div>

      {waitMsg && <div className="ok">{waitMsg}</div>}
      <ErrorBox error={waitErr} />

      <div className="call-layout">
        <div style={{ display: "grid", gap: 14 }}>
          <div className="card">
            <h2 style={{ marginBottom: 10 }}>Call summary</h2>
            <p style={{ margin: 0, lineHeight: 1.6, color: c.summary ? "var(--ink)" : "var(--muted)" }}>
              {c.summary ?? "Summary not generated for this call."}
            </p>

            <div className="kv-list">
              <div className="kv-row">
                <span>Result</span>
                <span>{c.outcome ? <Badge value={c.outcome} /> : "—"}</span>
              </div>
              <div className="kv-row">
                <span>Duration</span>
                <span>{fmtDuration(c.durationSec)}</span>
              </div>
              <div className="kv-row">
                <span>Phone</span>
                <span>{phoneStr || "—"}</span>
              </div>
              {c.purpose && (
                <div className="kv-row">
                  <span>Purpose</span>
                  <span style={{ textTransform: "capitalize" }}>{String(c.purpose).replace(/_/g, " ").toLowerCase()}</span>
                </div>
              )}
            </div>

            {c.patient && (
              <Link href={`/patients/${c.patient.id}`} className="patient-link-card">
                <div className="row" style={{ gap: 10, flexWrap: "nowrap" }}>
                  <Avatar name={patientName(c.patient)} size={34} />
                  <div>
                    <div style={{ fontWeight: 700, fontSize: 13.5 }}>{patientName(c.patient)}</div>
                    <div className="small muted">Open patient profile</div>
                  </div>
                </div>
                <span className="small" style={{ color: "var(--brand)", fontWeight: 600 }}>View →</span>
              </Link>
            )}
          </div>

          {c.needsReview && (
            <div className="alert" style={{ margin: 0 }}>
              <b>Needs review.</b> {qualityText(c.quality)} Review the conversation and update clinic rules if needed.
            </div>
          )}
        </div>

        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div className="row" style={{ justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid var(--line-soft)" }}>
            <div className="row" style={{ gap: 8 }}>
              <h2 style={{ margin: 0 }}>Transcript</h2>
              {turns.length > 0 && <span className="badge">{turns.length} messages</span>}
            </div>
            {c.transcript && (
              <button type="button" className="btn small" onClick={copyTranscript}>
                {copied ? "Copied ✓" : "Copy transcript"}
              </button>
            )}
          </div>

          {!c.transcript ? (
            <div className="empty">No transcript available (it may have been deleted after the retention period).</div>
          ) : turns.length > 0 ? (
            <div className="chat-thread">
              {turns.map((t, idx) => (
                <div key={idx} className={`chat-row ${t.speaker}`}>
                  {t.speaker === "ai" ? (
                    <span
                      className="av"
                      style={{
                        width: 28,
                        height: 28,
                        fontSize: 11,
                        background: "linear-gradient(135deg, #14b8a6 0%, #0d7a6f 100%)",
                        marginTop: 18,
                      }}
                    >
                      AI
                    </span>
                  ) : (
                    <div style={{ marginTop: 18 }}>
                      <Avatar name={callerLabel} size={28} />
                    </div>
                  )}
                  <div style={{ minWidth: 0 }}>
                    <div className="chat-sender">{t.speaker === "ai" ? "AI Receptionist" : callerLabel}</div>
                    <div className="chat-bubble">{t.text}</div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div style={{ padding: 18 }}>
              <div className="transcript">{c.transcript}</div>
            </div>
          )}
        </div>
      </div>

      {showBook && tz && (
        <BookingModal
          tz={tz}
          services={services}
          providers={providers}
          prefill={{
            patientId: c.patient?.id,
            phone: callerPhone ?? "",
            firstName: c.patient?.firstName ?? "",
            lastName: c.patient?.lastName ?? "",
            reason: c.summary?.slice(0, 120) ?? undefined,
          }}
          onClose={() => setShowBook(false)}
          onDone={() => { setShowBook(false); setWaitMsg("Appointment booked from call."); }}
        />
      )}

      {showWait && (
        <Modal title="Add caller to waitlist" onClose={() => setShowWait(false)}>
          <form onSubmit={addCallToWaitlist}>
            <div className="small muted" style={{ marginBottom: 10 }}>
              Caller: <b>{callerLabel}</b> ({phoneStr})
            </div>
            <div className="field">
              <label>Notes for front desk</label>
              <textarea value={waitNotes} onChange={(e) => setWaitNotes(e.target.value)} placeholder="Preferred day/time or treatment needed…" />
            </div>
            <div className="row" style={{ justifyContent: "flex-end", gap: 8 }}>
              <button type="button" onClick={() => setShowWait(false)}>Cancel</button>
              <button type="submit" className="primary">Save to waitlist</button>
            </div>
          </form>
        </Modal>
      )}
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
