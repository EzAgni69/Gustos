import { create } from "zustand";
import { apiClient } from "../api/client";
import { useUIStore } from "./useUIStore";

export interface OnlineOrder {
  id: string;
  orderNumber: string;
  customerName: string | null;
  notes: string | null;
  totalAmount: number;
  createdAt: string;
  items: { id: string; menuItemName: string; quantity: number; unitPrice: number; notes: string | null }[];
}

interface OnlineOrderState {
  /** Orders nobody has accepted or rejected yet, oldest first */
  pending: OnlineOrder[];
  add: (order: OnlineOrder) => void;
  remove: (orderId: string) => void;
  /** Reload from the server: after sign-in, a page reload or a lost connection */
  fetchPending: () => Promise<void>;
}

export const useOnlineOrderStore = create<OnlineOrderState>((set, get) => ({
  pending: [],

  add: (order) => {
    if (!order?.id || get().pending.some((o) => o.id === order.id)) return;
    set({ pending: [...get().pending, order] });
    useUIStore.getState().showNotification(`🛵 New online order #${order.orderNumber}`);
  },

  remove: (orderId) => set({ pending: get().pending.filter((o) => o.id !== orderId) }),

  fetchPending: async () => {
    try {
      const res = await apiClient<{ success: boolean; data: OnlineOrder[] }>("/orders?orderMode=ONLINE&status=DRAFT");
      if (res.success) set({ pending: [...res.data].sort((a, b) => a.createdAt.localeCompare(b.createdAt)) });
    } catch {
      // Server unreachable: keep what we have, the next reconnect reloads it
    }
  },
}));
