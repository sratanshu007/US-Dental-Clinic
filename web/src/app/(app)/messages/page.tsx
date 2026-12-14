"use client";

import { useEffect, useState } from "react";
import { api, fmtDateTime, fmtPhone, patientName } from "@/lib/api";
import { ErrorBox, Loading, useApi } from "@/components/ui";

export default function MessagesPage() {
  const { data, error, loading, reload } = useApi<any[]>("/api/sms");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [sendErr, setSendErr] = useState<string | null>(null);

  useEffect(() => {
    if (data?.length && !selectedId) {
      setSelectedId(data[0].patientId || data[0].phone);
    }
  }, [data, selectedId]);

  async function sendReply(e: React.FormEvent) {
    e.preventDefault();
    if (!active?.patientId || !text.trim()) return;
    setSending(true);
    setSendErr(null);
    try {
      await api("/api/sms", { method: "POST", body: { patientId: active.patientId, text: text.trim() } });
      setText("");
      await reload();
    } catch (err: any) {
      setSendErr(err.message);
    } finally {
      setSending(false);
    }
  }

  if (loading && !data) return <Loading />;
  const threads = data ?? [];
  const active = threads.find((t) => (t.patientId || t.phone) === selectedId) ?? threads[0] ?? null;

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Messages</h1>
          <div className="muted">Reply to patient texts.</div>
        </div>
        <button onClick={() => reload()}>Refresh</button>
      </div>
      <ErrorBox error={error || sendErr} />
      {threads.length === 0 ? (
        <div className="card"><div className="empty">No texts yet.</div></div>
      ) : (
        <div className="grid k2" style={{ gridTemplateColumns: "300px 1fr", alignItems: "start" }}>
          <div className="card" style={{ padding: 0, maxHeight: 560, overflowY: "auto" }}>
            {threads.map((t) => {
              const key = t.patientId || t.phone;
              const last = t.messages[t.messages.length - 1];
              const sel = (active?.patientId || active?.phone) === key;
              return (
                <div
                  key={key}
                  onClick={() => setSelectedId(key)}
                  style={{
                    padding: "12px 14px",
                    cursor: "pointer",
                    borderBottom: "1px solid var(--border, #e5e7eb)",
                    background: sel ? "#f1f5f9" : "transparent",
                  }}
                >
                  <div style={{ fontWeight: 600 }}>{t.patient ? patientName(t.patient) : fmtPhone(t.phone)}</div>
                  <div className="small muted">{fmtPhone(t.phone)}</div>
                  <div className="small muted" style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", marginTop: 2 }}>
                    {last?.direction === "OUT" ? "You: " : ""}{last?.body}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="card" style={{ display: "flex", flexDirection: "column", height: 560 }}>
            {active ? (
              <>
                <div style={{ paddingBottom: 10, borderBottom: "1px solid var(--border, #e5e7eb)" }}>
                  <b>{active.patient ? patientName(active.patient) : fmtPhone(active.phone)}</b>
                  <span className="small muted" style={{ marginLeft: 8 }}>{fmtPhone(active.phone)}</span>
                </div>
                <div style={{ flex: 1, overflowY: "auto", padding: "12px 0", display: "flex", flexDirection: "column", gap: 8 }}>
                  {active.messages.map((m: any) => (
                    <div
                      key={m.id}
                      style={{
                        alignSelf: m.direction === "OUT" ? "flex-end" : "flex-start",
                        maxWidth: "78%",
                        padding: "8px 12px",
                        borderRadius: 10,
                        background: m.direction === "OUT" ? "#0f766e" : "#f1f5f9",
                        color: m.direction === "OUT" ? "#fff" : "inherit",
                      }}
                    >
                      <div style={{ fontSize: 14 }}>{m.body}</div>
                      <div style={{ fontSize: 11, opacity: 0.75, marginTop: 2 }}>{fmtDateTime(m.createdAt)}</div>
                    </div>
                  ))}
                </div>
                <form onSubmit={sendReply} className="row" style={{ gap: 8, paddingTop: 10, borderTop: "1px solid var(--border, #e5e7eb)" }}>
                  <input
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder={active.patientId ? "Type a reply..." : "Cannot reply (no patient record)"}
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
