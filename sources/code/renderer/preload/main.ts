import { ipcRenderer as ipc } from "electron/renderer"

/**
 * Allows to navigate to the given path without reloading the entire Discord
 * page. In WebCord, this is used to handle `DEEP_LINK` requests.
 */
function navigate(path:string) {
  // Push new state to history.
  history.pushState({}, "", path);
  // "Reload" history so Discord/Chromium can properly handle it.
  window.addEventListener("popstate", () => history.forward(), {once: true});
  history.back();
}

/*
 * Hide orange popup about downloading the application.
 */
window.addEventListener("load", () => window.localStorage.setItem("hideNag", "true"));

/*
  * Handle WebSocket Server IPC communication
  */
ipc.on("navigate", (_event, path: string) => navigate(path));

ipc.send("preload")
