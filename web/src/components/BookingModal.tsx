"use client";

import { useEffect, useState } from "react";
import { api, todayISO } from "@/lib/api";
import { ErrorBox, Modal } from "./ui";

interface Props {
  tz: string;
  services: Array<{ id: string; name: string; durationMin?: number }>;
  providers: Array<{ id: string; name: string }>;
  reschedule?: { id: string; serviceId?: string | null; providerId?: string | null; patientName?: string };
  onClose: () => void;
  onDone: () => void;
}

interface SlotOption {
  id: string;
  date: string;
  time: string;
  timeLabel: string;
  startAt: string;
  capacity: number;
  booked: number;
  left: number;
  isOpen: boolean;
  isPast: boolean;
  status: "available" | "full" | "closed";
}

export default function BookingModal({ tz, services, providers, reschedule, onClose, onDone }: Props) {
  const [date, setDate] = useState(() => todayISO(tz));
  const [slots, setSlots] = useState<SlotOption[]>([]);
  const [loadingSlots, setLoadingSlots] = useState(true);
  const [slotId, setSlotId] = useState<string>("");
  const [customMode, setCustomMode] = useState(false);
  const [customTime, setCustomTime] = useState("09:00");
  const [overrideConfirmed, setOverrideConfirmed] = useState(false);
  const [firstName, setFirstName] = useState("");
  const [lastName, setLastName] = useState("");
  const [phone, setPhone] = useState("");
  const [serviceId, setServiceId] = useState(reschedule?.serviceId ?? services[0]?.id ?? "");
  const [providerId, setProviderId] = useState(reschedule?.providerId ?? "");
  const [reason, setReason] = useState("");
  const [smsConsent, setSmsConsent] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    setLoadingSlots(true);
    setSlotId("");
    setOverrideConfirmed(false);
    setError(null);
    api<{ slots: SlotOption[] }>(`/api/slots?date=${date}`)
      .then((res) => {
        if (!active) return;
        const list = res.slots ?? [];
        setSlots(list);
        const firstOpen = list.find((s) => s.isOpen && !s.isPast && s.left > 0);
        if (firstOpen) {
          setSlotId(firstOpen.id);
          setCustomMode(false);
        }
      })
      .catch((e: any) => {
        if (active) setError(e?.message || "Failed to load slots");
      })
      .finally(() => {
        if (active) setLoadingSlots(false);
      });
    return () => { active = false; };
  }, [date]);

  const selectedSlot = slots.find((s) => s.id === slotId) ?? null;
  const slotNeedsOverride = !!(selectedSlot && (!selectedSlot.isOpen || selectedSlot.left <= 0 || selectedSlot.isPast));
  const needsOverride = customMode || slotNeedsOverride;

  async function save() {
    setError(null);
    if (!reschedule && !phone.trim()) {
      setError("Enter the patient's phone number.");
      return;
    }
    if (!customMode && !slotId) {
      setError("Select an open slot or switch to Custom time override.");
      return;
    }
    if (needsOverride && !overrideConfirmed) {
      setError("Please check the override confirmation box to book outside open slot capacity.");
      return;
    }

    setSaving(true);
    try {
      const payload: Record<string, unknown> = customMode
        ? { startAt: `${date}T${customTime}:00`, override: true }
        : { slotId, override: needsOverride };

      if (reschedule) {
        await api(`/api/appointments/${reschedule.id}/reschedule`, {
          method: "POST",
          body: payload,
        });
      } else {
        await api("/api/appointments", {
          method: "POST",
          body: {
            ...payload,
            phone,
            firstName: firstName || undefined,
            lastName: lastName || undefined,
            serviceId: serviceId || undefined,
            providerId: providerId || undefined,
            reason: reason || undefined,
            smsConsent,
          },
        });
      }
      onDone();
    } catch (e: any) {
      setError(e?.message || "Could not save appointment");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal title={reschedule ? `Reschedule ${reschedule.patientName ?? "appointment"}` : "New appointment"} onClose={onClose}>
      <ErrorBox error={error} />

      {!reschedule && (
        <div className="grid k2">
          <div className="field">
            <label htmlFor="bm-phone">Phone *</label>
            <input id="bm-phone" value={phone} onChange={(e) => setPhone(e.target.value)} placeholder="(210) 555-0100" />
          </div>
          <div className="field">
            <label htmlFor="bm-first">First name</label>
            <input id="bm-first" value={firstName} onChange={(e) => setFirstName(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="bm-last">Last name</label>
            <input id="bm-last" value={lastName} onChange={(e) => setLastName(e.target.value)} />
          </div>
          <div className="field">
            <label htmlFor="bm-service">Service</label>
            <select id="bm-service" value={serviceId} onChange={(e) => setServiceId(e.target.value)}>
              <option value="">General ({services[0]?.durationMin ?? 30} min)</option>
              {services.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </div>
          {providers.length > 0 && (
            <div className="field">
              <label htmlFor="bm-provider">Dentist</label>
              <select id="bm-provider" value={providerId} onChange={(e) => setProviderId(e.target.value)}>
                <option value="">Any</option>
                {providers.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
            </div>
          )}
          <div className="field">
            <label htmlFor="bm-reason">Reason</label>
            <input id="bm-reason" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Optional" />
          </div>
        </div>
      )}

      <div className="field">
        <label htmlFor="bm-date">Date</label>
        <input id="bm-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
      </div>

      <div className="field">
        <label>Pick a slot</label>
        {loadingSlots ? (
          <div className="muted small">Loading slots...</div>
        ) : slots.length === 0 ? (
          <div className="muted small">No slots created on this date. Add one on the Slots page or use custom time override below.</div>
        ) : (
          <div className="slots">
            {slots.map((s) => {
              const sel = !customMode && slotId === s.id;
              const unavailable = !s.isOpen || s.left <= 0 || s.isPast;
              const tag = !s.isOpen ? "Closed" : s.isPast ? "Past" : s.left <= 0 ? "Full" : `${s.left} left`;
              return (
                <button
                  key={s.id}
                  type="button"
                  className={`slot ${sel ? "sel" : ""}`}
                  style={unavailable && !sel ? { opacity: 0.7, borderStyle: "dashed" } : undefined}
                  onClick={() => {
                    setCustomMode(false);
                    setSlotId(s.id);
                    setOverrideConfirmed(false);
                    setError(null);
                  }}
                >
                  {s.timeLabel} · {tag}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="field">
        <label className="check">
          <input
            type="checkbox"
            checked={customMode}
            onChange={(e) => {
              setCustomMode(e.target.checked);
              if (e.target.checked) setSlotId("");
              setOverrideConfirmed(false);
            }}
          />
          Enter custom time outside defined slots (override)
        </label>
      </div>

      {customMode && (
        <div className="field" style={{ maxWidth: 180 }}>
          <label htmlFor="bm-custom-time">Custom time</label>
          <input id="bm-custom-time" type="time" value={customTime} onChange={(e) => setCustomTime(e.target.value)} />
        </div>
      )}

      {needsOverride && (
        <div className="warn-box">
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            {customMode
              ? "Warning: This time is outside the clinic's defined slots."
              : `Warning: The ${selectedSlot?.timeLabel} slot is ${selectedSlot?.status === "closed" ? "Closed" : selectedSlot?.isPast ? "in the past" : `Full (${selectedSlot?.booked}/${selectedSlot?.capacity} booked)`}.`}
          </div>
          <label className="check" style={{ fontSize: 13 }}>
            <input
              type="checkbox"
              checked={overrideConfirmed}
              onChange={(e) => setOverrideConfirmed(e.target.checked)}
            />
            Override slot limit and book anyway
          </label>
        </div>
      )}

      {!reschedule && (
        <div className="field">
          <label className="check">
            <input type="checkbox" checked={smsConsent} onChange={(e) => setSmsConsent(e.target.checked)} />
            Patient agreed to appointment reminder texts
          </label>
        </div>
      )}

      <div className="row" style={{ justifyContent: "flex-end", marginTop: 14 }}>
        <button type="button" onClick={onClose}>Cancel</button>
        <button
          type="button"
          className="primary"
          disabled={saving || (!customMode && !slotId) || (needsOverride && !overrideConfirmed)}
          onClick={save}
        >
          {saving ? "Saving..." : reschedule ? "Move appointment" : "Book appointment"}
        </button>
      </div>
    </Modal>
  );
}
