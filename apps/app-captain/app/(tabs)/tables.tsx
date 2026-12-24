import React, { useEffect, useMemo, useState } from "react";
import { View, StyleSheet, FlatList, RefreshControl, Text, Alert, ScrollView, Pressable } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useRouter } from "expo-router";
import { useDataStore } from "../../src/stores/data.store";
import { useCartStore } from "../../src/stores/cart.store";
import { TableCard } from "../../src/components/TableCard";
import { FloorPlanView } from "../../src/components/FloorPlanView";
import { colors, spacing, fontSize, fontWeight, radius } from "../../src/config/theme";
import { updateTableStatus, getAllReservations, type TableResponse, type ReservationResponse } from "../../src/services/api";

export default function TablesScreen() {
  const { tables, fetchTables, tablesLoading } = useDataStore();
  const { setTable, clearCart } = useCartStore();
  const router = useRouter();
  const [refreshing, setRefreshing] = useState(false);
  const [reservations, setReservations] = useState<ReservationResponse[]>([]);
  const [view, setView] = useState<"map" | "list">("map");
  const [selectedSection, setSelectedSection] = useState<string | null>(null);

  // Sections are the rooms of the floor plan, in the same order as the POS.
  const sections = useMemo(() => {
    const seen = new Map<string, number>();
    for (const t of tables) {
      const key = t.section || "DEFAULT";
      seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return Array.from(seen.entries()).map(([id, count]) => ({
      id,
      name: id === "DEFAULT" ? "Main Area" : id,
      count,
    }));
  }, [tables]);
  const activeSection =
    sections.find((s) => s.id === selectedSection)?.id ?? sections[0]?.id ?? "DEFAULT";
  const sectionTables = useMemo(
    () => tables.filter((t) => (t.section || "DEFAULT") === activeSection),
    [tables, activeSection]
  );

  const loadData = async () => {
    await fetchTables();
    try {
      const res = await getAllReservations();
      setReservations(res);
    } catch (e) {
      console.error("Failed to load reservations", e);
    }
  };

  useEffect(() => {
    loadData();
  }, [fetchTables]);

  const handleRefresh = async () => {
    setRefreshing(true);
    await loadData();
    setRefreshing(false);
  };

  const handleTablePress = (table: TableResponse) => {
    Alert.alert(
      `Table: ${table.name}`,
      `What would you like to do?`,
      [
        {
          text: table.currentOrderId ? "View Order" : "Start Order",
          onPress: () => {
            if (table.currentOrderId) {
              router.push(`/order/${table.currentOrderId}`);
            } else {
              clearCart();
              setTable(table.id, table.name);
              router.push("/(tabs)/menu");
            }
          },
        },
          ...(table.currentOrderId ? [{
            text: "Add Items",
            onPress: () => {
              clearCart();
              setTable(table.id, table.name);
              useCartStore.getState().setExistingOrder(table.currentOrderId!);
              router.push("/(tabs)/menu");
            }
          }] : []),
          {
            text: "Reserve Table",
            onPress: () => {
              router.push(`/reserve/${table.id}`);
            },
          },
          {
            text: "Mark as Available",
            onPress: async () => {
              try {
                await updateTableStatus(table.id, "AVAILABLE");
                fetchTables();
              } catch (e) {
                Alert.alert("Error", e instanceof Error && e.message ? e.message : "Could not update table status.");
              }
            },
            style: "destructive",
          },
          {
            text: "Cancel",
            style: "cancel",
          },
        ]
      );
  };

  if (!tablesLoading && tables.length === 0) {
    return (
      <View style={styles.emptyContainer}>
        <Text style={styles.emptyText}>No tables configured.</Text>
      </View>
    );
  }

  const refreshControl = (
    <RefreshControl refreshing={refreshing} onRefresh={handleRefresh} tintColor={colors.accent} />
  );

  return (
    <View style={styles.container}>
      <View style={styles.toolbar}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {sections.map((section) => {
            const selected = section.id === activeSection;
            return (
              <Pressable
                key={section.id}
                onPress={() => setSelectedSection(section.id)}
                style={[styles.chip, selected && styles.chipSelected]}
              >
                <Text style={[styles.chipText, selected && styles.chipTextSelected]}>
                  {section.name} · {section.count}
                </Text>
              </Pressable>
            );
          })}
        </ScrollView>
        <Pressable
          onPress={() => setView(view === "map" ? "list" : "map")}
          style={styles.viewToggle}
          accessibilityLabel={view === "map" ? "Show as list" : "Show as floor plan"}
        >
          <Ionicons name={view === "map" ? "list-outline" : "map-outline"} size={18} color={colors.textPrimary} />
        </Pressable>
      </View>

      {view === "map" ? (
        <ScrollView contentContainerStyle={styles.listContent} refreshControl={refreshControl}>
          <FloorPlanView tables={sectionTables} reservations={reservations} onPress={handleTablePress} />
        </ScrollView>
      ) : (
        <FlatList
          data={sectionTables}
          keyExtractor={(item) => item.id}
          numColumns={2}
          contentContainerStyle={styles.listContent}
          columnWrapperStyle={styles.row}
          refreshControl={refreshControl}
          renderItem={({ item }) => (
            <View style={styles.cardWrapper}>
              <TableCard
                table={item}
                reservations={reservations.filter(r => r.tableId === item.id)}
                onPress={handleTablePress}
              />
            </View>
          )}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.bg,
  },
  listContent: {
    padding: spacing.md,
  },
  toolbar: {
    flexDirection: "row",
    alignItems: "center",
    paddingRight: spacing.md,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
    backgroundColor: colors.bgCard,
  },
  chips: {
    gap: spacing.sm,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  chip: {
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.xs + 2,
    borderRadius: radius.full,
    backgroundColor: colors.bgInput,
  },
  chipSelected: {
    backgroundColor: colors.accent,
  },
  chipText: {
    color: colors.textSecondary,
    fontSize: fontSize.sm,
    fontWeight: fontWeight.semibold,
  },
  chipTextSelected: {
    color: colors.textPrimary,
  },
  viewToggle: {
    marginLeft: "auto",
    padding: spacing.sm,
    borderRadius: radius.md,
    backgroundColor: colors.bgInput,
  },
  row: {
    gap: spacing.md,
    marginBottom: spacing.md,
  },
  cardWrapper: {
    flex: 1,
    maxWidth: "50%",
  },
  emptyContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.bg,
  },
  emptyText: {
    color: colors.textSecondary,
    fontSize: fontSize.md,
    fontWeight: fontWeight.medium,
  },
});
