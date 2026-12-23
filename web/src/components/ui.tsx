"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";

/** Load data from the API with loading / error state and silent refresh support. */
export function useApi<T>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!!path);
  const loadedPath = useRef<string | null>(null);

  const reload = useCallback(async (opts?: { silent?: boolean }) => {
    if (!path) return;
    if (!opts?.silent && loadedPath.current !== path) setLoading(true);
    try {
      const next = await api<T>(path);
      loadedPath.current = path;
      setData(next);
      setError(null);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }, [path]);

  useEffect(() => {
    reload();
  }, [reload]);

  return { data, error, loading, reload, setData };
}

export const STATUS_LABEL: Record<string, string> = {
  BOOKED: "Waiting to confirm",
  CONFIRMED: "Confirmed",
  SHOWED: "Came",
  NO_SHOW: "No-show",
  CANCELLED: "Cancelled",
  RESCHEDULED: "Rescheduled",
  NEW: "New inquiry",
  CONTACTED: "Contacted",
  APPT: "Visit booked",
  PLAN: "Treatment plan sent",
  WON: "Won",
  LOST: "Lost",
};

export function Badge({ value, label }: { value: string; label?: string }) {
  return <span className={`badge ${value}`}>{label ?? STATUS_LABEL[value] ?? value.replace(/_/g, " ").toLowerCase()}</span>;
}

export function Stars({ n }: { n: number | null }) {
  if (!n) return <span className="muted">—</span>;
  return <span className="stars" title={`${n}/5`}>{"★".repeat(n)}{"☆".repeat(5 - n)}</span>;
}

const AV_COLORS = ["#00463c", "#0f8a72", "#173c33", "#1d4ed8", "#15803d", "#7a4a00", "#a8321c", "#334155"];
export function Avatar({ name, size = 30 }: { name: string; size?: number }) {
  const color = AV_COLORS[[...name].reduce((s, c) => s + c.charCodeAt(0), 0) % AV_COLORS.length];
  const ini = name.split(" ").filter(Boolean).map((x) => x[0]).join("").slice(0, 2).toUpperCase() || "?";
  return <span className="av" style={{ background: color, width: size, height: size, fontSize: Math.round(size * 0.38) }}>{ini}</span>;
}

/** Shared form field wrapper that highlights the column in red and renders inline error text. */
export function Field({
  label,
  error,
  hint,
  children,
}: {
  label: string;
  error?: string | null;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`field${error ? " invalid" : ""}`}>
      <label>{label}</label>
      {children}
      {error ? (
        <div className="field-err" role="alert">
          <span aria-hidden>⚠</span>
          <span>{error}</span>
        </div>
      ) : hint ? (
        <div className="small muted" style={{ marginTop: 4 }}>{hint}</div>
      ) : null}
    </div>
  );
}

export function Loading() {
  return (
    <div className="empty" style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10 }}>
      <div
        style={{
          width: 26,
          height: 26,
          borderRadius: "50%",
          border: "2.5px solid var(--line)",
          borderTopColor: "var(--brand)",
          animation: "spin 0.75s linear infinite",
        }}
      />
      <style>{`@keyframes spin { to { transform: rotate(360deg); } }`}</style>
      <span>Loading clinic data…</span>
    </div>
  );
}

export function DashboardSkeleton() {
  return (
    <div aria-busy="true" aria-label="Loading dashboard">
      <div className="page-head" style={{ marginBottom: 20 }}>
        <div>
          <div className="skel" style={{ width: 230, height: 30, marginBottom: 8 }} />
          <div className="skel" style={{ width: 320, height: 16 }} />
        </div>
        <div className="row">
          <div className="skel" style={{ width: 96, height: 36, borderRadius: 9 }} />
          <div className="skel" style={{ width: 156, height: 36, borderRadius: 9 }} />
        </div>
      </div>
      <div className="grid k4" style={{ marginBottom: 18 }}>
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="card stat">
            <div className="row" style={{ justifyContent: "space-between" }}>
              <div className="skel" style={{ width: 110, height: 13 }} />
              <div className="skel" style={{ width: 34, height: 34, borderRadius: 10 }} />
            </div>
            <div className="skel" style={{ width: 64, height: 32, marginTop: 12 }} />
            <div className="skel" style={{ width: "75%", height: 13, marginTop: 10 }} />
          </div>
        ))}
      </div>
      <div className="dash-bento">
        <div className="card" style={{ minHeight: 340 }}>
          <div className="skel" style={{ width: 190, height: 20, marginBottom: 18 }} />
          {[0, 1, 2, 3].map((i) => (
            <div key={i} className="skel" style={{ width: "100%", height: 46, marginBottom: 10, borderRadius: 10 }} />
          ))}
        </div>
        <div className="grid" style={{ gap: 16 }}>
          <div className="card" style={{ minHeight: 240 }}>
            <div className="skel" style={{ width: 180, height: 20, marginBottom: 16 }} />
            <div className="skel" style={{ width: "100%", height: 150, borderRadius: 10 }} />
          </div>
          <div className="card" style={{ minHeight: 190 }}>
            <div className="skel" style={{ width: 140, height: 20, marginBottom: 14 }} />
            <div className="skel" style={{ width: "100%", height: 42, marginBottom: 8, borderRadius: 10 }} />
            <div className="skel" style={{ width: "100%", height: 42, borderRadius: 10 }} />
          </div>
        </div>
      </div>
    </div>
  );
}

export function ErrorBox({ error }: { error: string | null }) {
  return error ? <div className="alert">{error}</div> : null;
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return (
    <div className="modal-back" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 14, paddingBottom: 10, borderBottom: "1px solid var(--line-soft)" }}>
          <h2 style={{ margin: 0, fontSize: 17 }}>{title}</h2>
          <button className="small" onClick={onClose}>Close</button>
        </div>
        {children}
      </div>
    </div>
  );
}
