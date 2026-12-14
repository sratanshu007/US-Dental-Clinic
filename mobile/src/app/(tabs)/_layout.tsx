import { Ionicons } from "@expo/vector-icons";
import { Redirect, useFocusEffect } from "expo-router";
import Tabs from "expo-router/tabs";
import { useCallback, useState } from "react";
import { C, Loading, type IconName } from "../../components/ui";
import { api, todayISO } from "../../lib/api";
import { useAuth } from "../../lib/auth";

const icon = (name: IconName, active: IconName) => ({ color, focused }: { color: any; focused: boolean }) =>
  <Ionicons name={focused ? active : name} size={23} color={color} />;

export default function TabsLayout() {
  const { user, ready } = useAuth();
  const [badges, setBadges] = useState({ crm: 0, alerts: 0, review: 0 });

  const load = useCallback(() => {
    if (!user) return;
    api<any[]>(`/api/calls?from=${todayISO()}&to=${todayISO()}`).then((c) => setBadges((b) => ({ ...b, review: c.filter((x) => x.needsReview).length }))).catch(() => {});
    api<any[]>("/api/notifications?unread=1").then((n) => setBadges((b) => ({ ...b, alerts: n.length }))).catch(() => {});
    api<any>("/api/crm/summary").then((s) => setBadges((b) => ({ ...b, crm: s.stages.NEW.count + s.tasks.overdue }))).catch(() => {});
  }, [user]);
  useFocusEffect(load);

  if (!ready) return <Loading />;
  if (!user) return <Redirect href="/login" />;

  return (
    <Tabs
      backBehavior="history"
      screenListeners={{ focus: load }}
      screenOptions={{
        headerShown: false,
        tabBarActiveTintColor: C.brand,
        tabBarInactiveTintColor: C.faint,
        tabBarLabelStyle: { fontSize: 11, fontWeight: "600" },
        tabBarStyle: { borderTopColor: C.line, backgroundColor: "rgba(255,255,255,0.97)" },
        tabBarBadgeStyle: { backgroundColor: "#ef4444", fontSize: 10 },
      }}
    >
      <Tabs.Screen name="index" options={{ title: "Today", tabBarIcon: icon("calendar-outline", "calendar") }} />
      <Tabs.Screen name="calls" options={{ title: "Calls", tabBarIcon: icon("call-outline", "call"), tabBarBadge: badges.review || undefined }} />
      <Tabs.Screen name="patients" options={{ title: "Patients", tabBarIcon: icon("people-outline", "people") }} />
      <Tabs.Screen name="alerts" options={{ title: "Alerts", tabBarIcon: icon("notifications-outline", "notifications"), tabBarBadge: badges.alerts || undefined }} />
      <Tabs.Screen name="more" options={{ title: "More", tabBarIcon: icon("ellipsis-horizontal-circle-outline", "ellipsis-horizontal-circle"), tabBarBadge: badges.crm || undefined }} />
      {/* Opened from More (no tab of their own) */}
      <Tabs.Screen name="report" options={{ href: null }} />
      <Tabs.Screen name="crm" options={{ href: null }} />
    </Tabs>
  );
}
