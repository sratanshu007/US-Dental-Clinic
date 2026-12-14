// One patient: contact, consent, upcoming and past visits, calls and feedback.
import { Ionicons } from "@expo/vector-icons";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Avatar, BackBar, Btn, C, Card, ErrorText, Loading, Pill, Section, Tag, s } from "../../components/ui";
import { OUTCOME, PURPOSE, api, fmtDate, fmtDuration, fmtPhone, fmtTime, patientName, relDay } from "../../lib/api";

const Stars = ({ n }: { n: number }) => (
  <View style={{ flexDirection: "row" }}>{[1, 2, 3, 4, 5].map((i) => <Ionicons key={i} name={i <= n ? "star" : "star-outline"} size={14} color="#f59e0b" />)}</View>
);

export default function PatientDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [p, setP] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => { api(`/api/patients/${id}`).then(setP).catch((e) => setError(e.message)); }, [id]);

  if (!p) return <SafeAreaView style={s.screen}><View style={{ padding: 16 }}><BackBar onBack={() => router.back()} /></View>{error ? <ErrorText error={error} /> : <Loading />}</SafeAreaView>;

  const now = Date.now();
  const upcoming = p.appointments.filter((a: any) => Date.parse(a.startAt) >= now && ["BOOKED", "CONFIRMED"].includes(a.status)).reverse();
  const past = p.appointments.filter((a: any) => !upcoming.includes(a)).slice(0, 15);
  const yesNo = (v: boolean) => <Tag label={v ? "Yes" : "No"} tone={v ? "green" : "grey"} />;

  return (
    <SafeAreaView style={s.screen} edges={["top"]}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <BackBar title="Patient" onBack={() => router.back()} />
        <Card style={{ alignItems: "center", paddingVertical: 20 }}>
          <Avatar name={patientName(p)} size={64} />
          <Text style={{ fontSize: 22, fontWeight: "800", color: C.ink, marginTop: 10 }}>{patientName(p)}</Text>
          <Text style={s.small}>{fmtPhone(p.phone)}{p.email ? ` · ${p.email}` : ""}</Text>
          <View style={[s.row, { marginTop: 8 }]}>
            {p.isNew && <Tag label="New patient" tone="blue" />}
            {p.lastVisitAt && <Tag label={`Last visit ${fmtDate(p.lastVisitAt)}`} tone="grey" icon="time-outline" />}
          </View>
          <View style={[s.row, { marginTop: 14, alignSelf: "stretch" }]}>
            <View style={{ flex: 1 }}><Btn icon="call-outline" title="Call" kind="primary" onPress={() => Linking.openURL(`tel:${p.phone}`)} /></View>
            <View style={{ flex: 1 }}><Btn icon="chatbubble-outline" title="Text" onPress={() => Linking.openURL(`sms:${p.phone}`)} /></View>
          </View>
        </Card>

        <Section title="Consent" />
        <Card style={{ gap: 10 }}>
          <View style={[s.row, { justifyContent: "space-between" }]}><Text style={{ color: C.text }}>Texts OK</Text>{p.smsOptOut ? <Tag label="Opted out" tone="red" /> : yesNo(p.smsConsent)}</View>
          <View style={[s.row, { justifyContent: "space-between" }]}><Text style={{ color: C.text }}>AI calls OK</Text>{p.callOptOut ? <Tag label="Said don't call" tone="red" /> : yesNo(p.callConsent)}</View>
          {!!p.insurance && <View style={[s.row, { justifyContent: "space-between" }]}><Text style={{ color: C.text }}>Insurance</Text><Text style={{ color: C.ink, fontWeight: "600", flexShrink: 1, textAlign: "right" }}>{p.insurance}</Text></View>}
        </Card>

        {!!p.notes && (<><Section title="Notes" /><Card><Text style={{ color: C.text, lineHeight: 20 }}>{p.notes}</Text></Card></>)}

        <Section title={`Upcoming visits (${upcoming.length})`} />
        {upcoming.length === 0 ? <Card><Text style={s.small}>No upcoming visit.</Text></Card> : upcoming.map((a: any) => <Visit key={a.id} a={a} />)}

        {past.length > 0 && (<><Section title="Past visits" />{past.map((a: any) => <Visit key={a.id} a={a} />)}</>)}

        {p.calls.length > 0 && (<>
          <Section title="Calls" />
          <Card style={{ paddingVertical: 4 }}>
            {p.calls.map((c: any, i: number) => (
              <Pressable key={c.id} onPress={() => router.push(`/call/${c.id}`)} style={[s.row, { paddingVertical: 10, borderBottomWidth: i === p.calls.length - 1 ? 0 : 1, borderBottomColor: C.line }]}>
                <Ionicons name={c.direction === "OUTBOUND" ? "call-outline" : "call"} size={16} color={C.brand} />
                <View style={{ flex: 1 }}>
                  <Text style={{ color: C.ink, fontWeight: "600" }}>{PURPOSE[c.purpose] ?? c.purpose}</Text>
                  <Text style={s.small}>{relDay(c.startedAt)} {fmtTime(c.startedAt)} · {fmtDuration(c.durationSec)}</Text>
                </View>
                {c.outcome && OUTCOME[c.outcome] && <Tag label={OUTCOME[c.outcome].label} tone={OUTCOME[c.outcome].tone} />}
                <Ionicons name="chevron-forward" size={15} color={C.faint} />
              </Pressable>
            ))}
          </Card>
        </>)}

        {p.feedback.length > 0 && (<>
          <Section title="Feedback" />
          {p.feedback.map((f: any) => (
            <Card key={f.id} style={{ gap: 4 }}>
              <View style={[s.row, { justifyContent: "space-between" }]}><Stars n={f.rating ?? 0} /><Text style={s.small}>{relDay(f.createdAt)} · {f.channel === "SMS" ? "Text" : "Call"}</Text></View>
              {!!f.comment && <Text style={{ color: C.text }}>{f.comment}</Text>}
            </Card>
          ))}
        </>)}
      </ScrollView>
    </SafeAreaView>
  );
}

function Visit({ a }: { a: any }) {
  return (
    <Card style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View style={{ width: 46, alignItems: "center" }}>
        <Text style={{ fontSize: 12, color: C.muted, fontWeight: "600" }}>{relDay(a.startAt)}</Text>
        <Text style={{ fontSize: 14, color: C.ink, fontWeight: "800" }}>{fmtTime(a.startAt)}</Text>
      </View>
      <View style={{ flex: 1 }}>
        <Text style={s.name}>{a.service?.name ?? "Appointment"}</Text>
        <Text style={s.small}>{a.provider?.name ?? "Any dentist"}{a.source?.startsWith("AI") ? " · booked by AI" : ""}</Text>
      </View>
      <Pill value={a.status} />
    </Card>
  );
}
