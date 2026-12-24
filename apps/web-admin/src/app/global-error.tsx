"use client";

/** Last resort: also the frame around the pages failed, so nothing of it can be used here. */
export default function GlobalError({ reset }: { error: Error; reset: () => void }) {
  return (
    <html lang="en">
      <body style={{ fontFamily: "system-ui, sans-serif", textAlign: "center", padding: "20vh 1.5rem" }}>
        <h1 style={{ fontSize: "1.25rem" }}>Something went wrong on this page</h1>
        <p>Nothing you saved is lost, and your outlets keep billing as normal.</p>
        <button type="button" onClick={reset} style={{ padding: "0.5rem 1rem", marginRight: "0.5rem" }}>
          Try again
        </button>
        <a href="/">Go to the dashboard</a>
      </body>
    </html>
  );
}
