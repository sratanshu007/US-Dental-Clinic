"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { api, fmtDate, fmtPhone, session } from "@/lib/api";
import { emailError, mapClinicApiErrors, passwordError, US_TIMEZONES, usPhoneError } from "@/lib/validate";
import { ErrorBox, Field, Loading, Modal, useApi } from "@/components/ui";

type ClinicForm = {
  name: string;
  aiPhoneNumber: string;
  timezone: string;
  address: string;
  transferNumber: string;
  ownerName: string;
  ownerEmail: string;
  ownerPassword: string;
  plan: string;
  billingStatus: string;
  pmsType: string;
  pmsSubdomain: string;
  pmsLocationId: string;
};

type FormErrors = Partial<Record<keyof ClinicForm, string>>;

const CLINIC_API_PATH_MAP: Record<string, keyof ClinicForm> = {
  name: "name",
  aiPhoneNumber: "aiPhoneNumber",
  timezone: "timezone",
  address: "address",
  transferNumber: "transferNumber",
  "owner.name": "ownerName",
  "owner.email": "ownerEmail",
  "owner.password": "ownerPassword",
  plan: "plan",
  billingStatus: "billingStatus",
  pmsType: "pmsType",
  pmsSubdomain: "pmsSubdomain",
  pmsLocationId: "pmsLocationId",
};

function validateClinicForm(f: ClinicForm): FormErrors {
  const errs: FormErrors = {};
  if (f.name.trim().length < 2) errs.name = "Clinic name must be at least 2 characters";

  const aiPhoneErr = usPhoneError(f.aiPhoneNumber, true, "Plivo AI number");
  if (aiPhoneErr) errs.aiPhoneNumber = aiPhoneErr;

  if (!US_TIMEZONES.includes(f.timezone)) errs.timezone = "Choose a valid US time zone";

  const transferErr = usPhoneError(f.transferNumber, false, "Staff transfer number");
  if (transferErr) errs.transferNumber = transferErr;

  if (f.ownerName.trim().length < 2) errs.ownerName = "Owner full name is required (min 2 chars)";

  const emErr = emailError(f.ownerEmail, true);
  if (emErr) errs.ownerEmail = emErr;

  const pwErr = passwordError(f.ownerPassword, { email: f.ownerEmail, name: f.ownerName });
  if (pwErr) errs.ownerPassword = pwErr;

  if (f.pmsType === "NEXHEALTH") {
    if (!f.pmsSubdomain.trim()) errs.pmsSubdomain = "NexHealth subdomain is required";
    if (!f.pmsLocationId.trim()) errs.pmsLocationId = "NexHealth Location ID is required";
  }
  return errs;
}

export default function Admin() {
  const router = useRouter();
  const { data, error, loading, reload } = useApi<any[]>("/admin/clinics");
  const [show, setShow] = useState(false);

  if (session.user && session.user.role !== "SUPER_ADMIN") {
    router.replace("/dashboard");
    return null;
  }

  const open = (id: string) => {
    session.setClinic(id);
    router.push("/dashboard");
  };

  const totals = (data ?? []).reduce(
    (t, c) => ({
      calls: t.calls + c.thisMonth.calls,
      minutes: t.minutes + c.thisMonth.minutes,
      bookings: t.bookings + c.thisMonth.aiBookings,
    }),
    { calls: 0, minutes: 0, bookings: 0 },
  );

  return (
    <>
      <div className="page-head">
        <div>
          <h1>All clinics</h1>
          <div className="muted">Deific Digital super admin. Open any clinic to view its live front-desk dashboard.</div>
        </div>
        <button className="primary" onClick={() => setShow(true)}>+ Add clinic</button>
      </div>
      <div className="grid k4" style={{ marginBottom: 16 }}>
        <div className="card stat accent-teal"><div className="label">Clinics</div><div className="value">{data?.length ?? 0}</div></div>
        <div className="card stat accent-blue"><div className="label">Calls this month</div><div className="value">{totals.calls}</div></div>
        <div className="card stat accent-teal"><div className="label">Minutes this month</div><div className="value">{totals.minutes}</div><div className="hint">Plivo / voice usage</div></div>
        <div className="card stat accent-green"><div className="label">AI bookings this month</div><div className="value">{totals.bookings}</div></div>
      </div>
      <ErrorBox error={error} />
      {error && /two-factor/i.test(error) && (
        <div style={{ marginBottom: 12 }}>
          <Link className="btn primary" href="/settings/security">Turn on 2FA now →</Link>
        </div>
      )}
      <div className="card" style={{ padding: 0, overflow: "hidden" }}>
        {loading && !data ? <Loading /> : !data?.length ? <div className="empty">No clinics yet. Click <b>+ Add clinic</b> to onboard your first practice.</div> : (
          <div style={{ overflowX: "auto" }}>
            <table>
              <thead><tr><th>Clinic</th><th>AI number</th><th>Status</th><th>Plan</th><th>Billing</th><th>Calls</th><th>Minutes</th><th>AI bookings</th><th>Since</th><th></th></tr></thead>
              <tbody>
                {data.map((c) => (
                  <tr key={c.id}>
                    <td><b>{c.name}</b><div className="small muted">{c.timezone}</div></td>
                    <td className="num">{fmtPhone(c.aiPhoneNumber)}</td>
                    <td>{!c.active ? <span className="badge NO_SHOW">inactive</span> : c.aiEnabled ? <span className="badge SHOWED">AI on</span> : <span className="badge CANCELLED">AI paused</span>}</td>
                    <td>
                      <select value={c.plan} onChange={(e) => api(`/admin/clinics/${c.id}`, { method: "PATCH", body: { plan: e.target.value } }).then(reload)}>
                        <option value="STARTER">Starter</option><option value="GROWTH">Growth</option><option value="PRO">Pro</option>
                      </select>
                    </td>
                    <td>
                      <select value={c.billingStatus} onChange={(e) => api(`/admin/clinics/${c.id}`, { method: "PATCH", body: { billingStatus: e.target.value } }).then(reload)}>
                        {["TRIAL", "MANUAL", "ACTIVE", "PAST_DUE", "CANCELED"].map((b) => <option key={b} value={b}>{b.replace("_", " ").toLowerCase()}</option>)}
                      </select>
                      {c.pmsType !== "NONE" && (
                        <div className="small muted">
                          PMS: {c.pmsType === "NEXHEALTH" ? `NexHealth${c.pmsSyncEnabled ? " (live)" : " (setup)"}` : "Open Dental"}
                        </div>
                      )}
                      {c.pmsSyncError && <div className="small" style={{ color: "var(--red)" }} title={c.pmsSyncError}>PMS sync error</div>}
                    </td>
                    <td className="num">{c.thisMonth.calls}</td>
                    <td className="num">{c.thisMonth.minutes}</td>
                    <td className="num">{c.thisMonth.aiBookings}</td>
                    <td className="muted num">{fmtDate(c.createdAt)}</td>
                    <td style={{ textAlign: "right", whiteSpace: "nowrap" }}>
                      <button className="small" onClick={() => api(`/admin/clinics/${c.id}`, { method: "PATCH", body: { active: !c.active } }).then(reload)}>{c.active ? "Deactivate" : "Activate"}</button>{" "}
                      <button className="small primary" onClick={() => open(c.id)}>Open</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
      {show && <NewClinic onClose={() => setShow(false)} onDone={() => { setShow(false); reload(); }} />}
    </>
  );
}

function NewClinic({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [f, setF] = useState<ClinicForm>({
    name: "",
    aiPhoneNumber: "",
    timezone: "America/Chicago",
    address: "",
    transferNumber: "",
    ownerName: "",
    ownerEmail: "",
    ownerPassword: "",
    plan: "GROWTH",
    billingStatus: "TRIAL",
    pmsType: "NONE",
    pmsSubdomain: "",
    pmsLocationId: "",
  });
  const [touched, setTouched] = useState<Partial<Record<keyof ClinicForm, boolean>>>({});
  const [submitted, setSubmitted] = useState(false);
  const [serverFieldErrs, setServerFieldErrs] = useState<FormErrors>({});
  const [showPw, setShowPw] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [insts, setInsts] = useState<any[] | null>(null);

  const clientErrs = validateClinicForm(f);

  // Instant validation while typing non-empty values, plus empty-required checks on blur/submit
  const fieldErr = (k: keyof ClinicForm) => {
    if (serverFieldErrs[k]) return serverFieldErrs[k];
    const hasValue = String(f[k] ?? "").length > 0;
    if (hasValue || touched[k] || submitted) return clientErrs[k];
    return undefined;
  };

  const set = (k: keyof ClinicForm) => (e: any) => {
    const val = e.target.value;
    setF((prev) => ({ ...prev, [k]: val }));
    if (serverFieldErrs[k]) {
      setServerFieldErrs((prev) => {
        const next = { ...prev };
        delete next[k];
        return next;
      });
    }
  };
  const touch = (k: keyof ClinicForm) => () => setTouched((prev) => ({ ...prev, [k]: true }));

  async function loadNex() {
    setErr(null);
    try {
      const r = await api<any>("/admin/nexhealth/institutions");
      if (!r.ok) throw new Error(r.error);
      setInsts(r.institutions ?? []);
    } catch (e: any) {
      setErr(e.message);
    }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    setSubmitted(true);
    setErr(null);
    setServerFieldErrs({});

    const validationErrs = validateClinicForm(f);
    const badCount = Object.keys(validationErrs).length;
    if (badCount > 0) {
      setErr(`Please fix the ${badCount} highlighted ${badCount === 1 ? "field" : "fields"} in red below before creating the clinic.`);
      setTimeout(() => {
        const el = document.querySelector<HTMLElement>(".modal .field.invalid input, .modal .field.invalid select");
        el?.focus();
        el?.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 0);
      return;
    }

    setBusy(true);
    try {
      await api("/admin/clinics", {
        body: {
          name: f.name.trim(),
          aiPhoneNumber: f.aiPhoneNumber.trim(),
          timezone: f.timezone,
          address: f.address.trim() || undefined,
          transferNumber: f.transferNumber.trim() || undefined,
          owner: {
            name: f.ownerName.trim(),
            email: f.ownerEmail.trim(),
            password: f.ownerPassword,
          },
          plan: f.plan,
          billingStatus: f.billingStatus,
          pmsType: f.pmsType,
          ...(f.pmsType === "NEXHEALTH"
            ? { pmsSubdomain: f.pmsSubdomain.trim() || undefined, pmsLocationId: f.pmsLocationId.trim() || undefined }
            : {}),
        },
      });
      onDone();
    } catch (ex: any) {
      const mapped = mapClinicApiErrors(ex, CLINIC_API_PATH_MAP) as FormErrors;
      if (Object.keys(mapped).length > 0) {
        setServerFieldErrs(mapped);
      }
      setErr(ex.message || "Could not create clinic");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="Add clinic" onClose={onClose}>
      <ErrorBox error={err} />
      <p className="small muted" style={{ marginTop: 0, marginBottom: 12 }}>
        Before going live: buy the Plivo number, point it to the voice agent, and sign a BAA with the clinic.
      </p>
      <form onSubmit={save} noValidate>
        <Field label="Clinic name *" error={fieldErr("name")}>
          <input value={f.name} onChange={set("name")} onBlur={touch("name")} placeholder="e.g. Brightside Family Dental" />
        </Field>
        <div className="grid k2" style={{ gap: 12 }}>
          <Field
            label="Plivo AI number *"
            error={fieldErr("aiPhoneNumber")}
            hint={f.aiPhoneNumber && !fieldErr("aiPhoneNumber") ? "Valid 10-digit US number" : "10-digit US number, e.g. (210) 555-0100"}
          >
            <input value={f.aiPhoneNumber} onChange={set("aiPhoneNumber")} onBlur={touch("aiPhoneNumber")} placeholder="+1 210 555 0100" />
          </Field>
          <Field label="Time zone *" error={fieldErr("timezone")}>
            <select value={f.timezone} onChange={set("timezone")} onBlur={touch("timezone")}>
              {US_TIMEZONES.map((z) => <option key={z}>{z}</option>)}
            </select>
          </Field>
          <Field label="Address" error={fieldErr("address")}>
            <input value={f.address} onChange={set("address")} onBlur={touch("address")} placeholder="123 Main St, Austin, TX" />
          </Field>
          <Field label="Staff transfer number" error={fieldErr("transferNumber")} hint="Optional: 10-digit US number">
            <input value={f.transferNumber} onChange={set("transferNumber")} onBlur={touch("transferNumber")} placeholder="(210) 555-0199" />
          </Field>
        </div>

        <h3 style={{ marginTop: 10, marginBottom: 8 }}>Clinic owner login</h3>
        <div className="grid k2" style={{ gap: 12 }}>
          <Field label="Owner name *" error={fieldErr("ownerName")}>
            <input value={f.ownerName} onChange={set("ownerName")} onBlur={touch("ownerName")} placeholder="Dr. Maria Lopez" />
          </Field>
          <Field label="Owner work email *" error={fieldErr("ownerEmail")}>
            <input type="email" value={f.ownerEmail} onChange={set("ownerEmail")} onBlur={touch("ownerEmail")} placeholder="owner@clinic.com" />
          </Field>
        </div>
        <Field
          label="Temporary password (12+ characters) *"
          error={fieldErr("ownerPassword")}
          hint="At least 12 characters and 6 unique characters; avoid owner name/email."
        >
          <div style={{ display: "flex", gap: 6 }}>
            <input
              type={showPw ? "text" : "password"}
              value={f.ownerPassword}
              onChange={set("ownerPassword")}
              onBlur={touch("ownerPassword")}
              placeholder="Minimum 12 characters"
            />
            <button type="button" className="small" onClick={() => setShowPw((v) => !v)}>
              {showPw ? "Hide" : "Show"}
            </button>
          </div>
        </Field>

        <div className="grid k2" style={{ gap: 12 }}>
          <Field label="Plan" error={fieldErr("plan")}>
            <select value={f.plan} onChange={set("plan")}>
              <option value="STARTER">Starter — $499/mo, 1,500 min</option>
              <option value="GROWTH">Growth — $799/mo, 3,000 min</option>
              <option value="PRO">Pro — $1,099/mo, 6,000 min</option>
            </select>
          </Field>
          <Field label="Billing" error={fieldErr("billingStatus")}>
            <select value={f.billingStatus} onChange={set("billingStatus")}>
              <option value="TRIAL">Trial / founding (free setup)</option>
              <option value="MANUAL">Manual invoice</option>
              <option value="ACTIVE">Active (paid)</option>
            </select>
          </Field>
        </div>

        <Field label="Practice software (optional)" error={fieldErr("pmsType")}>
          <div className="row" style={{ gap: 8 }}>
            <select value={f.pmsType} onChange={set("pmsType")} style={{ flex: 1 }}>
              <option value="NONE">None (built-in calendar)</option>
              <option value="NEXHEALTH">NexHealth (Dentrix, Eaglesoft, Open Dental, Cloud)</option>
              <option value="OPEN_DENTAL">Open Dental (Direct eConnector)</option>
            </select>
            {f.pmsType === "NEXHEALTH" && <button type="button" onClick={loadNex}>Load Portal List</button>}
          </div>
        </Field>

        {f.pmsType === "NEXHEALTH" && (
          <>
            {insts && (
              <div className="field">
                <label>Pick NexHealth institution location</label>
                <select
                  value={f.pmsSubdomain && f.pmsLocationId ? `${f.pmsSubdomain}::${f.pmsLocationId}` : ""}
                  onChange={(e) => {
                    const [sub, loc] = e.target.value.split("::");
                    if (sub && loc) {
                      setF({ ...f, pmsSubdomain: sub, pmsLocationId: loc });
                      setServerFieldErrs((prev) => {
                        const n = { ...prev };
                        delete n.pmsSubdomain;
                        delete n.pmsLocationId;
                        return n;
                      });
                    }
                  }}
                >
                  <option value="">Choose…</option>
                  {insts.flatMap((inst: any) =>
                    (inst.locations?.length ? inst.locations : []).map((loc: any) => (
                      <option key={`${inst.subdomain}-${loc.id}`} value={`${inst.subdomain}::${loc.id}`}>
                        {inst.name} ({inst.subdomain}) — {loc.name} #{loc.id}
                      </option>
                    )),
                  )}
                </select>
              </div>
            )}
            <div className="grid k2" style={{ gap: 12 }}>
              <Field label="NexHealth Subdomain *" error={fieldErr("pmsSubdomain")}>
                <input value={f.pmsSubdomain} onChange={set("pmsSubdomain")} onBlur={touch("pmsSubdomain")} placeholder="e.g. demo_dental" />
              </Field>
              <Field label="NexHealth Location ID *" error={fieldErr("pmsLocationId")}>
                <input value={f.pmsLocationId} onChange={set("pmsLocationId")} onBlur={touch("pmsLocationId")} placeholder="e.g. 12345" />
              </Field>
            </div>
          </>
        )}

        <div className="row" style={{ justifyContent: "flex-end", marginTop: 12, paddingTop: 12, borderTop: "1px solid var(--line-soft)" }}>
          <button type="button" onClick={onClose}>Cancel</button>
          <button type="submit" className="primary" disabled={busy}>
            {busy ? "Creating…" : "Create clinic"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
