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
import type { KDSKot, HoldStatus } from "../types";
import { getTimerStatus, formatElapsed } from "../types";
import { OrderModeBadge } from "./OrderModeBadge";
import { classify, classifyRequest, getTicketAlert, sortByUrgency, TIER_ICON } from "../utils/specialRequests";

interface KOTCardProps {
  kot: KDSKot;
  elapsedSeconds: number;
  onMarkReady: (kotId: string) => Promise<BumpResult> | void;
  onMarkInProgress: (kotId: string) => void;
  holdStatus?: HoldStatus;
}

export function KOTCard({
  kot,
  elapsedSeconds,
  onMarkReady,
  onMarkInProgress,
  holdStatus,
}: KOTCardProps) {
  const [isMarking, setIsMarking] = useState(false);
  const [isFadingOut, setIsFadingOut] = useState(false);
  // READY tapped while the POS was unreachable: saved, sent on reconnect
  const [isQueued, setIsQueued] = useState(false);
  const [readyCounts, setReadyCounts] = useState<Record<number, number>>({});

  // Allergy / dietary alert across items still to be cooked
  const ticketAlert = getTicketAlert(
    kot.status === "READY" ? [] : kot.items.filter((_, idx) => (readyCounts[idx] || 0) < kot.items[idx]!.quantity)
  );

  const timerStatus = getTimerStatus(elapsedSeconds);
  const timeDisplay = formatElapsed(elapsedSeconds);
  const isReady = kot.status === "READY";
  const allItemsReady =
    kot.items.length > 0 &&
    (isReady || kot.items.every((item, idx) => (readyCounts[idx] || 0) === item.quantity));

  const incrementItemReady = useCallback((idx: number, maxQty: number) => {
    setReadyCounts((prev) => {
      const current = prev[idx] || 0;
      const next = { ...prev };
      if (current >= maxQty) {
        next[idx] = 0;
      } else {
        next[idx] = current + 1;
      }
      return next;
    });
  }, []);

  const toggleAllItemReady = useCallback((idx: number, maxQty: number) => {
    setReadyCounts((prev) => {
      const current = prev[idx] || 0;
      const next = { ...prev };
      if (current >= maxQty) {
        next[idx] = 0;
      } else {
        next[idx] = maxQty;
      }
      return next;
    });
  }, []);

  const handleMarkReady = useCallback(async () => {
    if (isMarking || isReady || isQueued) return;
    setIsMarking(true);
    const result = await onMarkReady(kot.kotId);
    if (result === "queued") {
      setIsMarking(false);
      setIsQueued(true);
      return;
    }
    setIsFadingOut(true);
  }, [kot.kotId, isMarking, isReady, isQueued, onMarkReady]);

  const handleMarkInProgress = useCallback(async () => {
    if (kot.status !== "PENDING") return;
    await onMarkInProgress(kot.kotId);
  }, [kot.kotId, kot.status, onMarkInProgress]);

  return (
    <div
      className={`kot-card ${timerStatus} ${isFadingOut ? "fade-out" : ""} ${isQueued ? "is-queued" : ""} ${isReady ? "is-ready" : ""} ${holdStatus === "HOLD" ? "kot-held" : ""} ${kot.isRush ? "kot-rush" : ""}`}
      id={`kot-${kot.kotId}`}
    >
      {/* ─── Rush Banner ─── */}
      {kot.isRush && (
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
        {kot.items.map((item, idx) => {
          const readyCount = readyCounts[idx] || 0;
          const isItemReady = isReady || readyCount === item.quantity;
          const displayQty = isItemReady ? item.quantity : item.quantity - readyCount;

          // Detect size variant from variantName or item name
          const variant =
            item.variantName ||
            (item.name.includes('12"') ? '12"' : item.name.includes('8"') ? '8"' : null);
          const cleanName = item.variantName
            ? item.name.replace(`(${item.variantName})`, "").trim()
            : item.name;

          return (
            <div
              key={idx}
              className={`kot-item ${isItemReady ? "kot-item-done" : ""}`}
              onClick={(e) => {
                // The box marks the whole line; the rest of the row counts one portion.
                // One handler for both: on TVs every element with its own click
                // handler becomes an extra remote stop.
                if ((e.target as HTMLElement).closest(".kot-item-checkbox-wrapper")) {
                  toggleAllItemReady(idx, item.quantity);
                } else {
                  incrementItemReady(idx, item.quantity);
                }
              }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === " ") {
                  e.preventDefault();
                  incrementItemReady(idx, item.quantity);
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

      {/* ─── Status Badge ─── */}
      <div className={`kot-status-badge ${kot.status.toLowerCase()}`}>
        {kot.status === "PENDING" && "NEW"}
        {kot.status === "IN_PROGRESS" && "COOKING"}
        {kot.status === "READY" && "READY"}
      </div>
    </div>
  );
}
