"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { addDays, api, fmtDate, fmtPhone, fmtTime, patientName, session, todayISO } from "@/lib/api";
import { useEffect, useState } from "react";
import { Avatar, Badge, DashboardSkeleton, ErrorBox, Stars, useApi } from "@/components/ui";
import FilterBar from "@/components/FilterBar";

const money = (n: number) => "$" + Number(n || 0).toLocaleString("en-US");

function clinicGreeting(tz?: string): string {
  try {
    const h = Number(new Date().toLocaleString("en-US", { hour: "numeric", hour12: false, timeZone: tz }));
    if (h < 12) return "Good morning";
    if (h < 17) return "Good afternoon";
    return "Good evening";
  } catch {
    return "Good day";
  }
}

function clinicClock(tz?: string): string {
  try {
    return new Date().toLocaleString("en-US", { weekday: "short", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: tz });
  } catch {
    return "";
  }
}

function apptDayLabel(iso: string, tz?: string): string {
  const localDay = new Date(iso).toLocaleDateString("en-CA", { timeZone: tz });
  const today = todayISO(tz);
  if (localDay === today) return "Today";
  if (localDay === addDays(today, 1)) return "Tomorrow";
  return fmtDate(iso, tz);
}

function relAgo(iso: string, tz?: string): string {
  const diffMin = Math.round((Date.now() - new Date(iso).getTime()) / 60_000);
  if (diffMin < 1) return "Just now";
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 12) return `${diffHr}h ago`;
  return fmtTime(iso, tz);
}

function fmtDur(sec?: number | null): string {
  if (!sec || sec <= 0) return "—";
  if (sec < 60) return `${sec}s`;
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

export default function Dashboard() {
  const router = useRouter();
  const { data, error, loading, reload } = useApi<any>("/api/dashboard");
  const [prov, setProv] = useState("");
  const [hoverBar, setHoverBar] = useState<number | null>(null);
  const [busyAppt, setBusyAppt] = useState<string | null>(null);
  const [actErr, setActErr] = useState<string | null>(null);

  useEffect(() => {
    const t = setInterval(() => reload(), 10000);
    return () => clearInterval(t);
  }, [reload]);

  if (loading && !data) return <DashboardSkeleton />;
  if (!data) return <ErrorBox error={error} />;

  const { today, last7, clinic, openLeads, crm, plan } = data;
  const recentCalls: any[] = data.recentCalls ?? [];
  const crmOn = plan?.features?.crm !== false;
  const dentists = [...new Map(data.upcoming.filter((a: any) => a.provider).map((a: any) => [a.provider.id, a.provider.name])).entries()] as [string, string][];
  const upcoming = data.upcoming.filter((a: any) => !prov || a.provider?.id === prov);
  const max = Math.max(1, ...last7.map((d: any) => d.scheduled));
  const mid = Math.ceil(max / 2);
  const aiBookings7d = last7.reduce((s: number, d: any) => s + d.newBookingsByAi, 0);
  const calls7d = last7.reduce((s: number, d: any) => s + d.callsHandled, 0);
  const showRate = today.scheduled > 0 ? Math.round((today.showed / today.scheduled) * 100) : 0;
  const callBookRate = today.callsHandled > 0 ? Math.round((today.newBookingsByAi / today.callsHandled) * 100) : null;
  const liveCallCount = recentCalls.filter((c) => !c.endedAt).length;

  async function quickStatus(e: React.MouseEvent, id: string, status: "CONFIRMED" | "SHOWED" | "NO_SHOW") {
    e.stopPropagation();
    setBusyAppt(id);
    setActErr(null);
    try {
      await api(`/api/appointments/${id}/status`, { method: "PATCH", body: { status } });
      await reload();
    } catch (err: any) {
      setActErr(err.message);
    } finally {
      setBusyAppt(null);
    }
  }

  return (
    <>
      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 10, marginBottom: 6 }}>
            <h1 style={{ margin: 0 }}>{clinicGreeting(clinic.timezone)}</h1>
            {clinic.aiPhoneNumber && (
              <Link href="/settings?tab=clinic" className={`live-pill${clinic.aiEnabled === false ? " paused" : ""}`} style={{ textDecoration: "none" }}>
                <span className="pulse-dot" />
                {clinic.aiEnabled === false ? "AI Line Paused" : "AI Line Active"} · {fmtPhone(clinic.aiPhoneNumber)}
              </Link>
            )}
            {liveCallCount > 0 && (
              <Link href="/calls" className="badge SHOWED" style={{ textDecoration: "none" }}>
                ● {liveCallCount} live call{liveCallCount > 1 ? "s" : ""}
              </Link>
            )}
          </div>
          <div className="muted" style={{ fontSize: 13.5 }}>
            <b>{clinic.name}</b> · {clinicClock(clinic.timezone)} · Front-desk snapshot
          </div>
        </div>
        <div className="row">
          <Link className="btn btn-secondary" href="/calls">Call log</Link>
          <Link className="btn primary" href="/appointments?new=1">+ New appointment</Link>
        </div>
      </div>

      {!clinic.setupCompletedAt && session.user?.role !== "CLINIC_STAFF" && (
        <Link href="/setup" className="setup-banner">
          <div>
            <b style={{ fontSize: 14.5 }}>Finish setting up your AI receptionist</b>
            <div className="small muted" style={{ marginTop: 2 }}>
              Hours, dentists, phone forwarding, a test call and texting registration. About 20 minutes.
            </div>
          </div>
          <span className="btn primary small">Continue setup →</span>
        </Link>
      )}

      <ErrorBox error={actErr} />

      <div className="grid k4" style={{ marginBottom: 18 }}>
        <Link href="/calls" className="card stat accent-teal" style={{ color: "inherit", textDecoration: "none" }}>
          <div className="stat-top">
            <div className="label">Booked by AI today</div>
            <div className="stat-icon teal" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /><path d="M9 16l2 2 4-4" />
              </svg>
            </div>
          </div>
          <div className="stat-mid">
            <div className="value">{today.newBookingsByAi}</div>
            {callBookRate !== null && <span className="kpi-chip teal">{callBookRate}% booked</span>}
          </div>
          <div className="hint">
            <span>{today.callsHandled} calls answered today</span>
            <span>→</span>
          </div>
        </Link>

        <Link href="/appointments" className="card stat accent-green" style={{ color: "inherit", textDecoration: "none" }}>
          <div className="stat-top">
            <div className="label">Patients came</div>
            <div className="stat-icon green" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
              </svg>
            </div>
          </div>
          <div className="stat-mid">
            <div className="value" style={{ color: "var(--green)" }}>{today.showed}</div>
            {today.scheduled > 0 && <span className="kpi-chip green">{showRate}% came</span>}
          </div>
          {today.scheduled > 0 && (
            <div className="kpi-progress" aria-hidden>
              <span style={{ width: `${Math.min(100, showRate)}%` }} />
            </div>
          )}
          <div className="hint">
            <span>of {today.scheduled} scheduled today</span>
            <span>→</span>
          </div>
        </Link>

        <Link href="/appointments" className="card stat accent-red" style={{ color: "inherit", textDecoration: "none" }}>
          <div className="stat-top">
            <div className="label">No-shows</div>
            <div className="stat-icon red" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
          </div>
          <div className="stat-mid">
            <div className="value" style={{ color: today.noShow > 0 ? "var(--red)" : "var(--ink)" }}>{today.noShow}</div>
            {today.unmarked > 0 && <span className="kpi-chip">{today.unmarked} open</span>}
          </div>
          <div className="hint">
            <span>{today.unmarked > 0 ? `${today.unmarked} awaiting check-in` : "All appointments marked"}</span>
            <span>→</span>
          </div>
        </Link>

        {crmOn ? (
          <Link href="/crm" className="card stat accent-blue" style={{ color: "inherit", textDecoration: "none" }}>
            <div className="stat-top">
              <div className="label">CRM pipeline</div>
              <div className="stat-icon blue" aria-hidden>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="12" y1="1" x2="12" y2="23" /><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
                </svg>
              </div>
            </div>
            <div className="stat-mid">
              <div className="value">{money(crm.openPipeline)}</div>
              {crm.tasksOverdue > 0 && <span className="kpi-chip red">{crm.tasksOverdue} overdue</span>}
            </div>
            <div className="hint">
              <span>{openLeads} new inquiries · {crm.tasksDue} due</span>
              <span>→</span>
            </div>
          </Link>
        ) : (
          <Link href="/settings?tab=plan" className="card stat accent-blue" style={{ color: "inherit", textDecoration: "none" }}>
            <div className="stat-top">
              <div className="label">Plan</div>
              <div className="stat-icon blue" aria-hidden>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
              </div>
            </div>
            <div className="stat-mid">
              <div className="value" style={{ fontSize: 24 }}>{plan.name}</div>
            </div>
            <div className="hint">
              <span>Upgrade to Growth for no-show rebooking & CRM</span>
              <span>→</span>
            </div>
          </Link>
        )}
      </div>

      <div className="dash-bento">
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div className="row" style={{ justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid var(--line-soft)" }}>
            <div className="row" style={{ gap: 8 }}>
              <h2 style={{ margin: 0 }}>Upcoming appointments</h2>
              <span className="badge">{upcoming.length}</span>
            </div>
            <Link href="/appointments" className="small" style={{ fontWeight: 600 }}>View schedule →</Link>
          </div>
          {dentists.length > 1 && (
            <FilterBar
              values={{ prov }}
              onChange={(_, v) => setProv(v)}
              onClear={() => setProv("")}
              active={!!prov}
              defs={[{ key: "prov", type: "chips", options: [["", "All dentists"], ...dentists] }]}
            />
          )}
          {upcoming.length === 0 ? (
            <div className="empty-state">
              <div className="empty-icon" aria-hidden>
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" />
                </svg>
              </div>
              <b style={{ fontSize: 14 }}>No upcoming appointments</b>
              <div className="muted small">Open slots are available for the AI receptionist and staff to book.</div>
              <div className="row" style={{ marginTop: 6 }}>
                <Link className="btn primary small" href="/appointments?new=1">+ New appointment</Link>
                <Link className="btn small" href="/slots">Check open slots</Link>
              </div>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Patient</th>
                  <th>Visit</th>
                  <th style={{ textAlign: "right" }}>Status & actions</th>
                </tr>
              </thead>
              <tbody>
                {upcoming.map((a: any) => {
                  const started = new Date(a.startAt) <= new Date();
                  return (
                    <tr key={a.id} className="clickable" onClick={() => router.push(`/patients/${a.patient.id}`)}>
                      <td className="num" style={{ whiteSpace: "nowrap" }}>
                        <span className="appt-day-tag">{apptDayLabel(a.startAt, clinic.timezone)}</span>
                        <b style={{ fontSize: 13 }}>{fmtTime(a.startAt, clinic.timezone)}</b>
                      </td>
                      <td>
                        <div className="row" style={{ gap: 9, flexWrap: "nowrap" }}>
                          <Avatar name={patientName(a.patient)} size={28} />
                          <div style={{ minWidth: 0 }}>
                            <span style={{ fontWeight: 600 }}>{patientName(a.patient)}</span>
                            {a.patient.isNew && <span className="badge NEW" style={{ marginLeft: 6, fontSize: 10.5 }}>new</span>}
                            {a.provider?.name && <div className="small muted">{a.provider.name}</div>}
                          </div>
                        </div>
                      </td>
                      <td className="muted">{a.service?.name ?? a.reason ?? "—"}</td>
                      <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                        <div className="quick-acts">
                          <Badge value={a.status} />
                          {started ? (
                            <>
                              <button type="button" className="small green" disabled={busyAppt === a.id} onClick={(e) => quickStatus(e, a.id, "SHOWED")}>Came</button>
                              <button type="button" className="small red" disabled={busyAppt === a.id} onClick={(e) => quickStatus(e, a.id, "NO_SHOW")}>No-show</button>
                            </>
                          ) : a.status === "BOOKED" ? (
                            <button type="button" className="small" disabled={busyAppt === a.id} onClick={(e) => quickStatus(e, a.id, "CONFIRMED")}>Confirm</button>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>

        <div className="dash-stack">
          <div className="card">
            <div className="row" style={{ justifyContent: "space-between", marginBottom: 10 }}>
              <h2 style={{ margin: 0 }}>Last 7 days — came vs no-show</h2>
              <Link href="/reports" className="small" style={{ fontWeight: 600 }}>Daily report →</Link>
            </div>
            <div className="chart-wrap">
              <div className="chart-y" aria-hidden>
                <span>{max}</span>
                <span>{mid}</span>
                <span>0</span>
              </div>
              <div className="bar">
                {last7.map((d: any, idx: number) => {
                  const waiting = Math.max(0, d.scheduled - d.showed - d.noShow);
                  const pctTotal = (d.scheduled / max) * 100;
                  const pctShow = d.scheduled ? (d.showed / d.scheduled) * 100 : 0;
                  const pctNo = d.scheduled ? (d.noShow / d.scheduled) * 100 : 0;
                  return (
                    <div
                      key={d.date}
                      tabIndex={0}
                      onMouseEnter={() => setHoverBar(idx)}
                      onMouseLeave={() => setHoverBar(null)}
                      onFocus={() => setHoverBar(idx)}
                      onBlur={() => setHoverBar(null)}
                    >
                      {hoverBar === idx && (
                        <div
                          className="chart-tip"
                          style={
                            idx === 0
                              ? { left: 0, transform: "none" }
                              : idx === last7.length - 1
                                ? { left: "auto", right: 0, transform: "none" }
                                : undefined
                          }
                        >
                          <b>{new Date(`${d.date}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" })}</b>
                          {" · "}{d.showed} came, {d.noShow} no-show{waiting > 0 ? `, ${waiting} open` : ""}
                          {d.newBookingsByAi > 0 ? ` · ${d.newBookingsByAi} AI` : ""}
                        </div>
                      )}
                      <span className="bar-val">{d.scheduled > 0 ? d.scheduled : ""}</span>
                      <div className="bar-track">
                        <div className="col" style={{ height: `${pctTotal}%`, minHeight: d.scheduled ? 10 : 4 }}>
                          <div className="seg-show" style={{ height: `${pctShow}%` }} />
                          <div className="seg-no" style={{ height: `${pctNo}%` }} />
                        </div>
                      </div>
                      <div className="lbl">{new Date(`${d.date}T12:00:00`).toLocaleDateString("en-US", { weekday: "short" })}</div>
                    </div>
                  );
                })}
              </div>
            </div>
            <div className="row small muted" style={{ marginTop: 12, gap: 14 }}>
              <span><span className="legend-dot" style={{ background: "#16a34a" }} />Came</span>
              <span><span className="legend-dot" style={{ background: "#e11d48" }} />No-show</span>
              <span><span className="legend-dot" style={{ background: "#cbd5e1" }} />Upcoming / unmarked</span>
            </div>
            <div className="grid k3" style={{ marginTop: 14, gap: 10 }}>
              <div className="metric-tile">
                <div className="muted small">AI bookings (7d)</div>
                <b>{aiBookings7d}</b>
              </div>
              <div className="metric-tile">
                <div className="muted small">Calls (7d)</div>
                <b>{calls7d}</b>
              </div>
              <div className="metric-tile">
                <div className="muted small">Avg rating today</div>
                <b>{today.avgRating ? <>{today.avgRating} <Stars n={Math.round(today.avgRating)} /></> : "—"}</b>
              </div>
            </div>
          </div>

          <div className="card" style={{ padding: 0, overflow: "hidden" }}>
            <div className="row" style={{ justifyContent: "space-between", padding: "15px 18px", borderBottom: "1px solid var(--line-soft)" }}>
              <div className="row" style={{ gap: 8 }}>
                <h2 style={{ margin: 0 }}>Recent AI calls</h2>
                {liveCallCount > 0 && <span className="badge SHOWED">● Live</span>}
              </div>
              <Link href="/calls" className="small" style={{ fontWeight: 600 }}>All calls →</Link>
            </div>
            {recentCalls.length === 0 ? (
              <div className="empty-state" style={{ padding: "26px 18px" }}>
                <div className="muted small">No calls logged yet. Test your AI line in Setup or check incoming calls here.</div>
              </div>
            ) : (
              <div className="call-feed">
                {recentCalls.slice(0, 5).map((c) => {
                  const inbound = c.direction === "INBOUND";
                  const caller = c.patient ? patientName(c.patient) : fmtPhone(inbound ? c.fromNumber : c.toNumber);
                  return (
                    <Link key={c.id} href={`/calls/${c.id}`} className="call-item">
                      <div className="row" style={{ gap: 10, minWidth: 0, flexWrap: "nowrap" }}>
                        <span className={`call-dir ${inbound ? "in" : "out"}`} title={inbound ? "Inbound call" : "Outbound AI call"} aria-hidden>
                          {inbound ? (
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                              <line x1="17" y1="7" x2="7" y2="17" /><polyline points="17 17 7 17 7 7" />
                            </svg>
                          ) : (
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                              <line x1="7" y1="17" x2="17" y2="7" /><polyline points="7 7 17 7 17 17" />
                            </svg>
                          )}
                        </span>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 600, fontSize: 13.5, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                            {caller}
                          </div>
                          <div className="small muted">
                            {relAgo(c.startedAt, clinic.timezone)} · {!c.endedAt ? "In progress" : fmtDur(c.durationSec)}
                          </div>
                        </div>
                      </div>
                      <div className="row" style={{ gap: 6, flexShrink: 0 }}>
                        {c.needsReview && <span className="badge warn">review</span>}
                        {!c.endedAt ? (
                          <span className="badge SHOWED">● Live</span>
                        ) : c.outcome ? (
                          <span className={`badge ${c.outcome}`}>{c.outcome.replace(/_/g, " ").toLowerCase()}</span>
                        ) : (
                          <span className="badge">—</span>
                        )}
                      </div>
                    </Link>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </>
  );
}
