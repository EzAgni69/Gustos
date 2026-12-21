/**
 * Gusto POS Desktop
 *
 * One app instead of start-pos.bat plus a browser: starts the POS server,
 * shows the billing screen in its own window, and closes both together.
 * Captain phones and kitchen screens keep connecting to this computer as before.
 */

import fs from "node:fs";
import path from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  powerSaveBlocker,
  session,
  shell,
  type MenuItemConstructorOptions,
  type WebContents,
} from "electron";
import {
  DEFAULT_API,
  importFolder,
  installNative,
  installProgram,
  isOutletId,
  needsSetup,
  posPort,
  readSettings,
  writeNewSettings,
} from "./install.js";
import { isPortFree, isServing, logFile, PosProcess } from "./pos-process.js";

app.setName("Gusto POS");
app.setAppUserModelId("com.gusto.pos");

// Not in the roaming profile: a live database must never be synced between computers
const DATA_DIR =
  process.env.GUSTO_DESKTOP_DATA ??
  path.join(process.platform === "win32" && process.env.LOCALAPPDATA ? process.env.LOCALAPPDATA : app.getPath("appData"), "Gusto POS");
const ROOT = path.join(DATA_DIR, "pos");
app.setPath("userData", path.join(DATA_DIR, "window"));

const RESOURCES = app.isPackaged
  ? process.resourcesPath
  : path.resolve(app.getAppPath(), "../../dist-packages/desktop/staging", `${process.platform}-${process.arch}`);
const RUNTIME = path.join(RESOURCES, "runtime", process.platform === "win32" ? "gusto-pos-server.exe" : "gusto-pos-server");
const UI = path.join(app.getAppPath(), "ui");

let win: BrowserWindow | null = null;
let kitchen: BrowserWindow | null = null;
let pos: PosProcess | null = null;
let quitting = false;

const origin = () => `http://localhost:${posPort(readSettings(ROOT))}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

// ─── This computer's window preferences ───
interface Prefs {
  fullScreen: boolean;
}
const prefsFile = path.join(DATA_DIR, "desktop.json");
function readPrefs(): Prefs {
  try {
    return { fullScreen: JSON.parse(fs.readFileSync(prefsFile, "utf8")).fullScreen !== false };
  } catch {
    return { fullScreen: true };
  }
}
function savePrefs(prefs: Prefs): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(prefsFile, JSON.stringify(prefs));
}

// ─── Windows ───
/** Keep a window on the POS; anything else opens in the normal browser. */
function guard(contents: WebContents): void {
  const openOutside = (url: string) => {
    if (/^https?:/i.test(url)) void shell.openExternal(url);
  };
  contents.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: "deny" };
  });
  contents.on("will-navigate", (event, url) => {
    if (new URL(url).origin === origin()) return;
    event.preventDefault();
    openOutside(url);
  });
}

function createWindow(): BrowserWindow {
  const w = new BrowserWindow({
    width: 1366,
    height: 768,
    minWidth: 1024,
    minHeight: 640,
    show: false,
    backgroundColor: "#ffffff",
    autoHideMenuBar: true,
    // New-order sounds must play before anyone has touched the screen
    webPreferences: { sandbox: true, contextIsolation: true, autoplayPolicy: "no-user-gesture-required" },
  });
  guard(w.webContents);
  w.on("close", (event) => {
    if (quitting) return;
    event.preventDefault();
    void confirmQuit();
  });
  // Windows is shutting down: there is no time to ask
  w.on("session-end", () => {
    quitting = true;
    void pos?.stop();
  });
  w.webContents.on("did-fail-load", (_event, code, _text, _url, isMainFrame) => {
    // -3: the load was replaced by another one
    if (isMainFrame && code !== -3 && !quitting) void showPos();
  });
  w.webContents.on("render-process-gone", () => {
    if (!quitting) void showPos();
  });
  return w;
}

function showStatus(message: string, detail = ""): void {
  void win?.loadFile(path.join(UI, "status.html"), { query: { message, detail } }).catch(() => undefined);
}

let waiting = false;
/** Show the billing screen as soon as the POS server answers. */
async function showPos(): Promise<void> {
  if (waiting) return;
  waiting = true;
  try {
    showStatus("Starting Gusto POS…", "Checking for updates and opening the till.");
    const port = posPort(readSettings(ROOT));
    const started = Date.now();
    let warned = false;
    while (!(await isServing(port))) {
      if (quitting) return;
      if (!warned && Date.now() - started > 90_000) {
        warned = true;
        showStatus("The POS is taking longer than usual to start.", "Still trying. Press Alt, then Help → Open log, to see why.");
      }
      await sleep(500);
    }
  } finally {
    waiting = false;
  }
  if (!quitting) await win?.loadURL(origin()).catch(() => undefined);
}

function openKitchen(): void {
  if (kitchen) {
    kitchen.focus();
    return;
  }
  kitchen = new BrowserWindow({
    width: 1280,
    height: 720,
    autoHideMenuBar: true,
    title: "Kitchen Display",
    webPreferences: { sandbox: true, contextIsolation: true, autoplayPolicy: "no-user-gesture-required" },
  });
  guard(kitchen.webContents);
  kitchen.on("closed", () => {
    kitchen = null;
  });
  void kitchen.loadURL(`${origin()}/kds/`).catch(() => undefined);
}

// ─── Menu (press Alt) ───
// The POS uses F1–F12 and Alt+letter itself, so nothing here may claim them.
function buildMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "POS",
      submenu: [
        { label: "Reload screen", accelerator: "CmdOrCtrl+Shift+R", click: () => void showPos() },
        { label: "Open kitchen display", click: openKitchen },
        { type: "separator" },
        {
          label: "Start when the computer starts",
          type: "checkbox",
          enabled: app.isPackaged,
          checked: app.isPackaged && app.getLoginItemSettings().openAtLogin,
          click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
        },
        { type: "separator" },
        { label: "Close Gusto POS", accelerator: "CmdOrCtrl+Q", click: () => void confirmQuit() },
      ],
    },
    // macOS needs this menu for copy and paste to work
    ...(process.platform === "darwin" ? [{ role: "editMenu" } as MenuItemConstructorOptions] : []),
    {
      label: "View",
      submenu: [
        {
          label: "Full screen",
          accelerator: "CmdOrCtrl+Shift+F",
          click: () => {
            if (!win) return;
            const fullScreen = !win.isFullScreen();
            win.setFullScreen(fullScreen);
            savePrefs({ fullScreen });
          },
        },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { role: "resetZoom" },
      ],
    },
    {
      label: "Help",
      submenu: [
        { label: "Open log", click: () => void shell.openPath(logFile(ROOT)) },
        { label: "Open POS folder (settings and data)", click: () => void shell.openPath(ROOT) },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ─── First start ───
interface SetupForm {
  mode: "new" | "import";
  outletId: string;
  posKey: string;
  folder: string;
  startWithComputer: boolean;
  fullScreen: boolean;
}

/** Catch a mistyped key now, instead of a till with no menu and no staff. */
async function checkKey(outletId: string, posKey: string): Promise<void> {
  let res: Response;
  try {
    res = await fetch(`${DEFAULT_API}/api/v1/pos/update?outletId=${encodeURIComponent(outletId)}`, {
      headers: { "X-POS-API-Key": posKey, "X-Outlet-Id": outletId },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new Error("No internet connection. The first start needs it to download the menu, tables and staff.");
  }
  if (res.status === 404) throw new Error("No outlet has that ID. Copy it again from ERP → Outlets.");
  if (res.status === 401 || res.status === 403) throw new Error("The POS key does not belong to this outlet.");
  if (res.status === 400) throw new Error("The outlet ID or POS key was not accepted.");
  // Anything else (e.g. 503, release list unavailable) comes after the key was accepted
}

function runSetup(): Promise<boolean> {
  return new Promise((resolve) => {
    const setup = new BrowserWindow({
      width: 620,
      height: 720,
      resizable: false,
      autoHideMenuBar: true,
      title: "Set up Gusto POS",
      webPreferences: { sandbox: true, contextIsolation: true, preload: path.join(app.getAppPath(), "dist/preload.cjs") },
    });
    let done = false;
    ipcMain.handle("setup:choose-folder", async () => {
      const picked = await dialog.showOpenDialog(setup, {
        title: "Choose the folder that contains start-pos.bat",
        properties: ["openDirectory"],
      });
      return picked.filePaths[0] ?? null;
    });
    ipcMain.handle("setup:finish", async (_event, form: SetupForm) => {
      try {
        if (form.mode === "import") {
          if (!form.folder) throw new Error("Choose the old POS folder first.");
          const oldPort = posPort(readSettings(form.folder));
          if (!(await isPortFree(oldPort))) {
            throw new Error("The old POS is still running. Close its black window, then try again.");
          }
          importFolder(form.folder, ROOT);
        } else {
          const outletId = String(form.outletId).trim();
          const posKey = String(form.posKey).trim();
          if (!isOutletId(outletId)) throw new Error("That is not an outlet ID. Copy it from ERP → Outlets.");
          if (!posKey) throw new Error("Enter the POS key from ERP → Outlets → POS key.");
          await checkKey(outletId, posKey);
          writeNewSettings(ROOT, outletId, posKey);
        }
        savePrefs({ fullScreen: !!form.fullScreen });
        if (app.isPackaged) app.setLoginItemSettings({ openAtLogin: !!form.startWithComputer });
        done = true;
        setImmediate(() => setup.close());
        return { ok: true };
      } catch (err) {
        return { ok: false, message: messageOf(err) };
      }
    });
    setup.on("closed", () => {
      ipcMain.removeHandler("setup:choose-folder");
      ipcMain.removeHandler("setup:finish");
      resolve(done);
    });
    void setup.loadFile(path.join(UI, "setup.html"));
  });
}

// ─── Start and stop ───
/** Two servers on one database would be a disaster, so the port must be free. */
async function waitForPort(): Promise<boolean> {
  const port = posPort(readSettings(ROOT));
  for (;;) {
    // A POS that was just closed may need a few seconds
    for (let i = 0; i < 20; i++) {
      if (await isPortFree(port)) return true;
      await sleep(500);
    }
    const { response } = await dialog.showMessageBox({
      type: "warning",
      title: "Gusto POS",
      message: "Another POS is already running on this computer.",
      detail: `Port ${port} is in use. If the black "Gusto POS Local Server" window is open, close it, then try again.`,
      buttons: ["Try again", "Close"],
      defaultId: 0,
      cancelId: 1,
    });
    if (response === 1) return false;
  }
}

async function start(): Promise<void> {
  buildMenu();
  // The app would otherwise quit between the setup window and the POS window
  if (needsSetup(ROOT) && !(await runSetup())) return app.exit(0);
  buildMenu(); // setup may have changed "Start when the computer starts"

  win = createWindow();
  showStatus("Starting Gusto POS…");
  if (readPrefs().fullScreen) win.setFullScreen(true);
  else win.maximize();
  win.show();

  if (!(await waitForPort())) return app.exit(0);
  installProgram(path.join(RESOURCES, "program"), ROOT);
  installNative(path.join(RESOURCES, "native"), ROOT);

  // Screens cached by the web version could be older than the installed POS
  await session.defaultSession.clearStorageData({ storages: ["serviceworkers", "cachestorage"] });
  if (quitting) return;

  pos = new PosProcess(RUNTIME, ROOT);
  pos.start();
  // Captain phones and the kitchen depend on this computer staying awake
  powerSaveBlocker.start("prevent-app-suspension");
  await showPos();
}

let asking = false;
async function confirmQuit(): Promise<void> {
  if (quitting || asking) return;
  asking = true;
  const options = {
    type: "question" as const,
    title: "Close Gusto POS",
    message: "Close Gusto POS?",
    detail: "Captain phones and kitchen screens stop working until it is opened again.",
    buttons: ["Keep open", "Close POS"],
    defaultId: 0,
    cancelId: 0,
  };
  const { response } = win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  asking = false;
  if (response === 1) await quit();
}

async function quit(): Promise<void> {
  if (quitting) return;
  quitting = true;
  kitchen?.close();
  showStatus("Closing Gusto POS…");
  await pos?.stop();
  app.exit(0);
}

if (!app.requestSingleInstanceLock()) {
  app.exit(0);
} else {
  app.on("second-instance", () => {
    const w = win ?? BrowserWindow.getAllWindows()[0];
    if (w?.isMinimized()) w.restore();
    w?.focus();
  });
  // Windows closing is handled by quit(); this keeps the app alive after setup
  app.on("window-all-closed", () => undefined);
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    void quit();
  });
  process.on("SIGTERM", () => void quit());
  process.on("SIGINT", () => void quit());

  app
    .whenReady()
    .then(start)
    .catch(async (err) => {
      dialog.showErrorBox("Gusto POS could not start", messageOf(err));
      await quit();
    });
}
