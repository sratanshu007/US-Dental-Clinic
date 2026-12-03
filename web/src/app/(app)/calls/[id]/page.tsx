"use client";

import Link from "next/link";
import { use } from "react";
import { fmtDateTime, fmtPhone, patientName, session } from "@/lib/api";
import { Badge, ErrorBox, Loading, useApi } from "@/components/ui";

const PURPOSE: Record<string, string> = {
  RECEPTION: "Reception",
  NO_SHOW_REBOOK: "No-show rebook",
  FEEDBACK: "Feedback",
};

interface TranscriptMsg {
  role: "ai" | "caller" | "tool" | "context";
  text: string;
}

function parseTranscript(raw: string): TranscriptMsg[] {
  const items: TranscriptMsg[] = [];
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(AI|Assistant|Caller|User|Patient|Tool|Context)\s*:\s*(.*)$/i);
    if (m) {
      const tag = m[1].toLowerCase();
      const text = m[2].trim();
      if (!text) continue;
      if (tag === "ai" || tag === "assistant") items.push({ role: "ai", text });
      else if (tag === "caller" || tag === "user" || tag === "patient") items.push({ role: "caller", text });
      else if (tag === "tool") items.push({ role: "tool", text });
      else items.push({ role: "context", text });
    } else if (line.startsWith("⚙") || line.startsWith("@ ")) {
      items.push({ role: "tool", text: line.replace(/^[⚙@]\s*/, "") });
    } else if (items.length > 0 && (items[items.length - 1].role === "ai" || items[items.length - 1].role === "caller")) {
      items[items.length - 1].text += `\n${line}`;
    } else {
      items.push({ role: "context", text: line });
    }
  }
  return items;
}

function outcomeLabel(outcome: string | null | undefined, rating: number | null | undefined): string {
  if (!outcome) return "—";
  if (outcome === "FEEDBACK" && rating) return `Feedback ${rating}/5`;
  if (outcome === "LEAD") return "Inquiry";
  return outcome.charAt(0) + outcome.slice(1).toLowerCase().replace(/_/g, " ");
}

export default function CallPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = use(params);
  const { data: c, error } = useApi<any>(`/api/calls/${id}`);
  if (!c) return error ? <ErrorBox error={error} /> : <Loading />;

  const phone = fmtPhone(c.direction === "INBOUND" ? c.fromNumber : c.toNumber);
  const callerLabel = c.callerName || (c.patient ? patientName(c.patient) : "") || phone;
  const durMin = c.durationSec ? `${Math.max(1, Math.round(c.durationSec / 60))} min` : "—";
  const messages = c.transcript ? parseTranscript(c.transcript) : [];
  const apptDate = c.appointment?.startAt
    ? new Date(c.appointment.startAt).toLocaleDateString("en-CA", { timeZone: session.tz })
    : null;

  return (
    <>
      <div className="page-head">
        <div>
          <Link href="/calls" className="small">← Calls</Link>
          <h1>
            {c.direction === "INBOUND" ? "Incoming call" : "AI outbound call"}
            {callerLabel ? ` — ${callerLabel}` : ""}
          </h1>
          <div className="muted">
            {fmtDateTime(c.startedAt)} · {durMin} · {PURPOSE[c.purpose] ?? c.purpose}
            {callerLabel !== phone ? ` · ${phone}` : ""}
          </div>
        </div>
      </div>

      <div className="grid k2">
        <div className="card">
          <h2>AI summary</h2>
          <p>{c.summary ?? <span className="muted">No summary.</span>}</p>
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <span className="small muted">Result:</span>
            {c.outcome ? (
              <Badge value={c.outcome} label={outcomeLabel(c.outcome, c.feedbackRating)} />
            ) : (
              <span className="small muted">—</span>
            )}
          </div>
          {c.patient && (
            <div style={{ marginTop: 12 }}>
              <span className="small muted">Patient: </span>
              <Link href={`/patients/${c.patient.id}`}>
                {c.callerName && c.callerName !== patientName(c.patient)
                  ? `${c.callerName} (${patientName(c.patient)})`
                  : patientName(c.patient)}
              </Link>
            </div>
          )}
          {c.appointment && (
            <div style={{ marginTop: 8 }}>
              <span className="small muted">Appointment: </span>
              <Link href={apptDate ? `/appointments?date=${apptDate}` : "/appointments"}>
                {fmtDateTime(c.appointment.startAt)}
                {c.appointment.service ? ` (${c.appointment.service})` : ""}
              </Link>
            </div>
          )}
        </div>

        <div className="card">
          <h2>
            Transcript <span className="small muted">(encrypted at rest)</span>
          </h2>
          {messages.length > 0 ? (
            <div className="transcript">
              {messages.map((m, idx) => (
                <div key={idx} className={`msg ${m.role}`}>
                  <div className="bubble">
                    {(m.role === "tool" || m.role === "context") ? `⚙ ${m.text}` : m.text}
                  </div>
                </div>
              ))}
            </div>
          ) : c.transcript ? (
            <div className="transcript">{c.transcript}</div>
          ) : (
            <div className="muted">No transcript (may have been deleted after the retention period).</div>
          )}
        </div>
      </div>
    </>
  );
}
