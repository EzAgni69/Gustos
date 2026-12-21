/** Bridge for the setup screen only; the POS itself runs without any preload. */
import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld("gustoSetup", {
  chooseFolder: () => ipcRenderer.invoke("setup:choose-folder"),
  finish: (form: unknown) => ipcRenderer.invoke("setup:finish", form),
});
