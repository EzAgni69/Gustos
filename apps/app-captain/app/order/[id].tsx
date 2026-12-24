import { lineAmount } from "@gusto/core-logic";
import React, { useEffect, useState } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Pressable,
  ActivityIndicator,
  Alert,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocalSearchParams, useRouter, useNavigation } from "expo-router";
import * as Haptics from "expo-haptics";
import {
  getOrder,
  fireKOT,
  printBill,
  updateItemQuantity,
  removeOrderItem,
  rushKOT,
  type OrderResponse,
  type KOTResponse,
  type OrderItemResponse,
} from "../../src/services/api";
import { useCartStore } from "../../src/stores/cart.store";
import { onSocketEvent } from "../../src/services/socket";
import { SOCKET_EVENTS } from "../../src/config/constants";
import { StatusBadge } from "../../src/components/StatusBadge";
import { QuantityStepper } from "../../src/components/QuantityStepper";
import { VoidItemModal } from "../../src/components/VoidItemModal";
import { colors, spacing, fontSize, fontWeight, radius } from "../../src/config/theme";
import { Ionicons } from "@expo/vector-icons";

export default function OrderDetailScreen() {
  // Keep the footer above Android's system navigation bar (edge-to-edge).
  const insets = useSafeAreaInsets();
  const footerBottomPadding = Math.max(insets.bottom + spacing.lg, 40);
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const navigation = useNavigation();
  const { setTable, setExistingOrder } = useCartStore();

  const [order, setOrder] = useState<OrderResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [firingKOT, setFiringKOT] = useState(false);
  const [printingBill, setPrintingBill] = useState(false);
  const [rushingKotId, setRushingKotId] = useState<string | null>(null);

  // Void modal state for fired items
  const [voidTargetItem, setVoidTargetItem] = useState<OrderItemResponse | null>(null);
  const [isVoidModalVisible, setIsVoidModalVisible] = useState(false);

  useEffect(() => {
    fetchOrder();

    // Listen for real-time updates to this order
    // The POS sends either the full order or just its id (KOT fired, ready, paid,
    // table transfer/swap, edits from the POS or ERP…) — refetch in the latter case.
    const unsubOrder = onSocketEvent(SOCKET_EVENTS.ORDER_UPDATED, (data: any) => {
      // This bill was merged into another table's bill (here or on another device).
      // Only when this screen is in front — if the merge started from our own
      // transfer screen, that screen handles navigation.
      if (
        data?.type === "TABLE_MERGED" &&
        data.orderId === id &&
        data.mergedIntoOrderId &&
        navigation.isFocused()
      ) {
        router.replace(`/order/${data.mergedIntoOrderId}`);
        return;
      }
      if (data?.order?.id === id) {
        setOrder(data.order);
      } else if (data?.orderId === id) {
        fetchOrder();
      }
    });

    const unsubKOT = onSocketEvent(SOCKET_EVENTS.KOT_STATUS_UPDATE, (data: any) => {
      // Re-fetch order to get updated KOT and Item statuses
      if (!data?.orderId || data.orderId === id) {
        fetchOrder();
      }
    });

    // Someone (this captain, another captain or the POS) rushed a KOT — show the RUSHED badge.
    const unsubRush = onSocketEvent(SOCKET_EVENTS.KOT_RUSH, (data: any) => {
      if (data?.orderId === id) fetchOrder();
    });

    return () => {
      unsubOrder();
      unsubKOT();
      unsubRush();
    };
  }, [id]);

  const fetchOrder = async () => {
    try {
      const data = await getOrder(id);
      setOrder(data);
    } catch (err) {
      console.error("Failed to fetch order", err);
    } finally {
      setLoading(false);
    }
  };

  const handleFireKOT = async () => {
    if (!order) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy);
    setFiringKOT(true);
    try {
      await fireKOT(order.id);
      await fetchOrder(); // Refresh to see new KOTs
    } catch (err) {
      console.error("Failed to fire KOT", err);
      Alert.alert("Error", "Failed to fire KOT. Please try again.");
    } finally {
      setFiringKOT(false);
    }
  };

  const sendRush = async (kot: KOTResponse) => {
    if (!order || rushingKotId) return;
    setRushingKotId(kot.id);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Heavy).catch(() => {});
    try {
      await rushKOT(order.id, kot.id);
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      // Optimistic: socket refresh will confirm.
      setOrder((prev) =>
        prev ? { ...prev, kots: prev.kots.map((k) => (k.id === kot.id ? { ...k, isRush: true } : k)) } : prev
      );
    } catch (err) {
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      const msg = err instanceof Error ? err.message : "Could not rush this KOT.";
      Alert.alert("Rush not sent", msg);
    } finally {
      setRushingKotId(null);
    }
  };

  // First rush fires instantly; repeating it re-sounds the KDS alarm and reprints, so confirm.
  const handleRushKOT = (kot: KOTResponse) => {
    if (!kot.isRush) {
      sendRush(kot);
      return;
    }
    Alert.alert(
      "Rush again?",
      `${kot.kotNumber} is already marked RUSH. Sound the kitchen alarm again?`,
      [
        { text: "Cancel", style: "cancel" },
        { text: "Rush Again", style: "destructive", onPress: () => sendRush(kot) },
      ]
    );
  };

  const handleAddItems = () => {
    if (!order) return;
    setTable(order.tableId || "takeaway", "Current Table");
    setExistingOrder(order.id);
    router.push("/(tabs)/menu");
  };

  const handlePrintBill = async () => {
    if (!order) return;
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
    setPrintingBill(true);
    try {
      await printBill(order.id);
      Alert.alert("Bill sent", "Bill sent to the WiFi printer.");
    } catch (err) {
      console.error("Failed to print bill", err);
      Alert.alert("Print failed", "Could not print the bill. Please check the printer connection.");
    } finally {
      setPrintingBill(false);
    }
  };

  // Unsent item quantity updates (before KOT is fired)
  const handleUpdateUnsentQuantity = async (item: OrderItemResponse, newQty: number) => {
    if (!order) return;

    if (newQty <= 0) {
      Alert.alert(
        "Remove Item",
        `Remove "${item.menuItemName}" from order?`,
        [
          { text: "Cancel", style: "cancel" },
          {
            text: "Remove",
            style: "destructive",
            onPress: async () => {
              try {
                await removeOrderItem(order.id, item.id);
                Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium);
                await fetchOrder();
              } catch (err: unknown) {
                const msg = err instanceof Error ? err.message : "Failed to remove item";
                Alert.alert("Error", msg);
              }
            },
          },
        ]
      );
      return;
    }

    try {
      await updateItemQuantity(order.id, item.id, newQty);
      Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light);
      await fetchOrder();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Failed to update quantity";
      Alert.alert("Error", msg);
    }
  };

  const handleOpenVoidModal = (item: OrderItemResponse) => {
    setVoidTargetItem(item);
    setIsVoidModalVisible(true);
  };

  const handleCloseVoidModal = () => {
    setIsVoidModalVisible(false);
    setVoidTargetItem(null);
  };

  if (loading) {
    return (
      <View style={styles.centerContainer}>
        <ActivityIndicator size="large" color={colors.accent} />
      </View>
    );
  }

  if (!order) {
    return (
      <View style={styles.centerContainer}>
        <Text style={styles.errorText}>Order not found.</Text>
      </View>
    );
  }

  // Filter out voided items from unassigned items
  const unassignedItems = order.items.filter((i) => !i.kotId && i.status !== "VOIDED");
  const kotMap = new Map<string, { kot: KOTResponse; items: OrderItemResponse[] }>();

  order.kots.forEach((kot) => {
    kotMap.set(kot.id, { kot, items: [] });
  });

  order.items.forEach((item) => {
    if (item.kotId && kotMap.has(item.kotId)) {
      kotMap.get(item.kotId)!.items.push(item);
    }
  });

  const parseModifiers = (mods: unknown): string[] => {
    if (!mods) return [];
    if (Array.isArray(mods)) return mods.map(String);
    if (typeof mods === "string") {
      try {
        const parsed = JSON.parse(mods);
        if (Array.isArray(parsed)) return parsed.map(String);
        return [mods];
      } catch {
        return [mods];
      }
    }
    return [];
  };

  const isOrderActive =
    order.status !== "COMPLETED" && order.status !== "CANCELLED" && (order.status as string) !== "MERGED";

  return (
    <View style={styles.container}>
      <View style={styles.header}>
        <Pressable onPress={() => router.back()} style={styles.backButton}>
          <Text style={styles.backButtonText}>← Back</Text>
        </Pressable>
        <Text style={styles.title}>Order #{order.orderNumber}</Text>
        <StatusBadge status={order.status} />
      </View>

      <ScrollView contentContainerStyle={styles.scrollContent}>
        {/* Unsent Items (Pending KOT) */}
        {unassignedItems.length > 0 && (
          <View style={styles.section}>
            <View style={styles.sectionHeader}>
              <View>
                <Text style={styles.sectionTitle}>Unsent Items</Text>
                <Text style={styles.sectionSubtitle}>
                  Not yet fired to kitchen — modify or delete freely
                </Text>
              </View>
              <View style={styles.badgePending}>
                <Text style={styles.badgePendingText}>DRAFT</Text>
              </View>
            </View>
            <View style={styles.card}>
              {unassignedItems.map((item) => {
                const modifiers = parseModifiers(item.modifiers);
                return (
                  <View key={item.id} style={styles.unsentItemRow}>
                    <View style={styles.itemDetails}>
                      <View style={styles.itemHeaderLine}>
                        <Text style={styles.itemName}>{item.menuItemName}</Text>
                        {item.variantName ? (
                          <View style={styles.variantBadge}>
                            <Text style={styles.variantBadgeText}>
                              {item.variantName === '12"'
                                ? '12" L'
                                : item.variantName === '8"'
                                ? '8" R'
                                : item.variantName}
                            </Text>
                          </View>
                        ) : null}
                      </View>

                      {modifiers.length > 0 && (
                        <View style={styles.modifiersWrap}>
                          {modifiers.map((m, idx) => {
                            const isHalf = m.startsWith("L:") && m.includes("R:");
                            const isDrink = m.startsWith("Drink:");
                            return (
                              <View
                                key={idx}
                                style={[
                                  styles.modPill,
                                  isHalf && styles.modPillHalf,
                                  isDrink && styles.modPillDrink,
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.modPillText,
                                    isHalf && styles.modPillTextHalf,
                                    isDrink && styles.modPillTextDrink,
                                  ]}
                                >
                                  {m}
                                </Text>
                              </View>
                            );
                          })}
                        </View>
                      )}

                      {item.notes && (
                        <View style={styles.itemNotesRow}>
                          <Ionicons
                            name="document-text-outline"
                            size={13}
                            color={colors.warning}
                          />
                          <Text style={styles.itemNotes}>{item.notes}</Text>
                        </View>
                      )}

                      <Text style={styles.itemUnitPrice}>
                        ₹{item.unitPrice} each • Total: ₹
                        {lineAmount(item).toFixed(0)}
                      </Text>
                    </View>

                    {/* Stepper & Delete Button for Unsent Items */}
                    <View style={styles.unsentControls}>
                      <QuantityStepper
                        quantity={item.quantity}
                        onChange={(newQ) => handleUpdateUnsentQuantity(item, newQ)}
                        min={0}
                      />
                      <Pressable
                        style={styles.deleteUnsentBtn}
                        onPress={() => handleUpdateUnsentQuantity(item, 0)}
                      >
                        <Ionicons name="trash-outline" size={18} color={colors.danger} />
                      </Pressable>
                    </View>
                  </View>
                );
              })}
            </View>

            <Pressable
              style={({ pressed }) => [
                styles.fireButton,
                pressed && styles.fireButtonPressed,
                firingKOT && styles.fireButtonDisabled,
              ]}
              onPress={handleFireKOT}
              disabled={firingKOT}
            >
              {firingKOT ? (
                <ActivityIndicator color="#fff" />
              ) : (
                <View style={styles.fireBtnContent}>
                  <Ionicons name="flame" size={20} color="#000" />
                  <Text style={styles.fireButtonText}>Fire KOT for Unsent Items</Text>
                </View>
              )}
            </Pressable>
          </View>
        )}

        {/* Existing KOTs */}
        {Array.from(kotMap.values()).map(({ kot, items }) => (
          <View key={kot.id} style={styles.section}>
            <View style={styles.sectionHeader}>
              <View style={styles.kotHeaderRow}>
                <Text style={styles.sectionTitle}>{kot.kotNumber}</Text>
                {kot.station && (
                  <View style={styles.stationBadge}>
                    <Text style={styles.stationBadgeText}>{kot.station}</Text>
                  </View>
                )}
                <View style={styles.firedBadge}>
                  <Ionicons name="flame" size={11} color={colors.accent} />
                  <Text style={styles.firedBadgeText}>FIRED</Text>
                </View>
                {kot.isRush && (
                  <View style={styles.rushBadge}>
                    <Text style={styles.rushBadgeText}>🚨 RUSHED</Text>
                  </View>
                )}
              </View>
              <StatusBadge status={kot.status} />
            </View>
            <View style={styles.card}>
              {items.map((item) => {
                const isVoided = item.status === "VOIDED";
                const modifiers = parseModifiers(item.modifiers);

                return (
                  <View
                    key={item.id}
                    style={[styles.itemRow, isVoided && styles.itemRowVoided]}
                  >
                    <View style={styles.itemQty}>
                      <Text
                        style={[
                          styles.itemQtyText,
                          isVoided && styles.itemQtyTextVoided,
                        ]}
                      >
                        {item.quantity}x
                      </Text>
                    </View>
                    <View style={styles.itemDetails}>
                      <View style={styles.itemHeaderLine}>
                        <Text
                          style={[
                            styles.itemName,
                            isVoided && styles.itemNameVoided,
                          ]}
                        >
                          {item.menuItemName}
                        </Text>
                        {item.variantName ? (
                          <View
                            style={[
                              styles.variantBadge,
                              isVoided && styles.badgeMuted,
                            ]}
                          >
                            <Text
                              style={[
                                styles.variantBadgeText,
                                isVoided && styles.badgeTextMuted,
                              ]}
                            >
                              {item.variantName === '12"'
                                ? '12" L'
                                : item.variantName === '8"'
                                ? '8" R'
                                : item.variantName}
                            </Text>
                          </View>
                        ) : null}

                        {isVoided && (
                          <View style={styles.voidBadge}>
                            <Text style={styles.voidBadgeText}>VOIDED</Text>
                          </View>
                        )}
                      </View>

                      {modifiers.length > 0 && (
                        <View style={styles.modifiersWrap}>
                          {modifiers.map((m, idx) => {
                            const isHalf = m.startsWith("L:") && m.includes("R:");
                            const isDrink = m.startsWith("Drink:");
                            return (
                              <View
                                key={idx}
                                style={[
                                  styles.modPill,
                                  isHalf && styles.modPillHalf,
                                  isDrink && styles.modPillDrink,
                                  isVoided && styles.modPillVoided,
                                ]}
                              >
                                <Text
                                  style={[
                                    styles.modPillText,
                                    isHalf && styles.modPillTextHalf,
                                    isDrink && styles.modPillTextDrink,
                                    isVoided && styles.modPillTextVoided,
                                  ]}
                                >
                                  {m}
                                </Text>
                              </View>
                            );
                          })}
                        </View>
                      )}

                      {item.notes && (
                        <View style={styles.itemNotesRow}>
                          <Ionicons
                            name="document-text-outline"
                            size={13}
                            color={isVoided ? colors.textMuted : colors.warning}
                          />
                          <Text
                            style={[
                              styles.itemNotes,
                              isVoided && styles.itemNotesVoided,
                            ]}
                          >
                            {item.notes}
                          </Text>
                        </View>
                      )}

                      <Text
                        style={[
                          styles.itemPrice,
                          isVoided && styles.itemPriceVoided,
                        ]}
                      >
                        {isVoided
                          ? "Cancelled (Not Billed)"
                          : `₹${lineAmount(item).toFixed(0)}`}
                      </Text>
                    </View>

                    {/* Void / Modify Fired Item button */}
                    {!isVoided && isOrderActive && (
                      <Pressable
                        style={({ pressed }) => [
                          styles.voidItemBtn,
                          pressed && styles.voidItemBtnPressed,
                        ]}
                        onPress={() => handleOpenVoidModal(item)}
                      >
                        <Ionicons
                          name="close-circle-outline"
                          size={14}
                          color={colors.danger}
                        />
                        <Text style={styles.voidItemBtnText}>
                          {item.quantity > 1 ? "Reduce / Void" : "Void"}
                        </Text>
                      </Pressable>
                    )}
                  </View>
                );
              })}
            </View>

            {/* Rush — only while the kitchen is still working on it */}
            {isOrderActive &&
              (kot.status === "PENDING" || kot.status === "IN_PROGRESS") &&
              items.some((i) => i.status !== "VOIDED") && (
                <Pressable
                  style={({ pressed }) => [
                    styles.rushButton,
                    kot.isRush && styles.rushButtonRepeat,
                    pressed && styles.rushButtonPressed,
                    rushingKotId === kot.id && styles.fireButtonDisabled,
                  ]}
                  onPress={() => handleRushKOT(kot)}
                  disabled={rushingKotId !== null}
                  accessibilityRole="button"
                  accessibilityLabel={kot.isRush ? `Rush ${kot.kotNumber} again` : `Rush ${kot.kotNumber} in the kitchen`}
                >
                  {rushingKotId === kot.id ? (
                    <ActivityIndicator color={kot.isRush ? colors.danger : "#fff"} size="small" />
                  ) : (
                    <Text style={[styles.rushButtonText, kot.isRush && styles.rushButtonTextRepeat]}>
                      {kot.isRush ? "🚨 Rush Again" : "🚨 Rush Kitchen"}
                    </Text>
                  )}
                </Pressable>
              )}
          </View>
        ))}

        {/* Totals */}
        <View style={styles.section}>
          <View style={styles.totalsCard}>
            <View style={styles.totalRow}>
              <Text style={styles.totalLabel}>Subtotal</Text>
              <Text style={styles.totalValue}>
                ₹{Number(order.subtotal).toFixed(0)}
              </Text>
            </View>
            <View style={styles.totalRow}>
              <Text style={styles.totalLabel}>Taxes</Text>
              <Text style={styles.totalValue}>
                ₹{Number(order.taxAmount).toFixed(0)}
              </Text>
            </View>
            <View style={[styles.totalRow, styles.grandTotalRow]}>
              <Text style={styles.grandTotalLabel}>Grand Total</Text>
              <Text style={styles.grandTotalValue}>
                ₹{Number(order.totalAmount).toFixed(0)}
              </Text>
            </View>
          </View>
        </View>

        {/* Transfer Table — only for non-completed dine-in orders */}
        {isOrderActive && order.tableId && (
          <Pressable
            style={({ pressed }) => [
              styles.transferButton,
              pressed && styles.transferButtonPressed,
            ]}
            onPress={() =>
              router.push(`/order/transfer?id=${order.id}&tableId=${order.tableId}`)
            }
          >
            <Text style={styles.transferButtonText}>Move / Swap / Merge Table</Text>
          </Pressable>
        )}

        <Pressable
          style={({ pressed }) => [
            styles.printButton,
            pressed && styles.printButtonPressed,
            printingBill && styles.printButtonDisabled,
          ]}
          onPress={handlePrintBill}
          disabled={printingBill}
        >
          {printingBill ? (
            <ActivityIndicator color="#fff" />
          ) : (
            <Text style={styles.printButtonText}>Print Bill</Text>
          )}
        </Pressable>

        {/* Settle Bill — only for non-completed orders */}
        {isOrderActive && (
          <Pressable
            style={({ pressed }) => [
              styles.settleButton,
              pressed && styles.settleButtonPressed,
            ]}
            onPress={() => router.push(`/order/checkout?id=${order.id}`)}
          >
            <Text style={styles.settleButtonText}>Settle Bill</Text>
          </Pressable>
        )}

        {order.status === "COMPLETED" && (
          <View style={styles.settledBanner}>
            <Ionicons
              name="checkmark-circle"
              size={18}
              color={colors.success}
              style={{ marginRight: 6 }}
            />
            <Text style={styles.settledBannerText}>
              This order has been settled
            </Text>
          </View>
        )}

        <View style={{ height: 100 }} />
      </ScrollView>

      {/* Floating Add Items Button — hidden for completed/cancelled orders */}
      {isOrderActive && (
        <View style={[styles.floatingAction, { paddingBottom: footerBottomPadding }]}>
          <Pressable
            style={({ pressed }) => [
              styles.addButton,
              pressed && styles.addButtonPressed,
            ]}
            onPress={handleAddItems}
          >
            <Text style={styles.addButtonText}>+ Add More Items</Text>
          </Pressable>
        </View>
      )}

      {/* Fired KOT Item Modification / Void Modal */}
      <VoidItemModal
        isVisible={isVoidModalVisible}
        item={voidTargetItem}
        orderId={order.id}
        onClose={handleCloseVoidModal}
        onSuccess={fetchOrder}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  centerContainer: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: colors.bg,
  },
  errorText: { color: colors.danger, fontSize: fontSize.lg },
  header: {
    flexDirection: "row",
    alignItems: "center",
    padding: spacing.lg,
    paddingTop: 60,
    backgroundColor: colors.bgCard,
    borderBottomWidth: 1,
    borderBottomColor: colors.border,
  },
  backButton: { marginRight: spacing.md, padding: spacing.xs },
  backButtonText: {
    color: colors.accent,
    fontSize: fontSize.md,
    fontWeight: fontWeight.medium,
  },
  title: {
    flex: 1,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
    color: colors.textPrimary,
  },
  scrollContent: { padding: spacing.md, gap: spacing.xl },
  section: { gap: spacing.sm },
  sectionHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.xs,
  },
  sectionTitle: {
    fontSize: fontSize.lg,
    fontWeight: fontWeight.semibold,
    color: colors.textPrimary,
  },
  sectionSubtitle: { fontSize: fontSize.xs, color: colors.warning },
  badgePending: {
    backgroundColor: colors.warningBg,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.warning,
  },
  badgePendingText: {
    fontSize: 10,
    color: colors.warning,
    fontWeight: fontWeight.bold,
  },
  card: {
    backgroundColor: colors.bgCard,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.md,
  },
  itemRow: {
    flexDirection: "row",
    alignItems: "center",
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
    gap: spacing.sm,
  },
  itemRowVoided: {
    opacity: 0.55,
    backgroundColor: "rgba(239, 68, 68, 0.05)",
  },
  unsentItemRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingVertical: spacing.sm,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderLight,
    gap: spacing.sm,
  },
  unsentControls: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  deleteUnsentBtn: {
    padding: spacing.sm,
    borderRadius: radius.sm,
    backgroundColor: colors.dangerBg,
  },
  itemQty: { width: 32 },
  itemQtyText: {
    color: colors.accent,
    fontWeight: fontWeight.bold,
    fontSize: fontSize.md,
  },
  itemQtyTextVoided: {
    color: colors.textMuted,
    textDecorationLine: "line-through",
  },
  itemDetails: { flex: 1 },
  itemHeaderLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    flexWrap: "wrap",
  },
  itemName: {
    fontSize: fontSize.md,
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  itemNameVoided: {
    textDecorationLine: "line-through",
    color: colors.textMuted,
  },
  variantBadge: {
    backgroundColor: colors.accentBg,
    paddingHorizontal: spacing.xs,
    paddingVertical: 1,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.accent,
  },
  variantBadgeText: {
    fontSize: 10,
    color: colors.accent,
    fontWeight: fontWeight.bold,
  },
  voidBadge: {
    backgroundColor: colors.dangerBg,
    paddingHorizontal: spacing.xs,
    paddingVertical: 1,
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  voidBadgeText: {
    fontSize: 9,
    color: colors.danger,
    fontWeight: fontWeight.bold,
  },
  badgeMuted: {
    borderColor: colors.textMuted,
    backgroundColor: "transparent",
  },
  badgeTextMuted: {
    color: colors.textMuted,
  },
  kotHeaderRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm, flexWrap: "wrap", flexShrink: 1 },
  rushBadge: {
    backgroundColor: colors.dangerBg,
    borderColor: colors.danger,
    borderWidth: 1,
    borderRadius: radius.sm,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  rushBadgeText: { color: colors.danger, fontSize: 10, fontFamily: "Inter_700Bold", letterSpacing: 0.5 },
  rushButton: {
    marginTop: spacing.sm,
    minHeight: 48,
    borderRadius: radius.md,
    backgroundColor: colors.danger,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: spacing.md,
  },
  rushButtonRepeat: {
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.danger,
  },
  rushButtonPressed: { opacity: 0.8 },
  rushButtonText: { color: "#fff", fontSize: 15, fontFamily: "Inter_700Bold" },
  rushButtonTextRepeat: { color: colors.danger },
  stationBadge: {
    backgroundColor: colors.accentBg,
    borderWidth: 1,
    borderColor: colors.accent,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
  },
  stationBadgeText: {
    fontSize: fontSize.xs,
    color: colors.accent,
    fontWeight: fontWeight.bold,
  },
  firedBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    backgroundColor: colors.accentBg,
    paddingHorizontal: spacing.xs,
    paddingVertical: 2,
    borderRadius: radius.sm,
  },
  firedBadgeText: {
    fontSize: 9,
    color: colors.accent,
    fontWeight: fontWeight.bold,
  },
  modifiersWrap: { flexDirection: "row", flexWrap: "wrap", gap: 4, marginTop: 3 },
  modPill: {
    backgroundColor: colors.bgInput,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.sm,
  },
  modPillHalf: {
    backgroundColor: "rgba(249, 115, 22, 0.15)",
    borderWidth: 1,
    borderColor: colors.accent,
  },
  modPillDrink: {
    backgroundColor: "rgba(59, 130, 246, 0.15)",
    borderWidth: 1,
    borderColor: colors.info,
  },
  modPillVoided: {
    backgroundColor: "transparent",
    borderWidth: 1,
    borderColor: colors.border,
  },
  modPillText: { fontSize: 11, color: colors.textSecondary },
  modPillTextHalf: { color: colors.accent, fontWeight: fontWeight.semibold },
  modPillTextDrink: { color: colors.info, fontWeight: fontWeight.semibold },
  modPillTextVoided: { color: colors.textMuted, textDecorationLine: "line-through" },
  itemNotesRow: { flexDirection: "row", alignItems: "center", gap: 4, marginTop: 2 },
  itemNotes: { fontSize: fontSize.sm, color: colors.warning, fontStyle: "italic" },
  itemNotesVoided: { color: colors.textMuted },
  itemUnitPrice: {
    fontSize: fontSize.xs,
    color: colors.textSecondary,
    marginTop: 3,
  },
  itemPrice: {
    fontSize: fontSize.sm,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
    marginTop: 2,
  },
  itemPriceVoided: {
    color: colors.danger,
    fontSize: fontSize.xs,
    fontStyle: "italic",
  },
  voidItemBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    backgroundColor: colors.dangerBg,
    borderWidth: 1,
    borderColor: colors.danger,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
    borderRadius: radius.sm,
  },
  voidItemBtnPressed: {
    opacity: 0.7,
  },
  voidItemBtnText: {
    fontSize: fontSize.xs,
    color: colors.danger,
    fontWeight: fontWeight.bold,
  },
  fireButton: {
    backgroundColor: colors.warning,
    padding: spacing.lg,
    borderRadius: radius.md,
    alignItems: "center",
    marginTop: spacing.sm,
  },
  fireButtonPressed: { opacity: 0.8 },
  fireButtonDisabled: { opacity: 0.5 },
  fireBtnContent: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
  },
  fireButtonText: {
    color: "#000",
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
  },
  printButton: {
    backgroundColor: colors.accent,
    padding: spacing.lg,
    borderRadius: radius.md,
    alignItems: "center",
  },
  printButtonPressed: { opacity: 0.8 },
  printButtonDisabled: { opacity: 0.5 },
  printButtonText: {
    color: "#fff",
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
  },
  settleButton: {
    backgroundColor: colors.success,
    padding: spacing.lg,
    borderRadius: radius.md,
    alignItems: "center",
  },
  settleButtonPressed: { opacity: 0.8 },
  settleButtonText: {
    color: "#fff",
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
  },
  transferButton: {
    backgroundColor: colors.info,
    padding: spacing.lg,
    borderRadius: radius.md,
    alignItems: "center",
    marginBottom: spacing.md,
  },
  transferButtonPressed: { opacity: 0.8 },
  transferButtonText: {
    color: "#fff",
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
  },
  settledBanner: {
    backgroundColor: colors.successBg,
    padding: spacing.lg,
    borderRadius: radius.md,
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "center",
  },
  settledBannerText: {
    color: colors.success,
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
  },
  totalsCard: {
    backgroundColor: colors.bgCard,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.lg,
    gap: spacing.sm,
  },
  totalRow: { flexDirection: "row", justifyContent: "space-between" },
  totalLabel: { color: colors.textSecondary, fontSize: fontSize.md },
  totalValue: { color: colors.textPrimary, fontSize: fontSize.md },
  grandTotalRow: {
    borderTopWidth: 1,
    borderTopColor: colors.borderLight,
    paddingTop: spacing.sm,
    marginTop: spacing.xs,
  },
  grandTotalLabel: {
    color: colors.textPrimary,
    fontSize: fontSize.lg,
    fontWeight: fontWeight.bold,
  },
  grandTotalValue: {
    color: colors.textPrimary,
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
  },
  floatingAction: {
    position: "absolute",
    bottom: 0,
    left: 0,
    right: 0,
    padding: spacing.lg,
    paddingBottom: 40,
    backgroundColor: "rgba(9,9,11,0.9)",
    borderTopWidth: 1,
    borderTopColor: colors.border,
  },
  addButton: {
    backgroundColor: colors.accent,
    padding: spacing.lg,
    borderRadius: radius.md,
    alignItems: "center",
  },
  addButtonPressed: { opacity: 0.8 },
  addButtonText: {
    color: "#fff",
    fontSize: fontSize.lg,
    fontWeight: fontWeight.bold,
  },
});
