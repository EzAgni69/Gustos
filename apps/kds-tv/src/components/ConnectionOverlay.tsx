/**
 * KDS-TV — Connection Overlay / Offline Banner
 *
 * When the KDS loses the POS:
 * - With tickets on screen: a banner at the bottom. The tickets stay readable
 *   and tappable — cooks keep cooking through a POS restart, and READY taps
 *   are queued (useBumpQueue) and sent when the POS is back. After a minute
 *   the banner turns red and tells staff to check the POS computer.
 * - With nothing on screen yet (first load): the full-screen overlay, since
 *   there is nothing to keep visible.
 * "Change server" is offered only when this page wasn't served by the POS
 * itself (in the Gusto KDS TV app, the app's own menu changes the address).
 */

import { useState, useEffect, useRef } from "react";
import type { ConnectionStatus } from "../types";

interface ConnectionOverlayProps {
  status: ConnectionStatus;
  serverUrl: string;
  onUpdateServerUrl?: (url: string) => void;
  /** Tickets are on screen: show the non-blocking banner instead of the overlay */
  hasTickets?: boolean;
  /** READY taps waiting to be sent */
  queuedBumps?: number;
}

const ESCALATE_AFTER_MS = 60_000;

function servedByPos(): boolean {
  return typeof window !== "undefined" && window.location.pathname.startsWith("/kds");
}

function formatDuration(ms: number): string {
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)} min`;
}

export function ConnectionOverlay({
  status,
  serverUrl,
  onUpdateServerUrl,
  hasTickets = false,
  queuedBumps = 0,
}: ConnectionOverlayProps) {
  const [isEditing, setIsEditing] = useState(false);
  const [inputUrl, setInputUrl] = useState(serverUrl);
  const offlineSinceRef = useRef<number | null>(null);
  const [, forceTick] = useState(0);

  useEffect(() => {
    setInputUrl(serverUrl);
  }, [serverUrl]);

  // Track how long we've been offline, and re-render every few seconds while offline
  useEffect(() => {
    if (status === "connected") {
      offlineSinceRef.current = null;
      setIsEditing(false);
      return;
    }
    if (offlineSinceRef.current === null) offlineSinceRef.current = Date.now();
    const t = setInterval(() => forceTick((n) => n + 1), 5000);
    return () => clearInterval(t);
  }, [status]);

  if (status === "connected") return null;

  const offlineMs = offlineSinceRef.current ? Date.now() - offlineSinceRef.current : 0;
  const escalated = offlineMs >= ESCALATE_AFTER_MS;
  const canChangeServer = !!onUpdateServerUrl && !servedByPos();
  const host = serverUrl.replace(/^https?:\/\//, "");

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (inputUrl.trim() && onUpdateServerUrl) {
      onUpdateServerUrl(inputUrl.trim());
      setIsEditing(false);
    }
  };

  // ─── Banner: tickets stay visible and usable ───
  if (hasTickets && !isEditing) {
    return (
      <div
        className={`kds-offline-banner ${escalated ? "escalated" : ""}`}
        id="connection-overlay"
        role="status"
        aria-live="polite"
      >
        <div className="spinner kds-offline-banner-spinner" />
        <div className="kds-offline-banner-text">
          <strong>
            {escalated
              ? `POS not reachable for ${formatDuration(offlineMs)} — check the POS computer is on and Gusto POS is running`
              : "Offline — reconnecting to the POS…"}
          </strong>
          <span>
            New orders will appear when it's back.
            {queuedBumps > 0
              ? ` ${queuedBumps} READY ${queuedBumps === 1 ? "tap is" : "taps are"} saved and will be sent then.`
              : " Tickets below are still valid; READY taps are saved."}
            {"  "}POS: {host}
          </span>
        </div>
        {canChangeServer && (
          <button type="button" className="kds-connection-change-btn" onClick={() => setIsEditing(true)}>
            Change Server
          </button>
        )}
      </div>
    );
  }

  // ─── Full overlay: nothing on screen yet, or changing the server ───
  return (
    <div className="kds-connection-overlay" id="connection-overlay">
      <div className="kds-connection-overlay-content">
        <div className="kds-connection-overlay-spinner">
          {status === "reconnecting" ? (
            <div className="spinner" />
          ) : (
            <span className="kds-connection-overlay-icon">⚡</span>
          )}
        </div>

        <h2 className="kds-connection-overlay-title">
          {status === "disconnected" ? "Connection Lost" : "Connecting to the POS…"}
        </h2>

        <p className="kds-connection-overlay-subtitle">
          {escalated
            ? "Still can't reach the POS. Check the POS computer is on, Gusto POS is running, and this screen is on the same network."
            : "Orders will appear here as soon as the POS answers."}
        </p>

        {!isEditing ? (
          <div className="kds-connection-overlay-server">
            <span className="kds-connection-overlay-server-label">POS:</span>
            <code className="kds-connection-overlay-server-url">{serverUrl}</code>
            {canChangeServer && (
              <button
                type="button"
                className="kds-connection-change-btn"
                onClick={() => setIsEditing(true)}
              >
                Change Server
              </button>
            )}
          </div>
        ) : (
          <form className="kds-connection-form" onSubmit={handleSubmit}>
            <input
              type="text"
              value={inputUrl}
              onChange={(e) => setInputUrl(e.target.value)}
              placeholder="http://192.168.1.50:8080"
              className="kds-connection-input"
              autoFocus
            />
            <div className="kds-connection-form-actions">
              <button type="submit" className="kds-btn-primary">
                Save & Connect
              </button>
              <button
                type="button"
                className="kds-btn-secondary"
                onClick={() => setIsEditing(false)}
              >
                Cancel
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
