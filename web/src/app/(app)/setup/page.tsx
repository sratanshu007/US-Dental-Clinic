"use client";

import Link from "next/link";
import { useState } from "react";
import { api, fmtPhone, session } from "@/lib/api";
import PatientImport from "@/components/PatientImport";
import { ErrorBox, Loading, useApi } from "@/components/ui";

const money = (c: number) => "$" + (c / 100).toLocaleString("en-US");

/** Setup wizard: everything a new clinic does once, in order, with live status. */
export default function Setup() {
  const { data, error, reload } = useApi<any>("/api/setup");
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const isOwner = session.user?.role !== "CLINIC_STAFF";
  if (!data) return error ? <ErrorBox error={error} /> : <Loading />;
  if (!isOwner) return <div className="card">Setup is done by the clinic owner.</div>;

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    setErr(null); setMsg(null);
    try { await fn(); if (ok) setMsg(ok); reload(); } catch (e: any) { setErr(e.message); }
  };
  const mark = (step: string, done: boolean) => run(() => api("/api/setup", { method: "PATCH", body: { step, done } }));
  const current = open ?? data.steps.find((s: any) => !s.done)?.key ?? null;
  const pct = Math.round((data.doneCount / data.steps.length) * 100);

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Set up your AI receptionist</h1>
          <div className="muted">{data.doneCount} of {data.steps.length} steps done · about 20 minutes in total · {data.plan.name} plan ({money(data.plan.priceCents)}/month, {data.plan.minutes.toLocaleString()} min)</div>
        </div>
        {data.completedAt ? <span className="badge SHOWED">Setup complete</span> : (
          <button className="primary" disabled={!data.canComplete} title={data.canComplete ? "" : "Finish the required steps first"}
            onClick={() => run(() => api("/api/setup/complete", { method: "POST" }), "🎉 You're live. The AI is answering your calls.")}>Finish setup</button>
        )}
      </div>
      <div style={{ height: 8, background: "#e5e7eb", borderRadius: 6, overflow: "hidden", marginBottom: 14 }}>
        <div style={{ width: `${pct}%`, height: "100%", background: "#16a34a" }} />
      </div>
      <ErrorBox error={err} />
      {msg && <div className="card" style={{ marginBottom: 12, borderColor: "#16a34a" }}>{msg}</div>}

      {data.steps.map((s: any, i: number) => (
        <div key={s.key} className="card" style={{ marginBottom: 10 }}>
          <div className="row" style={{ justifyContent: "space-between", cursor: "pointer" }} onClick={() => setOpen(current === s.key ? "" : s.key)}>
            <div className="row" style={{ gap: 10 }}>
              <span style={{ width: 26, height: 26, borderRadius: 13, display: "inline-flex", alignItems: "center", justifyContent: "center", background: s.done ? "#16a34a" : "#e5e7eb", color: s.done ? "#fff" : "#374151", fontWeight: 700, fontSize: 13 }}>{s.done ? "✓" : i + 1}</span>
              <b>{s.title}</b>{!s.required && <span className="small muted">optional</span>}
            </div>
            <span className="small muted">{s.done ? "Done" : current === s.key ? "" : "Open"}</span>
          </div>
          {current === s.key && <div style={{ marginTop: 12 }}><StepBody s={s} data={data} mark={mark} run={run} /></div>}
        </div>
      ))}
    </>
  );
}

function StepBody({ s, data, mark, run }: { s: any; data: any; mark: (k: string, d: boolean) => void; run: (fn: () => Promise<unknown>, ok?: string) => void }) {
  const f = data.plan.features;
  const go = (tab: string, label: string) => <Link className="btn primary" href={`/settings?tab=${tab}`}>{label}</Link>;
  const manualDone = (label = "Mark as done") => s.done
    ? <button className="small" onClick={() => mark(s.key, false)}>Mark as not done</button>
    : <button className="primary" onClick={() => mark(s.key, true)}>{label}</button>;

  switch (s.key) {
    case "details":
      return <><p>Clinic name, address and the <b>staff transfer number</b> (where the AI sends emergencies and callers who ask for a person).</p>{go("clinic", "Open clinic details")}</>;
    case "hours":
      return <><p>The AI only offers times inside these hours, in your clinic&apos;s time zone.</p>{go("hours", "Set opening hours")}</>;
    case "team":
      return <><p>Add each dentist/hygienist and the services patients can book (cleaning, exam, emergency…) with their length.</p>{go("team", "Add dentists & services")}</>;
    case "knowledge":
      return <><p>Insurance you accept, booking rules and FAQs (parking, new-patient offer). The AI never makes these up — it only says what you write.</p>{go("clinic", "Add AI knowledge")}</>;
    case "followups":
      return (
        <>
          <ul className="small">
            <li>Reminder texts and booking confirmations — all plans</li>
            <li>No-show rebooking calls and feedback calls — {f.noShowCalls ? "✅ included" : "🔒 Growth plan"}</li>
            <li>Recall calls (patients due for a cleaning) — {f.recall ? "✅ included" : "🔒 Growth plan"}</li>
            <li>Google review requests — {f.reviewLinks ? "✅ included" : "🔒 Growth plan"}</li>
            <li>Spanish-speaking AI — {f.spanish ? "✅ included" : "🔒 Pro plan"}</li>
          </ul>
          <div className="row">{go("followups", "Choose follow-ups")} {manualDone("I've set these")}</div>
        </>
      );
    case "patients":
      return <><PatientImport onDone={() => mark("patients", true)} /><div style={{ marginTop: 8 }}>{!s.done && <button className="small" onClick={() => mark("patients", true)}>Skip for now</button>}</div></>;
    case "forwarding":
      return (
        <>
          <p>Your AI number is <b>{fmtPhone(data.aiPhoneNumber)}</b>. Keep your existing clinic number — just forward calls to it. Pick one:</p>
          <ul className="small">
            <li><b>All calls (24/7 AI):</b> on most office phones dial <code>*72</code> then the AI number. Turn off with <code>*73</code>.</li>
            <li><b>Only when nobody answers / line busy (overflow):</b> dial <code>*92</code> (no answer) and <code>*90</code> (busy) then the AI number — codes vary by carrier.</li>
            <li><b>VoIP systems</b> (RingCentral, Weave, Mango, Nextiva, 8x8): set &quot;forward / ring group fallback&quot; to the AI number in the admin portal, or ask their support.</li>
            <li><b>After hours only:</b> most VoIP systems have a schedule rule — forward to the AI number outside your opening hours.</li>
          </ul>
          <p className="small muted">Not sure? Email hello@deificdigital.com with your phone provider&apos;s name and we&apos;ll do it with you on a call.</p>
          {manualDone("Calls are forwarded")}
        </>
      );
    case "testCall":
      return (
        <>
          <p>Call your clinic number from a cell phone and book a test appointment as a patient. Then check it shows in <Link href="/appointments">Appointments</Link> and the call in <Link href="/calls">Calls</Link>. Try: &quot;Do you take Delta Dental?&quot;, &quot;I have a toothache&quot;, &quot;Can I talk to someone?&quot;{f.spanish ? " and a few words in Spanish" : ""}.</p>
          <p className="small muted">This step ticks itself after the first call reaches the AI.</p>
          {!s.done && <button className="small" onClick={() => mark("testCall", true)}>I made a test call</button>}
        </>
      );
    case "tenDlc":
      return <TenDlc data={data} run={run} />;
    case "billing":
      return <><p>{data.plan.name} — {money(data.plan.priceCents)}/month, {data.plan.minutes.toLocaleString()} minutes included. Monthly, cancel any time.</p>{go("plan", s.done ? "View plan & billing" : "Choose plan & pay")}</>;
    default:
      return null;
  }
}

function TenDlc({ data, run }: { data: any; run: (fn: () => Promise<unknown>, ok?: string) => void }) {
  const t = data.tenDlc ?? {};
  const [v, setV] = useState({ legalName: t.legalName ?? "", ein: t.ein ?? "", address: t.address ?? "", website: t.website ?? "", contactName: t.contactName ?? "", contactEmail: t.contactEmail ?? "", contactPhone: t.contactPhone ?? "" });
  const field = (k: keyof typeof v, label: string, ph = "") => (
    <div className="field"><label>{label}</label><input value={v[k]} placeholder={ph} onChange={(e) => setV({ ...v, [k]: e.target.value })} /></div>
  );
  return (
    <>
      <p>US carriers require every business that texts patients to be registered (called <b>10DLC</b>). We register your clinic for you — it takes 1–3 weeks. Until then the AI still answers and books calls; only texts wait.</p>
      {t.submittedAt && <p className="small">✅ Sent on {new Date(t.submittedAt).toLocaleDateString()}. We&apos;ll email you when carriers approve it.</p>}
      <div className="grid k2">
        {field("legalName", "Legal business name (exactly as on IRS documents)", "Bright Smiles Dental PLLC")}
        {field("ein", "EIN (federal tax ID)", "12-3456789")}
        {field("address", "Business address", "123 Main St, San Antonio, TX 78205")}
        {field("website", "Website", "https://brightsmiles.com")}
        {field("contactName", "Contact person")}
        {field("contactEmail", "Contact email")}
        {field("contactPhone", "Contact phone", "(210) 555-0100")}
      </div>
      <p className="small muted">Your website needs a privacy policy that says phone numbers aren&apos;t shared for marketing — carriers check this.</p>
      <button className="primary" onClick={() => run(() => api("/api/setup/10dlc", { body: v }), "Texting registration details sent.")}>{t.submittedAt ? "Update details" : "Send details"}</button>
    </>
  );
}
