/**
 * Gusto Captain — ItemCustomizer Component
 *
 * Full-featured bottom sheet for customizing a menu item before adding to cart.
 * Supports: Variants (size), Add-ons (extras), Half N Half halves and
 * Combo pizza/beverage pickers (menu.md specials), Modifiers (tags), Notes, and Quantity.
 */

import React, { useState, useEffect, useMemo, useCallback } from "react";
import {
  View,
  Text,
  StyleSheet,
  ScrollView,
  Pressable,
  TextInput,
  KeyboardAvoidingView,
  Platform,
  Alert,
} from "react-native";
import { BottomSheet } from "./BottomSheet";
import { QuantityStepper } from "./QuantityStepper";
import { colors, spacing, fontSize, fontWeight, radius } from "../config/theme";
import { COMMON_MODIFIERS } from "../config/constants";
import { useDataStore } from "../stores/data.store";
import type { MenuItemResponse } from "../services/api";
import type { CartItemAddOn } from "../stores/cart.store";
import {
  addOnGroupCount,
  addOnsForVariant,
  addOnUnitPrice,
  carryAddOnSelection,
  comboBeverageChoices,
  comboModifiers,
  detectCombo,
  groupAddOns,
  isComboComplete,
  parseComboModifiers,
  pizzaChoicesByTier,
} from "@gusto/core-logic";

// ─── Variant & Add-on Definitions ───

export interface VariantOption {
  name: string;
  /** Price delta or override */
  price: number;
}

/** Returns variant options for a given item category. Empty = no variants. */
function getVariantsForCategory(categoryId: string): VariantOption[] {
  switch (categoryId) {
    case "cat-pizza-reg":
    case "cat-pizza-prem":
    case "cat-starters":
    case "cat-combos":
      return [
        { name: '8"', price: 0 },
        { name: '12"', price: 0 },
      ];
    default:
      return [];
  }
}

// ─── Component Props ───

interface ItemCustomizerProps {
  item: MenuItemResponse | null;
  isVisible: boolean;
  onClose: () => void;
  /** Called when user confirms customization */
  onConfirm: (params: {
    menuItem: MenuItemResponse;
    variantName?: string;
    variantPrice?: number;
    quantity: number;
    modifiers: string[];
    addOns: CartItemAddOn[];
    notes: string;
  }) => void;
  /** Initial values if editing an existing cart item */
  initialValues?: {
    quantity: number;
    variantName: string;
    modifiers: string[];
    addOns: CartItemAddOn[];
    notes: string;
  };
}

export function ItemCustomizer({
  item,
  isVisible,
  onClose,
  onConfirm,
  initialValues,
}: ItemCustomizerProps) {
  const [quantity, setQuantity] = useState(1);
  const [selectedVariant, setSelectedVariant] = useState<string>("");
  const [selectedModifiers, setSelectedModifiers] = useState<Set<string>>(new Set());
  const [addOnQuantities, setAddOnQuantities] = useState<Map<string, number>>(new Map());
  const [notes, setNotes] = useState("");

  // Combo / Half N Half choices (for a pizza combo, the pizza)
  const [leftHalf, setLeftHalf] = useState("");
  const [rightHalf, setRightHalf] = useState("");
  const [comboPizza, setComboPizza] = useState("");
  const [selectedBeverage, setSelectedBeverage] = useState("");

  const allMenuItems = useDataStore((s) => s.menuItems);
  const categories = useDataStore((s) => s.categories);

  // Specials are recognised by name (menu.md); their pizza and beverage
  // choices come from the live menu's categories.
  const combo = useMemo(() => (item ? detectCombo(item.name) : null), [item?.name]);
  const isHalfNHalf = combo?.kind === "HALF_N_HALF";
  const isPizzaCombo = combo?.kind === "PIZZA_COMBO";
  const pizzasByTier = useMemo(() => pizzaChoicesByTier(allMenuItems, categories), [allMenuItems, categories]);
  const leftChoices = combo?.firstTier ? pizzasByTier[combo.firstTier] : [];
  const rightChoices = combo?.secondTier ? pizzasByTier[combo.secondTier] : [];
  const beverageChoices = useMemo(() => comboBeverageChoices(allMenuItems, categories), [allMenuItems, categories]);
  const comboSelection = useMemo(
    () => ({ left: leftHalf, right: rightHalf, pizza: comboPizza, beverage: selectedBeverage }),
    [leftHalf, rightHalf, comboPizza, selectedBeverage]
  );
  const comboValid =
    !combo || isComboComplete(combo, comboSelection, { pizzas: pizzasByTier, beverages: beverageChoices });

  // Get definitions for this item
  const variants = useMemo(() => {
    if (!item) return [];
    if (item.variants) {
      try {
        const parsed = JSON.parse(item.variants);
        if (Array.isArray(parsed) && parsed.length > 0) {
          return parsed.map((v: any) => ({
            name: v.name,
            price: Number(v.price) - Number(item.price),
          }));
        }
      } catch (e) {
        console.error("Failed to parse variants", e);
      }
    }
    return getVariantsForCategory(item.categoryId);
  }, [item]);

  // Add-ons come with the item from the POS server (managed in the Cloud ERP),
  // priced for the selected size.
  // Groups tied to a size only show for that size; prices follow the size.
  const addOnOptions = useMemo(
    () =>
      addOnsForVariant(item?.addOns ?? [], selectedVariant).map((a) => ({
        ...a,
        unitPrice: addOnUnitPrice(a, selectedVariant),
      })),
    [item?.addOns, selectedVariant]
  );
  const addOnGroups = useMemo(() => groupAddOns(addOnOptions), [addOnOptions]);

  // Changing size keeps the guest's add-ons (size-specific groups list the
  // same add-on under a different id and price).
  const changeVariant = (name: string) => {
    if (name === selectedVariant) return;
    const next = addOnsForVariant(item?.addOns ?? [], name);
    setAddOnQuantities((prev) => carryAddOnSelection(prev, addOnOptions, next));
    setSelectedVariant(name);
  };

  // Reset state when item changes
  useEffect(() => {
    if (item && isVisible) {
      if (initialValues) {
        setQuantity(initialValues.quantity);
        setSelectedVariant(initialValues.variantName);
        // Combo choices travel in the modifiers ("L: … | R: …", "Pizza: …", "Drink: …")
        const { selection, rest } = parseComboModifiers(initialValues.modifiers);
        setSelectedModifiers(new Set(rest));
        setLeftHalf(selection.left);
        setRightHalf(selection.right);
        setComboPizza(selection.pizza);
        setSelectedBeverage(selection.beverage);
        // Cart lines keep add-ons by name; match them back to this item's add-ons
        const aqMap = new Map<string, number>();
        const offered = addOnsForVariant(item.addOns ?? [], initialValues.variantName);
        for (const ao of initialValues.addOns) {
          const match = offered.find((a) => a.name === ao.name);
          if (match) aqMap.set(match.id, Math.min(ao.quantity, match.maxQty));
        }
        setAddOnQuantities(aqMap);
        setNotes(initialValues.notes);
      } else {
        setQuantity(1);
        setSelectedVariant(variants.length > 0 ? variants[0]!.name : "");
        setSelectedModifiers(new Set());
        setAddOnQuantities(new Map());
        setNotes("");
        setLeftHalf("");
        setRightHalf("");
        setComboPizza("");
        setSelectedBeverage("");
      }
    }
  }, [item?.id, isVisible]);

  // Calculate prices
  const basePrice = item ? Number(item.price) : 0;

  const variantDef = useMemo(
    () => variants.find((v) => v.name === selectedVariant),
    [variants, selectedVariant]
  );
  const effectiveUnitPrice = useMemo(() => {
    if (!variantDef) return basePrice;
    return basePrice + variantDef.price;
  }, [basePrice, variantDef]);

  const addOnsTotal = useMemo(() => {
    let total = 0;
    for (const [id, qty] of addOnQuantities) {
      if (qty > 0) {
        const opt = addOnOptions.find((a) => a.id === id);
        if (opt) total += opt.unitPrice * qty;
      }
    }
    return total;
  }, [addOnQuantities, addOnOptions]);

  const lineTotal = useMemo(
    () => (effectiveUnitPrice + addOnsTotal) * quantity,
    [effectiveUnitPrice, addOnsTotal, quantity]
  );

  // Handlers
  const toggleModifier = useCallback((mod: string) => {
    setSelectedModifiers((prev) => {
      const next = new Set(prev);
      if (next.has(mod)) next.delete(mod);
      else next.add(mod);
      return next;
    });
  }, []);

  const updateAddOnQty = useCallback((id: string, qty: number) => {
    setAddOnQuantities((prev) => {
      const next = new Map(prev);
      if (qty <= 0) next.delete(id);
      else next.set(id, qty);
      return next;
    });
  }, []);

  const handleConfirm = () => {
    if (!item || quantity <= 0) {
      onClose();
      return;
    }
    if (!comboValid) {
      Alert.alert(
        "Complete the selection",
        isHalfNHalf ? "Pick a pizza for both halves." : "Pick the combo's pizza and beverage."
      );
      return;
    }

    // Build add-ons array
    const addOns: CartItemAddOn[] = [];
    for (const [id, qty] of addOnQuantities) {
      if (qty > 0) {
        const opt = addOnOptions.find((a) => a.id === id);
        if (opt) {
          addOns.push({ name: opt.name, quantity: Math.min(qty, opt.maxQty), unitPrice: opt.unitPrice });
        }
      }
    }

    // Compose final modifiers
    const finalModifiers = [...(combo ? comboModifiers(combo, comboSelection) : []), ...selectedModifiers];

    onConfirm({
      menuItem: item,
      variantName: selectedVariant || undefined,
      variantPrice: selectedVariant ? effectiveUnitPrice : undefined,
      quantity,
      modifiers: finalModifiers,
      addOns,
      notes,
    });
  };

  if (!item) return null;

  return (
    <BottomSheet
      isVisible={isVisible}
      // Swiping away saves the item, except an unfinished combo, which is discarded
      onClose={comboValid ? handleConfirm : onClose}
      height="88%"
    >
      <KeyboardAvoidingView
        style={{ flex: 1 }}
        behavior={Platform.OS === "ios" ? "padding" : "height"}
      >
        <ScrollView contentContainerStyle={styles.content} showsVerticalScrollIndicator={false}>
          {/* Header */}
          <View style={styles.header}>
            <View style={styles.headerLeft}>
              <View style={[styles.vegIndicator, { borderColor: item.isVeg ? colors.veg : colors.nonVeg }]}>
                <View style={[styles.vegDot, { backgroundColor: item.isVeg ? colors.veg : colors.nonVeg }]} />
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.itemName}>{item.name}</Text>
                <Text style={styles.itemPrice}>₹{effectiveUnitPrice.toFixed(0)}</Text>
              </View>
            </View>
            <QuantityStepper quantity={quantity} onChange={setQuantity} min={0} />
          </View>

          {/* Variants (Size) */}
          {variants.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Size / Variant</Text>
              <Text style={styles.sectionSubtitle}>Choose pizza size</Text>
              <View style={styles.variantGrid}>
                {variants.map((v) => {
                  const isSelected = selectedVariant === v.name;
                  const price = basePrice + v.price;
                  return (
                    <Pressable
                      key={v.name}
                      style={[styles.variantChip, isSelected && styles.variantChipSelected]}
                      onPress={() => changeVariant(v.name)}
                    >
                      <Text style={[styles.variantName, isSelected && styles.variantNameSelected]}>
                        {v.name === '8"' ? '8" Regular' : v.name === '12"' ? '12" Large' : v.name}
                      </Text>
                      <Text style={[styles.variantPrice, isSelected && styles.variantPriceSelected]}>
                        ₹{price.toFixed(0)}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            </View>
          )}

          {/* Half N Half: one pizza per half, from the tiers this special allows */}
          {isHalfNHalf && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Half & Half Flavors</Text>
              <Text style={styles.sectionSubtitle}>
                {combo?.firstTier === combo?.secondTier
                  ? `Pick 2 ${combo?.firstTier === "PREMIUM" ? "premium" : "regular"} pizzas`
                  : "Pick 1 regular and 1 premium pizza"}
              </Text>
              <View style={styles.halfSelectorContainer}>
                <Text style={styles.halfLabel}>Left Half Pizza:</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipRow}>
                  {leftChoices.map((pName) => {
                      const isSel = leftHalf === pName;
                      return (
                        <Pressable
                          key={`L-${pName}`}
                          style={[styles.smallChip, isSel && styles.smallChipSelected]}
                          onPress={() => setLeftHalf(pName)}
                        >
                          <Text style={[styles.smallChipText, isSel && styles.smallChipTextSelected]}>
                            {pName}
                          </Text>
                        </Pressable>
                      );
                    })}
                </ScrollView>

                <Text style={[styles.halfLabel, { marginTop: spacing.md }]}>Right Half Pizza:</Text>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipRow}>
                  {rightChoices.map((pName) => {
                      const isSel = rightHalf === pName;
                      return (
                        <Pressable
                          key={`R-${pName}`}
                          style={[styles.smallChip, isSel && styles.smallChipSelected]}
                          onPress={() => setRightHalf(pName)}
                        >
                          <Text style={[styles.smallChipText, isSel && styles.smallChipTextSelected]}>
                            {pName}
                          </Text>
                        </Pressable>
                      );
                    })}
                </ScrollView>

                <View style={styles.halfSummaryBox}>
                  <Text style={styles.halfSummaryText}>
                    Selected: {leftHalf || "None"} + {rightHalf || "None"}
                  </Text>
                </View>
              </View>
            </View>
          )}

          {/* Pizza Combo: the pizza (unless fixed) and the included beverage */}
          {isPizzaCombo && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Combo Pizza</Text>
              {combo?.firstTier ? (
                <>
                  <Text style={styles.sectionSubtitle}>
                    {combo.firstTier === "PREMIUM" ? "Any premium pizza" : "Any regular pizza"} + Cheese Garlic Tasca
                  </Text>
                  <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipRow}>
                    {leftChoices.map((pName) => {
                      const isSel = comboPizza === pName;
                      return (
                        <Pressable
                          key={`P-${pName}`}
                          style={[styles.smallChip, isSel && styles.smallChipSelected]}
                          onPress={() => setComboPizza(pName)}
                        >
                          <Text style={[styles.smallChipText, isSel && styles.smallChipTextSelected]}>
                            {pName}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </ScrollView>
                </>
              ) : (
                <Text style={styles.sectionSubtitle}>Pesto Pizza + Pesto Cheese Garlic Tasca (fixed)</Text>
              )}
            </View>
          )}

          {isPizzaCombo && beverageChoices.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>Combo Beverage</Text>
              <Text style={styles.sectionSubtitle}>Included beverage with this combo</Text>
              <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipRow}>
                {beverageChoices.map((bev) => {
                  const isSel = selectedBeverage === bev;
                  return (
                    <Pressable
                      key={bev}
                      style={[styles.beverageChip, isSel && styles.beverageChipSelected]}
                      onPress={() => setSelectedBeverage(bev)}
                    >
                      <Text style={[styles.beverageChipText, isSel && styles.beverageChipTextSelected]}>
                        {bev}
                      </Text>
                    </Pressable>
                  );
                })}
              </ScrollView>
            </View>
          )}

          {/* Add-ons (grouped; prices follow the selected size) */}
          {addOnGroups.length > 0 && (
            <View style={styles.section}>
              <Text style={styles.sectionTitle}>
                Extras & Add-ons{addOnsTotal > 0 ? `  +₹${addOnsTotal.toFixed(0)}` : ""}
              </Text>
              <Text style={styles.sectionSubtitle}>As requested by the guest</Text>
              {addOnGroups.map((group) => {
                const picked = addOnGroupCount(group, addOnQuantities);
                const room = group.maxSelections == null ? Infinity : group.maxSelections - picked;
                return (
                <View key={group.groupId} style={styles.addOnGroup}>
                  <View style={styles.addOnGroupHeader}>
                    <Text style={styles.addOnGroupTitle}>{group.groupName}</Text>
                    {group.maxSelections != null && (
                      <Text style={[styles.addOnGroupCount, room <= 0 && styles.addOnGroupCountFull]}>
                        {picked}/{group.maxSelections}
                      </Text>
                    )}
                  </View>
                  <View style={styles.addOnsList}>
                    {group.addOns.map((ao) => {
                      const qty = addOnQuantities.get(ao.id) ?? 0;
                      return (
                        <View key={ao.id} style={styles.addOnRow}>
                          <View style={styles.addOnInfo}>
                            <Text style={styles.addOnName}>{ao.name}</Text>
                            <Text style={styles.addOnPrice}>+₹{ao.unitPrice}</Text>
                          </View>
                          <QuantityStepper
                            quantity={qty}
                            onChange={(q) => updateAddOnQty(ao.id, q)}
                            min={0}
                            max={Math.min(ao.maxQty, qty + Math.max(0, room))}
                          />
                        </View>
                      );
                    })}
                  </View>
                </View>
                );
              })}
            </View>
          )}

          {/* Modifiers */}
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Kitchen Prep Instructions</Text>
            <Text style={styles.sectionSubtitle}>Tags highlighted on Kitchen Display (KDS)</Text>
            <View style={styles.modifierGrid}>
              {COMMON_MODIFIERS.map((mod) => {
                const isSelected = selectedModifiers.has(mod);
                return (
                  <Pressable
                    key={mod}
                    style={[styles.modifierChip, isSelected && styles.modifierChipSelected]}
                    onPress={() => toggleModifier(mod)}
                  >
                    <Text style={[styles.modifierText, isSelected && styles.modifierTextSelected]}>
                      {mod}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>

          {/* Notes */}
          <View style={styles.section}>
            <Text style={styles.sectionTitle}>Custom Chef Note</Text>
            <TextInput
              style={styles.notesInput}
              placeholder="e.g. Cut in 8 slices, extra crispy base..."
              placeholderTextColor={colors.textTertiary}
              value={notes}
              onChangeText={setNotes}
              multiline
              numberOfLines={3}
              textAlignVertical="top"
            />
          </View>
        </ScrollView>

        {/* Footer */}
        <View style={styles.footer}>
          <View style={styles.footerTotal}>
            <Text style={styles.footerTotalLabel}>Item Total</Text>
            <Text style={styles.footerTotalValue}>₹{lineTotal.toFixed(0)}</Text>
          </View>
          <Pressable
            style={({ pressed }) => [
              styles.confirmButton,
              pressed && styles.confirmButtonPressed,
              quantity === 0 && styles.removeButton,
            ]}
            onPress={handleConfirm}
          >
            <Text style={styles.confirmButtonText}>
              {quantity === 0
                ? "Remove from Cart"
                : initialValues
                  ? `Update Item (₹${lineTotal.toFixed(0)})`
                  : `Add to Cart (₹${lineTotal.toFixed(0)})`}
            </Text>
          </Pressable>
        </View>
      </KeyboardAvoidingView>
    </BottomSheet>
  );
}

// ─── Styles ───

const styles = StyleSheet.create({
  content: {
    padding: spacing.xl,
    paddingBottom: spacing.xxl,
  },
  header: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    marginBottom: spacing.lg,
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: spacing.sm,
    flex: 1,
  },
  vegIndicator: {
    width: 14,
    height: 14,
    borderWidth: 1,
    alignItems: "center",
    justifyContent: "center",
    marginTop: 4,
    backgroundColor: "#fff",
  },
  vegDot: {
    width: 6,
    height: 6,
    borderRadius: 3,
  },
  itemName: {
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
    color: colors.textPrimary,
    marginBottom: 4,
  },
  itemPrice: {
    fontSize: fontSize.lg,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },

  // Sections
  section: {
    marginBottom: spacing.xl,
  },
  sectionHeaderRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    marginBottom: spacing.xs,
  },
  sectionTitle: {
    fontSize: fontSize.md,
    fontWeight: fontWeight.semibold,
    color: colors.textPrimary,
    marginBottom: 2,
  },
  sectionSubtitle: {
    fontSize: fontSize.xs,
    color: colors.textTertiary,
    marginBottom: spacing.sm,
  },

  // Variants
  variantGrid: {
    flexDirection: "row",
    gap: spacing.sm,
  },
  variantChip: {
    flex: 1,
    backgroundColor: colors.bgInput,
    borderRadius: radius.md,
    borderWidth: 1.5,
    borderColor: colors.borderLight,
    paddingVertical: spacing.md,
    alignItems: "center",
    gap: 2,
  },
  variantChipSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accentBg,
  },
  variantName: {
    fontSize: fontSize.sm,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  variantNameSelected: {
    color: colors.accent,
    fontWeight: fontWeight.bold,
  },
  variantPrice: {
    fontSize: fontSize.md,
    color: colors.textPrimary,
    fontWeight: fontWeight.bold,
  },
  variantPriceSelected: {
    color: colors.accent,
  },

  // Half N Half
  halfSelectorContainer: {
    backgroundColor: colors.bgCard,
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: radius.md,
    padding: spacing.md,
    marginTop: spacing.xs,
  },
  halfLabel: {
    fontSize: fontSize.xs,
    fontWeight: fontWeight.bold,
    color: colors.textSecondary,
    marginBottom: spacing.xs,
  },
  chipRow: {
    flexDirection: "row",
    marginBottom: spacing.xs,
  },
  smallChip: {
    backgroundColor: colors.bgInput,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    marginRight: spacing.sm,
    borderWidth: 1,
    borderColor: colors.borderLight,
  },
  smallChipSelected: {
    borderColor: colors.accent,
    backgroundColor: colors.accentBg,
  },
  smallChipText: {
    fontSize: fontSize.xs,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  smallChipTextSelected: {
    color: colors.accent,
    fontWeight: fontWeight.bold,
  },
  halfSummaryBox: {
    marginTop: spacing.md,
    padding: spacing.sm,
    backgroundColor: colors.bgInput,
    borderRadius: radius.sm,
  },
  halfSummaryText: {
    fontSize: fontSize.xs,
    color: colors.accent,
    fontWeight: fontWeight.semibold,
  },

  // Beverage
  beverageChip: {
    backgroundColor: colors.bgInput,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.md,
    marginRight: spacing.sm,
    borderWidth: 1,
    borderColor: colors.borderLight,
  },
  beverageChipSelected: {
    borderColor: colors.info,
    backgroundColor: colors.infoBg,
  },
  beverageChipText: {
    fontSize: fontSize.xs,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  beverageChipTextSelected: {
    color: colors.info,
    fontWeight: fontWeight.bold,
  },

  // Add-ons
  addOnGroup: {
    marginTop: spacing.sm,
  },
  addOnGroupHeader: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
  },
  addOnGroupCount: {
    fontSize: fontSize.xs,
    fontWeight: fontWeight.bold,
    color: colors.textSecondary,
    backgroundColor: colors.bgInput,
    paddingHorizontal: spacing.sm,
    paddingVertical: 2,
    borderRadius: radius.full,
    overflow: "hidden",
  },
  addOnGroupCountFull: {
    color: colors.accent,
  },
  addOnGroupTitle: {
    fontSize: fontSize.xs,
    color: colors.textTertiary,
    fontWeight: fontWeight.bold,
    textTransform: "uppercase",
    letterSpacing: 0.5,
    marginBottom: spacing.xs,
  },
  addOnsList: {
    backgroundColor: colors.bgCard,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
    padding: spacing.sm,
    gap: spacing.xs,
  },
  addOnRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingVertical: spacing.xs,
    paddingHorizontal: spacing.sm,
  },
  addOnInfo: {
    flex: 1,
  },
  addOnName: {
    fontSize: fontSize.sm,
    color: colors.textPrimary,
    fontWeight: fontWeight.medium,
  },
  addOnPrice: {
    fontSize: fontSize.xs,
    color: colors.textTertiary,
    marginTop: 1,
  },

  // Modifiers
  modifierGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: spacing.sm,
  },
  modifierChip: {
    backgroundColor: colors.bgInput,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.borderLight,
  },
  modifierChipSelected: {
    borderColor: colors.warning,
    backgroundColor: colors.warningBg,
  },
  modifierText: {
    fontSize: fontSize.xs,
    color: colors.textSecondary,
    fontWeight: fontWeight.medium,
  },
  modifierTextSelected: {
    color: colors.warning,
    fontWeight: fontWeight.bold,
  },

  // Notes
  notesInput: {
    backgroundColor: colors.bgInput,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.borderLight,
    padding: spacing.md,
    color: colors.textPrimary,
    fontSize: fontSize.sm,
    minHeight: 70,
  },

  // Footer
  footer: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    padding: spacing.lg,
    paddingBottom: spacing.xxl,
    backgroundColor: colors.bgCard,
    borderTopWidth: 1,
    borderTopColor: colors.border,
    gap: spacing.md,
  },
  footerTotal: {
    flex: 1,
  },
  footerTotalLabel: {
    fontSize: fontSize.xs,
    color: colors.textTertiary,
  },
  footerTotalValue: {
    fontSize: fontSize.xl,
    fontWeight: fontWeight.bold,
    color: colors.textPrimary,
  },
  confirmButton: {
    backgroundColor: colors.accent,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.md,
    borderRadius: radius.md,
    alignItems: "center",
    justifyContent: "center",
  },
  confirmButtonPressed: {
    opacity: 0.8,
  },
  removeButton: {
    backgroundColor: colors.danger,
  },
  confirmButtonText: {
    color: "#fff",
    fontSize: fontSize.md,
    fontWeight: fontWeight.bold,
  },
});
