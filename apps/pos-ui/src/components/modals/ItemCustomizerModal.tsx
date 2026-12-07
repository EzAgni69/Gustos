/**
 * Gusto POS UI — Item Customizer Modal
 *
 * Full-featured modal for customizing menu items before adding to cart.
 * Supports: Size variants (8"/12"), add-ons (toppings, cheese, extras),
 * modifiers (Jain, Less Spicy, etc.), notes, quantity,
 * AND combo/half-n-half pizza selection (Left Half, Right Half, Beverage).
 *
 * Mirrors the Captain App's ItemCustomizer but styled for desktop POS.
 */

import React, { useState, useEffect, useMemo, useCallback } from "react";
import { useMenuStore, type POSMenuItem } from "../../store/useMenuStore";
import { useCartStore } from "../../store/useCartStore";
import { useUIStore } from "../../store/useUIStore";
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
  pizzaChoicesByTier,
  type CartItemAddOn,
} from "@gusto/core-logic";

// ─── Variant & Add-on Definitions ───

interface VariantOption {
  name: string;
  price: number; // delta from base price (0 = use base)
}

// ─── Constants ───

const COMMON_MODIFIERS = [
  "Less spicy",
  "Extra spicy",
  "No onion",
  "No garlic",
  "Jain",
  "Swaminarayan",
  "Less oil",
  "No ice",
  "Extra crispy",
  "Light on sauce",
  "No chilli flakes",
] as const;


// ─── Component ───

export const ItemCustomizerModal: React.FC = () => {
  const { activeModal, customizerItemId, closeModal, showNotification } = useUIStore();
  const { items: menuItems, categories } = useMenuStore();
  const { addItemWithCustomization } = useCartStore();

  const [quantity, setQuantity] = useState(1);
  const [selectedVariant, setSelectedVariant] = useState<string>("");
  const [selectedModifiers, setSelectedModifiers] = useState<Set<string>>(new Set());
  const [addOnQuantities, setAddOnQuantities] = useState<Map<string, number>>(new Map());
  const [notes, setNotes] = useState("");

  // Combo-specific state
  const [leftHalf, setLeftHalf] = useState("");
  const [rightHalf, setRightHalf] = useState("");
  const [selectedBeverage, setSelectedBeverage] = useState("");

  const item = useMemo(
    () => menuItems.find((m) => m.id === customizerItemId) ?? null,
    [menuItems, customizerItemId]
  );

  // Combos and Half N Half specials are recognised by name (menu.md), and their
  // pizza and beverage choices come from the live menu's categories.
  const combo = useMemo(() => (item ? detectCombo(item.name) : null), [item?.name]);
  const isHalfNHalf = combo?.kind === "HALF_N_HALF";
  const isPizzaCombo = combo?.kind === "PIZZA_COMBO";
  const pizzasByTier = useMemo(() => pizzaChoicesByTier(menuItems, categories), [menuItems, categories]);
  const pizzaChoicesLeft = combo?.firstTier ? pizzasByTier[combo.firstTier] : [];
  const pizzaChoicesRight = combo?.secondTier ? pizzasByTier[combo.secondTier] : [];
  const beverageChoices = useMemo(() => comboBeverageChoices(menuItems, categories), [menuItems, categories]);

  // Parse variants from item's JSON field
  const variants: VariantOption[] = useMemo(() => {
    if (!item?.variants) return [];
    try {
      const parsed = JSON.parse(item.variants);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed.map((v: any) => ({
          name: v.name,
          price: Number(v.price) - Number(item.price), // delta from base
        }));
      }
    } catch (e) {
      console.error("Failed to parse variants", e);
    }
    return [];
  }, [item]);

  // Add-ons come with the item from the POS server (managed in the Cloud ERP),
  // priced for the selected size.
  const addOnOptions = useMemo(
    () =>
      addOnsForVariant(item?.addOns ?? [], selectedVariant).map((a) => ({
        ...a,
        unitPrice: addOnUnitPrice(a, selectedVariant),
      })),
    [item?.addOns, selectedVariant]
  );
  const addOnGroups = useMemo(() => groupAddOns(addOnOptions), [addOnOptions]);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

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
    if (item && activeModal === "ITEM_CUSTOMIZER") {
      setQuantity(1);
      setSelectedVariant(variants.length > 0 ? variants[0]!.name : "");
      setSelectedModifiers(new Set());
      setAddOnQuantities(new Map());
      setCollapsedGroups(new Set());
      setNotes("");
      setLeftHalf("");
      setRightHalf("");
      setSelectedBeverage("");
    }
  }, [item?.id, activeModal]);

  // Pricing calculations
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

  // Combo choices; for a pizza combo the chosen pizza is kept in leftHalf
  const comboSelection = useMemo(
    () => ({
      left: isHalfNHalf ? leftHalf : "",
      right: isHalfNHalf ? rightHalf : "",
      pizza: isPizzaCombo ? leftHalf : "",
      beverage: selectedBeverage,
    }),
    [isHalfNHalf, isPizzaCombo, leftHalf, rightHalf, selectedBeverage]
  );
  const comboValid = !combo || isComboComplete(combo, comboSelection, { pizzas: pizzasByTier, beverages: beverageChoices });

  const handleConfirm = () => {
    if (!item || quantity <= 0) {
      closeModal();
      return;
    }

    if (!comboValid) {
      showNotification("⚠️ Please complete all combo selections before adding.");
      return;
    }

    const addOns: CartItemAddOn[] = [];
    for (const [id, qty] of addOnQuantities) {
      if (qty > 0) {
        const opt = addOnOptions.find((a) => a.id === id);
        if (opt) {
          addOns.push({ name: opt.name, quantity: Math.min(qty, opt.maxQty), unitPrice: opt.unitPrice });
        }
      }
    }

    // Build modifiers with combo selections baked in
    const allModifiers = [
      ...(combo ? comboModifiers(combo, comboSelection) : []),
      ...Array.from(selectedModifiers),
    ];

    addItemWithCustomization({
      menuItem: item,
      variantName: selectedVariant || undefined,
      variantPrice: selectedVariant ? effectiveUnitPrice : undefined,
      quantity,
      modifiers: allModifiers,
      addOns,
      notes,
    });

    const sizeSuffix = selectedVariant ? ` (${selectedVariant})` : "";
    showNotification(`🍕 Added ${quantity}× ${item.name}${sizeSuffix} — ₹${lineTotal}`);
    closeModal();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleConfirm();
    }
    if (e.key === "Escape") {
      closeModal();
    }
  };

  if (activeModal !== "ITEM_CUSTOMIZER" || !item) return null;

  return (
    <div
      onKeyDown={handleKeyDown}
      tabIndex={0}
      className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm select-none outline-none"
    >
      <div className="bg-surface border border-border-hover rounded-2xl w-full max-w-2xl overflow-hidden shadow-2xl flex flex-col max-h-[90vh]">
        {/* Header */}
        <div className="bg-background px-6 py-4 border-b border-border flex items-center justify-between shrink-0">
          <div className="flex items-center gap-3">
            <div
              className={`w-5 h-5 border-2 flex items-center justify-center rounded-[4px] ${
                item.isVeg ? "border-emerald-500" : "border-rose-500"
              }`}
            >
              <div
                className={`w-2.5 h-2.5 rounded-full ${
                  item.isVeg ? "bg-emerald-500" : "bg-rose-500"
                }`}
              />
            </div>
            <div>
              <h2 className="text-base font-black text-text-main flex items-center gap-2">
                {item.name}
                {combo && (
                  <span className="text-[10px] bg-highlight/20 text-highlight px-1.5 py-0.5 rounded-md border border-highlight/40 font-mono">
                    {isHalfNHalf ? "½ + ½" : "COMBO"}
                  </span>
                )}
              </h2>
              {item.description && (
                <p className="text-[11px] text-text-muted mt-0.5 max-w-md truncate">
                  {item.description}
                </p>
              )}
            </div>
          </div>
          <div className="flex items-center gap-3">
            <span className="text-lg font-black text-primary font-mono">₹{effectiveUnitPrice}</span>
            <button
              onClick={closeModal}
              className="w-8 h-8 rounded-lg bg-surface-hover hover:bg-border text-text-muted hover:text-text-main flex items-center justify-center font-bold"
            >
              ✕
            </button>
          </div>
        </div>

        {/* Scrollable Content */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {/* Size / Variant Selection */}
          {variants.length > 0 && (
            <div>
              <div className="text-xs font-bold text-text-main mb-2 font-mono">Size / Variant:</div>
              <div className="flex gap-2">
                {variants.map((v) => {
                  const isSelected = selectedVariant === v.name;
                  const price = basePrice + v.price;
                  return (
                    <button
                      key={v.name}
                      onClick={() => changeVariant(v.name)}
                      className={`flex-1 py-3 px-4 rounded-xl border-2 text-center transition-all ${
                        isSelected
                          ? "border-primary bg-primary/10 text-primary shadow-md shadow-primary/20"
                          : "border-border-hover bg-surface text-text-main hover:bg-surface-hover"
                      }`}
                    >
                      <div className={`text-sm font-bold ${isSelected ? "text-primary" : ""}`}>
                        {v.name}
                      </div>
                      <div className={`text-base font-black font-mono mt-0.5 ${isSelected ? "text-primary-hover" : "text-text-main"}`}>
                        ₹{price}
                      </div>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* ─── Half N Half Pizza Selection ─── */}
          {isHalfNHalf && (
            <div className="bg-highlight/5 border border-highlight/30 rounded-xl p-4 space-y-3">
              <div className="text-xs font-black text-highlight font-mono flex items-center gap-2">
                🍕 Select Your Two Pizza Halves:
              </div>
              <div className="grid grid-cols-2 gap-3">
                {/* Left Half */}
                <div>
                  <label className="block text-[11px] font-bold text-text-main mb-1">Left Half:</label>
                  <select
                    value={leftHalf}
                    onChange={(e) => setLeftHalf(e.target.value)}
                    className="w-full bg-background border border-border-hover focus:border-highlight rounded-lg p-2.5 text-xs text-text-main focus:outline-none"
                  >
                    <option value="">— Select pizza —</option>
                    {pizzaChoicesLeft.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
                {/* Right Half */}
                <div>
                  <label className="block text-[11px] font-bold text-text-main mb-1">Right Half:</label>
                  <select
                    value={rightHalf}
                    onChange={(e) => setRightHalf(e.target.value)}
                    className="w-full bg-background border border-border-hover focus:border-highlight rounded-lg p-2.5 text-xs text-text-main focus:outline-none"
                  >
                    <option value="">— Select pizza —</option>
                    {pizzaChoicesRight.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
              </div>
              {leftHalf && rightHalf && (
                <div className="text-[10px] text-highlight font-mono bg-highlight/10 rounded-lg px-3 py-1.5 text-center">
                  ½ {leftHalf} + ½ {rightHalf}
                </div>
              )}
            </div>
          )}

          {/* ─── Pizza Combo Selection ─── */}
          {isPizzaCombo && (
            <div className="bg-secondary/5 border border-secondary/30 rounded-xl p-4 space-y-3">
              <div className="text-xs font-black text-secondary font-mono flex items-center gap-2">
                🎉 Customize Your Combo:
              </div>
              {/* Pizza selection (not for Pesto — it's fixed) */}
              {combo?.firstTier && (
                <div>
                  <label className="block text-[11px] font-bold text-text-main mb-1">
                    Choose Your Pizza:
                  </label>
                  <select
                    value={leftHalf}
                    onChange={(e) => setLeftHalf(e.target.value)}
                    className="w-full bg-background border border-border-hover focus:border-secondary rounded-lg p-2.5 text-xs text-text-main focus:outline-none"
                  >
                    <option value="">— Select pizza —</option>
                    {pizzaChoicesLeft.map((p) => (
                      <option key={p} value={p}>
                        {p}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              {isPizzaCombo && !combo?.firstTier && (
                <div className="text-[11px] text-text-muted bg-background rounded-lg px-3 py-2 border border-border-hover">
                  🌿 <strong>Pizza:</strong> Pesto Pizza (fixed) &nbsp;|&nbsp; <strong>Tasca:</strong> Pesto Cheese Garlic Tasca (fixed)
                </div>
              )}
              {/* Beverage selection */}
              <div>
                <label className="block text-[11px] font-bold text-text-main mb-1">
                  Choose Your Beverage:
                </label>
                <div className="grid grid-cols-3 gap-1.5">
                  {beverageChoices.map((bev) => {
                    const isSelected = selectedBeverage === bev;
                    return (
                      <button
                        key={bev}
                        onClick={() => setSelectedBeverage(isSelected ? "" : bev)}
                        className={`px-2 py-2 rounded-lg text-[11px] font-semibold border text-center transition-all ${
                          isSelected
                            ? "bg-secondary text-text-inverse border-secondary shadow-sm"
                            : "bg-background text-text-main border-border-hover hover:bg-surface-hover"
                        }`}
                      >
                        {isSelected ? "✓ " : ""}
                        {bev}
                      </button>
                    );
                  })}
                </div>
              </div>
              {/* Summary */}
              {(leftHalf || !combo?.firstTier) && selectedBeverage && (
                <div className="text-[10px] text-secondary font-mono bg-secondary/10 rounded-lg px-3 py-1.5 text-center">
                  {combo?.firstTier ? leftHalf : "Pesto Pizza"} + Cheese Garlic Tasca + {selectedBeverage}
                </div>
              )}
            </div>
          )}

          {/* Add-ons: one section per group, "picked / max" counter, checkbox rows.
              Groups tied to a size only show for that size; prices follow the size. */}
          {addOnGroups.length > 0 && (
            <div className="space-y-4">
              <div className="flex items-baseline justify-between">
                <div className="text-xs font-bold text-text-main font-mono">Add-ons</div>
                <div className="text-xs font-mono text-text-muted">
                  {addOnsTotal > 0 ? <span className="text-primary font-bold">+₹{addOnsTotal.toFixed(2)}</span> : "Optional"}
                </div>
              </div>
              {addOnGroups.map((group) => {
                const picked = addOnGroupCount(group, addOnQuantities);
                const full = group.maxSelections != null && picked >= group.maxSelections;
                const collapsed = collapsedGroups.has(group.groupId);
                return (
                  <section key={group.groupId}>
                    <button
                      type="button"
                      onClick={() =>
                        setCollapsedGroups((prev) => {
                          const next = new Set(prev);
                          if (next.has(group.groupId)) next.delete(group.groupId);
                          else next.add(group.groupId);
                          return next;
                        })
                      }
                      aria-expanded={!collapsed}
                      className="w-full flex items-center justify-between gap-3 mb-2 text-left"
                    >
                      <span className="text-sm font-black text-text-main">{group.groupName}</span>
                      <span className="flex items-center gap-2 shrink-0">
                        <span
                          className={`text-[11px] font-mono font-bold px-2 py-0.5 rounded-full ${
                            full ? "bg-primary/20 text-primary" : "bg-surface-hover text-text-muted"
                          }`}
                          title={group.maxSelections != null ? `Pick up to ${group.maxSelections}` : "No limit"}
                        >
                          {group.maxSelections != null ? `${picked}/${group.maxSelections}` : picked > 0 ? `${picked} added` : "Any"}
                        </span>
                        <span className={`text-text-muted text-xs transition-transform ${collapsed ? "rotate-180" : ""}`}>▲</span>
                      </span>
                    </button>
                    {!collapsed && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                        {group.addOns.map((ao) => {
                          const qty = addOnQuantities.get(ao.id) ?? 0;
                          const checked = qty > 0;
                          const blocked = !checked && full;
                          const canMore = qty < ao.maxQty && !full;
                          return (
                            <div
                              key={ao.id}
                              className={`flex items-center gap-3 rounded-xl border px-3 py-2.5 transition-colors ${
                                checked
                                  ? "border-primary bg-primary/10"
                                  : blocked
                                    ? "border-border bg-background opacity-40"
                                    : "border-border-hover bg-background hover:bg-surface-hover"
                              }`}
                            >
                              <label className={`flex items-center gap-3 flex-1 min-w-0 ${blocked ? "cursor-not-allowed" : "cursor-pointer"}`}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  disabled={blocked}
                                  onChange={() => updateAddOnQty(ao.id, checked ? 0 : 1)}
                                  className="w-5 h-5 shrink-0 rounded-md accent-primary"
                                />
                                <span className="text-sm font-semibold text-text-main truncate">{ao.name}</span>
                              </label>
                              {checked && ao.maxQty > 1 && (
                                <span className="flex items-center gap-1 shrink-0">
                                  <button
                                    type="button"
                                    onClick={() => updateAddOnQty(ao.id, qty - 1)}
                                    aria-label={`One less ${ao.name}`}
                                    className="w-6 h-6 bg-surface-hover hover:bg-border text-text-main rounded flex items-center justify-center text-xs font-bold"
                                  >
                                    −
                                  </button>
                                  <span className="w-4 text-center text-xs font-bold text-primary font-mono">{qty}</span>
                                  <button
                                    type="button"
                                    onClick={() => updateAddOnQty(ao.id, qty + 1)}
                                    disabled={!canMore}
                                    aria-label={`One more ${ao.name}`}
                                    className="w-6 h-6 bg-primary/20 hover:bg-primary/30 disabled:opacity-30 text-primary-hover rounded flex items-center justify-center text-xs font-bold"
                                  >
                                    +
                                  </button>
                                </span>
                              )}
                              <span className="text-sm font-mono text-text-muted shrink-0">₹{ao.unitPrice.toFixed(2)}</span>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </section>
                );
              })}
            </div>
          )}

          {/* Modifiers */}
          <div>
            <div className="text-xs font-bold text-text-main mb-2 font-mono">
              Kitchen Modifiers:
            </div>
            <div className="flex flex-wrap gap-1.5">
              {COMMON_MODIFIERS.map((mod) => {
                const isSelected = selectedModifiers.has(mod);
                return (
                  <button
                    key={mod}
                    onClick={() => toggleModifier(mod)}
                    className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold border transition-all ${
                      isSelected
                        ? "bg-primary text-text-inverse border-primary shadow-sm shadow-primary/30"
                        : "bg-background text-text-main border-border-hover hover:bg-surface-hover"
                    }`}
                  >
                    {isSelected ? "✓ " : "+ "}
                    {mod}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Special Instructions */}
          <div>
            <label className="block text-xs font-bold text-text-main mb-1.5 font-mono">
              Special Instructions:
            </label>
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="e.g. Cut into 4 slices, No onions..."
              rows={2}
              className="w-full bg-background border border-border-hover focus:border-primary rounded-xl p-3 text-xs text-text-main placeholder-gray-500 focus:outline-none"
            />
          </div>
        </div>

        {/* Footer */}
        <div className="bg-background px-6 py-4 border-t border-border flex items-center justify-between gap-4 shrink-0">
          {/* Quantity Stepper */}
          <div className="flex items-center bg-surface border border-border rounded-xl p-1 gap-1">
            <button
              onClick={() => setQuantity(Math.max(1, quantity - 1))}
              className="w-8 h-8 bg-surface-hover hover:bg-border text-text-main rounded-lg flex items-center justify-center font-bold text-sm"
            >
              −
            </button>
            <span className="w-8 text-center text-sm font-black text-primary font-mono">
              {quantity}
            </span>
            <button
              onClick={() => setQuantity(quantity + 1)}
              className="w-8 h-8 bg-surface-hover hover:bg-border text-text-main rounded-lg flex items-center justify-center font-bold text-sm"
            >
              +
            </button>
          </div>

          <div className="flex items-center gap-3 flex-1 justify-end">
            <button
              onClick={closeModal}
              className="px-5 py-2.5 bg-surface-hover hover:bg-border text-text-main rounded-xl text-xs font-bold border border-border-hover"
            >
              Cancel [Esc]
            </button>
            <button
              onClick={handleConfirm}
              disabled={!comboValid}
              className={`flex-1 max-w-xs font-black py-3 rounded-xl text-sm shadow-lg flex items-center justify-center gap-2 transition-all ${
                !comboValid
                  ? "bg-gray-600 text-gray-400 cursor-not-allowed shadow-none"
                  : "bg-primary hover:bg-primary-hover text-text-inverse shadow-primary/30"
              }`}
            >
              <span>ADD TO CART</span>
              <span className="text-xs bg-red-800/60 px-2 py-0.5 rounded font-mono border border-primary">
                ₹{lineTotal}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
