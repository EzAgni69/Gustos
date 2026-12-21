import { useEffect, useState } from "react";
import { apiClient } from "../../api/client";
import { useOnlineOrderStore } from "../../store/useOnlineOrderStore";
import { useUIStore } from "../../store/useUIStore";
import { Check, X, AlertCircle } from "lucide-react";

/**
 * Online orders waiting for an answer, oldest first. Each must be accepted or
 * rejected. Waits while another dialog is open so a payment is never interrupted.
 */
export function OnlineOrderModal() {
  const { activeModal, showNotification } = useUIStore();
  const { pending, remove, fetchPending } = useOnlineOrderStore();
  const [loading, setLoading] = useState(false);
  // Rejection reason being typed, tied to its order so it never carries over to
  // the next one. In-page because the desktop app has no window.prompt().
  const [rejecting, setRejecting] = useState<{ orderId: string; reason: string } | null>(null);

  // Orders that arrived before sign-in or a page reload
  useEffect(() => {
    fetchPending();
  }, [fetchPending]);

  const order = pending[0];
  if (activeModal !== "NONE" || !order) return null;

  const answer = async (action: "accept-online" | "reject-online", body: object, done: string) => {
    setLoading(true);
    try {
      await apiClient(`/orders/${order.id}/${action}`, { method: "POST", body: JSON.stringify(body) });
      remove(order.id);
      showNotification(done);
    } catch (err) {
      showNotification(`⚠️ ${err instanceof Error ? err.message : "Could not update the online order"}`);
      fetchPending(); // answered elsewhere or expired meanwhile → drops off the list
    } finally {
      setLoading(false);
    }
  };

  const handleAccept = () => answer("accept-online", {}, `✅ Online order #${order.orderNumber} accepted — KOT sent.`);

  const rejectReason = rejecting?.orderId === order.id ? rejecting.reason : null;

  const handleReject = () => {
    const reason = rejectReason?.trim();
    if (!reason) return;
    void answer("reject-online", { reason }, `⛔ Online order #${order.orderNumber} rejected.`);
  };

  const platform = /\bswiggy\s*:/i.test(order.notes ?? "") ? "Swiggy" : "Zomato";

  return (
    <div role="dialog" aria-modal="true" aria-label="New online order" className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 backdrop-blur-sm">
      <div className="bg-gray-900 border-2 border-orange-500 rounded-xl w-[500px] overflow-hidden shadow-2xl animate-pulse-fast">
        {/* Header */}
        <div className="bg-orange-500 p-4 text-center">
          <h2 className="text-2xl font-bold text-white flex items-center justify-center gap-2">
            <AlertCircle className="w-8 h-8" />
            NEW ONLINE ORDER
          </h2>
          <p className="text-orange-100 font-medium">{platform} • #{order.orderNumber}{pending.length > 1 ? ` • ${pending.length - 1} more waiting` : ""}</p>
        </div>

        {/* Content */}
        <div className="p-6">
          <div className="mb-4 text-center">
            <p className="text-gray-400">Customer</p>
            <p className="text-xl font-semibold text-white">{order.customerName || "N/A"}</p>
          </div>

          <div className="max-h-60 overflow-y-auto mb-6 bg-gray-950 p-4 rounded-lg">
            {order.items?.map((item) => (
              <div key={item.id} className="flex justify-between py-2 border-b border-gray-800 last:border-0">
                <div>
                  <p className="text-white font-medium">
                    {item.quantity}x {item.menuItemName}
                  </p>
                  {item.notes && <p className="text-sm text-gray-400 mt-1">Note: {item.notes}</p>}
                </div>
                <p className="text-white font-medium">₹{(item.quantity * item.unitPrice).toFixed(2)}</p>
              </div>
            ))}
          </div>

          <div className="flex justify-between items-center bg-gray-800 p-4 rounded-lg mb-6">
            <p className="text-gray-400 font-medium">Total Amount</p>
            <p className="text-3xl font-bold text-green-400">₹{order.totalAmount.toFixed(2)}</p>
          </div>

          {/* Actions */}
          {rejectReason !== null ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleReject();
              }}
            >
              <label htmlFor="reject-reason" className="block text-gray-400 font-medium mb-2">
                Reason for rejection
              </label>
              <input
                id="reject-reason"
                autoFocus
                value={rejectReason}
                onChange={(e) => setRejecting({ orderId: order.id, reason: e.target.value })}
                placeholder="e.g. Item not available"
                className="w-full mb-4 px-4 py-3 rounded-lg bg-gray-950 border border-gray-700 text-white focus:outline-none focus:border-orange-500"
              />
              <div className="grid grid-cols-2 gap-4">
                <button
                  type="button"
                  onClick={() => setRejecting(null)}
                  disabled={loading}
                  className="py-4 rounded-xl font-bold text-lg bg-gray-800 text-white hover:bg-gray-700"
                >
                  BACK
                </button>
                <button
                  type="submit"
                  disabled={loading || !rejectReason.trim()}
                  className="py-4 rounded-xl font-bold text-lg bg-red-600 text-white hover:bg-red-700 disabled:opacity-50"
                >
                  REJECT ORDER
                </button>
              </div>
            </form>
          ) : (
          <div className="grid grid-cols-2 gap-4">
            <button
              onClick={() => setRejecting({ orderId: order.id, reason: "" })}
              disabled={loading}
              className="flex items-center justify-center gap-2 py-4 rounded-xl font-bold text-lg bg-gray-800 text-red-500 hover:bg-gray-700 active:scale-95 transition-all"
            >
              <X className="w-6 h-6" />
              REJECT
            </button>
            <button
              onClick={handleAccept}
              disabled={loading}
              className="flex items-center justify-center gap-2 py-4 rounded-xl font-bold text-lg bg-green-500 text-white hover:bg-green-600 active:scale-95 transition-all"
            >
              <Check className="w-6 h-6" />
              ACCEPT & PRINT
            </button>
          </div>
          )}
        </div>
      </div>
    </div>
  );
}
