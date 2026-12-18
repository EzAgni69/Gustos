/**
 * Gusto Captain — FloorPlanView
 *
 * One section's tables drawn where they stand in the restaurant, from the
 * layout set in the ERP. Uses the same placement as the POS (resolveFloorPlan),
 * so both show the same map. Fits the plan to the screen width; a plan too wide
 * for the phone scrolls sideways instead of shrinking tables past tappable size.
 */

import React, { useMemo } from "react";
import { View, Text, Pressable, ScrollView, StyleSheet, useWindowDimensions } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { resolveFloorPlan } from "@gusto/core-logic";
import { colors, fontSize, fontWeight, radius, spacing } from "../config/theme";
import type { TableResponse, ReservationResponse } from "../services/api";

const MIN_CELL = 26;
const MAX_CELL = 64;
const GAP = 3;

const STATUS_COLORS: Record<string, string> = {
  AVAILABLE: colors.tableAvailable,
  OCCUPIED: colors.tableOccupied,
  RESERVED: colors.tableReserved,
  CLEANING: colors.tableCleaning,
};

interface FloorPlanViewProps {
  tables: TableResponse[];
  reservations: ReservationResponse[];
  onPress: (table: TableResponse) => void;
  /** Horizontal padding of the parent, so the plan fits the visible width. */
  horizontalPadding?: number;
}

export function FloorPlanView({ tables, reservations, onPress, horizontalPadding = spacing.md }: FloorPlanViewProps) {
  const { width: screenWidth } = useWindowDimensions();

  const plan = useMemo(
    () => resolveFloorPlan([...tables].sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))),
    [tables]
  );

  const available = screenWidth - horizontalPadding * 2;
  const cell = Math.min(MAX_CELL, Math.max(MIN_CELL, Math.floor(available / plan.cols)));
  const planWidth = plan.cols * cell;
  const planHeight = plan.rows * cell;

  const upcomingByTable = useMemo(() => {
    const now = Date.now();
    const map = new Map<string, number>();
    for (const r of reservations) {
      const at = new Date(r.reservationTime).getTime();
      if (at > now && (!map.has(r.tableId) || at < map.get(r.tableId)!)) map.set(r.tableId, at);
    }
    return map;
  }, [reservations]);

  const canvas = (
    <View style={{ width: planWidth, height: planHeight }}>
      {plan.tables.map((table) => {
        const width = table.width * cell - GAP * 2;
        const height = table.height * cell - GAP * 2;
        const accent = STATUS_COLORS[table.status] ?? colors.textSecondary;
        const round = table.shape === "ROUND";
        const roomy = width >= 70 && height >= 70;
        const hasReservation = upcomingByTable.has(table.id);
        return (
          <Pressable
            key={table.id}
            onPress={() => onPress(table)}
            accessibilityRole="button"
            accessibilityLabel={`Table ${table.name}, ${table.capacity} seats, ${table.status.toLowerCase()}`}
            style={({ pressed }) => [
              styles.table,
              {
                left: table.x * cell + GAP,
                top: table.y * cell + GAP,
                width,
                height,
                borderColor: accent,
                backgroundColor: accent + (table.status === "AVAILABLE" ? "14" : "33"),
                borderRadius: round ? Math.min(width, height) / 2 : radius.md,
              },
              pressed && styles.pressed,
            ]}
          >
            <Text numberOfLines={1} style={[styles.name, !roomy && styles.nameSmall]}>
              {table.name}
            </Text>
            {table.currentOrder ? (
              <Text numberOfLines={1} style={[styles.amount, !roomy && styles.amountSmall]}>
                ₹{Number(table.currentOrder.totalAmount).toFixed(0)}
              </Text>
            ) : (
              roomy && (
                <View style={styles.capacityRow}>
                  <Ionicons name="people-outline" size={11} color={colors.textSecondary} />
                  <Text style={styles.capacity}>{table.capacity}</Text>
                </View>
              )
            )}
            {hasReservation && (
              <View style={[styles.reservationDot, round && styles.reservationDotRound]}>
                <Ionicons name="calendar" size={9} color={colors.bg} />
              </View>
            )}
          </Pressable>
        );
      })}
    </View>
  );

  return planWidth > available ? (
    <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={styles.horizontal}>
      {canvas}
    </ScrollView>
  ) : (
    <View style={styles.centered}>{canvas}</View>
  );
}

const styles = StyleSheet.create({
  horizontal: { paddingBottom: spacing.sm },
  centered: { alignItems: "center" },
  table: {
    position: "absolute",
    borderWidth: 1.5,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 2,
  },
  pressed: { opacity: 0.7, transform: [{ scale: 0.97 }] },
  name: { color: colors.textPrimary, fontSize: fontSize.md, fontWeight: fontWeight.bold },
  nameSmall: { fontSize: fontSize.xs },
  amount: { color: colors.textPrimary, fontSize: fontSize.sm, fontWeight: fontWeight.semibold, marginTop: 2 },
  amountSmall: { fontSize: 10, marginTop: 0 },
  capacityRow: { flexDirection: "row", alignItems: "center", gap: 2, marginTop: 2 },
  capacity: { color: colors.textSecondary, fontSize: fontSize.xs },
  reservationDot: {
    position: "absolute",
    top: 3,
    right: 3,
    width: 14,
    height: 14,
    borderRadius: 7,
    backgroundColor: colors.info,
    alignItems: "center",
    justifyContent: "center",
  },
  reservationDotRound: { top: "12%", right: "12%" },
});
