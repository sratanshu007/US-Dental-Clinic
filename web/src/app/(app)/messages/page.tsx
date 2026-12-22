"use client";

import Link from "next/link";
import { Suspense, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api, fmtDateTime, fmtPhone, patientName } from "@/lib/api";
import { Avatar, ErrorBox, Loading, useApi } from "@/components/ui";

function Messages() {
  const params = useSearchParams();
  const targetPatientId = params.get("patientId");
  const { data, error, loading, reload } = useApi<any[]>("/api/sms");
  const targetPatientRes = useApi<any>(targetPatientId ? `/api/patients/${targetPatientId}` : null);

  const [selectedId, setSelectedId] = useState<string | null>(targetPatientId);
  const [search, setSearch] = useState("");
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState<string | null>(null);

  useEffect(() => {
    if (targetPatientId) setSelectedId(targetPatientId);
  }, [targetPatientId]);

  // Silent 10s auto-refresh for incoming patient replies
  useEffect(() => {
    const t = setInterval(() => void reload({ silent: true }), 10_000);
    return () => clearInterval(t);
  }, [reload]);

  const threads = useMemo(() => {
    const base = data ?? [];
    // If deep-linked to a patient with no messages yet, inject a draft thread so staff can send the first text
    if (targetPatientId && targetPatientRes.data && !base.some((t) => t.patientId === targetPatientId)) {
      const p = targetPatientRes.data;
      return [{ patientId: p.id, patient: p, phone: p.phone, lastAt: new Date().toISOString(), messages: [] }, ...base];
    }
    return base;
  }, [data, targetPatientId, targetPatientRes.data]);

  useEffect(() => {
    if (threads.length && !selectedId) {
      setSelectedId(threads[0].patientId || threads[0].phone);
    }
  }, [threads, selectedId]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return threads;
    const digits = q.replace(/\D/g, "");
    return threads.filter((t) => {
      const nm = t.patient ? patientName(t.patient).toLowerCase() : "";
      return nm.includes(q) || (digits.length >= 2 && t.phone.includes(digits));
    });
  }, [threads, search]);

  const active = threads.find((t) => (t.patientId || t.phone) === selectedId) ?? filtered[0] ?? null;

  async function sendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!active?.patientId || !text.trim()) return;
    setSending(true);
    setSendErr(null);
    try {
      await api("/api/sms", { method: "POST", body: { patientId: active.patientId, text: text.trim() } });
      setText("");
      await reload({ silent: true });
    } catch (err: any) {
      setSendErr(err.message);
    } finally {
      setSending(false);
    }
  }

  if (loading && !data) return <Loading />;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Messages</h1>
          <div className="muted">Two-way patient texts. Auto-refreshes every 10s.</div>
        </div>
        <button type="button" onClick={() => void reload()}>Refresh</button>
      </div>
      <ErrorBox error={error || sendErr} />
      {threads.length === 0 ? (
        <div className="card">
          <div className="empty-state">
            <b style={{ fontSize: 14 }}>No SMS conversations yet</b>
            <div className="small muted">Confirmation texts and patient replies appear here. You can also text any patient from their Profile or Appointments.</div>
          </div>
        </div>
      ) : (
        <div className="grid k2" style={{ gridTemplateColumns: "320px 1fr", alignItems: "start" }}>
          <div className="card" style={{ padding: 0, display: "flex", flexDirection: "column", height: 590, overflow: "hidden" }}>
            <div style={{ padding: 12, borderBottom: "1px solid var(--line-soft)", background: "#f8fafc" }}>
              <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search patient or phone…" />
            </div>
            <div style={{ flex: 1, overflowY: "auto" }}>
              {filtered.length === 0 ? (
                <div className="empty">No conversations match.</div>
              ) : filtered.map((t) => {
                const key = t.patientId || t.phone;
                const last = t.messages[t.messages.length - 1];
                const sel = (active?.patientId || active?.phone) === key;
                const name = t.patient ? patientName(t.patient) : fmtPhone(t.phone);
                return (
                  <div
                    key={key}
                    onClick={() => setSelectedId(key)}
                    style={{
                      padding: "12px 14px",
                      cursor: "pointer",
                      borderBottom: "1px solid var(--line-soft)",
                      background: sel ? "#eef6f5" : "transparent",
                    }}
                  >
                    <div className="row" style={{ gap: 10, flexWrap: "nowrap" }}>
                      <Avatar name={name} size={30} />
                      <div style={{ minWidth: 0, flex: 1 }}>
                        <div className="row" style={{ justifyContent: "space-between", flexWrap: "nowrap" }}>
                          <span style={{ fontWeight: 600, fontSize: 13.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{name}</span>
                          {t.patient?.smsOptOut && <span className="badge NO_SHOW" style={{ fontSize: 10 }}>STOP</span>}
                        </div>
                        <div className="small muted num">{fmtPhone(t.phone)}</div>
                        <div className="small muted" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", marginTop: 2 }}>
                          {last ? `${last.direction === "OUT" ? "You: " : ""}${last.body}` : "Start a new conversation"}
                        </div>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="card" style={{ display: "flex", flexDirection: "column", height: 590, padding: 0, overflow: "hidden" }}>
            {active ? (
              <>
                <div className="row" style={{ justifyContent: "space-between", padding: "14px 18px", borderBottom: "1px solid var(--line-soft)" }}>
                  <div className="row" style={{ gap: 10 }}>
                    <Avatar name={active.patient ? patientName(active.patient) : fmtPhone(active.phone)} size={34} />
                    <div>
                      <b style={{ fontSize: 14.5 }}>{active.patient ? patientName(active.patient) : fmtPhone(active.phone)}</b>
                      <div className="small muted num">{fmtPhone(active.phone)}</div>
                    </div>
                  </div>
                  {active.patientId && (
                    <div className="row" style={{ gap: 6 }}>
                      <Link className="btn small" href={`/patients/${active.patientId}`}>Patient profile</Link>
                      <Link className="btn small primary" href="/appointments?new=1">+ Book visit</Link>
                    </div>
                  )}
                </div>

                {active.patient?.smsOptOut && (
                  <div className="alert" style={{ margin: "12px 16px 0", borderRadius: 9 }}>
                    This patient replied <b>STOP</b> and opted out of texts.
                  </div>
                )}

                <div style={{ flex: 1, overflowY: "auto", padding: "14px 18px", display: "flex", flexDirection: "column", gap: 8, background: "#fbfcfe" }}>
                  {active.messages.length === 0 ? (
                    <div className="empty">No texts with this patient yet. Send the first message below.</div>
                  ) : active.messages.map((m: any) => (
                    <div
                      key={m.id}
                      style={{
                        alignSelf: m.direction === "OUT" ? "flex-end" : "flex-start",
                        maxWidth: "78%",
                        padding: "9px 13px",
                        borderRadius: 12,
                        background: m.direction === "OUT" ? "linear-gradient(180deg, #0f8a7d 0%, #0d6f65 100%)" : "#ffffff",
                        border: m.direction === "OUT" ? "none" : "1px solid var(--line)",
                        color: m.direction === "OUT" ? "#fff" : "var(--ink)",
                        boxShadow: "0 1px 2px rgba(15,23,42,0.04)",
                      }}
                    >
                      <div style={{ fontSize: 14, whiteSpace: "pre-wrap" }}>{m.body}</div>
                      <div style={{ fontSize: 11, opacity: 0.78, marginTop: 3 }}>{fmtDateTime(m.createdAt)}</div>
                    </div>
                  ))}
                </div>

                <form onSubmit={sendReply} className="row" style={{ gap: 8, padding: "12px 16px", borderTop: "1px solid var(--line-soft)", background: "#fff" }}>
                  <input
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder={active.patientId ? "Type a reply to patient…" : "Cannot reply (no patient record)"}
                    disabled={!active.patientId || sending}
                    style={{ flex: 1 }}
                  />
                  <button type="submit" className="primary" disabled={!active.patientId || !text.trim() || sending}>
                    {sending ? "Sending…" : "Send"}
                  </button>
                </form>
              </>
            ) : null}
          </div>
        </div>
      )}
    </>
  );
}

export default function MessagesPage() {
  return <Suspense><Messages /></Suspense>;
}
