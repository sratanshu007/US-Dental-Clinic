// Plans: what each subscription includes. Prices are in USD cents and match the Pricing Sheet.
import type { Clinic } from "../db/schema";

export type Plan = "STARTER" | "GROWTH" | "PRO";

export interface PlanInfo {
  name: string;
  priceCents: number;
  minutes: number;
  maxProviders: number | null; // null = unlimited
  maxExtraNumbers: number;
  allHours: boolean; // false = after-hours + overflow forwarding only (set on the clinic's phone line)
  noShowCalls: boolean;
  feedback: boolean;
  reviewLinks: boolean; // Google review text after a 4-5 star rating
  crm: boolean;
  pmsSync: boolean;
  recall: boolean; // recall / reactivation calls for patients due for a visit
  spanish: boolean; // English + Spanish calls
  prioritySupport: boolean;
}

// v6 pricing (Dec 2026): Starter $499, Growth $799, Pro $1,099 a month. Yearly = 10x monthly.
export const PLANS: Record<Plan, PlanInfo> = {
  STARTER: {
    name: "Starter", priceCents: 49900, minutes: 1500, maxProviders: 3, maxExtraNumbers: 0,
    allHours: true, noShowCalls: false, feedback: false, reviewLinks: false, crm: false, pmsSync: false,
    recall: false, spanish: false, prioritySupport: false,
  },
  GROWTH: {
    name: "Growth", priceCents: 79900, minutes: 3000, maxProviders: 6, maxExtraNumbers: 0,
    allHours: true, noShowCalls: true, feedback: true, reviewLinks: true, crm: true, pmsSync: true,
    recall: true, spanish: false, prioritySupport: false,
  },
  PRO: {
    name: "Pro", priceCents: 109900, minutes: 6000, maxProviders: null, maxExtraNumbers: 5,
    allHours: true, noShowCalls: true, feedback: true, reviewLinks: true, crm: true, pmsSync: true,
    recall: true, spanish: true, prioritySupport: true,
  },
};

/** Lowest plan that includes a feature, for upgrade messages. */
export function planFor(feature: keyof PlanInfo): string {
  return (["STARTER", "GROWTH", "PRO"] as Plan[]).map((k) => PLANS[k]).find((p) => p[feature] === true)?.name ?? "Pro";
}

export const SETUP_FEES = { STANDARD: 49900, PREMIUM: 99900 } as const;

export function planOf(clinic: Pick<Clinic, "plan">): PlanInfo {
  return PLANS[clinic.plan as Plan] ?? PLANS.GROWTH;
}

export function includedMinutes(clinic: Pick<Clinic, "plan" | "minutesIncluded">): number {
  return clinic.minutesIncluded ?? planOf(clinic).minutes;
}

/** The AI answers only when billing is in good standing (PAST_DUE keeps working while the owner fixes the card). */
export function billingAllowsService(clinic: Pick<Clinic, "billingStatus">): boolean {
  return clinic.billingStatus !== "CANCELED";
}

export function features(clinic: Pick<Clinic, "plan">) {
  const p = planOf(clinic);
  return {
    noShowCalls: p.noShowCalls, feedback: p.feedback, reviewLinks: p.reviewLinks, crm: p.crm, pmsSync: p.pmsSync,
    recall: p.recall, spanish: p.spanish,
  };
}
