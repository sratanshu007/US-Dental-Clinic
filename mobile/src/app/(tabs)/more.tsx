import { Ionicons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { Alert, Linking, Pressable, ScrollView, Switch, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Avatar, Btn, C, Card, Header, type IconName, NavRow, Section, Tag, s } from "../../components/ui";
import { WEB_URL, api, fmtPhone } from "../../lib/api";
import { useAuth } from "../../lib/auth";

type Field = "aiEnabled" | "smsEnabled" | "missedCallTextBack" | "noShowFollowUp" | "feedbackEnabled" | "recallEnabled" | "spanishEnabled";
// Which plan feature each switch needs (none = every plan)
const NEEDS: Partial<Record<Field, { feature: string; plan: string }>> = {
  noShowFollowUp: { feature: "noShowCalls", plan: "Growth" },
  feedbackEnabled: { feature: "feedback", plan: "Growth" },
  recallEnabled: { feature: "recall", plan: "Growth" },
  spanishEnabled: { feature: "spanish", plan: "Pro" },
};

export default function More() {
  const { user, signOut } = useAuth();
  const [clinic, setClinic] = useState<any>(null);
  const [counts, setCounts] = useState({ crm: 0, lowFeedback: 0, setupLeft: 0 });
  const isOwner = user?.role === "CLINIC_OWNER" || user?.role === "SUPER_ADMIN";

  const load = useCallback(async () => {
    try {
      const c = (await api("/api/settings")).clinic;
      setClinic(c);
      const [crm, low, setup] = await Promise.all([
        c.features?.crm ? api<any>("/api/crm/summary").catch(() => null) : null,
        api<any[]>("/api/feedback?rating=low").catch(() => []),
        isOwner && !c.setupCompletedAt ? api<any>("/api/setup").catch(() => null) : null,
      ]);
      const weekAgo = Date.now() - 7 * 86400000;
      setCounts({
        crm: crm ? crm.stages.NEW.count + crm.tasks.overdue : 0,
        lowFeedback: (low ?? []).filter((f: any) => Date.parse(f.createdAt) > weekAgo).length,
        setupLeft: setup ? setup.steps.length - setup.doneCount : 0,
      });
    } catch { /* ignore */ }
  }, [isOwner]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  async function toggle(field: Field, value: boolean) {
    setClinic({ ...clinic, [field]: value });
    try {
      await api("/api/settings", { method: "PATCH", body: { [field]: value } });
    } catch (e: any) {
      Alert.alert("Could not save", e.message);
      load();
    }
  }

  const f = clinic?.features ?? {};
  const Row = ({ icon, label, hint, field, last }: { icon: IconName; label: string; hint: string; field: Field; last?: boolean }) => {
    const need = NEEDS[field];
    const locked = !!need && clinic && !f[need.feature];
    return (
      <View style={[s.row, { paddingVertical: 12, borderBottomWidth: last ? 0 : 1, borderBottomColor: C.line, gap: 12 }]}>
        <View style={{ width: 34, height: 34, borderRadius: 10, backgroundColor: locked ? "#eef1f4" : C.brandSoft, alignItems: "center", justifyContent: "center" }}>
          <Ionicons name={icon} size={17} color={locked ? C.faint : C.brand} />
        </View>
        <View style={{ flex: 1, gap: 2 }}>
          <View style={[s.row, { gap: 6 }]}>
            <Text style={{ fontWeight: "600", color: locked ? C.muted : C.ink, fontSize: 15 }}>{label}</Text>
            {locked && <Tag label={`${need!.plan} plan`} tone="violet" icon="lock-closed" />}
          </View>
          <Text style={s.small}>{hint}</Text>
        </View>
        {locked
          ? <Pressable onPress={() => router.push("/plan")} hitSlop={8}><Text style={{ color: C.brand, fontWeight: "700", fontSize: 13 }}>Upgrade</Text></Pressable>
          : <Switch value={!!clinic?.[field]} disabled={!isOwner} onValueChange={(v) => toggle(field, v)} trackColor={{ true: C.brand }} />}
      </View>
    );
  };

  return (
    <SafeAreaView style={s.screen} edges={["top"]}>
      <ScrollView contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 30 }}>
        <Header over={clinic?.name ?? "Clinic"} title="More" />
        <Card style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
          <Avatar name={user?.name ?? "?"} size={48} />
          <View style={{ flex: 1 }}>
            <Text style={s.name}>{user?.name}</Text>
            <Text style={s.small}>{user?.email}</Text>
            {!user?.totpEnabled && <Text style={{ fontSize: 12, color: "#dc2626", marginTop: 3 }}>Turn on 2-step login in the web dashboard</Text>}
          </View>
        </Card>

        {isOwner && counts.setupLeft > 0 && (
          <Card onPress={() => router.push("/plan")} style={{ flexDirection: "row", alignItems: "center", gap: 12, borderWidth: 1, borderColor: C.brand2 }}>
            <Ionicons name="rocket-outline" size={22} color={C.brand} />
            <View style={{ flex: 1 }}>
              <Text style={s.name}>Finish setting up</Text>
              <Text style={s.small}>{counts.setupLeft} step{counts.setupLeft > 1 ? "s" : ""} left before you're fully live</Text>
            </View>
            <Ionicons name="chevron-forward" size={17} color={C.faint} />
          </Card>
        )}

        <Section title="Clinic" />
        <Card style={{ paddingVertical: 2 }}>
          <NavRow icon="bar-chart-outline" label="Daily report" hint="Calls, bookings, came / no-show by day" onPress={() => router.push("/report")} />
          {f.crm !== false && <NavRow icon="people-outline" label="CRM" hint="New inquiries and follow-ups" badge={counts.crm} onPress={() => router.push("/crm")} />}
          <NavRow icon="star-outline" label="Patient feedback" hint="Ratings and comments after visits" badge={counts.lowFeedback} onPress={() => router.push("/feedback")} />
          <NavRow icon="card-outline" label="Plan & usage" hint={clinic ? `${clinic.features?.name ?? ""} plan · minutes used this month` : "Minutes used this month"} onPress={() => router.push("/plan")} last />
        </Card>

        <Section title="AI receptionist" />
        <Card style={{ paddingVertical: 2 }}>
          {clinic && <Text style={[s.small, { paddingTop: 10 }]}>AI phone line: {fmtPhone(clinic.aiPhoneNumber)}</Text>}
          <Row icon="sparkles-outline" label="Answer calls" hint="AI picks up every call" field="aiEnabled" />
          <Row icon="chatbubble-ellipses-outline" label="Text messages" hint="Confirmations and reminders" field="smsEnabled" />
          <Row icon="return-down-back-outline" label="Missed-call text-back" hint="Text callers who hang up before booking" field="missedCallTextBack" />
          <Row icon="repeat-outline" label="No-show follow-up" hint="AI calls no-shows to rebook" field="noShowFollowUp" />
          <Row icon="star-outline" label="Feedback after visit" hint="AI asks how the visit went" field="feedbackEnabled" />
          <Row icon="refresh-circle-outline" label="Recall calls" hint={`AI calls patients due for a cleaning (${clinic?.recallMonths ?? 6}+ months)`} field="recallEnabled" />
          <Row icon="language-outline" label="Spanish" hint="AI answers in Spanish when the caller speaks Spanish" field="spanishEnabled" last />
        </Card>
        {!isOwner && <Text style={[s.small, { marginLeft: 2 }]}>Only the clinic owner can change these.</Text>}

        <View style={{ marginTop: 18, gap: 8 }}>
          {isOwner && <Btn icon="open-outline" title="Full settings (web dashboard)" onPress={() => Linking.openURL(`${WEB_URL}/settings`)} />}
          <Btn icon="log-out-outline" title="Sign out" onPress={signOut} />
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}
