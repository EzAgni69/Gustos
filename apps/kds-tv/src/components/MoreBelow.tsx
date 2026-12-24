/**
 * KDS-TV — "More tickets below" pill
 *
 * A kitchen TV shows about one row of tickets. When there are more below the
 * screen, say so, so nothing waits unseen. Counts cards whose top edge is
 * below the visible area; checks every second and on scroll (no
 * IntersectionObserver: old TV browsers lack it).
 */

import { useEffect, useState } from "react";

export function MoreBelow({ raised, notDrawn = 0 }: { raised: boolean; notDrawn?: number }) {
  const [count, setCount] = useState(0);

  useEffect(() => {
    const measure = () => {
      const limit = window.innerHeight - 60;
      const cards = document.querySelectorAll(".kds-grid .kot-card");
      let below = 0;
      for (let i = 0; i < cards.length; i++) {
        if (cards[i]!.getBoundingClientRect().top > limit) below++;
      }
      setCount(below);
    };
    measure();
    const t = setInterval(measure, 1000);
    window.addEventListener("scroll", measure, { passive: true });
    return () => {
      clearInterval(t);
      window.removeEventListener("scroll", measure);
    };
  }, []);

  // Tickets past the drawing limit (App) are waiting below too
  const total = count + notDrawn;
  if (total === 0) return null;
  return (
    <div className={`kds-more-below ${raised ? "raised" : ""}`} aria-live="polite">
      ↓ {total} more {total === 1 ? "ticket" : "tickets"} below
    </div>
  );
}
