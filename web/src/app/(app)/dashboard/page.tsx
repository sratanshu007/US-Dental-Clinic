"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { fmtDateTime, fmtPhone, patientName, session } from "@/lib/api";
import { useEffect, useState } from "react";
import { Avatar, Badge, ErrorBox, Loading, Stars, useApi } from "@/components/ui";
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

export default function Dashboard() {
  const router = useRouter();
  const { data, error, loading, reload } = useApi<any>("/api/dashboard");
  const [prov, setProv] = useState("");
  useEffect(() => {
    const t = setInterval(() => reload(), 10000);
    return () => clearInterval(t);
  }, [reload]);
  if (loading && !data) return <Loading />;
  if (!data) return <ErrorBox error={error} />;
  const { today, last7, clinic, openLeads, crm, plan } = data;
  const crmOn = plan?.features?.crm !== false;
  const dentists = [...new Map(data.upcoming.filter((a: any) => a.provider).map((a: any) => [a.provider.id, a.provider.name])).entries()] as [string, string][];
  const upcoming = data.upcoming.filter((a: any) => !prov || a.provider?.id === prov);
  const max = Math.max(1, ...last7.map((d: any) => d.scheduled));
  const aiBookings7d = last7.reduce((s: number, d: any) => s + d.newBookingsByAi, 0);
  const calls7d = last7.reduce((s: number, d: any) => s + d.callsHandled, 0);

  return (
    <>
      <div className="page-head">
        <div>
          <div className="row" style={{ gap: 10, marginBottom: 6 }}>
            <h1 style={{ margin: 0 }}>{clinicGreeting(clinic.timezone)}</h1>
            {clinic.aiPhoneNumber && (
              <span className="live-pill">
                <span className="pulse-dot" />
                AI Line Active · {fmtPhone(clinic.aiPhoneNumber)}
              </span>
            )}
          </div>
          <div className="muted">
            Today&apos;s front-desk activity at <b>{clinic.name}</b>
            {clinic.aiPhoneNumber ? (
              <> · <Link href="/settings?tab=clinic">Line settings</Link></>
            ) : null}
          </div>
        </div>
        <div className="row">
          <Link className="btn" href="/calls">Live calls</Link>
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

      <div className="grid k4" style={{ marginBottom: 18 }}>
        <div className="card stat">
          <div className="stat-top">
            <div className="label">Booked by AI today</div>
            <div className="stat-icon teal" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /><path d="M9 16l2 2 4-4" />
              </svg>
            </div>
          </div>
          <div className="value">{today.newBookingsByAi}</div>
          <div className="hint">{today.callsHandled} calls handled today</div>
        </div>

        <div className="card stat">
          <div className="stat-top">
            <div className="label">Patients came</div>
            <div className="stat-icon green" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" /><polyline points="22 4 12 14.01 9 11.01" />
              </svg>
            </div>
          </div>
          <div className="value" style={{ color: "var(--green)" }}>{today.showed}</div>
          <div className="hint">of {today.scheduled} scheduled today</div>
        </div>

        <div className="card stat">
          <div className="stat-top">
            <div className="label">No-shows</div>
            <div className="stat-icon red" aria-hidden>
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                <circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>
          </div>
          <div className="value" style={{ color: today.noShow > 0 ? "var(--red)" : "var(--ink)" }}>{today.noShow}</div>
          <div className="hint">{today.unmarked} awaiting check-in</div>
        </div>

        {crmOn ? (
          <Link href="/crm" className="card stat" style={{ color: "inherit", textDecoration: "none" }}>
            <div className="stat-top">
              <div className="label">CRM pipeline</div>
              <div className="stat-icon blue" aria-hidden>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <line x1="12" y1="1" x2="12" y2="23" /><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6" />
                </svg>
              </div>
            </div>
            <div className="value">{money(crm.openPipeline)}</div>
            <div className="hint">
              {openLeads} new inquiries · {crm.tasksDue} follow-ups
              {crm.tasksOverdue ? <span style={{ color: "var(--red)", fontWeight: 600 }}> ({crm.tasksOverdue} overdue)</span> : ""}
            </div>
          </Link>
        ) : (
          <Link href="/settings?tab=plan" className="card stat" style={{ color: "inherit", textDecoration: "none" }}>
            <div className="stat-top">
              <div className="label">Plan</div>
              <div className="stat-icon blue" aria-hidden>
                <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
                  <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
                </svg>
              </div>
            </div>
            <div className="value" style={{ fontSize: 24 }}>{plan.name}</div>
            <div className="hint">Upgrade to Growth for no-show rebooking and CRM →</div>
          </Link>
        )}
      </div>

      <div className="grid k2-dash" style={{ alignItems: "start" }}>
        <div className="card" style={{ padding: 0, overflow: "hidden" }}>
          <div className="row" style={{ justifyContent: "space-between", padding: "16px 20px", borderBottom: "1px solid var(--line-soft)" }}>
            <div className="row" style={{ gap: 8 }}>
              <h2 style={{ margin: 0 }}>Upcoming appointments</h2>
              <span className="badge">{upcoming.length}</span>
            </div>
            <Link href="/appointments" className="small" style={{ fontWeight: 600 }}>View all →</Link>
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
            <div className="empty">No upcoming appointments</div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Patient</th>
                  <th>Visit</th>
                  <th>Status</th>
                </tr>
              </thead>
              <tbody>
                {upcoming.map((a: any) => (
                  <tr key={a.id} className="clickable" onClick={() => router.push(`/patients/${a.patient.id}`)}>
                    <td className="num" style={{ whiteSpace: "nowrap", fontWeight: 600, fontSize: 13 }}>
                      {fmtDateTime(a.startAt, clinic.timezone)}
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
                    <td><Badge value={a.status} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <div className="card">
          <div className="row" style={{ justifyContent: "space-between", marginBottom: 12 }}>
            <h2 style={{ margin: 0 }}>Last 7 days — came vs no-show</h2>
            <Link href="/reports" className="small" style={{ fontWeight: 600 }}>Daily report →</Link>
          </div>
          <div className="bar">
            {last7.map((d: any) => (
              <div key={d.date}>
                <div className="col" style={{ height: `${(d.scheduled / max) * 100}%`, minHeight: d.scheduled ? 10 : 4 }} title={`${d.date}: ${d.showed} came, ${d.noShow} no-show, ${d.scheduled} scheduled`}>
                  <div className="seg-show" style={{ height: `${d.scheduled ? (d.showed / d.scheduled) * 100 : 0}%` }} />
                  <div className="seg-no" style={{ height: `${d.scheduled ? (d.noShow / d.scheduled) * 100 : 0}%` }} />
                </div>
                <div className="lbl">{new Date(`${d.date}T12:00:00`).toLocaleDateString("en-US", { weekday: "short" })}</div>
              </div>
            ))}
          </div>
          <div className="row small muted" style={{ marginTop: 12, gap: 12 }}>
            <span><span className="badge SHOWED">Came</span></span>
            <span><span className="badge NO_SHOW">No-show</span></span>
            <span>Gray = upcoming / unmarked</span>
          </div>
          <div className="grid k3" style={{ marginTop: 16, gap: 10 }}>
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
      </div>
    </>
  );
}
