import React, { useEffect } from "react";
import { useCartStore, type OrderMode } from "../../store/useCartStore";
import { useMenuStore } from "../../store/useMenuStore";
import { useUIStore } from "../../store/useUIStore";
import { detectCombo, FEATURES } from "@gusto/core-logic";
import { useShiftStore } from "../../store/useShiftStore";
import { usePrinterStore } from "../../store/usePrinterStore";
import { UpdatePill } from "./UpdatePill";
import { SERVER_URL } from "../../lib/server-url";

const posPort = new URL(SERVER_URL).port || "80";

export const TopNav: React.FC = () => {
  const { orderMode, setOrderMode, switchOrderMode, tableId, tableNumber, paxCount, addItem, heldBills, activeOrderId, items, holdCurrentBill, syncOrderToBackend } = useCartStore();
  const { searchQuery, setSearchQuery, getItemByShortCode, resetSearch } = useMenuStore();
  const { activeView, setActiveView, openModal, notification, showNotification, isOnline, serverIp, fetchServerIp } = useUIStore();
  const { activeShift, shiftWarning, fetchActiveShift, fetchShiftWarning } = useShiftStore();
  const { status: printerStatus, fetchQueueStatus } = usePrinterStore();

  // A printer that stopped, or was never set up, must show without opening anything
  useEffect(() => {
    void fetchQueueStatus();
    const timer = setInterval(() => void fetchQueueStatus(), 60_000);
    return () => clearInterval(timer);
  }, [fetchQueueStatus]);

  // Again now and then: the Wi-Fi may come up after the POS, and a router may hand out a new address
  React.useEffect(() => {
    void fetchServerIp();
    const timer = setInterval(() => void fetchServerIp(), 30_000);
    return () => clearInterval(timer);
  }, [fetchServerIp]);

  React.useEffect(() => {
    fetchActiveShift();
    fetchShiftWarning();
  }, [fetchActiveShift, fetchShiftWarning]);

  const handleSearchKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && searchQuery.trim()) {
      const match = getItemByShortCode(searchQuery.trim());
      if (match) {
        // Combos need their pizza/drink picked first
        if (detectCombo(match.name)) useUIStore.getState().openItemCustomizer(match.id);
        else addItem(match);
        resetSearch();
      }
    }
  };

  const modes: { mode: OrderMode; label: string; shortcut: string; icon: string }[] = [
    { mode: "DINE_IN", label: "Dine-In", shortcut: "Alt+D", icon: "🍽️" },
    { mode: "TAKEAWAY", label: "Takeaway", shortcut: "Alt+X", icon: "🛍️" },
    { mode: "DELIVERY", label: "Delivery", shortcut: "Alt+V", icon: "🛵" },
    { mode: "QUICK_BILL", label: "Quick Bill", shortcut: "Alt+Q", icon: "⚡" },
  ];

  return (
    <>
    <header className="relative bg-surface border-b border-border px-4 py-2 flex flex-col md:flex-row items-center justify-between gap-3 text-text-main select-none">
      {/* Left: Brand & Terminal Badge + Mode Switcher */}
      <div className="flex items-center gap-2 min-[1800px]:gap-4 w-full md:w-auto md:shrink-0 overflow-x-auto">
        <div className="flex items-center gap-2 min-[1800px]:pr-3 min-[1800px]:border-r border-border-hover shrink-0" title={serverIp ? `Address of this POS for Captain phones and kitchen screens: ${serverIp}:${posPort}` : "This POS is not on a network. Connect the Wi-Fi or cable."}>
          <img
            src="/logo.png"
            alt="Gusto's"
            className="hidden xl:block w-8 h-8 object-contain rounded-md shrink-0"
          />
          <div>
            <div className="hidden min-[1800px]:flex font-bold text-sm leading-tight items-center gap-1.5">
              <span>Gusto's</span>
              <span className="text-[10px] bg-primary-hover/20 text-primary-hover font-mono px-1.5 py-0.5 rounded border border-primary">
                POS v1.0
              </span>
            </div>
            <div className="text-[11px] text-text-muted font-mono flex items-center gap-1">
              <span className="hidden min-[1800px]:inline">Terminal-01 • LAN</span>
              <span className="px-1 bg-surface-hover rounded text-primary-hover font-bold whitespace-nowrap select-text max-xl:text-[10px] max-xl:leading-tight">
                {/* Two lines on a small screen, so the search box keeps its room */}
                {serverIp ? <>{serverIp}<br className="xl:hidden" />:{posPort}</> : "No network"}
              </span>
            </div>
          </div>
        </div>

        {/* Order Mode Switcher */}
        <div className="flex items-center bg-background p-1 rounded-lg border border-border shrink-0">
          {modes.map((item) => {
            const isActive = orderMode === item.mode;
            return (
              <button
                key={item.mode}
                onClick={async () => {
                  if (item.mode === orderMode) return; // Already in this mode
                  
                  // If current cart has items, handle them safely before switching
                  if (items.length > 0) {
                    if (orderMode === "DINE_IN" && tableId) {
                      // Save/sync current table order so it remains safely on the table
                      // Not saved (reason is on screen): stay here rather than drop the items
                      if (items.some(i => !i.isSaved) && !(await syncOrderToBackend("Auto-saved on mode switch"))) return;
                      showNotification(`💾 Table ${tableNumber || tableId} order saved.`);
                    } else {
                      // Non-dine-in order with items: hold/park it
                      if (!(await holdCurrentBill(`Auto-held: ${orderMode} order`))) return;
                      showNotification(`⏸️ Current ${orderMode} order held.`);
                    }
                  }
                  
                  // Clean switch to new mode
                  switchOrderMode(item.mode);
                  
                  if (item.mode === "DINE_IN") {
                    setActiveView("TABLES"); // Open table view to choose table
                    showNotification("🍽️ Dine-In mode: Select a table to begin.");
                  } else {
                    setActiveView("BILLING"); // Ensure billing screen is active
                    showNotification(`${item.icon} ${item.label} mode: Ready for new order.`);
                  }
                }}
                className={`flex items-center gap-1 px-2 min-[1800px]:gap-1.5 min-[1800px]:px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap transition-all ${
                  isActive
                    ? "bg-primary text-text-inverse shadow-sm font-bold"
                    : "text-text-muted hover:text-text-main hover:bg-surface-hover"
                }`}
                title={`Switch to ${item.label} (${item.shortcut})`}
              >
                <span>{item.icon}</span>
                <span>{item.label}</span>
                <span className={`hidden min-[2200px]:inline text-[10px] ml-1 px-1 rounded ${isActive ? "bg-orange-700 text-orange-200" : "bg-surface-hover text-text-muted"}`}>
                  {item.shortcut.replace("Alt+", "")}
                </span>
              </button>
            );
          })}
        </div>

        {/* If Dine-In, show Table Badge */}
        {orderMode === "DINE_IN" && (
          <button
            onClick={() => setActiveView(activeView === "TABLES" ? "BILLING" : "TABLES")}
            className="flex items-center gap-1.5 bg-surface-hover hover:bg-surface-hover px-2 min-[1800px]:px-3 py-1.5 whitespace-nowrap rounded-lg border border-border-hover text-xs font-bold text-primary-hover shrink-0 transition-colors"
            title="Press F5 to open Table Floor Grid"
          >
            <span>📍 {tableNumber || <>No Table<span className="hidden min-[1800px]:inline"> Selected</span></>}</span>
            <span className="bg-surface text-text-main px-1.5 py-0.5 rounded text-[10px]">
              {paxCount} Pax
            </span>
            <span className="hidden min-[2200px]:inline text-[10px] text-text-muted">[F5]</span>
          </button>
        )}
      </div>

      {/* Center: High-Speed Search / Short-Code Bar (F2 / Alt+S) */}
      <div className="relative flex-1 min-w-0 max-w-md w-full">
        <div className="absolute inset-y-0 left-0 pl-3 flex items-center pointer-events-none text-text-muted">
          <span className="text-sm">🔍</span>
        </div>
        <input
          id="pos-search-input"
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onKeyDown={handleSearchKeyDown}
          placeholder="Search item or type Short-Code (e.g. 101, PBB) + Enter..."
          className="w-full bg-background border border-border-hover focus:border-primary rounded-lg pl-9 pr-2 min-[1800px]:pr-20 py-1.5 text-xs text-text-main placeholder-gray-500 focus:outline-none focus:ring-1 focus:ring-orange-500 transition-all font-mono"
        />
        <div className="absolute inset-y-0 right-1 hidden min-[1800px]:flex items-center gap-1 pr-1.5 pointer-events-none">
          {searchQuery && (
            <span className="text-[10px] bg-primary/30 text-primary-hover px-1 rounded font-sans">
              Press Enter
            </span>
          )}
          <span className="text-[10px] bg-surface-hover text-text-muted px-1.5 py-0.5 rounded border border-border-hover">
            F2
          </span>
        </div>
      </div>

      {/* Right: Status Pills & Notification Banner */}
      <div className="flex items-center gap-1.5 min-[1800px]:gap-3 shrink-0 whitespace-nowrap">
        <UpdatePill />

        {/* Held Bills Counter Pill (F3) */}
        <button
          onClick={() => openModal("HOLD_BILLS")}
          className={`flex items-center gap-1.5 px-2 min-[1800px]:px-3 py-1.5 rounded-lg text-xs font-bold transition-all border ${
            heldBills.length > 0
              ? "bg-highlight-hover/20 text-highlight-hover border-highlight/40 animate-pulse"
              : "bg-surface-hover text-text-muted border-border-hover hover:text-text-main"
          }`}
          title="Parked / Held Bills [F3]"
        >
          <span>⏸️<span className="hidden xl:inline"> Held</span></span>
          <span className="bg-surface px-1.5 py-0.5 rounded-full text-[10px] font-mono">
            {heldBills.length}
          </span>
          <span className="hidden min-[2200px]:inline text-[10px] text-text-muted font-normal">[F3]</span>
        </button>

        {/* Past Orders Pill (Alt+R) */}
        <button
          onClick={() => openModal("PAST_ORDERS")}
          className="flex items-center gap-1.5 px-2 min-[1800px]:px-3 py-1.5 rounded-lg text-xs font-bold transition-all border bg-surface-hover text-text-muted border-border-hover hover:text-text-main"
          title="Past Orders — duplicate bill, payment correction, void [Alt+R]"
        >
          <span>🧾<span className="hidden xl:inline"> Past Bills</span></span>
          <span className="hidden min-[2200px]:inline text-[10px] text-text-muted font-normal">[Alt+R]</span>
        </button>

        {/* Day History Pill (Ctrl+H) */}
        <button
          onClick={() => openModal("DAY_HISTORY")}
          className="flex items-center gap-1.5 px-2 min-[1800px]:px-3 py-1.5 rounded-lg text-xs font-bold transition-all border bg-surface-hover text-text-muted border-border-hover hover:text-text-main"
          title="Day History — all orders, KOTs & payments [Ctrl+H]"
        >
          <span>🕘<span className="hidden xl:inline"> History</span></span>
          <span className="hidden min-[2200px]:inline text-[10px] text-text-muted font-normal">[Ctrl+H]</span>
        </button>

        {/* Shift Status Pill & Warning */}
        {FEATURES.posShift && <button
          onClick={() => openModal("SHIFT")}
          className={`flex items-center gap-1.5 px-2 min-[1800px]:px-3 py-1.5 rounded-lg text-xs font-bold transition-all border ${
            activeShift
              ? "bg-blue-500/20 text-blue-700 border-blue-500/40 hover:bg-blue-500/30"
              : "bg-amber-500/20 text-amber-700 border-amber-500/50 hover:bg-amber-500/30 animate-pulse"
          }`}
          title={shiftWarning || (activeShift ? `Active Shift: ${activeShift.cashierName}` : "Warning: No shift open. Click to open shift.")}
        >
          <span className="max-w-24 xl:max-w-32 min-[1800px]:max-w-none truncate">
            {activeShift ? <>👤 <span className="hidden min-[1800px]:inline">Shift: </span>{activeShift.cashierName}</> : "⚠️ NO SHIFT OPEN"}
          </span>
        </button>}

        {/* Printer Queue Status Pill */}
        <button
          onClick={() => openModal("PRINTER")}
          className={`flex items-center gap-1.5 px-2 min-[1800px]:px-3 py-1.5 rounded-lg text-xs font-bold transition-all border ${
            printerStatus?.configured === false
              ? "bg-amber-500/15 text-amber-700 border-amber-500/40"
              : printerStatus?.failed && printerStatus.failed > 0
              ? "bg-rose-500/15 text-rose-700 border-rose-500/40 animate-pulse shadow-xs"
              : "bg-surface-hover text-text-muted border-border-hover hover:text-text-main"
          }`}
          title="Printer: status and setup"
        >
          <span>🖨️</span>
          {printerStatus?.configured === false ? (
            <span className="text-[10px] font-bold whitespace-nowrap">No printer</span>
          ) : printerStatus?.failed && printerStatus.failed > 0 ? (
            <span className="bg-rose-600 text-text-inverse px-1.5 py-0.5 rounded-full text-[10px] font-mono">
              {printerStatus.failed} Failed
            </span>
          ) : printerStatus?.printing && printerStatus.printing > 0 ? (
            <span className="text-[10px] text-amber-700 font-bold flex items-center gap-1">
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-ping inline-block" />
              Printing
            </span>
          ) : (
            <span className="hidden min-[2200px]:inline text-[10px] text-text-muted font-normal">Ready</span>
          )}
        </button>

        {/* Sync / Local Server Status */}
        <div
          className={`flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold border ${
            isOnline
              ? "bg-secondary/10 text-secondary-hover border-emerald-500/20"
              : "bg-rose-500/10 text-rose-700 border-rose-500/30"
          }`}
          title={isOnline ? "Connected to the POS server" : "Not connected to the POS server"}
        >
          <span className={`w-2 h-2 rounded-full ${isOnline ? "bg-secondary-hover animate-ping" : "bg-rose-500"}`} />
          <span className={isOnline ? "hidden min-[1800px]:inline" : ""}>{isOnline ? "Connected" : "Disconnected"}</span>
        </div>
      </div>

      {/* Top Floating Notification Banner */}
      {notification && (
        <div className="fixed top-12 left-1/2 -translate-x-1/2 z-50 bg-surface/95 text-primary-hover border border-primary shadow-2xl px-5 py-2.5 rounded-xl text-xs font-bold flex items-center gap-2 backdrop-blur-md animate-bounce">
          <span>🔔</span>
          <span>{notification}</span>
        </div>
      )}
    </header>

    {/* Below the bar, not over it: it must never hide the menu or the bill */}
    {shiftWarning && (
      <button
        onClick={() => openModal("SHIFT")}
        className="shrink-0 bg-rose-600 text-text-inverse px-4 py-1.5 text-xs font-bold text-center"
      >
        {shiftWarning} (Click to manage)
      </button>
    )}
    </>
  );
};
