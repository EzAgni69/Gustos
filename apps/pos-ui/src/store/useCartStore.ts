import { create } from "zustand";
import { calculateCartTotals, type CartItem, type CartItemAddOn, type CartTotals, type DiscountConfig, type GSTRate } from "@gusto/core-logic";
import { useMenuStore, type POSMenuItem } from "./useMenuStore";
import { apiClient } from "../api/client";
import { useUIStore, setModalGuard, type POSModal } from "./useUIStore";

export type OrderMode = "DINE_IN" | "TAKEAWAY" | "DELIVERY" | "QUICK_BILL";

export interface POSCartItem extends CartItem {
  cartItemId: string; // unique instance id for modifier distinction, maps to backend id if saved
  variantName?: string;
  addOns?: CartItemAddOn[];
  notes?: string;
  isSaved?: boolean;
  kotId?: string | null;
  /** Set on a line not yet saved whose price was changed here: what it cost before, for the order's history */
  priceChangedFrom?: number;
}

export interface CustomerInfo {
  id?: string;
  name: string;
  phone: string;
  loyaltyPoints?: number;
}

export interface HeldBill {
  id: string; // This will map to the backend order.id
  orderNumber: string;
  orderMode: OrderMode;
  tableId: string | null;
  tableNumber: string | null;
  paxCount: number;
  assignedWaiter: string;
  customer: CustomerInfo | null;
  items: POSCartItem[];
  discount: DiscountConfig | undefined;
  heldAt: Date;
  reason?: string;
}

export interface CartStoreState {
  activeOrderId: string | null; // Track if we are editing an existing backend order
  orderNumber: string | null;
  orderMode: OrderMode;
  tableId: string | null;
  tableNumber: string | null;
  paxCount: number;
  assignedWaiter: string;
  customer: CustomerInfo | null;
  items: POSCartItem[];
  discount: DiscountConfig | undefined;
  /** The server already has `discount`, so saving the order need not send it again */
  discountSaved: boolean;
  isProcessingPayment: boolean;
  isFiringKOT: boolean;
  isSyncingOrder: boolean;
  
  // Modals use this
  heldBills: HeldBill[];

  // Actions
  /** False when the mode could not be changed (the reason is shown to the cashier). */
  setOrderMode: (mode: OrderMode, tableId?: string | null, tableNumber?: string | null) => Promise<boolean>;
  switchOrderMode: (mode: OrderMode) => void;
  setPaxCount: (count: number) => void;
  setAssignedWaiter: (waiter: string) => void;
  setCustomer: (customer: CustomerInfo | null) => void;
  addItem: (menuItem: POSMenuItem, modifiers?: string[], notes?: string) => void;
  addItemWithCustomization: (params: {
    menuItem: POSMenuItem;
    variantName?: string;
    variantPrice?: number;
    quantity: number;
    modifiers: string[];
    addOns: CartItemAddOn[];
    notes: string;
  }) => void;
  updateQuantity: (cartItemId: string, delta: number) => void;
  removeItem: (cartItemId: string) => void;
  /** False when the server did not take the change (the reason is shown to the cashier). */
  setItemModifiers: (cartItemId: string, modifiers: string[], notes?: string) => Promise<boolean>;
  /** Another price for this line of this bill. False when the server did not take it (the reason is shown). */
  setItemPrice: (cartItemId: string, unitPrice: number) => Promise<boolean>;
  setDiscount: (discount: DiscountConfig | undefined) => void;
  clearCart: () => void;
  
  // Split & Void Actions
  voidItem: (cartItemId: string, reason: string, approvedBy: string, voidQuantity?: number) => Promise<void>;
  splitItemQuantity: (cartItemId: string, splitQuantity: number) => Promise<void>;
  moveItemsToNewOrder: (cartItemIds: string[]) => Promise<{ success: boolean; newOrderId?: string; error?: string }>;
  
  // Async Actions
  syncOrderToBackend: (reason?: string) => Promise<string | null>;
  /** True once the server holds the bill and the cart is cleared; false leaves the cart as it was. */
  holdCurrentBill: (reason?: string) => Promise<boolean>;
  fetchHeldBills: () => Promise<void>;
  retrieveHeldBill: (heldBillId: string) => Promise<boolean>;
  loadTableOrder: (tableId: string, tableNumber?: string, orderId?: string) => Promise<boolean>;
  /** Resolves false when nothing was sent (already firing, or Dine-In without a table). */
  fireKOT: () => Promise<boolean>;
  checkoutOrder: (payload: {
    paymentMode: string;
    paymentSubMethod?: string;
    paymentSplits?: { mode: string; subMethod?: string; amount: number; reference?: string }[];
    tipAmount?: number;
    tenderedAmount?: number;
    changeDue?: number;
  }) => Promise<{ success: boolean; printed: boolean; invoiceNumber?: string; error?: string }>;
  getTotals: () => CartTotals;
}

/**
 * Each new cart line gets a permanent UUID. It is sent with the item and becomes
 * the order_items.id on the POS server, so a repeated save of the same line
 * (concurrent saves, offline-queue replays) is ignored instead of duplicated.
 * crypto.randomUUID needs a secure context, which LAN (http://<ip>) clients lack.
 */
function newCartItemId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    try {
      return crypto.randomUUID();
    } catch {
      // fall through
    }
  }
  const b = new Uint8Array(16);
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    crypto.getRandomValues(b);
  } else {
    for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const h = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

function safeParseJson<T>(val: any, fallback: T): T {
  if (val === null || val === undefined) return fallback;
  if (Array.isArray(val) || (typeof val === "object" && val !== null)) return val as T;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return fallback;
    }
  }
  return fallback;
}

/**
 * Block adding 86'd items. Checks the live menu store (not the passed object)
 * so a stale reference — e.g. a customizer opened before the item was 86'd —
 * is still caught. Covers card taps, short-code entry and the customizer.
 */
function isSoldOut(menuItem: POSMenuItem): boolean {
  const live = useMenuStore.getState().items.find((i) => i.id === menuItem.id);
  if ((live ?? menuItem).isAvailable === false) {
    useUIStore.getState().showNotification(`🚫 ${menuItem.name} is sold out (86'd).`);
    return true;
  }
  return false;
}

/**
 * Dine-In needs a table before anything can go on the bill. Without one the
 * cart would fill up but KOT / hold / settle can't proceed, so block it up front
 * and send the cashier to the floor map. Returns true when blocked.
 * An order that already exists (e.g. a recalled bill) is left alone.
 */
export function blockIfTableMissing(): boolean {
  const { orderMode, tableId, activeOrderId } = useCartStore.getState();
  if (orderMode !== "DINE_IN" || tableId || activeOrderId) return false;
  const ui = useUIStore.getState();
  ui.showNotification("🍽️ Select a table first to start a Dine-In order.");
  ui.setActiveView("TABLES");
  return true;
}

/**
 * Tells the cashier an action did not reach the POS server. Nothing is queued
 * for later: the bill stays on screen as it was, so they can simply retry.
 */
function reportFailure(action: string, err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err);
  console.error(`[POS] ${action} failed:`, err);
  useUIStore.getState().showNotification(`⚠️ ${action} failed: ${reason}`);
}

/** "Quick Bill" is a counter shortcut: the server and the kitchen treat it as a takeaway. */
function serverOrderMode(mode: OrderMode): Exclude<OrderMode, "QUICK_BILL"> {
  return mode === "QUICK_BILL" ? "TAKEAWAY" : mode;
}

export const useCartStore = create<CartStoreState>((set, get) => ({
  activeOrderId: null,
  orderNumber: null,
  orderMode: "DINE_IN",
  tableId: null,
  tableNumber: null,
  paxCount: 1,
  assignedWaiter: "Counter",
  customer: null,
  items: [],
  discount: undefined,
  discountSaved: false,
  isProcessingPayment: false,
  isFiringKOT: false,
  isSyncingOrder: false,
  heldBills: [],

  switchOrderMode: (newMode: OrderMode) => {
    const oldTableId = get().tableId;
    if (oldTableId) {
      import("../hooks/useSocket").then(({ getSocket }) => {
        getSocket().emit("table:unlock", { tableId: oldTableId });
      }).catch(() => {});
    }

    set({
      orderMode: newMode,
      activeOrderId: null,
      orderNumber: null,
      tableId: null,
      tableNumber: null,
      paxCount: 1,
      assignedWaiter: "Counter",
      items: [],
      discount: undefined,
      customer: null,
      isProcessingPayment: false,
    });
  },

  setOrderMode: async (mode, tableId = null, tableNumber = null) => {
    const state = get();
    if (mode === state.orderMode) return true;

    // An order the server already has must change there too, or it stays on its
    // table and the kitchen plates a parcel.
    if (state.activeOrderId && !tableId) {
      if (mode === "DINE_IN") {
        useUIStore.getState().showNotification("🍽️ This order is already saved. Open a table to start a Dine-In order.");
        return false;
      }
      try {
        await apiClient(`/orders/${state.activeOrderId}/mode`, {
          method: "PATCH",
          body: JSON.stringify({ mode: serverOrderMode(mode) }),
        });
      } catch (e) {
        reportFailure("Changing the order type", e);
        return false;
      }
      return get().retrieveHeldBill(state.activeOrderId);
    }

    const oldTableId = state.tableId;
    const newTableId = mode === "DINE_IN" ? (tableId ?? state.tableId) : null;
    
    // If switching FROM dine-in to non-dine-in, unlock the old table
    if (oldTableId && oldTableId !== newTableId) {
      import("../hooks/useSocket").then(({ getSocket }) => {
        getSocket().emit("table:unlock", { tableId: oldTableId });
      }).catch(() => {});
    }

    set({
      orderMode: mode,
      tableId: newTableId,
      tableNumber: mode === "DINE_IN" ? (tableNumber ?? state.tableNumber) : null,
    });
    return true;
  },

  setPaxCount: (count) => set({ paxCount: Math.max(1, count) }),
  setAssignedWaiter: (waiter) => set({ assignedWaiter: waiter }),
  setCustomer: (customer) => {
    set({ customer });
    const { activeOrderId } = get();
    if (activeOrderId && customer) {
      apiClient(`/orders/${activeOrderId}/customer`, {
        method: "PATCH",
        body: JSON.stringify(customer)
      }).catch((e) => reportFailure("Saving the customer", e));
    }
  },

  addItem: (menuItem, modifiers = [], notes = "") => {
    if (blockIfTableMissing()) return;
    if (isSoldOut(menuItem)) return;
    const { items } = get();
    // For unsaved items, check if identical modifiers exist — merge quantity
    const modString = [...modifiers].sort().join("|") + `|${notes}`;
    const existingIndex = items.findIndex((item) => {
      if (item.isSaved) return false; // Don't merge with already-fired (saved) items
      // A line with its own price, size or add-ons is not what was tapped on the menu
      if (item.unitPrice !== menuItem.price || item.addOns?.length) return false;
      const itemModStr = [...(item.modifiers || [])].sort().join("|") + `|${item.notes || ""}`;
      return item.menuItemId === menuItem.id && itemModStr === modString;
    });

    if (existingIndex >= 0 && existingIndex < items.length) {
      const updated = [...items];
      const target = updated[existingIndex];
      if (target) {
        updated[existingIndex] = { ...target, quantity: target.quantity + 1 };
        set({ items: updated });
      }
    } else {
      // New item — always unsaved, even if other items are already fired
      const newItem: POSCartItem = {
        cartItemId: newCartItemId(),
        menuItemId: menuItem.id,
        menuItemName: menuItem.name,
        quantity: 1,
        unitPrice: menuItem.price,
        gstRate: menuItem.gstRate,
        modifiers,
        notes,
        isSaved: false,
        kotId: null,
      };
      set({ items: [...items, newItem] });
    }
  },

  addItemWithCustomization: ({ menuItem, variantName, variantPrice, quantity, modifiers, addOns, notes }) => {
    if (blockIfTableMissing()) return;
    if (isSoldOut(menuItem)) return;
    const { items } = get();
    const newItem: POSCartItem = {
      cartItemId: newCartItemId(),
      menuItemId: menuItem.id,
      menuItemName: variantName ? `${menuItem.name} (${variantName})` : menuItem.name,
      variantName,
      quantity,
      unitPrice: variantPrice ?? menuItem.price,
      gstRate: menuItem.gstRate,
      modifiers,
      addOns: addOns.length > 0 ? addOns : undefined,
      notes,
      isSaved: false,
      kotId: null,
    };
    set({ items: [...items, newItem] });
  },
  updateQuantity: (cartItemId, delta) => {
    const { items, activeOrderId } = get();
    const item = items.find(i => i.cartItemId === cartItemId);
    if (!item) return;

    if (item.kotId) {
      if (delta > 0) {
        // Adding more of an already-fired item:
        // Add as an unfired line item so a supplementary KOT can be fired to the kitchen!
        const modString = [...(item.modifiers || [])].sort().join("|") + `|${item.notes || ""}`;
        const existingUnsaved = items.find(i => 
          !i.kotId && 
          i.menuItemId === item.menuItemId && 
          i.unitPrice === item.unitPrice &&
          JSON.stringify(i.addOns ?? []) === JSON.stringify(item.addOns ?? []) &&
          ([...(i.modifiers || [])].sort().join("|") + `|${i.notes || ""}`) === modString
        );
        if (existingUnsaved) {
          const updated = items.map(i => 
            i.cartItemId === existingUnsaved.cartItemId ? { ...i, quantity: i.quantity + delta } : i
          );
          set({ items: updated });
        } else {
          const newItem: POSCartItem = {
            cartItemId: newCartItemId(),
            menuItemId: item.menuItemId,
            menuItemName: item.menuItemName,
            variantName: item.variantName,
            quantity: delta,
            unitPrice: item.unitPrice,
            gstRate: item.gstRate,
            modifiers: item.modifiers,
            addOns: item.addOns,
            notes: item.notes,
            isSaved: false,
            kotId: null,
          };
          set({ items: [...items, newItem] });
        }
      } else if (activeOrderId) {
        // Reducing a fired item: open Void Modal to capture void reason & manager approval
        useUIStore.getState().openVoidModal({
          cartItemId: item.cartItemId,
          menuItemName: item.menuItemName,
          quantity: item.quantity,
          unitPrice: item.unitPrice,
          kotId: item.kotId,
        });
      }
      return;
    } else if (item.isSaved && activeOrderId) {
      // Saved in backend database, but not yet fired to kitchen
      const newQty = item.quantity + delta;
      if (newQty <= 0) {
        get().removeItem(cartItemId);
        return;
      } else {
        apiClient(`/orders/${activeOrderId}/items/${item.cartItemId}`, {
          method: "PATCH",
          body: JSON.stringify({ quantity: newQty }),
        })
          .then(() => get().retrieveHeldBill(activeOrderId))
          .catch((e) => {
            set({ items: get().items.map((i) => (i.cartItemId === cartItemId ? { ...i, quantity: item.quantity } : i)) });
            reportFailure("Changing the quantity", e);
          });
      }
      const updated = items.map((i) => {
        if (i.cartItemId === cartItemId) {
          return newQty > 0 ? { ...i, quantity: newQty } : null;
        }
        return i;
      }).filter((i): i is POSCartItem => i !== null);
      set({ items: updated });
    } else {
      // Local cart update
      const updated = items.map((i) => {
        if (i.cartItemId === cartItemId) {
          const newQty = i.quantity + delta;
          return newQty > 0 ? { ...i, quantity: newQty } : null;
        }
        return i;
      }).filter((i): i is POSCartItem => i !== null);
      set({ items: updated });
    }
  },

  removeItem: (cartItemId) => {
    const { items, activeOrderId } = get();
    const item = items.find(i => i.cartItemId === cartItemId);
    if (!item) return;

    if (item.kotId) {
      // Item was already fired to kitchen: open Void Modal
      useUIStore.getState().openVoidModal({
        cartItemId: item.cartItemId,
        menuItemName: item.menuItemName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        kotId: item.kotId,
      });
      return;
    }
    
    if (item.isSaved && activeOrderId) {
      apiClient(`/orders/${activeOrderId}/items/${item.cartItemId}`, { method: "DELETE" })
        .then(() => get().retrieveHeldBill(activeOrderId))
        .catch((e) => {
          // Still on the server's bill, so it must stay on the screen
          if (get().activeOrderId === activeOrderId && !get().items.some((i) => i.cartItemId === cartItemId)) {
            set({ items: [...get().items, item] });
          }
          reportFailure("Removing the item", e);
        });
    }
    
    set({ items: get().items.filter((item) => item.cartItemId !== cartItemId) });
  },

  setItemModifiers: async (cartItemId, modifiers, notes) => {
    const { items, activeOrderId } = get();
    const item = items.find((i) => i.cartItemId === cartItemId);
    if (!item) return false;

    // The server (and maybe the kitchen) already has this line: change it there,
    // otherwise an allergy note would only ever exist on this screen.
    if (item.isSaved && activeOrderId) {
      try {
        await apiClient(`/orders/${activeOrderId}/items/${cartItemId}`, {
          method: "PATCH",
          body: JSON.stringify({ modifiers, notes: notes ?? "" }),
        });
      } catch (e) {
        reportFailure("Updating the item", e);
        return false;
      }
      await get().retrieveHeldBill(activeOrderId);
      return true;
    }

    set({
      items: get().items.map((item) =>
        item.cartItemId === cartItemId ? { ...item, modifiers, notes } : item
      ),
    });
    return true;
  },

  setItemPrice: async (cartItemId, unitPrice) => {
    const { items, activeOrderId } = get();
    const item = items.find((i) => i.cartItemId === cartItemId);
    if (!item) return false;
    if (item.unitPrice === unitPrice) return true;

    if (item.isSaved && activeOrderId) {
      try {
        await apiClient(`/orders/${activeOrderId}/items/${cartItemId}/price`, {
          method: "PATCH",
          body: JSON.stringify({ unitPrice }),
        });
      } catch (e) {
        reportFailure("Changing the price", e);
        return false;
      }
      // The server has it: the bill must not go on showing the old price if the refresh fails
      set({ items: get().items.map((i) => (i.cartItemId === cartItemId ? { ...i, unitPrice } : i)) });
      if (get().activeOrderId === activeOrderId) await get().retrieveHeldBill(activeOrderId);
      return true;
    }

    set({
      items: get().items.map((i) =>
        i.cartItemId === cartItemId ? { ...i, unitPrice, priceChangedFrom: i.priceChangedFrom ?? i.unitPrice } : i
      ),
    });
    return true;
  },

  setDiscount: (discount) => {
    const { activeOrderId, discount: previous, discountSaved } = get();
    set({ discount, discountSaved: false });
    if (activeOrderId) {
      apiClient(`/orders/${activeOrderId}/discount`, {
        method: "PATCH",
        body: JSON.stringify({ discount })
      })
        .then(() => {
          if (get().activeOrderId === activeOrderId && get().discount === discount) set({ discountSaved: true });
        })
        .catch((e) => {
          // The bill would print a different total than the one on screen
          if (get().activeOrderId === activeOrderId && get().discount === discount) set({ discount: previous, discountSaved });
          reportFailure("Changing the discount", e);
        });
    }
  },

  clearCart: () => {
    const { tableId, orderMode } = get();
    if (orderMode === "DINE_IN" && tableId) {
      import("../hooks/useSocket").then(({ getSocket }) => {
        getSocket().emit("table:unlock", { tableId });
      }).catch(() => {});
    }

    set({
      activeOrderId: null,
      orderNumber: null,
      orderMode: "DINE_IN",
      tableId: null,
      tableNumber: null,
      paxCount: 1,
      assignedWaiter: "Counter",
      items: [],
      discount: undefined,
      customer: null,
      isProcessingPayment: false,
    });
  },

  syncOrderToBackend: async (reason = "Customer parked") => {
    if (blockIfTableMissing()) return null;
    // A save is already running (KOT then Pay in quick succession): wait for it,
    // so nobody bills or fires an order whose last items are still on their way.
    while (get().isSyncingOrder) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    set({ isSyncingOrder: true });

    try {
      const { activeOrderId, orderMode, tableId, paxCount, assignedWaiter, customer, items, discount } = get();
      
      let orderId = activeOrderId;

      // 1. Bind to active table order if exists, otherwise create new order
      if (!orderId) {
        if (orderMode === "DINE_IN" && tableId) {
          try {
            const tableOrderRes = await apiClient<{ success: boolean; data: any }>(`/tables/${tableId}/order`);
            if (tableOrderRes.success && tableOrderRes.data?.id) {
              orderId = tableOrderRes.data.id;
              set({ activeOrderId: orderId, orderNumber: tableOrderRes.data.orderNumber });
            }
          } catch (checkErr) {
            console.warn("Could not check active order for table before create:", checkErr);
          }
        }
      }

      if (!orderId) {
        const payload = {
          orderMode: serverOrderMode(orderMode),
          tableId,
          waiterName: assignedWaiter,
          paxCount,
          customerName: customer?.name,
          customerPhone: customer?.phone,
          notes: reason,
        };
        
        try {
          const createRes = await apiClient<{ success: boolean; data: any }>("/orders", {
            method: "POST",
            body: JSON.stringify(payload)
          });
          if (createRes.success) {
            orderId = createRes.data.id;
            set({ activeOrderId: orderId, orderNumber: createRes.data.orderNumber });
          } else {
            return null;
          }
        } catch (err) {
          reportFailure("Saving the order", err);
          return null;
        }
      }

      // 2. Sync unsaved items (snapshot captured at start + any added since)
      if (orderId) {
        const currentUnsaved = get().items.filter(i => !i.isSaved);
        const unsavedMap = new Map<string, POSCartItem>();
        for (const item of items.filter(i => !i.isSaved)) {
          unsavedMap.set(item.cartItemId, item);
        }
        for (const item of currentUnsaved) {
          unsavedMap.set(item.cartItemId, item);
        }
        const unsavedItems = Array.from(unsavedMap.values());

        if (unsavedItems.length > 0) {
          const unsavedCartIds = new Set(unsavedItems.map(i => i.cartItemId));
          const payload = unsavedItems.map(i => ({
            clientItemId: i.cartItemId,
            menuItemId: i.menuItemId,
            menuItemName: i.menuItemName,
            variantName: i.variantName,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            priceChangedFrom: i.priceChangedFrom,
            gstRate: i.gstRate,
            modifiers: i.modifiers,
            addOns: i.addOns,
            notes: i.notes,
          }));

          // Optimistically mark items as saved before network call to prevent duplicate syncs
          set({
            items: get().items.map(i =>
              unsavedCartIds.has(i.cartItemId) ? { ...i, isSaved: true } : i
            ),
          });
          
          try {
            await apiClient(`/orders/${orderId}/items`, {
              method: "POST",
              body: JSON.stringify({ items: payload })
            });
          } catch (err) {
            // Put the items back to unsaved so the next attempt sends them again
            // (the server ignores any it already received, by clientItemId).
            set({
              items: get().items.map(i =>
                unsavedCartIds.has(i.cartItemId) ? { ...i, isSaved: false } : i
              ),
            });
            reportFailure("Saving the items", err);
            return null;
          }
        }

        // 3. Sync discount if needed
        if (discount && !get().discountSaved) {
          try {
            await apiClient(`/orders/${orderId}/discount`, {
              method: "PATCH",
              body: JSON.stringify({ discount })
            });
            set({ discountSaved: true });
          } catch (e) {
            reportFailure("Saving the discount", e);
            return null;
          }
        }

        return orderId;
      }
      
      return null;
    } finally {
      set({ isSyncingOrder: false });
    }
  },

  holdCurrentBill: async (reason = "Customer parked") => {
    const { items } = get();
    if (items.length === 0) return false;
    if (blockIfTableMissing()) return false;

    const orderId = await get().syncOrderToBackend(reason);
    // Keep the bill on screen unless the server really holds it.
    if (!orderId) return false;
    try {
      await apiClient(`/orders/${orderId}/hold`, { method: "POST" });
    } catch (e) {
      reportFailure("Holding the bill", e);
      return false;
    }

    get().clearCart();
    get().fetchHeldBills(); // Refresh hold list
    return true;
  },

  fetchHeldBills: async () => {
    try {
      // Query all active orders first
      const activeRes = await apiClient<{ success: boolean; data: any[] }>("/orders?active=true").catch(() => null);
      let allOrders: any[] = [];
      if (activeRes?.success && Array.isArray(activeRes.data)) {
        allOrders = activeRes.data;
      } else {
        const [draftRes, progressRes, placedRes] = await Promise.all([
          apiClient<{ success: boolean; data: any[] }>("/orders?status=DRAFT").catch(() => ({ success: false, data: [] })),
          apiClient<{ success: boolean; data: any[] }>("/orders?status=IN_PROGRESS").catch(() => ({ success: false, data: [] })),
          apiClient<{ success: boolean; data: any[] }>("/orders?status=PLACED").catch(() => ({ success: false, data: [] })),
        ]);
        if (draftRes.success) allOrders.push(...draftRes.data);
        if (progressRes.success) allOrders.push(...progressRes.data);
        if (placedRes.success) allOrders.push(...placedRes.data);
      }

      // Map table names from useTableStore so bills display human-friendly table numbers
      const { useTableStore } = await import("./useTableStore");
      const tables = useTableStore.getState().tables;
      const tableMap = new Map(tables.map(t => [t.id, t.tableNumber]));

      const bills: HeldBill[] = allOrders.map(order => ({
        id: order.id,
        orderNumber: order.orderNumber,
        orderMode: order.orderMode as OrderMode,
        tableId: order.tableId,
        tableNumber: order.tableId ? (tableMap.get(order.tableId) || order.tableNumber || `Table ${order.tableId}`) : null,
        paxCount: order.paxCount || 1,
        assignedWaiter: order.waiterName || "Counter",
        customer: order.customerName ? { name: order.customerName, phone: order.customerPhone || "" } : null,
        items: (order.items || [])
          .filter((i: any) => i.status !== "VOIDED")
          .map((i: any) => ({
            cartItemId: i.id,
            menuItemId: i.menuItemId,
            menuItemName: i.menuItemName,
            variantName: i.variantName,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            gstRate: i.gstRate,
            modifiers: safeParseJson<string[]>(i.modifiers, []),
            addOns: safeParseJson<CartItemAddOn[] | undefined>(i.addOns, undefined),
            notes: i.notes || "",
            isSaved: true,
            kotId: i.kotId || null,
          })),
        discount: order.discountType ? { type: order.discountType, value: order.discountValue } : undefined,
        heldAt: new Date(order.createdAt),
        reason: order.notes,
      }));
      set({ heldBills: bills });
    } catch (e) {
      console.error("Failed to fetch held bills", e);
    }
  },

  retrieveHeldBill: async (heldBillId) => {
    // If current cart has unsaved items, hold it first automatically
    if (get().items.length > 0 && get().activeOrderId !== heldBillId && get().items.some(i => !i.isSaved)) {
      if (!(await get().holdCurrentBill("Auto-held during retrieval"))) return false;
    }

    // Refreshing the bill on screen (e.g. the server announced a change to it)
    const isRefresh = get().activeOrderId === heldBillId;

    try {
      const res = await apiClient<{ success: boolean; data: any }>(`/orders/${heldBillId}`);
      if (res.success) {
        const order = res.data;
        const mappedItems: POSCartItem[] = (order.items || [])
          .filter((i: any) => i.status !== "VOIDED")
          .map((i: any) => ({
            cartItemId: i.id, // Use backend order_item.id
            menuItemId: i.menuItemId,
            menuItemName: i.menuItemName,
            variantName: i.variantName,
            quantity: i.quantity,
            unitPrice: i.unitPrice,
            gstRate: i.gstRate,
            modifiers: safeParseJson<string[]>(i.modifiers, []),
            addOns: safeParseJson<CartItemAddOn[] | undefined>(i.addOns, undefined),
            notes: i.notes || "",
            isSaved: true,
            kotId: i.kotId || null,
          }));

        const { useTableStore } = await import("./useTableStore");
        const tables = useTableStore.getState().tables;
        const foundTable = tables.find(t => t.id === order.tableId);
        const resolvedTableNumber = foundTable?.tableNumber || order.tableNumber || (order.tableId ? `Table ${order.tableId}` : null);

        // Held or settled while we were asking: bringing it back would put the
        // next customer's items on this bill.
        if (isRefresh && get().activeOrderId !== heldBillId) return false;

        // Preserve any local unsaved items that haven't been synced to backend yet
        const localUnsavedItems = get().activeOrderId === order.id || !get().activeOrderId
          ? get().items.filter((i) => !i.isSaved)
          : [];

        set({
          activeOrderId: order.id,
          orderNumber: order.orderNumber,
          orderMode: (order.orderMode as OrderMode) || "DINE_IN",
          tableId: order.tableId || null,
          tableNumber: resolvedTableNumber,
          paxCount: order.paxCount || 1,
          assignedWaiter: order.waiterName || "Counter",
          customer: order.customerName ? { name: order.customerName, phone: order.customerPhone || "" } : null,
          items: [...mappedItems, ...localUnsavedItems],
          discount: order.discountType ? { type: order.discountType, value: order.discountValue } : undefined,
          discountSaved: true,
        });
        return true;
      }
    } catch (e) {
      console.error("Failed to retrieve order", e);
    }
    return false;
  },

  loadTableOrder: async (tableId: string, tableNumber?: string, orderId?: string) => {
    const { activeOrderId, items } = get();
    const { useTableStore } = await import("./useTableStore");
    const tableStore = useTableStore.getState();
    const targetTable = tableStore.tables.find(t => t.id === tableId);
    const resolvedTableNumber = tableNumber || targetTable?.tableNumber || tableId;

    const currentTableId = get().tableId;
    // If there are items in the current cart and we are switching to a different table/order
    const isDifferentTable = currentTableId && currentTableId !== tableId;
    const isDifferentOrder = activeOrderId && activeOrderId !== (orderId || targetTable?.currentOrderId);
    const hasCartWithoutTable = !currentTableId && items.length > 0;

    if (items.length > 0 && (isDifferentTable || isDifferentOrder || hasCartWithoutTable)) {
      if (items.some(i => !i.isSaved)) {
        // Has unsaved items — auto-hold/save current bill before switching
        // and stay on it if that fails: its items exist nowhere else.
        if (!(await get().holdCurrentBill("Auto-held during table switch"))) return false;
      }
      if (currentTableId) {
        import("../hooks/useSocket").then(({ getSocket }) => {
          getSocket().emit("table:unlock", { tableId: currentTableId });
        }).catch(() => {});
      }
      set({
        activeOrderId: null,
        orderNumber: null,
        items: [],
        discount: undefined,
        customer: null,
        isProcessingPayment: false,
      });
    }

    // Determine orderId to fetch
    let targetOrderId = orderId || targetTable?.currentOrderId;

    // If we don't have targetOrderId, query backend for active order on this table
    if (!targetOrderId) {
      try {
        const res = await apiClient<{ success: boolean; data: any }>(`/tables/${tableId}/order`);
        if (res.success && res.data) {
          targetOrderId = res.data.id;
        }
      } catch {
        try {
          const orderListRes = await apiClient<{ success: boolean; data: any[] }>(`/orders?tableId=${tableId}&active=true`);
          if (orderListRes.success && orderListRes.data?.length > 0) {
            const activeOrder = orderListRes.data[0];
            if (activeOrder) {
              targetOrderId = activeOrder.id;
            }
          }
        } catch (err) {
          console.error("Failed to query order for table", err);
        }
      }
    }

    if (targetOrderId) {
      // Retrieve full order
      await get().retrieveHeldBill(targetOrderId);
      set({
        orderMode: "DINE_IN",
        tableId,
        tableNumber: resolvedTableNumber,
      });
      return true;
    } else {
      // Vacant table: initialize a clean cart for this table
      set({
        activeOrderId: null,
        orderNumber: null,
        orderMode: "DINE_IN",
        tableId,
        tableNumber: resolvedTableNumber,
        items: [],
        discount: undefined,
        customer: null,
        paxCount: targetTable?.capacity || 1,
        assignedWaiter: targetTable?.assignedWaiter || "Counter",
        isProcessingPayment: false,
      });
      return false;
    }
  },

  fireKOT: async () => {
    if (get().isFiringKOT) return false;
    if (blockIfTableMissing()) return false;
    set({ isFiringKOT: true });

    try {
      const orderId = await get().syncOrderToBackend("Fire KOT");
      if (!orderId) return false;
      try {
        await apiClient(`/orders/${orderId}/kot`, { method: "POST", body: JSON.stringify({}) });
        await get().retrieveHeldBill(orderId);
      } catch (e) {
        reportFailure("Sending the KOT", e);
        return false;
      }
      return true;
    } finally {
      set({ isFiringKOT: false });
    }
  },

  voidItem: async (cartItemId, reason, approvedBy, voidQuantity) => {
    const { activeOrderId } = get();
    if (!activeOrderId) return;
    try {
      const res = await apiClient<{ success: boolean; message?: string }>(
        `/orders/${activeOrderId}/items/${cartItemId}/void`,
        {
          method: "POST",
          body: JSON.stringify({ reason, approvedBy, voidQuantity }),
        }
      );
      if (res.success) {
        await get().retrieveHeldBill(activeOrderId);
      } else {
        throw new Error(res.message || "Failed to void item");
      }
    } catch (e) {
      console.error("Failed to void item", e);
      throw e;
    }
  },

  splitItemQuantity: async (cartItemId, splitQuantity) => {
    const { activeOrderId } = get();
    if (!activeOrderId) return; // Cannot split an unsaved order.
    try {
      await apiClient(`/orders/${activeOrderId}/items/${cartItemId}/split`, {
        method: "POST",
        body: JSON.stringify({ splitQuantity })
      });
      await get().retrieveHeldBill(activeOrderId);
    } catch (e) {
      console.error("Failed to split item quantity", e);
    }
  },

  moveItemsToNewOrder: async (cartItemIds) => {
    const { activeOrderId } = get();
    if (!activeOrderId || cartItemIds.length === 0) return { success: false };
    try {
      const res = await apiClient<{ success: boolean; data: { targetOrder: { id: string } } }>(
        `/orders/${activeOrderId}/move-items`,
        {
          method: "POST",
          body: JSON.stringify({ itemIds: cartItemIds })
        }
      );
      if (res.success) {
        // Refresh the current order
        await get().retrieveHeldBill(activeOrderId);
        return { success: true, newOrderId: res.data.targetOrder.id };
      }
      return { success: false, error: "API returned false" };
    } catch (e) {
      console.error("Failed to move items", e);
      return { success: false, error: String(e) };
    }
  },

  checkoutOrder: async (payload) => {
    if (get().isProcessingPayment) {
      return { success: false, printed: false, error: "Payment is already processing." };
    }
    set({ isProcessingPayment: true });

    // Capture table info BEFORE any clearing happens
    const preCheckoutTableId = get().tableId;
    const preCheckoutOrderMode = get().orderMode;

    // Print, free the table and clear the screen once the bill is really paid
    const finishPaid = async (paidOrderId: string, invoiceNumber?: string) => {
      let printed = false;
      try {
        await apiClient(`/print/bill/${paidOrderId}`, {
          method: "POST",
          body: JSON.stringify({ source: "pos" }),
        });
        printed = true;
      } catch (printError) {
        console.error("Failed to print bill", printError);
      }
      
      // Release table BEFORE clearing cart (using captured pre-checkout values)
      if (preCheckoutOrderMode === "DINE_IN" && preCheckoutTableId) {
        try {
          const { useTableStore } = await import("./useTableStore");
          useTableStore.getState().setTableStatus(preCheckoutTableId, "VACANT");
        } catch {} // Table store update is best-effort
        import("../hooks/useSocket").then(({ getSocket }) => {
          getSocket().emit("table:unlock", { tableId: preCheckoutTableId });
        }).catch(() => {});
      }
      
      set({ isProcessingPayment: false });
      get().clearCart();
      
      // Fetch fresh table data from server to ensure sync
      import("./useTableStore").then(({ useTableStore }) => {
        useTableStore.getState().fetchTables();
      }).catch(() => {});
      
      return { success: true, printed, invoiceNumber };
    };

    const orderId = await get().syncOrderToBackend("Checkout");
    if (!orderId) {
      set({ isProcessingPayment: false });
      return { success: false, printed: false, error: "Could not sync order before checkout." };
    }

    try {
      // NOTE: Backend processCheckout auto-generates KOT for any unfired items.
      // Do NOT fire KOT from frontend here — that would create duplicate kitchen tickets.

      const res = await apiClient<{ success: boolean; data?: { orderId: string; invoiceNumber?: string } }>(`/orders/${orderId}/checkout`, {
        method: "POST",
        body: JSON.stringify(payload)
      });
      
      if (res.success) return await finishPaid(res.data?.orderId || orderId, res.data?.invoiceNumber);
      set({ isProcessingPayment: false });
      return { success: false, printed: false, error: "Checkout was not accepted by the server." };
    } catch (e) {
      // The payment may have gone through and only the answer got lost. Ask before
      // telling the cashier to take the money again.
      const settled = await apiClient<{ success: boolean; data: { invoiceNumber?: string; isPaid?: boolean } }>(
        `/orders/${orderId}/invoice`
      ).catch(() => null);
      if (settled?.data?.isPaid) return finishPaid(orderId, settled.data.invoiceNumber);

      // Not paid: the table stays occupied and the bill stays open for a retry.
      console.error("[POS] Checkout failed:", e);
      set({ isProcessingPayment: false });
      return { success: false, printed: false, error: e instanceof Error ? e.message : String(e) };
    }
  },

  getTotals: () => {
    const { items, discount } = get();
    // Convert POSCartItem to CartItem expected by @gusto/core-logic
    const coreItems: CartItem[] = items.map((i) => ({
      menuItemId: i.menuItemId,
      menuItemName: i.menuItemName,
      variantName: i.variantName,
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      gstRate: i.gstRate,
      modifiers: i.modifiers,
      addOns: i.addOns,
    }));
    return calculateCartTotals(coreItems, discount);
  },
}));

// Steps that need a table on a Dine-In bill: adding items and taking payment.
const TABLE_REQUIRED_MODALS: ReadonlySet<POSModal> = new Set<POSModal>(["PAYMENT", "SPLIT_BILL", "OPEN_ITEM", "ITEM_CUSTOMIZER"]);
setModalGuard((modal) => TABLE_REQUIRED_MODALS.has(modal) && blockIfTableMissing());
