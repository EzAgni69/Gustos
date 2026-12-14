import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import legacy from "@vitejs/plugin-legacy";

// The KDS runs in the browser of whatever TV the kitchen has. Many Android
// TVs ship an old system WebView that cannot be updated, so:
// - browsers without ES modules (Chrome < 64) get a separate legacy build;
// - the modern build is compiled down to Chrome 64, because a WebView between
//   64 and 79 loads modules but cannot parse `??` or `?.`.
export default defineConfig({
  plugins: [
    react(),
    legacy({
      targets: ["chrome >= 49", "android >= 5"],
      modernTargets: ["chrome >= 64", "safari >= 12", "firefox >= 67"],
      modernPolyfills: true,
    }),
  ],
  base: "./",
  server: {
    port: 5174,
  },
});
