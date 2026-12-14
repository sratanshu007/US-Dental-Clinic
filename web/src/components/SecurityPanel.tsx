"use client";

import { useState } from "react";
import { api, logout, session } from "@/lib/api";
import { ErrorBox } from "@/components/ui";

export default function SecurityPanel() {
  const [qr, setQr] = useState<{ qrDataUrl: string; secret: string } | null>(null);
  const [code, setCode] = useState("");
  const [mfaPw, setMfaPw] = useState("");
  const [offCode, setOffCode] = useState("");
  const [pw, setPw] = useState({ currentPassword: "", newPassword: "" });
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(!!session.user?.totpEnabled);

  const run = async (fn: () => Promise<void>) => {
    setErr(null);
    setMsg(null);
    try {
      await fn();
    } catch (e: any) {
      setErr(e.message);
    }
  };

  const markUser = (totpEnabled: boolean) => {
    const u = session.user;
    if (u && session.access && session.refresh) {
      session.save({ accessToken: session.access, refreshToken: session.refresh, user: { ...u, totpEnabled } });
    }
    setEnabled(totpEnabled);
  };

  return (
    <div className="grid k2">
      <div className="card">
        <h2>Two-step login (2FA)</h2>
        {msg && <div className="ok">{msg}</div>}
        <ErrorBox error={err} />
        <p className="muted">Required for super admins and strongly recommended for everyone. Use Google Authenticator, Microsoft Authenticator or Authy.</p>
        {enabled && !qr && (
          <>
            <p><span className="badge SHOWED">On</span></p>
            <div className="field"><label>To turn it off: your password</label><input type="password" value={mfaPw} onChange={(e) => setMfaPw(e.target.value)} autoComplete="current-password" /></div>
            <div className="row">
              <input placeholder="6-digit code" value={offCode} onChange={(e) => setOffCode(e.target.value)} style={{ width: 160 }} inputMode="numeric" />
              <button onClick={() => run(async () => { await api("/auth/mfa/disable", { body: { password: mfaPw, code: offCode } }); markUser(false); setMsg("2FA is off. You were signed out on all devices."); setTimeout(() => logout(), 1500); })}>Turn off 2FA</button>
            </div>
          </>
        )}
        {!enabled && !qr && (
          <>
            <div className="field"><label>Confirm your password</label><input type="password" value={mfaPw} onChange={(e) => setMfaPw(e.target.value)} autoComplete="current-password" /></div>
            <button className="primary" disabled={!mfaPw} onClick={() => run(async () => { setQr(await api("/auth/mfa/setup", { body: { password: mfaPw } })); setMfaPw(""); })}>Turn on 2FA</button>
          </>
        )}
        {qr && (
          <>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={qr.qrDataUrl} alt="2FA QR code" width={180} height={180} />
            <p className="small muted">Can&apos;t scan? Enter this key: <code>{qr.secret}</code></p>
            <div className="row">
              <input placeholder="6-digit code" value={code} onChange={(e) => setCode(e.target.value)} style={{ width: 160 }} inputMode="numeric" />
              <button className="primary" onClick={() => run(async () => { await api("/auth/mfa/enable", { body: { code } }); setQr(null); markUser(true); setMsg("2FA is on. You'll need a code next time you sign in."); })}>Confirm</button>
            </div>
          </>
        )}
      </div>
      <div className="card">
        <h2>Change password</h2>
        <div className="field"><label>Current password</label><input type="password" autoComplete="current-password" value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} /></div>
        <div className="field"><label>New password (12+ characters; a short phrase works well)</label><input type="password" autoComplete="new-password" value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} /></div>
        <button className="primary" disabled={pw.newPassword.length < 12} onClick={() => run(async () => {
          const r = await api<any>("/auth/change-password", { body: pw });
          if (r.accessToken) session.save(r);
          setPw({ currentPassword: "", newPassword: "" });
          setMsg("Password changed. All other devices were signed out.");
        })}>Change password</button>
        <h3 style={{ marginTop: 24 }}>Lost a phone or laptop?</h3>
        <button onClick={() => run(async () => { await api("/auth/logout-all", { method: "POST" }); session.clear(); window.location.href = "/login"; })}>Sign out on all devices</button>
      </div>
    </div>
  );
}
