"use client";

import { Suspense, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { api, session } from "@/lib/api";

function LoginForm() {
  const router = useRouter();
  const params = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [mfaToken, setMfaToken] = useState<string | null>(null);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(params.get("expired") ? "Your session ended. Please sign in again." : null);
  const [busy, setBusy] = useState(false);

  const done = (t: any) => {
    session.save(t);
    router.replace(t.user.role === "SUPER_ADMIN" ? "/admin" : "/dashboard");
  };

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (!mfaToken) {
        const r = await api("/auth/login", { body: { email, password } });
        if (r.mfaRequired) setMfaToken(r.mfaToken);
        else done(r);
      } else {
        done(await api("/auth/mfa/verify", { body: { mfaToken, code } }));
      }
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  async function demoLogin(demoEmail: string, demoPass: string) {
    setEmail(demoEmail);
    setPassword(demoPass);
    setBusy(true);
    setError(null);
    try {
      const r = await api("/auth/login", { body: { email: demoEmail, password: demoPass } });
      if (r.mfaRequired) setMfaToken(r.mfaToken);
      else done(r);
    } catch (err: any) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const showDemo = process.env.NEXT_PUBLIC_ENABLE_DEMO_LOGIN === "true";
  const demoOwnerEmail = process.env.NEXT_PUBLIC_DEMO_OWNER_EMAIL ?? "";
  const demoOwnerPass = process.env.NEXT_PUBLIC_DEMO_OWNER_PASSWORD ?? "";
  const demoAdminEmail = process.env.NEXT_PUBLIC_DEMO_ADMIN_EMAIL ?? "";
  const demoAdminPass = process.env.NEXT_PUBLIC_DEMO_ADMIN_PASSWORD ?? "";

  return (
    <div className="login-wrap">
      <form className="card login" onSubmit={submit}>
        <div className="row" style={{ gap: 12, marginBottom: 18 }}>
          <div
            style={{
              width: 44,
              height: 44,
              borderRadius: 12,
              background: "#00463c",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              color: "#e6f5c8",
              flexShrink: 0,
            }}
          >
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M7 3c-2.5 0-4 2-4 4.5 0 3 1.5 4.5 2 7.5.4 2.5 1 6 2.5 6s1.6-3 2.2-5c.3-1 .7-1.5 2.3-1.5s2 .5 2.3 1.5c.6 2 .7 5 2.2 5s2.1-3.5 2.5-6c.5-3 2-4.5 2-7.5C21 5 19.5 3 17 3c-2 0-3 1-5 1S9 3 7 3z" />
            </svg>
          </div>
          <div>
            <h1 style={{ fontSize: 22, margin: 0 }}>Dental AI Receptionist</h1>
            <p className="muted small" style={{ margin: "2px 0 0" }}>US Practice Front-Desk &amp; Voice OS</p>
          </div>
        </div>

        {error && <div className="alert">{error}</div>}
        {!mfaToken ? (
          <>
            <div className="field">
              <label>Work email</label>
              <input type="email" autoComplete="username" placeholder="you@clinic.com" value={email} onChange={(e) => setEmail(e.target.value)} required />
            </div>
            <div className="field">
              <label>Password</label>
              <input type="password" autoComplete="current-password" placeholder="Enter your password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </div>
          </>
        ) : (
          <div className="field">
            <label>6-digit code from your authenticator app</label>
            <input inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={code} onChange={(e) => setCode(e.target.value)} autoFocus required />
          </div>
        )}
        <button className="primary" style={{ width: "100%", justifyContent: "center", padding: "10px 14px" }} disabled={busy}>
          {busy ? "Signing in…" : mfaToken ? "Verify code" : "Sign in"}
        </button>

        {!mfaToken && showDemo && (demoOwnerEmail || demoAdminEmail) ? (
          <div style={{ display: "grid", gap: 8, marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--line)" }}>
            <div className="small muted" style={{ fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.4, fontSize: 11 }}>
              Quick Demo Access
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              {demoOwnerEmail && demoOwnerPass ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ justifyContent: "center" }}
                  disabled={busy}
                  onClick={() => demoLogin(demoOwnerEmail, demoOwnerPass)}
                >
                  Demo Clinic
                </button>
              ) : null}
              {demoAdminEmail && demoAdminPass ? (
                <button
                  type="button"
                  className="btn btn-secondary"
                  style={{ justifyContent: "center" }}
                  disabled={busy}
                  onClick={() => demoLogin(demoAdminEmail, demoAdminPass)}
                >
                  Demo Admin
                </button>
              ) : null}
            </div>
          </div>
        ) : null}

        <div className="row" style={{ gap: 6, marginTop: 16, paddingTop: 12, borderTop: "1px solid var(--line-soft)", color: "var(--muted)", fontSize: 11.5 }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" /><path d="M7 11V7a5 5 0 0 1 10 0v4" />
          </svg>
          <span>Contains protected health information. Access is audit-logged.</span>
        </div>
      </form>
    </div>
  );
}

export default function LoginPage() {
  return (
    <Suspense>
      <LoginForm />
    </Suspense>
  );
}
