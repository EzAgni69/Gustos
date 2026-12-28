/**
 * Load .env before anything else.
 *
 * Imported first by index.ts. ES modules run their imports before the
 * importing file's own code, and several services read settings
 * (OUTLET_ID, POS_API_KEY, API_GATEWAY_URL) when they load — so calling
 * dotenv inside index.ts came too late and the packaged POS, which keeps
 * those settings in .env, started without its POS key or branch id.
 */
import dotenv from "dotenv";
import path from "path";
import { fileURLToPath } from "url";
import { loadSavedPrinters } from "./services/printer-settings.js";

const here = path.dirname(fileURLToPath(import.meta.url));

// Monorepo root .env (development), then the working directory's .env (packaged POS).
// dotenv never overrides a variable that is already set.
dotenv.config({ path: path.resolve(here, "../../../.env") });
dotenv.config();
// The launcher read .env when the computer started; printers may have been set up since.
loadSavedPrinters();
