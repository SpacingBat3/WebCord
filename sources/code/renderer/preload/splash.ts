import { contextBridge } from "electron/renderer";
import { appInfo } from "../../common/modules/client";
import L10N from "../../common/modules/l10n";
import { wLog } from "../../common/global";

window.addEventListener("load", () => {
  const element = document.getElementById("logo");
  if(element instanceof HTMLImageElement)
    element.src = appInfo.icons.app.toDataURL();
});
contextBridge.exposeInMainWorld(
  "webcord" , { l10n: (new L10N()).web }
);

wLog("Everything has been preloaded successfully!");
