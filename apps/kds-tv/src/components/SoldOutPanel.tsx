/**
 * KDS-TV — Sold-out Panel
 *
 * Slide-out list of dishes. Any cook can mark one sold out (after confirming,
 * since undoing it needs a manager); putting it back asks for a manager's PIN.
 * Works with a TV remote: everything, the PIN pad included, is a button.
 */

import { useEffect, useMemo, useRef, useState } from "react";
import type { Dish, DishResult } from "../hooks/useDishes";

interface SoldOutPanelProps {
  dishes: Dish[];
  onClose: () => void;
  onSoldOut: (id: string) => Promise<DishResult>;
  onBackOnSale: (id: string, pin: string) => Promise<DishResult>;
}

const MAX_PIN = 8;

export function SoldOutPanel({ dishes, onClose, onSoldOut, onBackOnSale }: SoldOutPanelProps) {
  const [category, setCategory] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);

  // Remote users land in the panel, and return to where they were
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    return () => before?.focus?.();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const categories = useMemo(() => {
    const names = new Map<string, string>();
    for (const d of dishes) names.set(d.categoryId, d.categoryName);
    return [...names];
  }, [dishes]);

  const soldOut = dishes.filter((d) => !d.isAvailable);
  // The chosen category can disappear when the menu changes
  const shown = categories.some(([id]) => id === category) ? category : (categories[0]?.[0] ?? null);
  const onSale = dishes.filter((d) => d.isAvailable && d.categoryId === shown);

  const select = (id: string | null) => {
    setSelectedId(id);
    setError(null);
  };

  const run = async (action: Promise<DishResult>) => {
    setBusy(true);
    const problem = await action;
    setBusy(false);
    setError(problem);
    if (!problem) {
      setSelectedId(null);
      // The button just used is gone; keep the remote inside the panel
      closeRef.current?.focus();
    }
  };

  return (
    <>
      <div className="kds-history-backdrop" onClick={onClose} role="presentation" />
      <aside className="kds-history-panel open" role="dialog" aria-label="Sold out dishes">
        <div className="kds-history-header">
          <div className="kds-history-header-left">
            <span className="kds-history-icon">🚫</span>
            <h2 className="kds-history-title">Sold out</h2>
            <span className="kds-history-count">{soldOut.length}</span>
          </div>
          <button ref={closeRef} className="kds-history-close-btn" onClick={onClose} id="btn-soldout-close" aria-label="Close">
            ✕
          </button>
        </div>

        <div className="kds-history-body">
          {soldOut.map((d) => (
            <div key={d.id} className="kds-dish is-sold-out" id={`dish-${d.id}`}>
              <button className="kds-dish-row" onClick={() => select(selectedId === d.id ? null : d.id)} aria-expanded={selectedId === d.id}>
                <span className="kds-dish-name">{d.name}</span>
                <span className="kds-dish-action">Put back</span>
              </button>
              {selectedId === d.id && (
                <PinPad busy={busy} error={error} onCancel={() => select(null)} onSubmit={(pin) => run(onBackOnSale(d.id, pin))} />
              )}
            </div>
          ))}
          {soldOut.length === 0 && <p className="kds-dish-none">Nothing is sold out</p>}

          <h3 className="kds-dish-heading">On sale</h3>
          <div className="kds-dish-categories">
            {categories.map(([id, name]) => (
              <button
                key={id}
                className={`kds-station-tab ${id === shown ? "active" : ""}`}
                onClick={() => {
                  setCategory(id);
                  select(null);
                }}
              >
                {name}
              </button>
            ))}
          </div>
          {onSale.map((d) => (
            <div key={d.id} className="kds-dish" id={`dish-${d.id}`}>
              <button className="kds-dish-row" onClick={() => select(selectedId === d.id ? null : d.id)} aria-expanded={selectedId === d.id}>
                <span className="kds-dish-name">{d.name}</span>
                <span className="kds-dish-action">Mark sold out</span>
              </button>
              {selectedId === d.id && (
                <div className="kds-dish-confirm">
                  <p>Nobody can order it until a manager puts it back.</p>
                  {error && <p className="kds-dish-error" role="alert">{error}</p>}
                  <div className="kds-dish-buttons">
                    <button onClick={() => select(null)}>Cancel</button>
                    <button className="is-danger" disabled={busy} onClick={() => run(onSoldOut(d.id))}>
                      Yes, sold out
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>
      </aside>
    </>
  );
}

interface PinPadProps {
  busy: boolean;
  error: string | null;
  onCancel: () => void;
  onSubmit: (pin: string) => void;
}

function PinPad({ busy, error, onCancel, onSubmit }: PinPadProps) {
  const [pin, setPin] = useState("");
  const okRef = useRef<HTMLButtonElement>(null);

  // A refused PIN is typed again from the start
  useEffect(() => {
    if (error) setPin("");
  }, [error, busy]);

  // Number keys on a keyboard or remote; Enter then confirms
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (/^\d$/.test(e.key)) {
        setPin((p) => (p + e.key).slice(0, MAX_PIN));
        okRef.current?.focus();
      } else if (e.key === "Backspace") {
        e.preventDefault(); // old TV browsers go back a page
        setPin((p) => p.slice(0, -1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  return (
    <div className="kds-dish-confirm">
      <p>Manager PIN to put it back on sale</p>
      <div className="kds-pin-dots" aria-label={`${pin.length} digits entered`}>
        {pin ? "●".repeat(pin.length) : "––––"}
      </div>
      {error && <p className="kds-dish-error" role="alert">{error}</p>}
      <div className="kds-pin-pad">
        {["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((n) => (
          <button key={n} onClick={() => setPin((p) => (p + n).slice(0, MAX_PIN))}>{n}</button>
        ))}
        <button onClick={() => setPin((p) => p.slice(0, -1))} aria-label="Delete last digit">⌫</button>
        <button onClick={() => setPin((p) => (p + "0").slice(0, MAX_PIN))}>0</button>
        {/* Not `disabled`: that would drop the remote's focus */}
        <button ref={okRef} className="is-ok" aria-disabled={busy || !pin} onClick={() => { if (!busy && pin) onSubmit(pin); }}>
          OK
        </button>
      </div>
      <div className="kds-dish-buttons">
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
