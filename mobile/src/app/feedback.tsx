// Feedback from patients after their visit (AI call or text). Low ratings first if you filter.
import { Ionicons } from "@expo/vector-icons";
import { router, useFocusEffect } from "expo-router";
import { useCallback, useState } from "react";
import { FlatList, RefreshControl, Text, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { BackBar, C, Card, Chips, Empty, ErrorText, Kpi, Loading, s } from "../components/ui";
import { api, patientName, relDay } from "../lib/api";

type F = "all" | "low" | "high";

export default function Feedback() {
  const [f, setF] = useState<F>("all");
  const [rows, setRows] = useState<any[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      setRows(await api<any[]>(`/api/feedback${f === "all" ? "" : `?rating=${f}`}`));
      setError(null);
    } catch (e: any) { setError(e.message); }
  }, [f]);
  useFocusEffect(useCallback(() => { load(); }, [load]));

  const rated = (rows ?? []).filter((x) => x.rating);
  const avg = rated.length ? (rated.reduce((t, x) => t + x.rating, 0) / rated.length).toFixed(1) : "–";
  const low = rated.filter((x) => x.rating <= 3).length;

  if (!rows && !error) return <SafeAreaView style={s.screen}><Loading /></SafeAreaView>;
  return (
    <SafeAreaView style={s.screen} edges={["top"]}>
      <FlatList
        data={rows ?? []}
        keyExtractor={(x) => x.id}
        contentContainerStyle={{ paddingHorizontal: 16, paddingBottom: 30 }}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={async () => { setRefreshing(true); await load(); setRefreshing(false); }} />}
        ListHeaderComponent={
          <View style={{ paddingTop: 16 }}>
            <BackBar title="Patient feedback" onBack={() => router.back()} />
            <View style={{ flexDirection: "row", gap: 8, marginBottom: 12 }}>
              <Kpi label="Average" value={`${avg} ★`} icon="star-outline" color="#f59e0b" />
              <Kpi label="Ratings" value={rated.length} icon="chatbubbles-outline" />
              <Kpi label="3★ or less" value={low} icon="alert-circle-outline" color={C.red} />
            </View>
            <View style={{ marginBottom: 10 }}><Chips value={f} onChange={setF} options={[["all", "All"], ["low", "Low (1–3★)"], ["high", "Happy (4–5★)"]]} /></View>
            <ErrorText error={error} />
          </View>
        }
        ListEmptyComponent={<Empty icon="star-outline" text="No feedback yet." />}
        renderItem={({ item: x }) => (
          <Card onPress={() => router.push(`/patient/${x.patient.id}`)} style={{ gap: 6, borderLeftWidth: x.rating && x.rating <= 3 ? 3 : 0, borderLeftColor: C.red }}>
            <View style={[s.row, { justifyContent: "space-between" }]}>
              <Text style={s.name}>{patientName(x.patient)}</Text>
              <View style={{ flexDirection: "row" }}>{[1, 2, 3, 4, 5].map((i) => <Ionicons key={i} name={i <= (x.rating ?? 0) ? "star" : "star-outline"} size={14} color="#f59e0b" />)}</View>
            </View>
            {!!x.comment && <Text style={{ color: C.text, lineHeight: 20 }}>“{x.comment}”</Text>}
            <Text style={s.small}>{relDay(x.createdAt)} · {x.channel === "SMS" ? "by text" : "on a call"}</Text>
          </Card>
        )}
      />
    </SafeAreaView>
  );
}
