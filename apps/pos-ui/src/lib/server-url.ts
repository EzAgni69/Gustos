/**
 * Where the POS server is.
 *
 * In a restaurant the POS server itself serves this page, so the API is always
 * at the address the page came from: localhost on the main counter,
 * http://<POS_IP>:8080 on a second counter, or another port when 8080 is taken.
 * Only the Vite dev server runs apart from the POS server.
 */
const fromEnv = (import.meta.env.VITE_API_URL as string | undefined)?.trim().replace(/\/+$/, "").replace(/\/api$/, "");

export const SERVER_URL: string =
  fromEnv || (import.meta.env.DEV ? `http://${window.location.hostname}:8080` : window.location.origin);

export const API_BASE_URL = `${SERVER_URL}/api`;
