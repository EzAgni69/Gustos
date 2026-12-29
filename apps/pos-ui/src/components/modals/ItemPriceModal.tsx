import React, { useState } from "react";
import { useCartStore, type POSCartItem } from "../../store/useCartStore";
import { useAuthStore } from "../../store/useAuthStore";
import { useMenuStore, type POSMenuItem } from "../../store/useMenuStore";
import { useUIStore } from "../../store/useUIStore";

/** Same people as for discounts; the POS server checks it too. */
const PRICE_ROLES = ["CASHIER", "MANAGER", "OWNER", "ADMIN", "POS_ADMIN", "SUPER_ADMIN"];
export const useCanChangePrice = () => PRICE_ROLES.includes(useAuthStore((s) => s.user?.role ?? ""));

/** What the menu asks for this line today; undefined for open items and dishes no longer on the menu. */
export function menuPriceOf(line: POSCartItem, menu: POSMenuItem[]): number | undefined {
  const dish = menu.find((m) => m.id === line.menuItemId);
  if (!dish || !line.variantName) return dish?.price;
  try {
    const sizes = JSON.parse(dish.variants || "[]") as { name: string; price: number }[];
    return sizes.find((s) => s.name === line.variantName)?.price;
  } catch {
    return undefined;
  }
}

/** Another price for one line of this bill. The menu keeps its own. */
export const ItemPriceModal: React.FC = () => {
  const { activeModal, selectedCartItemIdForModifiers } = useUIStore();
  const line = useCartStore((s) => s.items.find((i) => i.cartItemId === selectedCartItemIdForModifiers));
  if (activeModal !== "ITEM_PRICE" || !line) return null;
  return <PriceForm key={line.cartItemId} line={line} />;
};

/**
 * Starts with the current price already in the box, so that it is selected on
 * opening and typing replaces it: "90" over "60" must never become 6090.
 */
const PriceForm: React.FC<{ line: POSCartItem }> = ({ line }) => {
  const setItemPrice = useCartStore((s) => s.setItemPrice);
  const menu = useMenuStore((s) => s.items);
  const { closeModal, showNotification } = useUIStore();
  const [typed, setTyped] = useState(String(line.unitPrice));
  const [saving, setSaving] = useState(false);

  const menuPrice = menuPriceOf(line, menu);
  const price = Math.round(Number(typed) * 100) / 100;
  const valid = typed.trim() !== "" && Number.isFinite(price) && price >= 0 && price <= 1_000_000;

  const save = async () => {
    if (!valid || saving) return;
    setSaving(true);
    const saved = await setItemPrice(line.cartItemId, price);
    setSaving(false);
    if (!saved) return; // the reason is on screen; keep what was typed
    closeModal();
    showNotification(`✏️ ${line.menuItemName}: ₹${price} on this bill`);
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/80 flex items-center justify-center p-4 backdrop-blur-sm select-none">
      <form
        role="dialog"
        aria-label="Change price"
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
        className="bg-surface border border-border-hover rounded-2xl w-full max-w-sm overflow-hidden shadow-2xl"
      >
        <div className="bg-background px-6 py-4 border-b border-border">
          <h2 className="text-base font-black text-text-main">✏️ CHANGE PRICE</h2>
          <p className="text-xs text-primary-hover font-bold mt-0.5">{line.menuItemName}</p>
        </div>

        <div className="p-6 space-y-3">
          <label htmlFor="item-price" className="block text-xs font-bold text-text-main font-mono">
            Price for one (₹), before GST:
          </label>
          <input
            id="item-price"
            type="number"
            min={0}
            max={1000000}
            step="0.01"
            inputMode="decimal"
            autoFocus
            onFocus={(e) => e.target.select()}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            className="w-full bg-background border border-border-hover focus:border-primary rounded-xl px-4 py-2.5 text-2xl font-mono font-black text-text-main focus:outline-none"
          />
          <div className="flex items-center justify-between text-xs text-text-muted">
            <span>
              {line.quantity > 1 ? `For all ${line.quantity} on this line. ` : ""}
              Only this bill, the menu stays as it is.
            </span>
            {menuPrice !== undefined && menuPrice !== price && (
              <button
                type="button"
                onClick={() => setTyped(String(menuPrice))}
                className="shrink-0 ml-2 px-2 py-1 rounded border border-border-hover bg-surface-hover text-text-main font-bold"
              >
                Menu price ₹{menuPrice}
              </button>
            )}
          </div>
          {valid && price === 0 && <p className="text-xs font-bold text-amber-700">This item will be free.</p>}
        </div>

        <div className="bg-background px-6 py-4 border-t border-border flex gap-3">
          <button type="button" onClick={closeModal} className="px-5 py-2.5 bg-surface-hover text-text-main rounded-xl text-xs font-bold border border-border-hover">
            Cancel [Esc]
          </button>
          <button
            type="submit"
            disabled={!valid || saving}
            className="flex-1 bg-primary hover:bg-primary-hover disabled:opacity-50 text-text-inverse font-black py-2.5 rounded-xl text-xs"
          >
            {saving ? "SAVING…" : "SET PRICE"} <span className="font-mono text-[10px]">[Enter]</span>
          </button>
        </div>
      </form>
    </div>
  );
};
