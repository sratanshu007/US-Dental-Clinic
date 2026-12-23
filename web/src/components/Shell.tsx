"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { api, logout, session, type SessionUser } from "@/lib/api";
import { Avatar } from "@/components/ui";

const IDLE_MINUTES = 15; // HIPAA: automatic logoff

function NavIcon({ href }: { href: string }) {
  const p = { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  switch (href) {
    case "/dashboard":
      return <svg {...p}><rect x="3" y="3" width="7" height="9" rx="1.5" /><rect x="14" y="3" width="7" height="5" rx="1.5" /><rect x="14" y="12" width="7" height="9" rx="1.5" /><rect x="3" y="16" width="7" height="5" rx="1.5" /></svg>;
    case "/setup":
      return <svg {...p}><path d="M9 11l3 3L22 4" /><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11" /></svg>;
    case "/appointments":
      return <svg {...p}><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>;
    case "/slots":
      return <svg {...p}><circle cx="12" cy="12" r="9" /><polyline points="12 7 12 12 15 14" /></svg>;
    case "/messages":
      return <svg {...p}><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /></svg>;
    case "/patients":
      return <svg {...p}><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" /><circle cx="9" cy="7" r="4" /><path d="M23 21v-2a4 4 0 0 0-3-3.87" /><path d="M16 3.13a4 4 0 0 1 0 7.75" /></svg>;
    case "/crm":
      return <svg {...p}><path d="M4 6h16" /><path d="M4 12h10" /><path d="M4 18h14" /><circle cx="18" cy="12" r="2" /></svg>;
    case "/calls":
      return <svg {...p}><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" /></svg>;
    case "/feedback":
      return <svg {...p}><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" /></svg>;
    case "/reports":
      return <svg {...p}><line x1="18" y1="20" x2="18" y2="10" /><line x1="12" y1="20" x2="12" y2="4" /><line x1="6" y1="20" x2="6" y2="14" /></svg>;
    case "/notifications":
      return <svg {...p}><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" /><path d="M13.73 21a2 2 0 0 1-3.46 0" /></svg>;
    case "/settings":
      return <svg {...p}><circle cx="12" cy="12" r="3" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" /></svg>;
    case "/admin":
      return <svg {...p}><path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" /><polyline points="9 22 9 12 15 12 15 22" /></svg>;
    default:
      return <svg {...p}><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" /></svg>;
  }
}

type NavItem = { href: string; label: string; badge?: boolean; crm?: boolean };
const NAV_GROUPS: { title: string; items: NavItem[] }[] = [
  {
    title: "Front desk",
    items: [
      { href: "/dashboard", label: "Dashboard" },
      { href: "/appointments", label: "Appointments" },
      { href: "/slots", label: "Slots" },
      { href: "/calls", label: "Calls" },
    ],
  },
  {
    title: "Patients & follow-up",
    items: [
      { href: "/patients", label: "Patients" },
      { href: "/crm", label: "CRM", crm: true },
      { href: "/feedback", label: "Feedback" },
    ],
  },
  {
    title: "Practice",
    items: [
      { href: "/reports", label: "Daily report" },
      { href: "/notifications", label: "Notifications", badge: true },
      { href: "/setup", label: "Setup" },
      { href: "/settings", label: "Settings" },
    ],
  },
];

export default function Shell({ children }: { children: React.ReactNode }) {
  const path = usePathname();
  const router = useRouter();
  const [user, setUser] = useState<SessionUser | null>(null);
  const [clinicName, setClinicName] = useState("");
  const [unread, setUnread] = useState(0);
  const [crmBadge, setCrmBadge] = useState(0);
  const [navOpen, setNavOpen] = useState(false);
  const [plan, setPlan] = useState<{ name: string; billingStatus: string; features: Record<string, boolean> } | null>(null);

  useEffect(() => {
    setNavOpen(false);
  }, [path]);

  useEffect(() => {
    if (!navOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setNavOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [navOpen]);

  useEffect(() => {
    const u = session.user;
    if (!u) {
      router.replace("/login");
      return;
    }
    setUser(u);
    if (u.role === "SUPER_ADMIN" && !session.clinicId && path !== "/admin" && !path.startsWith("/settings/security") && path !== "/settings") {
      router.replace("/admin");
      return;
    }
  }, [path, router]);

  useEffect(() => {
    const u = session.user;
    if (!u) return;
    if (u.role !== "SUPER_ADMIN" || session.clinicId) {
      api("/api/dashboard")
        .then((d) => {
          setClinicName(d.clinic.name);
          session.setTz(d.clinic.timezone);
          if (d.plan) setPlan(d.plan);
        })
        .catch(() => {});
    }
  }, [router]);

  // unread notifications & CRM badges (listen for instant local updates too)
  useEffect(() => {
    if (!user || (user.role === "SUPER_ADMIN" && !session.clinicId)) return;
    const load = () => {
      api<any[]>("/api/notifications?unread=1").then((n) => setUnread(n.length)).catch(() => {});
      if (plan?.features.crm !== false) api<any>("/api/crm/summary").then((s) => setCrmBadge(s.stages.NEW.count + s.tasks.overdue)).catch(() => {});
    };
    load();
    const t = setInterval(load, 60_000);
    window.addEventListener("notifications-changed", load);
    window.addEventListener("crm-changed", load);
    return () => {
      clearInterval(t);
      window.removeEventListener("notifications-changed", load);
      window.removeEventListener("crm-changed", load);
    };
  }, [user, plan?.features.crm]);

  // idle logout
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const reset = () => {
      clearTimeout(timer);
      timer = setTimeout(() => logout(), IDLE_MINUTES * 60_000);
    };
    const events = ["mousemove", "keydown", "click", "scroll", "touchstart"];
    events.forEach((e) => window.addEventListener(e, reset, { passive: true }));
    reset();
    return () => {
      clearTimeout(timer);
      events.forEach((e) => window.removeEventListener(e, reset));
    };
  }, []);

  if (!user) return null;
  const inClinic = user.role !== "SUPER_ADMIN" || !!session.clinicId;

  return (
    <div className="shell">
      <header className="mobile-bar">
        <button type="button" className="menu-btn" aria-label="Open navigation menu" onClick={() => setNavOpen(true)}>
          <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round">
            <line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" />
          </svg>
        </button>
        <div className="mobile-bar-title">
          <strong>Dental AI</strong>
          <span>{inClinic ? clinicName || "Clinic dashboard" : "Deific admin"}</span>
        </div>
        {inClinic && unread > 0 && (
          <Link href="/notifications" className="dot" aria-label={`${unread} unread notifications`}>{unread}</Link>
        )}
      </header>

      {navOpen && <div className="drawer-back mobile-only" onClick={() => setNavOpen(false)} />}

      <aside className={`sidebar${navOpen ? " open" : ""}`}>
        <div className="brand" style={{ justifyContent: "space-between" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <div className="brand-mark" aria-hidden>
              <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M7 3c-2.5 0-4 2-4 4.5 0 3 1.5 4.5 2 7.5.4 2.5 1 6 2.5 6s1.6-3 2.2-5c.3-1 .7-1.5 2.3-1.5s2 .5 2.3 1.5c.6 2 .7 5 2.2 5s2.1-3.5 2.5-6c.5-3 2-4.5 2-7.5C21 5 19.5 3 17 3c-2 0-3 1-5 1S9 3 7 3z" />
              </svg>
            </div>
            <div>
              Dental AI
              <span>{inClinic ? clinicName || "Loading clinic…" : "Deific admin"}</span>
            </div>
          </div>
          <button type="button" className="menu-close mobile-only" aria-label="Close navigation menu" onClick={() => setNavOpen(false)}>✕</button>
        </div>

        {inClinic && plan && (
          <div className="plan-wrap">
            <span className="plan-pill">
              <span className="pulse-dot" style={{ width: 6, height: 6 }} />
              {plan.name} plan
            </span>
          </div>
        )}

        {user.role === "SUPER_ADMIN" && (
          <>
            <Link href="/admin" className={path === "/admin" ? "active" : ""} onClick={() => session.setClinic(null)}>
              <span className="nav-l"><NavIcon href="/admin" /> All clinics</span>
            </Link>
            {!inClinic && (
              <Link href="/settings/security" className={path.startsWith("/settings/security") ? "active" : ""}>
                <span className="nav-l"><NavIcon href="/settings/security" /> Security (2FA)</span>
              </Link>
            )}
          </>
        )}

        {inClinic &&
          NAV_GROUPS.map((g) => (
            <div key={g.title} className="nav-section">
              <div className="nav-group">{g.title}</div>
              {g.items.map((n) => {
                const locked = n.crm && plan?.features.crm === false;
                return (
                  <Link
                    key={n.href}
                    href={locked ? "/settings?tab=plan" : n.href}
                    className={path.startsWith(n.href) ? "active" : ""}
                    title={locked ? "Included in Growth and Pro" : undefined}
                  >
                    <span className="nav-l">
                      <NavIcon href={n.href} />
                      {n.label}
                      {locked && " 🔒"}
                    </span>
                    {n.badge && unread > 0 && <span className="dot">{unread}</span>}
                    {n.crm && !locked && crmBadge > 0 && <span className="dot">{crmBadge}</span>}
                  </Link>
                );
              })}
            </div>
          ))}

        <div className="spacer" />
        <div className="who">
          <div className="who-row">
            <Avatar name={user.name || user.email} size={32} />
            <div style={{ minWidth: 0 }}>
              <div className="who-name">{user.name}</div>
              <div className="who-role">{user.role.replace("_", " ").toLowerCase()}</div>
            </div>
          </div>
          <button className="signout-btn" onClick={logout}>
            Sign out
          </button>
        </div>
      </aside>
      <main className="main">
        {inClinic && plan?.billingStatus === "PAST_DUE" && (
          <div className="alert" style={{ marginBottom: 14 }}>Payment failed — the AI keeps answering for now. Please update your card in <Link href="/settings?tab=plan">Settings → Plan &amp; billing</Link>.</div>
        )}
        {inClinic && plan?.billingStatus === "CANCELED" && (
          <div className="alert" style={{ marginBottom: 14 }}>Your subscription is canceled, so the AI receptionist is not answering calls. Reactivate in <Link href="/settings?tab=plan">Settings → Plan &amp; billing</Link> or email hello@deificdigital.com.</div>
        )}
        {children}
      </main>
    </div>
  );
}
