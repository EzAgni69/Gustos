import React from "react";
import ReactDOM from "react-dom/client";
import { App } from "./App";
import "./index.css";

// TV remotes and keyboards: show a strong focus ring only while someone is
// using keys, so touch screens don't keep a ring on the last tapped button.
// (A class instead of :focus-visible, which old TV browsers don't support.)
const NAV_KEYS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Enter", "Tab", " "];
window.addEventListener("keydown", (e) => {
  if (NAV_KEYS.indexOf(e.key) !== -1) document.body.classList.add("kds-keyboard");
}, true);
window.addEventListener("pointerdown", () => document.body.classList.remove("kds-keyboard"), true);

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
