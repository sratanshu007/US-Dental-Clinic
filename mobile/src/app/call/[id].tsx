// One call: what happened (summary), who it was, the recording and the full transcript.
import { Ionicons } from "@expo/vector-icons";
import { useAudioPlayer, useAudioPlayerStatus } from "expo-audio";
import { router, useLocalSearchParams } from "expo-router";
import { useEffect, useState } from "react";
import { Linking, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Avatar, BackBar, Btn, C, Card, ErrorText, Loading, Section, Tag, s } from "../../components/ui";
import { API_URL, OUTCOME, PURPOSE, api, authHeaders, fmtDuration, fmtPhone, fmtTime, patientName, relDay } from "../../lib/api";

function qualityText(q: Record<string, number> | null): string {
  if (!q) return "";
  return [
    q.toolFailures ? `${q.toolFailures} schedule lookup(s) failed` : "",
    q.responseFailures ? `${q.responseFailures} reply error(s)` : "",
    q.slowReplies ? `${q.slowReplies} slow repl${q.slowReplies > 1 ? "ies" : "y"}` : "",
    q.slowTools ? `${q.slowTools} slow lookup(s)` : "",
  ].filter(Boolean).join(", ");
}

export default function CallDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const [c, setC] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api(`/api/calls/${id}`).then(setC).catch((e) => setError(e.message));
  }, [id]);

  if (!c) return <SafeAreaView style={s.screen}><View style={{ padding: 16 }}><BackBar onBack={() => router.back()} /></View>{error ? <ErrorText error={error} /> : <Loading />}</SafeAreaView>;

  const out = c.direction === "OUTBOUND";
  const other = out ? c.toNumber : c.fromNumber;
  const o = c.outcome ? OUTCOME[c.outcome] : null;
  const lines: { who: "AI" | "Caller"; text: string }[] = (c.transcript ?? "")
    .split("\n").filter(Boolean)
    .map((l: string) => (l.startsWith("AI:") ? { who: "AI" as const, text: l.slice(3).trim() } : { who: "Caller" as const, text: l.replace(/^Caller:/, "").trim() }));

  return (
    <SafeAreaView style={s.screen} edges={["top"]}>
      <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: 40 }}>
        <BackBar title={PURPOSE[c.purpose] ?? "Call"} onBack={() => router.back()} />

        <Card style={{ gap: 10 }}>
          <View style={[s.row, { gap: 12 }]}>
            <Avatar name={c.patient ? patientName(c.patient) : "?"} size={46} />
            <View style={{ flex: 1 }}>
              <Text style={s.name}>{c.patient ? patientName(c.patient) : "Unknown caller"}</Text>
              <Text style={s.small}>{fmtPhone(other)} · {out ? "AI called them" : "They called"}</Text>
            </View>
          </View>
          <View style={[s.row, { gap: 6, flexWrap: "wrap" }]}>
            {o && <Tag label={o.label} tone={o.tone} />}
            <Tag label={`${relDay(c.startedAt)} ${fmtTime(c.startedAt)}`} icon="time-outline" />
            <Tag label={fmtDuration(c.durationSec)} icon="hourglass-outline" />
          </View>
          <View style={[s.row, { gap: 8 }]}>
            <View style={{ flex: 1 }}><Btn icon="call-outline" title="Call back" onPress={() => Linking.openURL(`tel:${other}`)} /></View>
            {c.patient && <View style={{ flex: 1 }}><Btn icon="person-outline" title="Patient" onPress={() => router.push(`/patient/${c.patient.id}`)} /></View>}
          </View>
        </Card>

        {c.needsReview && (
          <Card style={{ backgroundColor: C.redSoft, gap: 4 }}>
            <View style={s.row}><Ionicons name="alert-circle" size={17} color={C.red} /><Text style={{ fontWeight: "700", color: C.red }}>Needs review</Text></View>
            <Text style={{ color: C.red, fontSize: 13 }}>{qualityText(c.quality) || "Something went wrong on this call."} Listen to it and tell your Deific Digital contact if the AI got something wrong.</Text>
          </Card>
        )}

        {!!c.summary && (<>
          <Section title="Summary" />
          <Card><Text style={{ color: C.text, fontSize: 14.5, lineHeight: 21 }}>{c.summary}</Text></Card>
        </>)}

        {c.hasRecording && (<>
          <Section title="Recording" />
          <Recording id={c.id} seconds={c.recordingSeconds} />
        </>)}

        <Section title="Transcript" />
        {lines.length === 0 ? (
          <Card><Text style={s.small}>No transcript (it may have been deleted after the retention period).</Text></Card>
        ) : (
          <View style={{ gap: 8 }}>
            {lines.map((l, i) => (
              <View key={i} style={{ alignSelf: l.who === "AI" ? "flex-start" : "flex-end", maxWidth: "86%", backgroundColor: l.who === "AI" ? "#fff" : C.brand, borderRadius: 16, paddingHorizontal: 12, paddingVertical: 8, borderWidth: l.who === "AI" ? 1 : 0, borderColor: C.line }}>
                <Text style={{ fontSize: 11, fontWeight: "700", color: l.who === "AI" ? C.brand : "rgba(255,255,255,0.8)", marginBottom: 2 }}>{l.who === "AI" ? "AI receptionist" : "Caller"}</Text>
                <Text style={{ fontSize: 14.5, lineHeight: 20, color: l.who === "AI" ? C.ink : "#fff" }}>{l.text}</Text>
              </View>
            ))}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

/** Streams the encrypted recording from the API with the user's login. Every play is audit-logged by the API. */
function Recording({ id, seconds }: { id: string; seconds?: number | null }) {
  const player = useAudioPlayer({ uri: `${API_URL}/api/calls/${id}/recording`, headers: authHeaders() });
  const st = useAudioPlayerStatus(player);
  const dur = st.duration || seconds || 0;
  const pct = dur ? Math.min(100, (st.currentTime / dur) * 100) : 0;
  const toggle = () => {
    if (st.playing) player.pause();
    else {
      if (dur && st.currentTime >= dur - 0.2) player.seekTo(0);
      player.play();
    }
  };
  return (
    <Card style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <Pressable onPress={toggle} style={{ width: 44, height: 44, borderRadius: 22, backgroundColor: C.brand, alignItems: "center", justifyContent: "center" }}>
        <Ionicons name={st.playing ? "pause" : "play"} size={20} color="#fff" style={{ marginLeft: st.playing ? 0 : 2 }} />
      </Pressable>
      <View style={{ flex: 1, gap: 6 }}>
        <View style={{ height: 6, borderRadius: 3, backgroundColor: C.line, overflow: "hidden" }}>
          <View style={{ width: `${pct}%`, height: "100%", backgroundColor: C.brand }} />
        </View>
        <Text style={s.small}>{st.isBuffering && !st.playing ? "Loading…" : `${fmtDuration(st.currentTime)} / ${fmtDuration(dur)}`}</Text>
      </View>
      {[-10, 10].map((d) => (
        <Pressable key={d} onPress={() => player.seekTo(Math.max(0, Math.min(dur, st.currentTime + d)))} hitSlop={6}>
          <Ionicons name={d < 0 ? "play-back-outline" : "play-forward-outline"} size={20} color={C.muted} />
        </Pressable>
      ))}
    </Card>
  );
}
