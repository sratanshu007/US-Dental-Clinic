// Plan & usage: which plan the clinic is on, minutes used this month, what's included, and setup progress.
// Payments and plan changes happen in the web dashboard (not inside the app).
import { Ionicons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Linking, RefreshControl, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BackBar, Btn, C, Card, ErrorText, Loading, Section, Tag, s } from "../components/ui";
import { WEB_URL, api, money } from "../lib/api";
import { useAuth } from "../lib/auth";

const STATUS: Record<string, { label: string; tone: "green" | "amber" | "red" | "grey" | "blue" }> = {
  TRIAL: { label: "Trial / founding clinic", tone: "blue" },
  MANUAL: { label: "Invoiced by Deific Digital", tone: "grey" },
  ACTIVE: { label: "Active", tone: "green" },
  PAST_DUE: { label: "Payment failed", tone: "red" },
  CANCELED: { label: "Canceled — AI is off", tone: "red" },
};

const FEATURES: [string, string][] = [
  ["allHours", "24/7 answering + booking"],
  ["noShowCalls", "No-show rebooking calls"],
  ["recall", "Recall calls (due for a cleaning)"],
  ["feedback", "Feedback calls after visits"],
  ["reviewLinks", "Google review requests"],
  ["crm", "CRM + follow-up tasks"],
  ["pmsSync", "Open Dental sync"],
  ["spanish", "Spanish-speaking AI"],
  ["prioritySupport", "Priority support"],
];

export default function Plan() {
  const { user } = useAuth();
  const isOwner = user?.role !== "CLINIC_STAFF";
  const [b, setB] = useState<any>(null);
  const [setup, setSetup] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setB(await api("/api/integrations/billing"));
      if (isOwner) setSetup(await api("/api/setup").catch(() => null));
      setError(null);
    } catch (e: any) { setError(e.message); }
  }, [isOwner]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  if (!b) return <SafeAreaView style={s.screen}><View style={{ padding: 16 }}><BackBar onBack={() => router.back()} /></View>{error ? <ErrorText error={error} /> : <Loading />}</SafeAreaView>;

  const u = b.usage;
  const cur = b.current;
  const st = STATUS[cur.billingStatus] ?? { label: cur.billingStatus, tone: "grey" as const };
  const pct = Math.min(100, u.percentUsed);
  const barColor = u.percentUsed >= 100 ? "#dc2626" : u.percentUsed >= 80 ? "#f59e0b" : C.brand;

  return (
    <SafeAreaView style={s.screen} edges={["top"]}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}>
        <BackBar title="Plan & usage" onBack={() => router.back()} />

        <Card style={{ gap: 6 }}>
          <View style={[s.row, { justifyContent: "space-between" }]}>
            <Text style={{ fontSize: 22, fontWeight: "800", color: C.ink }}>{cur.name}</Text>
            <Tag label={st.label} tone={st.tone} />
          </View>
          <Text style={s.small}>{money(cur.priceCents / 100)}/month · {cur.minutes.toLocaleString()} minutes · {cur.maxProviders ?? "unlimited"} dentists</Text>
        </Card>

        <Section title={`This month (${u.period})`} />
        <Card style={{ gap: 8 }}>
          <Text style={{ fontSize: 28, fontWeight: "800", color: C.ink }}>{u.minutes.toLocaleString()} <Text style={{ fontSize: 15, fontWeight: "500", color: C.muted }}>of {u.includedMinutes.toLocaleString()} minutes</Text></Text>
          <View style={{ height: 10, borderRadius: 5, backgroundColor: C.line, overflow: "hidden" }}>
            <View style={{ width: `${pct}%`, height: "100%", backgroundColor: barColor }} />
          </View>
          <Text style={s.small}>{u.percentUsed}% used{u.overageMinutes > 0 ? ` · ${u.overageMinutes} extra minutes = ${money(u.overageCents / 100)} on the next invoice` : ""}</Text>
        </Card>

        <Section title="Included in your plan" />
        <Card style={{ paddingVertical: 4 }}>
          {FEATURES.map(([k, label], i) => {
            const on = !!cur[k];
            const from = !on ? (["spanish", "prioritySupport"].includes(k) ? "Pro" : "Growth") : null;
            return (
              <View key={k} style={[s.row, { paddingVertical: 10, borderBottomWidth: i === FEATURES.length - 1 ? 0 : 1, borderBottomColor: C.line }]}>
                <Ionicons name={on ? "checkmark-circle" : "lock-closed"} size={18} color={on ? C.green : C.faint} />
                <Text style={{ flex: 1, color: on ? C.ink : C.muted, fontSize: 14.5 }}>{label}</Text>
                {from && <Tag label={from} tone="violet" />}
              </View>
            );
          })}
        </Card>

        {setup && !setup.completedAt && (<>
          <Section title="Setup" />
          <Card style={{ gap: 8 }}>
            <Text style={s.name}>{setup.doneCount} of {setup.steps.length} setup steps done</Text>
            <View style={{ height: 8, borderRadius: 4, backgroundColor: C.line, overflow: "hidden" }}>
              <View style={{ width: `${Math.round((setup.doneCount / setup.steps.length) * 100)}%`, height: "100%", backgroundColor: C.green }} />
            </View>
            {setup.steps.filter((x: any) => !x.done).slice(0, 4).map((x: any) => (
              <View key={x.key} style={s.row}><Ionicons name="ellipse-outline" size={14} color={C.faint} /><Text style={{ color: C.text }}>{x.title}{x.required ? "" : " (optional)"}</Text></View>
            ))}
            <Btn icon="open-outline" title="Finish setup in the web dashboard" onPress={() => Linking.openURL(`${WEB_URL}/setup`)} />
          </Card>
        </>)}

        {isOwner && (
          <View style={{ marginTop: 16, gap: 8 }}>
            <Btn icon="open-outline" title="Change plan or payment (web dashboard)" onPress={() => Linking.openURL(`${WEB_URL}/settings?tab=plan`)} />
            <Text style={[s.small, { textAlign: "center" }]}>Starter $499 · Growth $799 · Pro $1,099 per month. Extra minutes $0.15.</Text>
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}
