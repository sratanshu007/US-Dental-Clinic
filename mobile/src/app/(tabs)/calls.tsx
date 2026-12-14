// Calls: every call the AI handled, with outcome, length and a "needs review" flag. Tap for transcript + recording.
import { Ionicons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, RefreshControl, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { C, Chips, Empty, ErrorText, Header, Kpi, Loading, SearchBox, Segmented, Tag, s } from "../../components/ui";
import { OUTCOME, PURPOSE, addDays, api, fmtDuration, fmtPhone, fmtTime, patientName, relDay, todayISO } from "../../lib/api";

type Range = "today" | "7" | "30";
type Kind = "all" | "booked" | "review" | "outbound";

export default function Calls() {
  const [range, setRange] = useState<Range>("today");
  const [kind, setKind] = useState<Kind>("all");
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  // Search after the user stops typing
  useEffect(() => { const t = setTimeout(() => setQuery(q.trim()), 350); return () => clearTimeout(t); }, [q]);

  const load = useCallback(async () => {
    const to = todayISO();
    const from = range === "today" ? to : addDays(to, range === "7" ? -6 : -29);
    const params = new URLSearchParams({ from, to });
    if (query) params.set("q", query);
    try {
      setRows(await api<any[]>(`/api/calls?${params}`));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [range, query]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const all = rows ?? [];
  const booked = all.filter((c) => c.outcome === "BOOKED" || c.outcome === "RESCHEDULED").length;
  const review = all.filter((c) => c.needsReview).length;
  const minutes = Math.round(all.reduce((t, c) => t + (c.durationSec ?? 0), 0) / 60);
  const list = all.filter((c) =>
    kind === "all" ? true : kind === "booked" ? ["BOOKED", "RESCHEDULED"].includes(c.outcome) : kind === "review" ? c.needsReview : c.direction === "OUTBOUND");

  const top = (
    <View>
      <Header over="AI receptionist" title="Calls" />
      <Segmented value={range} onChange={setRange} options={[["today", "Today"], ["7", "7 days"], ["30", "30 days"]]} />
      <View style={{ flexDirection: "row", gap: 8, marginBottom: 12 }}>
        <Kpi label="Calls" value={all.length} icon="call-outline" />
        <Kpi label="Booked" value={booked} icon="calendar-outline" color={C.green} />
        <Kpi label="Minutes" value={minutes} icon="time-outline" color={C.blue} />
      </View>
      <SearchBox value={q} onChange={setQ} placeholder="Search name or phone" />
      <View style={{ marginBottom: 10 }}>
        <Chips value={kind} onChange={setKind} options={[["all", "All"], ["booked", "Booked"], ["review", `Needs review${review ? ` (${review})` : ""}`], ["outbound", "AI called out"]]} />
      </View>
      <ErrorText error={error} />
    </View>
  );

  if (!rows && !error) return <SafeAreaView style={s.screen}><Loading /></SafeAreaView>;

  return (
    <SafeAreaView style={s.screen} edges={["top"]}>
      <FlatList
        data={list}
        keyExtractor={(c) => c.id}
        ListHeaderComponent={top}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 30 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}
        ListEmptyComponent={<Empty icon="call-outline" text={query ? "No calls match your search." : "No calls in this period yet."} />}
        renderItem={({ item: c }) => <CallRow c={c} showDay={range !== "today"} />}
      />
    </SafeAreaView>
  );
}

export function CallRow({ c, showDay }: { c: any; showDay?: boolean }) {
  const o = c.outcome ? OUTCOME[c.outcome] : null;
  const out = c.direction === "OUTBOUND";
  return (
    <Pressable onPress={() => router.push(`/call/${c.id}`)} style={({ pressed }) => [s.card, { flexDirection: "row", gap: 12, alignItems: "center", opacity: pressed ? 0.7 : 1 }]}>
      <View style={{ width: 40, height: 40, borderRadius: 20, backgroundColor: out ? C.violetSoft : C.brandSoft, alignItems: "center", justifyContent: "center" }}>
        <Ionicons name={out ? "arrow-up-outline" : "arrow-down-outline"} size={18} color={out ? C.violet : C.brand} style={{ transform: [{ rotate: "45deg" }] }} />
      </View>
      <View style={{ flex: 1, gap: 3 }}>
        <Text style={s.name} numberOfLines={1}>{c.patient ? patientName(c.patient) : fmtPhone(out ? c.toNumber : c.fromNumber)}</Text>
        <Text style={s.small} numberOfLines={1}>{PURPOSE[c.purpose] ?? c.purpose} · {fmtDuration(c.durationSec)}</Text>
        <View style={[s.row, { gap: 6 }]}>
          {o && <Tag label={o.label} tone={o.tone} />}
          {c.needsReview && <Tag label="Needs review" tone="red" icon="alert-circle" />}
          {c.hasRecording && <Ionicons name="mic-outline" size={13} color={C.faint} />}
        </View>
      </View>
      <View style={{ alignItems: "flex-end" }}>
        <Text style={{ fontSize: 13, fontWeight: "600", color: C.text }}>{fmtTime(c.startedAt)}</Text>
        {showDay && <Text style={s.small}>{relDay(c.startedAt)}</Text>}
      </View>
    </Pressable>
  );
}
