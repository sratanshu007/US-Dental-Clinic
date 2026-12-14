// Patients: search everyone who called or booked. Tap for visits, calls and feedback.
import { Ionicons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useEffect, useState } from "react";
import { FlatList, Pressable, RefreshControl, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Avatar, C, Chips, Empty, ErrorText, Header, Loading, SearchBox, Tag, s } from "../../components/ui";
import { api, fmtPhone, fmtTime, patientName, relDay } from "../../lib/api";

type Filter = "all" | "upcoming" | "new" | "nocall";

export default function Patients() {
  const [q, setQ] = useState("");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  useEffect(() => { const t = setTimeout(() => setQuery(q.trim()), 350); return () => clearTimeout(t); }, [q]);

  const load = useCallback(async () => {
    const p = new URLSearchParams();
    if (query) p.set("q", query);
    if (filter === "upcoming") p.set("upcoming", "yes");
    if (filter === "new") p.set("type", "new");
    if (filter === "nocall") p.set("consent", "nocall");
    try {
      setRows(await api<any[]>(`/api/patients?${p}`));
      setError(null);
    } catch (e: any) {
      setError(e.message);
    }
  }, [query, filter]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const top = (
    <View>
      <Header over="Everyone who called or booked" title="Patients" />
      <SearchBox value={q} onChange={setQ} placeholder="Search name or phone" />
      <View style={{ marginBottom: 10 }}>
        <Chips value={filter} onChange={setFilter} options={[["all", "All"], ["upcoming", "Has a visit"], ["new", "New patients"], ["nocall", "No call consent"]]} />
      </View>
      <ErrorText error={error} />
      {rows && rows.length >= 200 && <Text style={[s.small, { marginBottom: 8 }]}>Showing the 200 newest. Search to find others.</Text>}
    </View>
  );

  if (!rows && !error) return <SafeAreaView style={s.screen}><Loading /></SafeAreaView>;

  return (
    <SafeAreaView style={s.screen} edges={["top"]}>
      <FlatList
        data={rows ?? []}
        keyExtractor={(p) => p.id}
        ListHeaderComponent={top}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 30 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}
        ListEmptyComponent={<Empty icon="people-outline" text={query ? "No patient matches your search." : "No patients yet."} />}
        renderItem={({ item: p }) => (
          <Pressable onPress={() => router.push(`/patient/${p.id}`)} style={({ pressed }) => [s.card, { flexDirection: "row", alignItems: "center", gap: 12, opacity: pressed ? 0.7 : 1 }]}>
            <Avatar name={patientName(p)} size={40} />
            <View style={{ flex: 1, gap: 3 }}>
              <View style={[s.row, { gap: 6 }]}>
                <Text style={[s.name, { flexShrink: 1 }]} numberOfLines={1}>{patientName(p)}</Text>
                {p.isNew && <Tag label="New" tone="blue" />}
              </View>
              <Text style={s.small}>{fmtPhone(p.phone)}</Text>
              {p.nextAppointmentAt
                ? <Text style={{ fontSize: 12.5, color: C.green, fontWeight: "600" }}>Next visit: {relDay(p.nextAppointmentAt)}, {fmtTime(p.nextAppointmentAt)}</Text>
                : <Text style={s.small}>No upcoming visit</Text>}
            </View>
            <Ionicons name="chevron-forward" size={17} color={C.faint} />
          </Pressable>
        )}
      />
    </SafeAreaView>
  );
}
