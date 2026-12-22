"use client";

import { Suspense, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api, fmtDateTime, fmtPhone, session } from "@/lib/api";
import FilterBar, { useFilters } from "@/components/FilterBar";
import SecurityPanel from "@/components/SecurityPanel";
import { ErrorBox, Loading, useApi } from "@/components/ui";

const DAYS: [string, string][] = [["mon", "Monday"], ["tue", "Tuesday"], ["wed", "Wednesday"], ["thu", "Thursday"], ["fri", "Friday"], ["sat", "Saturday"], ["sun", "Sunday"]];
const TABS = ["Clinic & AI", "Hours", "Services & dentists", "Follow-ups & texts", "Plan & billing", "Practice software", "Team", "Security", "Audit log"] as const;

function Settings() {
  const params = useSearchParams();
  const adminNoClinic = session.user?.role === "SUPER_ADMIN" && !session.clinicId;
  const { data, error, reload } = useApi<any>(adminNoClinic ? null : "/api/settings");
  const [tab, setTab] = useState<(typeof TABS)[number]>(adminNoClinic ? "Security" : "Clinic & AI");
  // Reactive deep links: /settings?tab=plan | clinic | hours | team | followups | security
  const qTab = params.get("tab");
  const qBilling = params.get("billing");
  useEffect(() => {
    if (adminNoClinic) return;
    if (qTab === "plan" || qBilling) { setTab("Plan & billing"); return; }
    const map: Record<string, (typeof TABS)[number]> = { clinic: "Clinic & AI", hours: "Hours", team: "Services & dentists", followups: "Follow-ups & texts", security: "Security" };
    if (qTab && map[qTab]) setTab(map[qTab]);
  }, [qTab, qBilling, adminNoClinic]);
  const [c, setC] = useState<any>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const isOwner = session.user?.role !== "CLINIC_STAFF";

  useEffect(() => {
    if (data) setC(structuredClone(data.clinic));
  }, [data]);

  async function saveClinic(fields: string[]) {
    setErr(null);
    setMsg(null);
    try {
      const body: any = {};
      for (const f of fields) body[f] = c[f] === "" ? null : c[f];
      await api("/api/settings", { method: "PATCH", body });
      setMsg("Saved");
      reload();
    } catch (e: any) {
      setErr(e.message);
    }
  }

  if (adminNoClinic) {
    return (
      <>
        <div className="page-head"><div><h1>Security</h1><div className="muted">Two-step login (2FA) and password settings.</div></div></div>
        <SecurityPanel />
      </>
    );
  }
  if (!data || !c) return error ? <ErrorBox error={error} /> : <Loading />;
  const set = (k: string) => (e: any) => setC({ ...c, [k]: e.target.type === "checkbox" ? e.target.checked : e.target.type === "number" ? Number(e.target.value) : e.target.value });
  const tabs = isOwner ? TABS : (["Security"] as const);
  const f = c.features ?? {};

  return (
    <>
      <div className="page-head"><div><h1>Settings</h1><div className="muted">AI number: {fmtPhone(c.aiPhoneNumber)}</div></div></div>
      <div className="tabs">
        {tabs.map((t) => <button key={t} className={tab === t ? "on" : ""} onClick={() => { setTab(t); setMsg(null); setErr(null); }}>{t}</button>)}
      </div>
      {msg && <div className="ok">{msg}</div>}
      <ErrorBox error={err} />

      {tab === "Clinic & AI" && isOwner && (
        <div className="card">
          <div className="grid k2">
            <div className="field"><label>Clinic name</label><input value={c.name} onChange={set("name")} /></div>
            <div className="field"><label>AI phone number (Plivo inbound line)</label><input value={c.aiPhoneNumber ?? ""} onChange={set("aiPhoneNumber")} placeholder="+12105550100 or +91..." /></div>
            <div className="field"><label>Time zone</label>
              <select value={c.timezone} onChange={set("timezone")}>
                {["America/New_York", "America/Chicago", "America/Denver", "America/Phoenix", "America/Los_Angeles", "America/Anchorage", "Pacific/Honolulu"].map((z) => <option key={z}>{z}</option>)}
              </select>
            </div>
            <div className="field"><label>Address</label><input value={c.address ?? ""} onChange={set("address")} /></div>
            <div className="field"><label>Website</label><input value={c.website ?? ""} onChange={set("website")} /></div>
            <div className="field"><label>Staff transfer number (live transfer & emergencies)</label><input value={c.transferNumber ?? ""} onChange={set("transferNumber")} placeholder="(210) 555-0199" /></div>
            <div className="field"><label>Appointment slot length (minutes)</label><input type="number" value={c.slotMinutes} onChange={set("slotMinutes")} /></div>
          </div>
          <div className="field"><label className="check"><input type="checkbox" checked={c.aiEnabled} onChange={set("aiEnabled")} /> AI receptionist answers calls</label></div>
          <div className="field"><label>Greeting (first thing the AI says)</label><input value={c.aiGreeting ?? ""} onChange={set("aiGreeting")} placeholder={`Thank you for calling ${c.name}. How can I help you today?`} />
            <div className="small muted">The AI always adds that the call is being recorded for monitoring purposes and that it&apos;s the clinic&apos;s AI assistant (required in several states).</div></div>
          <div className="field">
            <label>Insurance you accept</label>
            <textarea rows={3} value={c.insuranceAccepted ?? ""} onChange={set("insuranceAccepted")} placeholder="In network: Delta Dental PPO, Cigna, MetLife. Out of network but we file claims: Aetna. No Medicaid." />
            <div className="small muted">The AI only says what&apos;s written here. For other plans it tells the caller the team will check.</div>
          </div>
          <div className="field">
            <label>Booking rules the AI must follow</label>
            <textarea rows={3} value={c.clinicRules ?? ""} onChange={set("clinicRules")} placeholder="New-patient emergencies: take a message for staff, don't book. Dr. Carter doesn't do implants on Fridays. Kids under 5 only with Dr. Lopez." />
          </div>
          <div className="field">
            <label>What else the AI should know (prices, parking, policies)</label>
            <textarea rows={5} value={c.aiExtraInstructions ?? ""} onChange={set("aiExtraInstructions")} placeholder="New patient special $99. Free parking behind the building. We do not treat children under 3." />
            <div className="small muted">Don&apos;t put patient information here.</div>
          </div>
          <div className="field"><label className="check"><input type="checkbox" checked={c.recordCalls ?? true} onChange={set("recordCalls")} /> Record calls (you can play them on each call&apos;s page; deleted with transcripts after the retention period)</label></div>
          <button className="primary" onClick={() => saveClinic(["name", "aiPhoneNumber", "timezone", "address", "website", "transferNumber", "slotMinutes", "aiEnabled", "aiGreeting", "insuranceAccepted", "clinicRules", "aiExtraInstructions", "recordCalls"])}>Save</button>
        </div>
      )}

      {tab === "Hours" && isOwner && (
        <div className="card">
          <p className="muted" style={{ marginTop: 0 }}>The AI only books inside these hours.</p>
          <table><tbody>
            {DAYS.map(([k, label]) => {
              const w = c.businessHours[k]?.[0];
              const update = (v: [string, string][] ) => setC({ ...c, businessHours: { ...c.businessHours, [k]: v } });
              return (
                <tr key={k}>
                  <td style={{ width: 140 }}><b>{label}</b></td>
                  <td style={{ width: 120 }}><label className="check"><input type="checkbox" checked={!!w} onChange={(e) => update(e.target.checked ? [["09:00", "17:00"]] : [])} /> Open</label></td>
                  <td>{w && (
                    <div className="row">
                      <input type="time" value={w[0]} onChange={(e) => update([[e.target.value, w[1]]])} style={{ width: 140 }} />
                      to
                      <input type="time" value={w[1]} onChange={(e) => update([[w[0], e.target.value]])} style={{ width: 140 }} />
                    </div>
                  )}</td>
                </tr>
              );
            })}
          </tbody></table>
          <button className="primary" style={{ marginTop: 12 }} onClick={() => saveClinic(["businessHours"])}>Save hours</button>
        </div>
      )}

      {tab === "Services & dentists" && isOwner && <ServicesAndProviders data={data} reload={reload} />}
      {tab === "Plan & billing" && isOwner && <Billing />}
      {tab === "Practice software" && isOwner && <PracticeSoftware providers={data.providers} services={data.services} />}

      {tab === "Follow-ups & texts" && isOwner && (
        <div className="card">
          <h3>Text messages</h3>
          <div className="field"><label className="check"><input type="checkbox" checked={c.smsEnabled} onChange={set("smsEnabled")} /> Send texts (booking confirmations, reminders)</label></div>
          <div className="field"><label className="check"><input type="checkbox" checked={c.smsOnlyBooked ?? true} onChange={set("smsOnlyBooked")} /> Text patients only once an appointment is booked (confirmation + reminder; no &quot;we missed you&quot; or feedback texts)</label></div>
          <div className="field" style={{ maxWidth: 520 }}>
            <label>What the text contains</label>
            <select value={c.smsStyle ?? "LINK"} onChange={set("smsStyle")}>
              <option value="LINK">Secure link only (recommended for HIPAA) — details shown after the patient confirms it&apos;s them</option>
              <option value="FULL">Day and time in the text</option>
            </select>
          </div>
          <div className="field"><label className="check"><input type="checkbox" checked={c.missedCallTextBack ?? false} onChange={set("missedCallTextBack")} /> Missed-call text-back: if a caller hangs up within 20 seconds without booking, send one text inviting them to call back (once a day per number)</label></div>
          <div className="field"><label>Google review link (sent after a 4 or 5 star rating, to patients who agreed to texts){!f.reviewLinks && <Lock plan="Growth" />}</label><input disabled={!f.reviewLinks} value={c.googleReviewUrl ?? ""} onChange={set("googleReviewUrl")} placeholder="https://g.page/r/..." /></div>
          <div className="field" style={{ maxWidth: 260 }}><label>Reminder text, hours before visit</label><input type="number" value={c.reminderHoursBefore} onChange={set("reminderHoursBefore")} /></div>
          <h3 style={{ marginTop: 18 }}>No-shows</h3>
          <div className="field"><label className="check"><input type="checkbox" checked={c.noShowFollowUp} onChange={set("noShowFollowUp")} /> AI calls no-show patients to rebook</label></div>
          <div className="grid k2">
            <div className="field"><label>Call after (minutes)</label><input type="number" value={c.noShowDelayMinutes} onChange={set("noShowDelayMinutes")} /></div>
            <div className="field"><label>Auto-mark no-show if not marked after (minutes, empty = off)</label><input type="number" value={c.autoNoShowAfterMinutes ?? ""} onChange={(e) => setC({ ...c, autoNoShowAfterMinutes: e.target.value ? Number(e.target.value) : null })} /></div>
          </div>
          <h3 style={{ marginTop: 18 }}>Feedback</h3>
          <div className="field"><label className="check"><input type="checkbox" checked={c.feedbackEnabled} onChange={set("feedbackEnabled")} /> Ask patients for feedback after their visit</label></div>
          <div className="grid k2">
            <div className="field"><label>How</label><select value={c.feedbackChannel} onChange={set("feedbackChannel")}><option value="CALL">AI phone call</option><option value="SMS">Text message</option></select></div>
            <div className="field"><label>After (minutes)</label><input type="number" value={c.feedbackDelayMinutes} onChange={set("feedbackDelayMinutes")} /></div>
          </div>
          <h3 style={{ marginTop: 18 }}>Recall (bring back patients who haven&apos;t visited){!f.recall && <Lock plan="Growth" />}</h3>
          <div className="field"><label className="check"><input type="checkbox" disabled={!f.recall} checked={c.recallEnabled ?? false} onChange={set("recallEnabled")} /> AI calls patients who are due for a cleaning/checkup and books them (text instead if they only agreed to texts)</label></div>
          <div className="grid k2">
            <div className="field"><label>Due after (months since last visit)</label><input type="number" min={3} max={24} disabled={!f.recall} value={c.recallMonths ?? 6} onChange={set("recallMonths")} /></div>
            <div className="field"><label>Max recall calls/texts per day</label><input type="number" min={1} max={200} disabled={!f.recall} value={c.recallDailyLimit ?? 25} onChange={set("recallDailyLimit")} /></div>
          </div>
          <div className="small muted">Uses each patient&apos;s last visit (set when you mark &quot;Came&quot;, or from the patient import). Patients with a future appointment, an open task or who said &quot;don&apos;t call&quot; are skipped. Each patient is contacted at most once every 30 days.</div>
          <h3 style={{ marginTop: 18 }}>Spanish{!f.spanish && <Lock plan="Pro" />}</h3>
          <div className="field"><label className="check"><input type="checkbox" disabled={!f.spanish} checked={c.spanishEnabled ?? false} onChange={set("spanishEnabled")} /> AI understands and answers in Spanish when the caller speaks Spanish (switches mid-call too)</label></div>
          <h3 style={{ marginTop: 18 }}>Calling hours & report</h3>
          <div className="grid k3">
            <div className="field"><label>AI may call patients from</label><input type="time" value={c.callingHoursStart} onChange={set("callingHoursStart")} /></div>
            <div className="field"><label>until</label><input type="time" value={c.callingHoursEnd} onChange={set("callingHoursEnd")} /></div>
            <div className="field"><label>Daily report time</label><input type="time" value={c.dailyReportTime} onChange={set("dailyReportTime")} /></div>
          </div>
          <div className="field" style={{ maxWidth: 260 }}><label>Morning CRM follow-up reminder</label><input type="time" value={c.taskDigestTime} onChange={set("taskDigestTime")} /></div>
          <div className="field" style={{ maxWidth: 260 }}><label>Delete call transcripts after (days)</label><input type="number" value={c.retentionDays} onChange={set("retentionDays")} /></div>
          <button className="primary" onClick={() => saveClinic(["smsEnabled", "smsOnlyBooked", "missedCallTextBack", ...(f.reviewLinks ? ["googleReviewUrl"] : []), "recallEnabled", "recallMonths", "recallDailyLimit", "spanishEnabled", "smsStyle", "reminderHoursBefore", "noShowFollowUp", "noShowDelayMinutes", "autoNoShowAfterMinutes", "feedbackEnabled", "feedbackChannel", "feedbackDelayMinutes", "callingHoursStart", "callingHoursEnd", "dailyReportTime", "taskDigestTime", "retentionDays"])}>Save</button>
        </div>
      )}

      {tab === "Team" && isOwner && <Team />}
      {tab === "Security" && <SecurityPanel />}
      {tab === "Audit log" && isOwner && <Audit />}
    </>
  );
}

function Lock({ plan }: { plan: string }) {
  return <a href="/settings?tab=plan" className="badge warn" style={{ marginLeft: 8, fontSize: 11, textDecoration: "none" }}>🔒 {plan} plan</a>;
}

function ServicesAndProviders({ data, reload }: { data: any; reload: () => void }) {
  const [svc, setSvc] = useState({ name: "", durationMin: 30 });
  const [prov, setProv] = useState({ name: "", title: "Dentist" });
  const [err, setErr] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>) => {
    setErr(null);
    try { await fn(); reload(); } catch (e: any) { setErr(e.message); }
  };
  return (
    <div className="grid k2">
      <div className="card">
        <h2>Services</h2>
        <ErrorBox error={err} />
        <table><tbody>
          {data.services.map((s: any) => (
            <tr key={s.id}>
              <td style={{ opacity: s.active ? 1 : 0.5 }}>{s.name}</td>
              <td className="muted">{s.durationMin} min</td>
              <td style={{ textAlign: "right" }}><button className="small" onClick={() => run(() => api(`/api/services/${s.id}`, { method: "PATCH", body: { active: !s.active } }))}>{s.active ? "Hide" : "Show"}</button></td>
            </tr>
          ))}
        </tbody></table>
        <div className="row" style={{ marginTop: 12 }}>
          <input className="grow" placeholder="New service" value={svc.name} onChange={(e) => setSvc({ ...svc, name: e.target.value })} style={{ flex: 1 }} />
          <input type="number" value={svc.durationMin} onChange={(e) => setSvc({ ...svc, durationMin: Number(e.target.value) })} style={{ width: 80 }} />
          <button disabled={!svc.name} onClick={() => run(async () => { await api("/api/services", { body: svc }); setSvc({ name: "", durationMin: 30 }); })}>Add</button>
        </div>
      </div>
      <div className="card">
        <h2>Dentists & hygienists</h2>
        <p className="small muted" style={{ marginTop: 0 }}>Each one can have one patient at a time. No providers = one appointment at a time for the clinic.</p>
        <table><tbody>
          {data.providers.map((p: any) => (
            <tr key={p.id}>
              <td style={{ opacity: p.active ? 1 : 0.5 }}>{p.name}</td>
              <td className="muted">{p.title}</td>
              <td style={{ textAlign: "right" }}><button className="small" onClick={() => run(() => api(`/api/providers/${p.id}`, { method: "PATCH", body: { active: !p.active } }))}>{p.active ? "Deactivate" : "Activate"}</button></td>
            </tr>
          ))}
        </tbody></table>
        <div className="row" style={{ marginTop: 12 }}>
          <input placeholder="Dr. Name" value={prov.name} onChange={(e) => setProv({ ...prov, name: e.target.value })} style={{ flex: 1 }} />
          <input value={prov.title} onChange={(e) => setProv({ ...prov, title: e.target.value })} style={{ width: 120 }} />
          <button disabled={!prov.name} onClick={() => run(async () => { await api("/api/providers", { body: prov }); setProv({ name: "", title: "Dentist" }); })}>Add</button>
        </div>
      </div>
    </div>
  );
}

function Team() {
  const { data, reload } = useApi<any[]>("/api/team");
  const [f, setF] = useState({ name: "", email: "", password: "", role: "CLINIC_STAFF" });
  const [err, setErr] = useState<string | null>(null);
  async function add() {
    setErr(null);
    try { await api("/api/team", { body: f }); setF({ name: "", email: "", password: "", role: "CLINIC_STAFF" }); reload(); } catch (e: any) { setErr(e.message); }
  }
  return (
    <div className="card">
      <ErrorBox error={err} />
      <table>
        <thead><tr><th>Name</th><th>Email</th><th>Role</th><th>2FA</th><th>Last login</th><th></th></tr></thead>
        <tbody>
          {data?.map((u) => (
            <tr key={u.id} style={{ opacity: u.active ? 1 : 0.5 }}>
              <td>{u.name}</td><td>{u.email}</td><td>{u.role === "CLINIC_OWNER" ? "Owner" : "Staff"}</td>
              <td>{u.totpEnabled ? "On" : <span className="badge NO_SHOW">off</span>}</td>
              <td className="muted">{u.lastLoginAt ? fmtDateTime(u.lastLoginAt) : "never"}</td>
              <td style={{ textAlign: "right" }}>
                {u.id !== session.user?.id && <button className="small" onClick={() => api(`/api/team/${u.id}`, { method: "PATCH", body: { active: !u.active } }).then(reload)}>{u.active ? "Disable" : "Enable"}</button>}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <h3 style={{ marginTop: 18 }}>Add a team member</h3>
      <div className="grid k2">
        <div className="field"><label>Name</label><input value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></div>
        <div className="field"><label>Email</label><input value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></div>
        <div className="field"><label>Temporary password (12+ characters)</label><input type="password" value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></div>
        <div className="field"><label>Role</label><select value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}><option value="CLINIC_STAFF">Front desk / staff</option><option value="CLINIC_OWNER">Owner (full access)</option></select></div>
      </div>
      <button className="primary" disabled={!f.name || !f.email || f.password.length < 12} onClick={add}>Add member</button>
    </div>
  );
}

function Audit() {
  const f = useFilters();
  const all = useApi<any[]>("/api/audit-logs");
  const { data } = useApi<any[]>(`/api/audit-logs${f.query ? `?${f.query}` : ""}`);
  if (!data) return <Loading />;
  const actors = [...new Set((all.data ?? []).map((l) => l.actor as string))].sort();
  return (
    <div className="card" style={{ padding: 0 }}>
      <FilterBar values={f.values} onChange={f.set} onClear={f.clear} active={f.active} shown={data.length}
        defs={[{ key: "q", type: "search", label: "Search action, e.g. view patient" }, { key: "actor", type: "select", label: "Everyone", options: actors.map((a) => [a, a]) }]} />
      <table>
        <thead><tr><th>When</th><th>Who</th><th>Action</th><th>Record</th><th>IP</th></tr></thead>
        <tbody>
          {data.map((l) => (
            <tr key={l.id}>
              <td className="muted small" style={{ whiteSpace: "nowrap" }}>{fmtDateTime(l.createdAt)}</td>
              <td>{l.actor}</td>
              <td>{l.action.replace(/_/g, " ").toLowerCase()}</td>
              <td className="small muted">{l.entity ? `${l.entity} ${l.entityId?.slice(-6)}` : ""}</td>
              <td className="small muted">{l.ip ?? ""}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const money = (cents: number) => `$${(cents / 100).toLocaleString("en-US", { minimumFractionDigits: cents % 100 ? 2 : 0 })}`;

function Billing() {
  const { data, error } = useApi<any>("/api/integrations/billing");
  const [err, setErr] = useState<string | null>(null);
  const [plan, setPlan] = useState<string>("GROWTH");
  useEffect(() => { if (data) setPlan(data.current.plan); }, [data]);
  if (!data) return error ? <ErrorBox error={error} /> : <Loading />;
  const u = data.usage;
  const go = async (path: string, body?: unknown) => {
    setErr(null);
    try {
      const r = await api<{ url: string }>(path, { method: "POST", body });
      window.location.href = r.url;
    } catch (e: any) { setErr(e.message); }
  };
  const status: Record<string, string> = {
    TRIAL: "Trial / founding clinic", MANUAL: "Invoiced by Deific Digital", ACTIVE: "Active (card)", PAST_DUE: "Payment failed — update your card", CANCELED: "Canceled — AI is off",
  };
  return (
    <div className="grid k2">
      <div className="card">
        <h2>This month</h2>
        <div className="muted">{data.current.name} plan · {status[data.current.billingStatus] ?? data.current.billingStatus}</div>
        <div style={{ fontSize: 30, fontWeight: 700, margin: "12px 0 4px" }}>{u.minutes.toLocaleString()} <span className="muted" style={{ fontSize: 16 }}>of {u.includedMinutes.toLocaleString()} minutes</span></div>
        <div style={{ height: 10, background: "#e5e7eb", borderRadius: 6, overflow: "hidden" }}>
          <div style={{ width: `${Math.min(100, u.percentUsed)}%`, height: "100%", background: u.percentUsed >= 100 ? "#dc2626" : u.percentUsed >= 80 ? "#f59e0b" : "#2563eb" }} />
        </div>
        {u.overageMinutes > 0 && <p className="small">Extra: {u.overageMinutes} min = {money(u.overageCents)} on your next invoice.</p>}
        <p className="small muted">Minutes count every connected call, rounded up per call. You get an alert at 80%.</p>
        {data.history.length > 0 && (
          <table><thead><tr><th>Month</th><th>Minutes</th><th>Extra</th></tr></thead><tbody>
            {data.history.map((h: any) => <tr key={h.id}><td>{h.period}</td><td>{h.minutes}</td><td>{h.overageCents ? money(h.overageCents) : "—"}</td></tr>)}
          </tbody></table>
        )}
      </div>
      <div className="card">
        <h2>Plan</h2>
        <ErrorBox error={err} />
        {(["STARTER", "GROWTH", "PRO"] as const).map((k) => {
          const p = data.plans[k];
          return (
            <label key={k} className="check" style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "8px 0", borderBottom: "1px solid #eee" }}>
              <input type="radio" name="plan" checked={plan === k} onChange={() => setPlan(k)} />
              <span><b>{p.name}</b> — {money(p.priceCents)}/month · {p.minutes.toLocaleString()} min · {p.maxProviders ?? "unlimited"} dentists
                <div className="small muted">{[p.allHours ? "24/7" : "after-hours + overflow", p.noShowCalls && "no-show rebooking", p.feedback && "feedback calls", p.recall && "recall calls", p.reviewLinks && "Google review requests", p.crm && "CRM", p.pmsSync && "PMS sync", p.spanish && "Spanish", p.maxExtraNumbers && `${p.maxExtraNumbers} extra numbers`, p.prioritySupport && "priority support"].filter(Boolean).join(" · ")}</div>
              </span>
            </label>
          );
        })}
        <div className="row" style={{ marginTop: 12 }}>
          {!data.current.hasCard ? (
            <>
              {data.providers?.razorpay && <button className="primary" onClick={() => go("/api/integrations/billing/razorpay", { plan })}>Subscribe — {money(data.plans[plan].priceCents)}/month</button>}
              {data.providers?.stripe && <button className={data.providers?.razorpay ? "" : "primary"} onClick={() => go("/api/integrations/billing/checkout", { plan, setup: "STANDARD" })}>Pay with Stripe</button>}
              {!data.providers?.razorpay && !data.providers?.stripe && <span className="small muted">Online payment isn&apos;t set up yet — email hello@deificdigital.com for an invoice.</span>}
            </>
          ) : data.current.billingProvider === "stripe"
            ? <button className="primary" onClick={() => go("/api/integrations/billing/portal")}>Manage card & invoices</button>
            : <span className="small muted">Your card subscription is active. Card changes: use the link in your Razorpay email.</span>}
        </div>
        <p className="small muted">Card payments are processed securely by our payment partner (we never see your card number). Monthly, cancel any time. To change plan on an active subscription, email hello@deificdigital.com.</p>
      </div>
    </div>
  );
}

function PracticeSoftware({ providers, services }: { providers: any[]; services: any[] }) {
  const { data, error, reload } = useApi<any>("/api/integrations/pms");
  const [form, setForm] = useState<any>(null);
  const [lists, setLists] = useState<any>(null);
  const [institutions, setInstitutions] = useState<any[] | null>(null);
  const [syncStatus, setSyncStatus] = useState<any>(null);
  const [regInfo, setRegInfo] = useState<{ endpointId: string; secretKey: string | null; targetUrl: string } | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const isSuperAdmin = session.user?.role === "SUPER_ADMIN";

  useEffect(() => {
    if (data) {
      setForm({
        type: data.type,
        customerKey: "",
        clinicNum: data.clinicNum ?? "",
        operatoryNum: data.operatoryNum ?? "",
        providerMap: Object.fromEntries(Object.entries(data.providerMap ?? {}).map(([k, v]) => [k, String(v)])),
        subdomain: data.subdomain ?? "",
        locationId: data.locationId ?? "",
        operatoryId: data.operatoryId ?? "",
        syncEnabled: !!data.syncEnabled,
        serviceMap: { ...(data.serviceMap ?? {}) },
      });
      if (data.masterCache) setLists((prev: any) => prev ?? data.masterCache);
    }
  }, [data]);

  if (!data || !form) return error ? <ErrorBox error={error} /> : <Loading />;
  const run = async (fn: () => Promise<void>) => { setErr(null); setMsg(null); try { await fn(); } catch (e: any) { setErr(e.message); } };

  const buildBody = () => {
    if (form.type === "NEXHEALTH") {
      return {
        type: "NEXHEALTH",
        subdomain: form.subdomain.trim() || null,
        locationId: form.locationId.trim() || null,
        operatoryId: form.operatoryId.trim() || null,
        syncEnabled: !!form.syncEnabled,
        providerMap: Object.fromEntries(Object.entries(form.providerMap).filter(([, v]) => v).map(([k, v]) => [k, String(v)])),
        serviceMap: Object.fromEntries(Object.entries(form.serviceMap).filter(([, v]) => v).map(([k, v]) => [k, String(v)])),
      };
    }
    return {
      type: form.type,
      ...(form.customerKey ? { customerKey: form.customerKey } : {}),
      clinicNum: form.clinicNum ? Number(form.clinicNum) : null,
      operatoryNum: form.operatoryNum ? Number(form.operatoryNum) : null,
      providerMap: Object.fromEntries(Object.entries(form.providerMap).filter(([, v]) => v).map(([k, v]) => [k, Number(v)])),
    };
  };

  const save = () => run(async () => {
    await api("/api/integrations/pms", { method: "PUT", body: buildBody() });
    setMsg("Saved PMS settings."); reload();
  });

  const test = () => run(async () => {
    await api("/api/integrations/pms", { method: "PUT", body: buildBody() });
    const r = await api<any>("/api/integrations/pms/test", { method: "POST" });
    if (!r.ok) throw new Error(r.error);
    setLists(r);
    if (r.syncStatus) setSyncStatus(r.syncStatus);
    if (r.mode === "NEXHEALTH") {
      setMsg(`Connected to NexHealth (${r.syncStatus?.active ? "Synchronizer active" : "Check sync status"}): ${(r.providers ?? []).length} dentists, ${(r.appointmentTypes ?? []).length} types, ${(r.operatories ?? []).length} operatories.`);
    } else {
      setMsg(`Connected: ${r.providers.length} providers, ${r.operatories.length} operatories found.`);
    }
    reload();
  });

  const sync = () => run(async () => {
    await api("/api/integrations/pms", { method: "PUT", body: buildBody() });
    const r = await api<any>("/api/integrations/pms/sync", { method: "POST" });
    if (!r.ok) throw new Error(r.error);
    if (r.mode === "NEXHEALTH") {
      setLists(r.master);
      const wh = r.webhook?.subscribed ? "Webhook subscribed." : `Webhook pending: ${r.webhook?.reason ?? "configure endpoint ID"}`;
      setMsg(`Master cache refreshed (${(r.master?.providers ?? []).length} dentists, ${(r.master?.appointmentTypes ?? []).length} types). ${wh}`);
    } else {
      setMsg(`Synced: ${r.busyAppointments} Open Dental appointments are blocking times.`);
    }
    reload();
  });

  const loadInstitutions = () => run(async () => {
    const r = await api<any>("/api/integrations/pms/nexhealth/institutions");
    if (!r.ok) throw new Error(r.error);
    setInstitutions(r.institutions ?? []);
    setMsg(`Loaded ${(r.institutions ?? []).length} institution(s) from NexHealth portal.`);
  });

  const registerWebhook = () => run(async () => {
    const r = await api<any>("/api/integrations/pms/nexhealth/webhook-register", { method: "POST" });
    if (!r.ok) throw new Error(r.error);
    setRegInfo({ endpointId: r.endpointId, secretKey: r.secretKey, targetUrl: r.targetUrl });
    setMsg(`Registered NexHealth webhook endpoint #${r.endpointId}. Save the secret into .env!`);
    reload();
  });

  if (!data.allowed) return <div className="card">Practice software sync (Open Dental & NexHealth) is included in the Growth and Pro plans.</div>;

  const nexProviders = (lists?.providers ?? []) as Array<{ id: string; name: string }>;
  const nexTypes = (lists?.appointmentTypes ?? []) as Array<{ id: string; name: string; minutes?: number }>;
  const nexOps = (lists?.operatories ?? []) as Array<{ id: string; name: string }>;

  return (
    <div className="card">
      <h2>Practice software (PMS Sync)</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Connect your dental PMS directly (Open Dental eConnector) or via NexHealth (Dentrix, Eaglesoft, Open Dental, Cloud PMS) so the AI checks live openings and writes bookings straight into your calendar.
      </p>
      {msg && <div className="ok">{msg}</div>}
      <ErrorBox error={err ?? data.error} />
      <div className="field" style={{ maxWidth: 420 }}><label>Practice software</label>
        <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value })}>
          <option value="NONE">None (use the built-in calendar only)</option>
          <option value="NEXHEALTH">NexHealth (Dentrix, Eaglesoft, Open Dental, Cloud PMS)</option>
          <option value="OPEN_DENTAL">Open Dental (Direct eConnector)</option>
        </select>
      </div>

      {form.type === "NEXHEALTH" && (
        <>
          {data.nexhealthConfigured === undefined ? (
            <div className="alert" style={{ marginBottom: 12 }}>
              Your API server is still running an older build (missing NexHealth support). Pull latest code on the VPS, build, and restart <code>api</code>.
            </div>
          ) : !data.nexhealthConfigured && (
            <div className="alert" style={{ marginBottom: 12 }}>
              Account-level <code>NEXHEALTH_API_KEY</code> is not set in the API environment yet. Save it in <code>api/.env</code> and restart <code>api</code> before testing live calls.
            </div>
          )}

          {data.usage && (
            <div className="row" style={{ gap: 10, marginBottom: 12, padding: "8px 12px", background: "#f8fafc", borderRadius: 8, border: "1px solid #e2e8f0" }}>
              <span className="small"><b>This month NexHealth usage:</b> {data.usage.apiCalls} API call(s) · {data.usage.webhooks} webhook(s) · {data.usage.failedCalls} error(s) · Est. <b>{money(data.usage.costCents)}</b></span>
            </div>
          )}

          {isSuperAdmin && (
            <div className="row" style={{ marginBottom: 10, gap: 8, flexWrap: "wrap" }}>
              <button type="button" onClick={loadInstitutions} disabled={!data.nexhealthConfigured}>Load institutions from NexHealth portal</button>
              {!data.webhookEndpointConfigured && (
                <button type="button" onClick={registerWebhook} disabled={!data.nexhealthConfigured}>Register webhook endpoint</button>
              )}
            </div>
          )}

          {regInfo && (
            <div className="ok" style={{ marginBottom: 12 }}>
              <b>Webhook endpoint created ({regInfo.targetUrl}):</b><br />
              <code>NEXHEALTH_WEBHOOK_ENDPOINT_ID={regInfo.endpointId}</code><br />
              {regInfo.secretKey && <><code>NEXHEALTH_WEBHOOK_SECRET={regInfo.secretKey}</code> (copy this once into <code>api/.env</code>)</>}
            </div>
          )}

          {institutions && (
            <div className="field" style={{ maxWidth: 520, marginBottom: 12 }}>
              <label>Pick from your NexHealth portal institutions</label>
              <select
                value={form.subdomain && form.locationId ? `${form.subdomain}::${form.locationId}` : ""}
                onChange={(e) => {
                  const [sub, loc] = e.target.value.split("::");
                  if (sub && loc) setForm({ ...form, subdomain: sub, locationId: loc });
                }}
              >
                <option value="">Choose institution location…</option>
                {institutions.flatMap((inst: any) =>
                  (inst.locations?.length ? inst.locations : [{ id: "", name: "No location found" }]).map((loc: any) => (
                    <option key={`${inst.subdomain}-${loc.id}`} value={loc.id ? `${inst.subdomain}::${loc.id}` : ""}>
                      {inst.name} ({inst.subdomain}) — {loc.name} #{loc.id}{inst.status ? ` [${inst.status}]` : ""}
                    </option>
                  )),
                )}
              </select>
            </div>
          )}

          <div className="grid k3">
            <div className="field"><label>NexHealth Subdomain</label><input value={form.subdomain} onChange={(e) => setForm({ ...form, subdomain: e.target.value })} placeholder="e.g. demo_family_dental" /></div>
            <div className="field"><label>NexHealth Location ID</label><input value={form.locationId} onChange={(e) => setForm({ ...form, locationId: e.target.value })} placeholder="e.g. 12345" /></div>
            <div className="field"><label>Default Operatory (optional)</label>
              {nexOps.length > 0 ? (
                <select value={form.operatoryId} onChange={(e) => setForm({ ...form, operatoryId: e.target.value })}>
                  <option value="">Auto from slot</option>
                  {nexOps.map((o) => <option key={o.id} value={o.id}>{o.name} (#{o.id})</option>)}
                </select>
              ) : (
                <input value={form.operatoryId} onChange={(e) => setForm({ ...form, operatoryId: e.target.value })} placeholder="Test to load operatories" />
              )}
            </div>
          </div>

          <div className="field">
            <label className="check">
              <input type="checkbox" checked={!!form.syncEnabled} onChange={(e) => setForm({ ...form, syncEnabled: e.target.checked })} />
              {" "}Enable Live PMS Sync (turn off to use request-only / built-in calendar fallback; turn on after a test booking appears in your PMS)
            </label>
          </div>

          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <button onClick={save}>Save settings</button>
            <button onClick={test} disabled={!form.subdomain || !form.locationId}>Test & Load PMS Data</button>
            <button onClick={sync} disabled={!form.subdomain || !form.locationId}>Refresh Cache & Subscribe Webhook</button>
          </div>

          {syncStatus && (
            <p className="small" style={{ marginTop: 10 }}>
              Synchronizer status: <b>{syncStatus.active ? "Active" : "Waiting / Inactive"}</b>
            </p>
          )}

          <h3 style={{ marginTop: 18 }}>Match your dentists</h3>
          <table><tbody>
            {providers.map((p) => (
              <tr key={p.id}><td style={{ width: 240 }}>{p.name}</td><td>
                {nexProviders.length > 0 ? (
                  <select value={form.providerMap[p.id] ?? ""} onChange={(e) => setForm({ ...form, providerMap: { ...form.providerMap, [p.id]: e.target.value } })}>
                    <option value="">Not linked</option>
                    {nexProviders.map((x) => <option key={x.id} value={x.id}>{x.name} (#{x.id})</option>)}
                  </select>
                ) : (
                  <input value={form.providerMap[p.id] ?? ""} onChange={(e) => setForm({ ...form, providerMap: { ...form.providerMap, [p.id]: e.target.value } })} placeholder="NexHealth Provider ID" style={{ width: 180 }} />
                )}
              </td></tr>
            ))}
          </tbody></table>

          <h3 style={{ marginTop: 18 }}>Match your services (Appointment Types)</h3>
          <table><tbody>
            {services.map((s) => (
              <tr key={s.id}><td style={{ width: 240 }}>{s.name} ({s.durationMin}m)</td><td>
                {nexTypes.length > 0 ? (
                  <select value={form.serviceMap[s.id] ?? ""} onChange={(e) => setForm({ ...form, serviceMap: { ...form.serviceMap, [s.id]: e.target.value } })}>
                    <option value="">Not linked</option>
                    {nexTypes.map((x) => <option key={x.id} value={x.id}>{x.name}{x.minutes ? ` (${x.minutes}m)` : ""} (#{x.id})</option>)}
                  </select>
                ) : (
                  <input value={form.serviceMap[s.id] ?? ""} onChange={(e) => setForm({ ...form, serviceMap: { ...form.serviceMap, [s.id]: e.target.value } })} placeholder="NexHealth Appointment Type ID" style={{ width: 200 }} />
                )}
              </td></tr>
            ))}
          </tbody></table>

          <button className="primary" style={{ marginTop: 14 }} onClick={save}>Save mapping & settings</button>
          <p className="small muted" style={{ marginTop: 8 }}>
            Master cache: {data.lastSyncAt ? fmtDateTime(data.lastSyncAt) : "never"} · Webhook subscription: {data.webhookSubscribedAt ? fmtDateTime(data.webhookSubscribedAt) : "not subscribed yet"}.
          </p>
        </>
      )}

      {form.type === "OPEN_DENTAL" && (
        <>
          <div className="field"><label>Customer API key {data.connected && <span className="small muted">(saved — leave empty to keep it)</span>}</label>
            <input type="password" value={form.customerKey} onChange={(e) => setForm({ ...form, customerKey: e.target.value })} placeholder="From Open Dental: Setup > Advanced Setup > API > Add Key" /></div>
          <div className="row">
            <button onClick={save}>Save key</button>
            <button onClick={test} disabled={!data.connected}>Test connection</button>
            <button onClick={sync} disabled={!data.connected}>Sync now</button>
          </div>
          <div className="grid k2" style={{ marginTop: 14 }}>
            <div className="field"><label>Operatory for AI bookings</label>
              {lists?.operatories ? (
                <select value={form.operatoryNum} onChange={(e) => setForm({ ...form, operatoryNum: e.target.value })}>
                  <option value="">Choose…</option>
                  {lists.operatories.map((o: any) => <option key={o.opNum} value={o.opNum}>{o.name}</option>)}
                </select>
              ) : <input value={form.operatoryNum} onChange={(e) => setForm({ ...form, operatoryNum: e.target.value })} placeholder="Test connection to pick from a list" />}
            </div>
            <div className="field"><label>Open Dental clinic number (multi-location offices only)</label><input value={form.clinicNum} onChange={(e) => setForm({ ...form, clinicNum: e.target.value })} /></div>
          </div>
          <h3>Match your dentists</h3>
          <table><tbody>
            {providers.map((p) => (
              <tr key={p.id}><td style={{ width: 220 }}>{p.name}</td><td>
                {lists?.providers ? (
                  <select value={form.providerMap[p.id] ?? ""} onChange={(e) => setForm({ ...form, providerMap: { ...form.providerMap, [p.id]: e.target.value } })}>
                    <option value="">Not linked</option>
                    {lists.providers.map((x: any) => <option key={x.provNum} value={x.provNum}>{x.name}</option>)}
                  </select>
                ) : <input value={form.providerMap[p.id] ?? ""} onChange={(e) => setForm({ ...form, providerMap: { ...form.providerMap, [p.id]: e.target.value } })} placeholder="ProvNum" style={{ width: 120 }} />}
              </td></tr>
            ))}
          </tbody></table>
          <button className="primary" style={{ marginTop: 12 }} onClick={save}>Save</button>
          <p className="small muted">Last sync: {data.lastSyncAt ? fmtDateTime(data.lastSyncAt) : "never"}. The Open Dental eConnector must be running at the office.</p>
        </>
      )}
      {form.type === "NONE" && data.type !== "NONE" && <button className="primary" onClick={save}>Turn off sync</button>}
    </div>
  );
}

export default function SettingsPage() {
  return <Suspense><Settings /></Suspense>;
}
