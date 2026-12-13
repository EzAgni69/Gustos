/**
 * Gusto Captain — Over-the-air update banner
 *
 * Published app updates (EAS Update) download in the background: when the app
 * starts, and again whenever it comes back to the foreground (at most every
 * 30 minutes), because waiters keep the app open all shift. A downloaded
 * update is never applied mid-order: the waiter sees a banner and restarts
 * the app when it suits them. Updates that need a new native build (new APK)
 * are never offered to an older build — EAS matches them by runtime version.
 */

import React, { useEffect, useRef } from "react";
import { AppState, Pressable, StyleSheet, Text, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import * as Updates from "expo-updates";
import { colors } from "../config/theme";

const CHECK_EVERY_MS = 30 * 60_000;

export function UpdateBanner() {
  const { isUpdatePending } = Updates.useUpdates();
  const lastCheck = useRef(0);

  useEffect(() => {
    // Disabled in development and Expo Go
    if (!Updates.isEnabled) return;

    const check = async () => {
      if (Date.now() - lastCheck.current < CHECK_EVERY_MS) return;
      lastCheck.current = Date.now();
      try {
        const result = await Updates.checkForUpdateAsync();
        if (result.isAvailable) await Updates.fetchUpdateAsync();
      } catch {
        // Offline or the update server is unreachable: try again later
      }
    };

    // The launch check is done by expo-updates itself (checkAutomatically: ON_LOAD)
    lastCheck.current = Date.now();
    const sub = AppState.addEventListener("change", (state) => {
      if (state === "active") void check();
    });
    return () => sub.remove();
  }, []);

  if (!isUpdatePending) return null;

  return (
    <View style={styles.container}>
      <Ionicons name="arrow-down-circle" size={18} color="#fff" style={{ marginRight: 8 }} />
      <Text style={styles.text} numberOfLines={2}>
        A new version of the app is ready
      </Text>
      <Pressable
        onPress={() => {
          void Updates.reloadAsync();
        }}
        style={({ pressed }) => [styles.button, pressed && { opacity: 0.7 }]}
        accessibilityRole="button"
        accessibilityLabel="Restart the app to install the update"
      >
        <Text style={styles.buttonText}>Restart</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: "absolute",
    bottom: 96, // above the tab bar
    left: 16,
    right: 16,
    backgroundColor: colors.accentDark,
    paddingVertical: 10,
    paddingHorizontal: 14,
    borderRadius: 10,
    flexDirection: "row",
    alignItems: "center",
    shadowColor: "#000",
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.2,
    shadowRadius: 8,
    elevation: 6,
    zIndex: 1000,
  },
  text: {
    flex: 1,
    color: "#fff",
    fontWeight: "600",
    fontSize: 14,
  },
  button: {
    marginLeft: 10,
    backgroundColor: "rgba(255,255,255,0.2)",
    paddingVertical: 6,
    paddingHorizontal: 14,
    borderRadius: 8,
  },
  buttonText: {
    color: "#fff",
    fontWeight: "700",
    fontSize: 14,
  },
});
