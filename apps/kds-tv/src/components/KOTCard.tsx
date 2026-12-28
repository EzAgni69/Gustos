/**
 * KDS-TV — KOT Card Component
 *
 * Displays a single Kitchen Order Ticket with:
 * - Header: KOT number, table, order number
 * - Hold/Fire banner for multi-course pacing
 * - Body: Itemized list with quantities, modifiers, notes, and item-ready checkboxes
 * - Footer: Color-coded timer + large "READY ✓" button
 * - Border color animates with timer status
 */

import type { BumpResult } from "../hooks/useSocket";
import { useState, useCallback } from "react";
import type { KDSKot, KDSKotItem, HoldStatus } from "../types";
import { getTimerStatus, formatElapsed } from "../types";
import { isFullyCancelled, itemKey } from "../utils/cancelled";
import type { Ticks } from "../hooks/useTickSync";
import { dishName } from "../utils/itemTotals";
import { OrderModeBadge } from "./OrderModeBadge";
import { classify, classifyRequest, getTicketAlert, sortByUrgency, TIER_ICON } from "../utils/specialRequests";

interface KOTCardProps {
  kot: KDSKot;
  elapsedSeconds: number;
  onMarkReady: (kotId: string) => Promise<BumpResult> | void;
  onMarkInProgress: (kotId: string) => void;
  /** The cook confirmed these cancelled lines */
  onDismissCancelled: (kotId: string, items: KDSKotItem[]) => void;
  holdStatus?: HoldStatus;
  /** New number of portions done, per order item */
  onTick: (kotId: string, items: Ticks) => void;
}

export function KOTCard({
  kot,
  elapsedSeconds,
  onMarkReady,
  onMarkInProgress,
  onDismissCancelled,
  holdStatus,
  onTick,
}: KOTCardProps) {
  const [isMarking, setIsMarking] = useState(false);
  const [isFadingOut, setIsFadingOut] = useState(false);
  // READY tapped while the POS was unreachable: saved, sent on reconnect
  const [isQueued, setIsQueued] = useState(false);

  const isCancelled = isFullyCancelled(kot);
  const liveItems = kot.items.filter((item) => !item.cancelled);
  const readyOf = (item: KDSKotItem) => item.readyQuantity ?? 0;

  // Allergy / dietary alert across items still to be cooked
  const ticketAlert = getTicketAlert(
    kot.status === "READY" ? [] : liveItems.filter((item) => readyOf(item) < item.quantity)
  );

  const timerStatus = isCancelled ? "green" : getTimerStatus(elapsedSeconds);
  const timeDisplay = formatElapsed(elapsedSeconds);
  const isReady = kot.status === "READY";
  const allItemsReady =
    liveItems.length > 0 && (isReady || liveItems.every((item) => readyOf(item) >= item.quantity));

  const setReady = (item: KDSKotItem, count: number) => {
    if (item.orderItemId) onTick(kot.kotId, { [item.orderItemId]: count });
  };
  // Tapping a finished line starts it over
  const tickOne = (item: KDSKotItem) => setReady(item, readyOf(item) >= item.quantity ? 0 : readyOf(item) + 1);
  const tickAll = (item: KDSKotItem) => setReady(item, readyOf(item) >= item.quantity ? 0 : item.quantity);

  const handleMarkReady = useCallback(async () => {
    if (isMarking || isReady || isQueued) return;
    setIsMarking(true);
    const result = await onMarkReady(kot.kotId);
    if (result === "queued") {
      setIsMarking(false);
      setIsQueued(true);
      // Cooked, only the POS doesn't know yet
      onTick(
        kot.kotId,
        Object.fromEntries(kot.items.filter((i) => i.orderItemId && !i.cancelled).map((i) => [i.orderItemId!, i.quantity]))
      );
      return;
    }
    setIsFadingOut(true);
  }, [kot.kotId, kot.items, isMarking, isReady, isQueued, onMarkReady, onTick]);

  const handleMarkInProgress = useCallback(async () => {
    if (kot.status !== "PENDING") return;
    await onMarkInProgress(kot.kotId);
  }, [kot.kotId, kot.status, onMarkInProgress]);

  return (
    <div
      className={`kot-card ${timerStatus} ${isFadingOut ? "fade-out" : ""} ${isQueued ? "is-queued" : ""} ${isReady ? "is-ready" : ""} ${holdStatus === "HOLD" ? "kot-held" : ""} ${kot.isRush && !isCancelled ? "kot-rush" : ""} ${isCancelled ? "kot-cancelled" : ""}`}
      id={`kot-${kot.kotId}`}
    >
      {/* ─── Cancelled Banner ─── */}
      {isCancelled && (
        <div className="kot-cancel-banner" role="alert">
          <span className="kot-cancel-banner-title">✕ Cancelled — stop cooking</span>
          {kot.cancelReason && <span className="kot-cancel-banner-reason">{kot.cancelReason}</span>}
        </div>
      )}

      {/* ─── Rush Banner ─── */}
      {kot.isRush && !isCancelled && (
        <div className="kot-rush-banner" role="alert">
          <span className="kot-rush-banner-icon">🚨</span>
          <span className="kot-rush-banner-text">RUSH — Prepare immediately</span>
        </div>
      )}

      {/* ─── Hold / Fire Banner ─── */}
      {holdStatus === "HOLD" && (
        <div className="kot-hold-banner">
          <span className="kot-hold-banner-icon">⏸</span>
          <span className="kot-hold-banner-text">
            HOLD — Awaiting earlier courses
          </span>
        </div>
      )}
      {holdStatus === "FIRE" && (
        <div className="kot-fire-banner">
          <span className="kot-fire-banner-icon">🔥</span>
          <span className="kot-fire-banner-text">
            FIRE — Earlier courses ready!
          </span>
        </div>
      )}

      {/* ─── Plating vs Packaging ─── */}
      <OrderModeBadge kot={kot} />

      {/* ─── Allergy / Dietary Alert ─── */}
      {ticketAlert && (
        <div className={`kot-alert-banner ${ticketAlert.tier === "ALLERGY" ? "is-allergy" : "is-dietary"}`} role="alert">
          <span className="kot-alert-banner-icon" aria-hidden="true">{TIER_ICON[ticketAlert.tier]}</span>
          <span className="kot-alert-banner-title">{ticketAlert.tier === "ALLERGY" ? "Allergy" : "Dietary"}</span>
          <span className="kot-alert-banner-labels">{ticketAlert.labels.join(" · ")}</span>
        </div>
      )}

      {/* ─── Card Header ─── */}
      <div className="kot-card-header">
        <div className="kot-card-header-left">
          <span className="kot-number">KOT #{kot.kotNumber}</span>
          {/* Mode badge shows the table; keep the chip only for servers without orderMode */}
          {kot.tableName && !kot.orderMode && <span className="kot-table">{kot.tableName}</span>}
        </div>
        <div className="kot-card-header-right">
          <span className={`kot-timer ${timerStatus}`}>{timeDisplay}</span>
        </div>
      </div>

      {/* ─── Order Info Bar ─── */}
      <div className="kot-info-bar">
        <span className="kot-order-number">Order #{kot.orderNumber}</span>
        {kot.waiterName && (
          <span className="kot-waiter">👤 {kot.waiterName}</span>
        )}
        {kot.station && (
          <span className="kot-station">📍 {kot.station}</span>
        )}
      </div>

      {/* ─── Items List ─── */}
      <div className="kot-items">
        {kot.items.map((item) => {
          if (item.cancelled) {
            return (
              <div key={itemKey(kot.kotId, item)} className="kot-item kot-item-cancelled">
                <div className="kot-item-main">
                  <span className="kot-item-qty">{item.quantity}×</span>
                  <span className="kot-item-name">{item.name}</span>
                  <span className="kot-item-cancelled-tag">CANCELLED</span>
                </div>
                {item.cancelReason && !isCancelled && (
                  <div className="kot-item-cancel-reason">{item.cancelReason}</div>
                )}
              </div>
            );
          }

          const key = itemKey(kot.kotId, item);
          // The quantity can drop after portions were ticked
          const readyCount = Math.min(readyOf(item), item.quantity);
          const isItemReady = isReady || readyCount === item.quantity;
          const displayQty = isItemReady ? item.quantity : item.quantity - readyCount;

          // Detect size variant from variantName or item name
          const variant =
            item.variantName ||
            (item.name.includes('12"') ? '12"' : item.name.includes('8"') ? '8"' : null);
          const cleanName = dishName(item);

          return (
            <div
              key={key}
              className={`kot-item ${isItemReady ? "kot-item-done" : ""}`}
              onClick={(e) => {
                // The box marks the whole line; the rest of the row counts one portion.
                // One handler for both: on TVs every element with its own click
                // handler becomes an extra remote stop.
                if ((e.target as HTMLElement).closest(".kot-item-checkbox-wrapper")) {
                  tickAll(item);
                } else {
                  tickOne(item);
                }
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  tickOne(item);
                }
              }}
            >
              <div className="kot-item-main">
                <span
                  className="kot-item-checkbox-wrapper"
                  role="checkbox"
                  aria-checked={isItemReady}
                  aria-label={`Mark ${item.name} ready`}
                >
                  <span className="kot-item-custom-checkbox">
                    {isItemReady && <span className="kot-checkmark">✓</span>}
                    {!isItemReady && readyCount > 0 && (
                      <span className="kot-partial-mark" style={{ fontSize: "10px", color: "#666" }}>
                        {readyCount}
                      </span>
                    )}
                  </span>
                </span>
                <span className="kot-item-qty">{displayQty}×</span>
                <span className="kot-item-name">{cleanName}</span>
                {variant && (
                  <span
                    className={`kot-size-badge ${
                      variant.includes("12") ? "size-12" : "size-8"
                    }`}
                  >
                    {variant.includes("12") ? '12" LARGE' : '8" REG'}
                  </span>
                )}
                {isItemReady && <span className="kot-item-done-tag">READY</span>}
              </div>
              {item.modifiers && item.modifiers.length > 0 && (
                <div className="kot-item-modifiers">
                  {sortByUrgency(item.modifiers.map(classify)).map((mod, i) => (
                    <span key={i} className={`kot-item-modifier tier-${mod.tier.toLowerCase()}`}>
                      <span className="kot-item-modifier-icon" aria-hidden="true">{mod.icon}</span>
                      {mod.tier === "ALLERGY" && <span className="sr-only">Allergy: </span>}
                      {mod.text}
                    </span>
                  ))}
                </div>
              )}
              {item.notes && (() => {
                const tier = classifyRequest(item.notes);
                const critical = tier === "ALLERGY" || tier === "DIETARY" || tier === "SPICE";
                return (
                  <div className={`kot-item-notes tier-${tier.toLowerCase()}`}>
                    <span aria-hidden="true">{critical ? TIER_ICON[tier] : "📝"}</span> {item.notes}
                  </div>
                );
              })()}
            </div>
          );
        })}
      </div>

      {/* ─── Card Footer / Actions ─── */}
      {isCancelled ? (
        <div className="kot-card-footer">
          <button
            className="kot-btn kot-btn-stopped"
            onClick={() => onDismissCancelled(kot.kotId, kot.items)}
            id={`btn-stopped-${kot.kotId}`}
          >
            OK, STOPPED
          </button>
        </div>
      ) : (
        <div className="kot-card-footer">
          {kot.status === "PENDING" && (
            <button
              className="kot-btn kot-btn-start"
              onClick={handleMarkInProgress}
              id={`btn-start-${kot.kotId}`}
            >
              🔥 START
            </button>
          )}
          <button
            className={`kot-btn kot-btn-ready ${isMarking ? "marking" : ""} ${allItemsReady ? "all-ready" : ""} ${holdStatus === "HOLD" ? "kot-btn-held" : ""}`}
            onClick={handleMarkReady}
            disabled={isMarking || isReady || isQueued}
            id={`btn-ready-${kot.kotId}`}
          >
            {isQueued ? "SAVED ✓ · SENDS WHEN ONLINE" : isMarking ? "Marking..." : allItemsReady ? "COMPLETE ALL ✓" : "READY ✓"}
          </button>
        </div>
      )}

      {/* ─── Status Badge ─── */}
      {!isCancelled && (
        <div className={`kot-status-badge ${kot.status.toLowerCase()}`}>
          {kot.status === "PENDING" && "NEW"}
          {kot.status === "IN_PROGRESS" && "COOKING"}
          {kot.status === "READY" && "READY"}
        </div>
      )}
    </div>
  );
}
