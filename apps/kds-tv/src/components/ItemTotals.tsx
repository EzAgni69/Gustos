/**
 * KDS-TV — Item totals panel
 *
 * Fixed on the right, next to the tickets. A TV remote can't scroll it, so it
 * lists the largest numbers first and says how many dishes didn't fit.
 */

import { memo, useLayoutEffect, useRef, useState } from "react";
import type { ItemTotal } from "../utils/itemTotals";

export const ItemTotals = memo(function ItemTotals({ totals }: { totals: ItemTotal[] }) {
  const listRef = useRef<HTMLUListElement>(null);
  const [hidden, setHidden] = useState(0);

  useLayoutEffect(() => {
    const measure = () => {
      const list = listRef.current;
      if (!list) return;
      const bottom = list.getBoundingClientRect().bottom + 1;
      let cut = 0;
      for (let i = 0; i < list.children.length; i++) {
        const row = list.children[i] as HTMLElement;
        const fits = row.getBoundingClientRect().bottom <= bottom;
        // Half a row could be misread
        row.style.visibility = fits ? "" : "hidden";
        if (!fits) cut++;
      }
      setHidden(cut);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, [totals]);

  return (
    <aside className="kds-totals" aria-label="Dishes still to cook">
      <h2 className="kds-totals-title">To cook</h2>
      <ul className="kds-totals-list" ref={listRef}>
        {totals.map((t) => (
          <li key={t.key} className="kds-totals-row">
            <span className="kds-totals-qty">{t.quantity}×</span>
            <span className="kds-totals-name">
              {t.name}
              {t.variant && <span className="kds-totals-variant"> {t.variant}</span>}
            </span>
          </li>
        ))}
      </ul>
      <div className="kds-totals-more">
        {hidden > 0 && `+${hidden} more ${hidden === 1 ? "dish" : "dishes"}`}
      </div>
    </aside>
  );
});
