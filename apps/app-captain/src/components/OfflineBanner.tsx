/**
 * Gusto Captain — Offline Banner Component
 *
 * Amber while actions wait to sync; disappears once the queue is drained.
 * Red when the server refused an action (e.g. the bill was already closed):
 * stays until the waiter has seen what did not go through.
 */

import React, { useEffect, useState } from "react";
import { Alert, Pressable, Text, StyleSheet, Animated } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import {
  getFailedActions,
  getOfflineQueueCount,
  removeAction,
  retryFailedActions,
  type OfflineAction,
  type OfflineActionType,
} from "../lib/offlineQueue";
import { onSocketEvent } from "../services/socket";

const ACTION_LABELS: Record<OfflineActionType, string> = {
  CREATE_ORDER: "New order",
  ADD_ITEMS: "Add items",
  FIRE_KOT: "Send to kitchen",
  CHECKOUT: "Payment",
  HOLD_ORDER: "Hold bill",
};

function describe(action: OfflineAction): string {
  const items = (action.payload.items as { menuItemName: string; quantity: number }[] | undefined)
    ?.map((i) => `${i.quantity}× ${i.menuItemName}`)
    .join(", ");
  return `• ${ACTION_LABELS[action.type]}${items ? ` (${items})` : ""}: ${action.lastError ?? "refused"}`;
}

export function OfflineBanner() {
  const [pendingCount, setPendingCount] = useState(0);
  const [failed, setFailed] = useState<OfflineAction[]>([]);
  const [slideAnim] = useState(new Animated.Value(-100)); // Start off-screen

  // Function to refresh the queue count
  const refreshCount = async () => {
    try {
      const count = await getOfflineQueueCount();
      setPendingCount(count);
      setFailed(await getFailedActions());
    } catch {
      // Ignore
    }
  };

  useEffect(() => {
    // Initial check
    refreshCount();

    // Check periodically since we don't have an EventEmitter for the queue itself
    const interval = setInterval(refreshCount, 2000);

    // Refresh when socket reconnects (meaning it might have drained)
    const unsubConnect = onSocketEvent("connect", () => {
      setTimeout(refreshCount, 2000); // Give it time to drain
    });

    return () => {
      clearInterval(interval);
      unsubConnect();
    };
  }, []);

  const visible = pendingCount > 0 || failed.length > 0;

  useEffect(() => {
    if (visible) {
      // Slide in
      Animated.spring(slideAnim, {
        toValue: 0,
        useNativeDriver: true,
        bounciness: 0,
      }).start();
    } else {
      // Slide out
      Animated.timing(slideAnim, {
        toValue: -100,
        duration: 200,
        useNativeDriver: true,
      }).start();
    }
  }, [visible, slideAnim]);

  if (!visible) return null;

  const showFailed = () => {
    Alert.alert("Not sent to the POS", failed.map(describe).join("\n"), [
      { text: "Try again", onPress: () => void retryFailedActions().then(refreshCount) },
      {
        text: "Dismiss",
        style: "destructive",
        onPress: () => {
          void (async () => {
            for (const action of failed) await removeAction(action.id);
            await refreshCount();
          })();
        },
      },
      { text: "Close", style: "cancel" },
    ]);
  };

  return (
    <Animated.View
      style={[
        styles.container,
        failed.length > 0 && styles.failed,
        {
          transform: [{ translateY: slideAnim }],
        },
      ]}
    >
      <Pressable style={styles.row} onPress={showFailed} disabled={failed.length === 0}>
        <Ionicons
          name={failed.length > 0 ? "alert-circle" : "cloud-offline"}
          size={16}
          color="#fff"
          style={{ marginRight: 8 }}
        />
        <Text style={styles.text}>
          {failed.length > 0
            ? `${failed.length} ${failed.length === 1 ? "action was" : "actions were"} NOT sent. Tap to see.`
            : `${pendingCount} ${pendingCount === 1 ? "action" : "actions"} queued. Will sync when back online.`}
        </Text>
      </Pressable>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    top: 40, // Below standard status bar
    left: 16,
    right: 16,
    backgroundColor: "#f59e0b", // Amber-500
    borderRadius: 8,
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.15,
    shadowRadius: 8,
    elevation: 4,
    zIndex: 1000,
  },
  failed: {
    backgroundColor: "#dc2626", // Red-600
  },
  row: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
  },
  text: {
    color: "#fff",
    fontWeight: "700",
    fontSize: 14,
  },
});
