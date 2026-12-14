"use client";

import Link from "next/link";
import SecurityPanel from "@/components/SecurityPanel";
import { session } from "@/lib/api";

export default function SecurityPage() {
  return (
    <>
      <div className="page-head">
        <div>
          <h1>Security</h1>
          <div className="muted">Two-step login (2FA) and password settings.</div>
        </div>
        {session.user?.role === "SUPER_ADMIN" && (
          <Link className="btn" href="/admin">← All clinics</Link>
        )}
      </div>
      <SecurityPanel />
    </>
  );
}
