import { DateTime } from "luxon";
import type { BusinessHours } from "../db/schema";

export const DAY_KEYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
export type DayKey = (typeof DAY_KEYS)[number];

export const dayKey = (dt: DateTime): DayKey => DAY_KEYS[dt.weekday - 1];

export function parseHHMM(s: string): { hour: number; minute: number } {
  const [h, m] = s.split(":").map(Number);
  return { hour: h, minute: m };
}

/** Opening windows for a given local date, as luxon DateTimes in the clinic zone. */
export function openWindows(hours: BusinessHours, dateISO: string, tz: string): [DateTime, DateTime][] {
  const day = DateTime.fromISO(dateISO, { zone: tz }).startOf("day");
  const windows = hours[dayKey(day)] ?? [];
  return windows.map(([a, b]) => [day.set(parseHHMM(a)), day.set(parseHHMM(b))]);
}

/** Clamp calling hours to the conservative 08:00-21:00 legal envelope (C-1). */
export function clampCallingWindow(start: string, end: string): { start: string; end: string } {
  const s = parseHHMM(start);
  const e = parseHHMM(end);
  const sMin = Math.max(8 * 60, Math.min(20 * 60, s.hour * 60 + s.minute));
  const eMin = Math.max(sMin + 30, Math.min(21 * 60, e.hour * 60 + e.minute));
  const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  return { start: fmt(sMin), end: fmt(eMin) };
}

export function isWithinLocalWindow(now: DateTime, start: string, end: string): boolean {
  const clamped = clampCallingWindow(start, end);
  const s = now.set({ ...parseHHMM(clamped.start), second: 0, millisecond: 0 });
  const e = now.set({ ...parseHHMM(clamped.end), second: 0, millisecond: 0 });
  return now >= s && now < e;
}

/** Next moment (>= from) that falls inside the clinic's clamped outbound calling window. */
export function nextCallingTime(from: DateTime, start: string, end: string): DateTime {
  if (isWithinLocalWindow(from, start, end)) return from;
  const clamped = clampCallingWindow(start, end);
  const todayStart = from.set({ ...parseHHMM(clamped.start), second: 0, millisecond: 0 });
  return from < todayStart ? todayStart : todayStart.plus({ days: 1 });
}

/** "Tuesday, March 3 at 2:30 PM" — what the AI and SMS say to patients. */
export function speakable(dt: Date, tz: string): string {
  return DateTime.fromJSDate(dt, { zone: tz }).toFormat("cccc, LLLL d 'at' h:mm a");
}

export function localDate(dt: Date, tz: string): string {
  return DateTime.fromJSDate(dt, { zone: tz }).toISODate()!;
}
