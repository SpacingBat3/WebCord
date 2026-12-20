import { resolve } from "path";

import kolor from "@spacingbat3/kolor";

import { appInfo, getBuildInfo } from "../../common/modules/client";
import { AppConfig, appConfig, WinStateKeeper } from "../modules/config";
import {
  app,
  dialog,
  BrowserWindow,
  net,
  ipcMain,
  desktopCapturer,
  WebContentsView,
  systemPreferences
} from "electron/main";
import * as getMenu from "../modules/menu";
import { fonts, knownInstancesList } from "../../common/global";
import packageJson from "../../common/modules/package";
import { getWebCordCSP } from "../modules/csp";
import L10N from "../../common/modules/l10n";
import { loadChromiumExtensions, styles } from "../modules/extensions";
import { commonCatches } from "../modules/error";

import type { PartialRecursive } from "../../common/global";
import { nativeImage } from "electron/common";
import { satisfies as rSatisfies } from "semver";
import { existsSync } from "fs";
import { format } from "util"

type MainWindowFlags = [
  startHidden: boolean
];

const headerCallback: Parameters<Electron.WebRequest["onHeadersReceived"]>[0] = (details, callback) => {
  const {cspThirdParty} = appConfig.value.settings.advanced;
  const responseHeaders = details.responseHeaders??{};
  responseHeaders["Content-Security-Policy"] = [getWebCordCSP(cspThirdParty).build()];
  callback({ responseHeaders });
}

export default function createMainWindow(...[startHidden]:MainWindowFlags): BrowserWindow {
  const l10nStrings = new L10N().client;

  // Check the window state
  const mainWindowState = new WinStateKeeper("mainWindow");

  // Browser window
  const win = new BrowserWindow({
    title: app.getName(),
    minWidth: appInfo.minWinWidth,
    minHeight: appInfo.minWinHeight,
    height: mainWindowState.initState.height,
    width: mainWindowState.initState.width,
    backgroundColor: appInfo.backgroundColor,
    transparent: appConfig.value.settings.general.window.transparent,
    show: !startHidden,
    webPreferences: {
      preload: resolve(app.getAppPath(), "app/code/renderer/preload/main.js"),
      nodeIntegration: false, // Never set to "true"!
      contextIsolation: true, // Isolates website from preloads.
      sandbox: true, // Removes Node.js from preloads.
      devTools: true, // Allows the use of the devTools.
      defaultFontFamily: fonts,
      enableWebSQL: false,
      webgl: appConfig.value.settings.advanced.webApi.webGl,
      safeDialogs: true, // prevents dialog spam by the website
      autoplayPolicy: "no-user-gesture-required"
    },
    ...(process.platform !== "win32" ? {icon: appInfo.icons.app} :
      existsSync(resolve(app.getAppPath(),"sources/assets/icons/app.ico")) ?
        {icon: resolve(app.getAppPath(),"sources/assets/icons/app.ico")} : {}),
  });
  // Splash
  const splash = new WebContentsView({
    webPreferences: {
      preload: resolve(app.getAppPath(), "app/code/renderer/preload/splash.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: false,
      defaultFontFamily: fonts,
      enableWebSQL: false,
      webgl: false
    }
  })
  // Auto-resize content views.
  win.contentView.setLayout({
    ignoreDefaultMainAxisMargins: false,
    mainAxisAlignment: "stretch",
    crossAxisAlignment: "stretch"
  });
  let splashAnim = (async () => { try {
    // Time to load the web contents
    await splash.webContents.loadFile(resolve(app.getAppPath(), "sources/assets/web/html/load.html"));
    // Time for animation to complete
    await new Promise<void>(done => setTimeout(done, 1500));
  } finally { } })();
  /* Add splash as child view */{
    const [width, height] = (win.getContentSize() as [number, number]);
    splash.setBounds({
      width, height, x: 0, y: 0
    });
    win.contentView.addChildView(splash);
  }
  // Load selected discord endpoint
  void win.loadURL(knownInstancesList[appConfig.value.settings.advanced.currentInstance.radio][1].href)
    // Hide splash:
    .finally(() => splashAnim.finally(() => win.contentView.removeChildView(splash)))
  // Connectivity issues handling
  win.webContents.on("did-fail-load", (_event, errorCode, errorDescription, validatedURL) => {
    if (errorCode <= -100 && errorCode >= -199)
    // Show offline page on connection errors.
      void win.loadFile(resolve(app.getAppPath(), "sources/assets/web/html/404.html"));
    else if (errorCode === -30) {
      // Ignore CSP errors.
      console.warn(kolor.bold("[WARN]")+' A page "'+validatedURL+'" was blocked by CSP.');
      return;
    }
    console.error(kolor.bold("[ERROR]")+" "+errorDescription+" ("+(errorCode*-1).toString()+")");
    const retry = setInterval(() => {
      if (net.isOnline()) {
        clearInterval(retry);
        void win.loadURL(knownInstancesList[appConfig.value.settings.advanced.currentInstance.radio][1].href);
      }
    }, 1000);
  });
  if (mainWindowState.initState.isMaximized)
    if(!startHidden || win.isVisible())
      win.maximize();
    else
      win.once("show", () => win.maximize());

  // CSP
  if(appConfig.value.settings.advanced.csp.enabled)
    win.webContents.session.webRequest.onHeadersReceived(headerCallback);

  win.webContents.session.webRequest.onBeforeRequest(
    {
      urls: [
        "https://*/cdn-cgi/**",
        "https://*/assets/sentry.*.js",
        "https://*/api/*/science",
        "https://*/api/*/channels/*/typing",
        "https://*/api/*/track"
      ]
    },
    (details, callback) => {
      const {
        science,
        sentry,
        fingerprinting,
        typingIndicator
      } = appConfig.value.settings.privacy.blockApi;
      /** Parsed URL of the request. */
      const url = new URL(details.url);
      if (science || typingIndicator || fingerprinting)
        console.debug("[API] Blocking " + url.pathname);
      if (url.pathname.endsWith("/science") || url.pathname.endsWith("/track"))
        callback({ cancel: science });
      else if(/\/assets\/sentry\..*.js$/.test(url.pathname))
        callback({ cancel: sentry });
      else if (url.pathname.endsWith("/typing"))
        callback({ cancel: typingIndicator });
      else if (url.pathname.endsWith("/api.js") || url.pathname.startsWith("/cdn-cgi/"))
        callback({ cancel: fingerprinting });
      else
        callback({ cancel: false });
    },
  );
  // (Device) permissions check/request handlers:
  {
    /** List of domains, urls or protocols accepted by permission handlers. */
    const trustedURLs = [
      knownInstancesList[appConfig.value.settings.advanced.currentInstance.radio][1].origin,
      "devtools://"
    ];
    const supportsMediaAccessStatus = ["darwin","win32"].includes(process.platform);
    const getMediaTypesPermission = (mediaTypes: unknown[] = []) => {
      if(mediaTypes.length === 0)
        return (supportsMediaAccessStatus ?
          systemPreferences.getMediaAccessStatus("screen") === "granted" :
          true
        ) && appConfig.value.settings.privacy.permissions["display-capture"];
      return [...new Set(mediaTypes)]
        .map(media => {
          const mediaType = media === "video" ? "camera" : media === "audio" ? "microphone" : null;
          return mediaType !== null ? (
            supportsMediaAccessStatus ?
              systemPreferences.getMediaAccessStatus(mediaType) === "granted" :
              true
          ) : null;
        })
        .reduce((previousValue,currentValue) => (previousValue??false) && (currentValue??false))??true;
    };
    type handlerParamType<H extends "request"|"check"> = Parameters<Exclude<Parameters<Electron.Session[`setPermission${Capitalize<H>}Handler`]>[0],null>>;
    /** Common handler for  */
    const permissionHandler = <T extends "request"|"check">(kind:T,webContentsUrl:string, permission:string, details:handlerParamType<T>[3]) => {
      const perms = appConfig.value.settings.privacy.permissions;
      // Verify URL address of the permissions.
      try {
        const webContents = new URL(webContentsUrl);
        if(webContents.origin !== trustedURLs[0] && webContents.protocol !== trustedURLs[1]) {
          console.debug("[PERM]: Origin of request for '%s' not trusted.", permission);
          return false;
        }
      } catch {
        // Deny invalid URLs (and show warning).
        return null;
      }
      switch (permission) {
        case "media":{
          let callbackValue = true;
          if("mediaTypes" in details) {
            callbackValue = getMediaTypesPermission(details.mediaTypes);
            for(const type of new Set(details.mediaTypes))
              if(!callbackValue)
                break;
              else
                callbackValue = perms[type]??false;
          }
          else if("mediaType" in details && details.mediaType !== "unknown")
            callbackValue = getMediaTypesPermission([details.mediaType]) && (
              perms[details.mediaType]??false
            );
          else
            // By default, unknown media typed request will resolve to true
            // only if user explicitly grants every permission related to it
            // to WebCord. Should be great middle-ground when stuff breaks
            // while keeping everything privacy-oriented.
            callbackValue = (perms.audio && perms.video && perms["display-capture"]) === true;
          if(!callbackValue)
            console.debug(`[PERM]: Permission ${kind} denied for 'media'.`);
          return callbackValue;
        }
        case "notifications":
        case "fullscreen":
        case "background-sync":
        case "speaker-selection":
        case "clipboard-sanitized-write":
        case "display-capture":
          return perms[permission]??false;
        default:
          return null;
      }
    };
    win.webContents.session.setPermissionCheckHandler((webContents, permission, requestingOrigin, details) => {
      const requestUrl = (webContents !== null && webContents.getURL() !== "" ? webContents.getURL() : requestingOrigin);
      const returnValue = permissionHandler("check",requestUrl,permission,details);
      if(returnValue === null) {
        console.warn(
          `[${l10nStrings.dialog.common.warning.toLocaleUpperCase()}] ${l10nStrings.dialog.permission.check.denied}`,
          new URL(requestUrl),
          permission
        );
        return false;
      }
      return returnValue;
    });
    win.webContents.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
      type nullPermissions = "video"|"audio"|"notifications";
      const dialogLock = new Set<nullPermissions>();
      async function permissionDialog(perm:nullPermissions) {
        if(dialogLock.has(perm)) return false;
        dialogLock.add(perm);
        const {response} = await dialog.showMessageBox(win,{
          type: "question",
          title: l10nStrings.dialog.permission.question.title,
          message: l10nStrings.dialog.permission.question.message.replace("%s", l10nStrings.dialog.permission.question[perm]),
          buttons: [l10nStrings.dialog.common.no, l10nStrings.dialog.common.yes],
          defaultId: 0,
          cancelId: 0,
          normalizeAccessKeys: true
        });
        dialogLock.delete(perm);
        const value = response === 1;
        const config = appConfig.value;
        config.settings.privacy.permissions[perm] = value;
        appConfig.value = config;
        return value;
      }
      const returnValue = permissionHandler("request",webContents.getURL(), permission, details);
      switch(returnValue) {
        // WebCord does not recognize the permission – it should be denied.
        case null:
          console.warn(`[${l10nStrings.dialog.common.warning.toLocaleUpperCase()}] ${l10nStrings.dialog.permission.request.denied}`, webContents.getURL(), permission);
          callback(false);
          break;
        // Both WebCord and system allows for the permission.
        case true:
          callback(true);
          break;
        // Either WebCord or system denies the request.
        default:
          if(permission === "media") {
            const mediaTypes = "mediaTypes" in details ? details.mediaTypes : undefined;
            const promises:Promise<boolean>[] = [];
            (["camera","microphone"] as const).forEach(media => {
              const kind = media === "camera" ? "video" : "audio";
              if(!(mediaTypes?.includes(kind)??false))
                return;
              // macOS: try asking for media access whenever possible.
              if(process.platform === "darwin" && systemPreferences.getMediaAccessStatus(media) === "not-determined")
                promises.push(systemPreferences.askForMediaAccess(media));
              // any: Ask user for permission if it is set to "null"
              if(appConfig.value.settings.privacy.permissions[kind] === null)
                promises.push(permissionDialog(kind));
              else
                promises.push(Promise.resolve(appConfig.value.settings.privacy.permissions[kind]??false));
            });
            if(promises.length === 0)
              Promise.all(promises)
                // Re-check permissions and return their values.
                .then(dialogs => dialogs.reduce((prev,cur) => prev && cur, true))
                .then(result => result && getMediaTypesPermission(mediaTypes))
                .then(result => callback(result))
                // Deny on failure.
                .catch(() => callback(false));
            else
              // Deny if no changes were done.
              callback(false);
            break;
          } else if(permission === "notifications" && appConfig.value.settings.privacy.permissions.notifications === null)
            permissionDialog(permission)
              .then(value => callback(value))
              .catch(() => callback(false));
          else
            callback(false);
          break;
      }
    });
  }
  win.setAutoHideMenuBar(appConfig.value.settings.general.menuBar.hide);
  win.setMenuBarVisibility(!appConfig.value.settings.general.menuBar.hide);
  // Add English to the spellchecker
  if(process.platform !== "darwin") {
    let valid = true;
    const spellCheckerLanguages = [app.getLocale(), "en-US"];
    if (app.getLocale() === "en-US") valid = false;
    if (valid) for (const language of spellCheckerLanguages)
      if (!win.webContents.session.availableSpellCheckerLanguages.includes(language))
        valid = false;
    if (valid)
      win.webContents.session.setSpellCheckerLanguages(spellCheckerLanguages);
  }

  // Keep window state
  mainWindowState.watchState(win);

  // Close children on hide.
  win.on("hide", () => win.getChildWindows().forEach(child => child.close()));

  // Load all menus:
  getMenu.context(win);
  const tray = !appConfig.value.settings.general.tray.disable ? getMenu.tray(win) : null;
  if(typeof packageJson.data.repository === "object")
    getMenu.bar(packageJson.data.repository.url, win);
  else
    throw new TypeError("'repository' in package.json is not of type 'object'.");

  let lastStatus:boolean|null = null;
  const pluralRules = new Intl.PluralRules();
  // Window Title & "red dot" icon feature
  win.on("page-title-updated", (event, title) => {
    event.preventDefault();
    if (title.includes("|")) {
      // Wrap new title style!
      const sections = title.split("|");
      const [dirty,client,section,group] = [
        (sections[0]?.includes("•")??false)
          ? true
          : (sections[0]?.includes("(")??false)
            ? sections[0]?.match(/\(([0-9]+)\)/)?.[1] ?? "m"
            : false,
        app.getName(),
        sections[1]?.trim() ?? "",
        sections[2]?.trim() ?? null
      ];
      // Fetch status for ping and title from current title
      const flash = typeof dirty === "string";
      const status = flash || (dirty ? false : null);
      win.setTitle((typeof dirty === "string" ? `[${dirty}] ` : dirty ? "*" : "") + client + " - " + section + (group !== null ? " (" + group + ")" : ""));
      if (lastStatus === status || (lastStatus = status,!tray)) return;
      // Set tray icon and taskbar flash
      let icon: Electron.NativeImage, tooltipSuffix="";
      switch(typeof dirty) {
        case "string":
          icon = appInfo.icons.tray.warn;
          tooltipSuffix=` - ${dirty} ${l10nStrings.tray.mention[pluralRules.select(parseInt(dirty))]}`;
          break;
        case "boolean":
          icon = appInfo.icons.tray[dirty ? "unread" : "default"];
          break;
      }
      // Resize icon on MacOS when its height is longer than 22 pixels.
      if(process.platform === "darwin" && icon.getSize().height > 22)
        icon = icon.resize({height:22});
      tray.setImage(icon);
      tray.setToolTip(`${app.getName()}${tooltipSuffix}`);
      win.flashFrame(flash&&appConfig.value.settings.general.taskbar.flash);
    }
    else if (title.includes("Discord") && !/[0-9]+/.test(win.webContents.getURL()))
      win.setTitle(title.replace("Discord",app.getName()));
    else
      win.setTitle(app.getName() + " - " + title);
  });

  // Insert custom css styles:

  win.webContents.on("did-navigate", () => {
    if(new URL(win.webContents.getURL()).protocol === "https:") {
      styles.load(win.webContents)
        .catch(commonCatches.print);
      import("fs")
        .then(fs => fs.promises.readFile)
        .then(read => read(resolve(app.getAppPath(), "sources/assets/web/css/discord.css")))
        .then(buffer => buffer.toString())
        .then(data => win.webContents.insertCSS(data))
        .catch(commonCatches.print);
      // Additionally, make window transparent if user has opted for it.
      if(appConfig.value.settings.general.window.transparent)
        win.webContents.once("did-stop-loading", () => win.setBackgroundColor("#0000"));
    }
  });

  // Inject desktop capturer and block getUserMedia.
  win.webContents.ipc.on("preload", () => {
    console.debug("[Discord] Replace and spoof `getUserMedia` to block unauthorized screen sharing.");
    type concat<T extends string[], S extends string> = T extends [string, ...infer R extends string[]] ?
      `${T[0]}${R extends [string, ...string[]] ? `${S}${concat<R, S>}` : ""}` : "";
    type concatFn = <T extends string[], S extends string>(thisArg: T, sep: S) => concat<T, S>;
    const functionString = (Array.prototype.join.call as concatFn)([
      'const media = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);',
      'navigator.mediaDevices.getUserMedia = Function.prototype.call.apply(Function.prototype.bind, [(constrains) => {',
      '  if(constrains?.audio?.mandatory || constrains?.video?.mandatory)',
      '    return Promise.reject(new DOMException("Invalid state.", "NotAllowedError"));',
      '  return media(constrains);',
      '}]);',
      'Object.defineProperty(navigator.mediaDevices.getUserMedia, "name", {value: "getUserMedia"});'
    ] as const, '\n');
    win.webContents.executeJavaScript(`{\n${functionString}\n};0` as const)
      .catch(commonCatches.throw);
  });

  // Apply settings that doesn't need app restart on change
  ipcMain.on("settings-config-modified", (event, object:null|PartialRecursive<AppConfig>) => {
    if(event.senderFrame && new URL(event.senderFrame.url).protocol !== "file:")
      return;
    try {
      // Menu bar
      if (object?.settings?.general?.menuBar?.hide !== undefined) {
        console.debug("[Settings] Updating menu bar state...");
        win.setAutoHideMenuBar(appConfig.value.settings.general.menuBar.hide);
        win.setMenuBarVisibility(!appConfig.value.settings.general.menuBar.hide);
      }
      // Custom Discord instance switch
      if(object?.settings?.advanced?.currentInstance?.radio !== undefined) {
        void win.loadURL(knownInstancesList[appConfig.value.settings.advanced.currentInstance.radio][1].href);
      }
      // CSP
      if(object?.settings?.advanced?.cspThirdParty !== undefined ||
          object?.settings?.advanced?.csp !== undefined) {
        win.webContents.session.webRequest.onHeadersReceived(
          object.settings.advanced.csp?.enabled ? headerCallback : null
        );
        win.reload();
      }
      // Remove window flashing when it is disabled
      if(object?.settings?.general?.taskbar?.flash === false)
        win.flashFrame(false);
    } catch(error) {
      commonCatches.print(error);
    }
  });

  // Load extensions for builds of type "devel".
  if(getBuildInfo().type === "devel")
    void loadChromiumExtensions(win.webContents.session);

  /**
   * Limitations for APIs to allow running WebCord properly with different
   * Electron releases.
   */
  const apiGuard = Object.freeze({
    capturer: rSatisfies(process.versions.electron,"<22.0.0 || >=26.0.0"),
    unixAudioSharing: Number(process.versions.electron.split(".")[0])>=29
  });

  /** Determines whenever another request to desktopCapturer is processed. */
  let lock = false;

  win.webContents.session.setDisplayMediaRequestHandler((req, callback) => {
    const checkStatus =
      // Handle lock and check for a presence of another BrowserView.
      lock || win.contentView.children.length !== 0 ||
      // Fail when client has denied the permission to the capturer.
      (
        appConfig.value.settings.privacy.permissions["display-capture"] &&
        process.platform === "darwin" ?
          systemPreferences.getMediaAccessStatus("screen") === "granted" :
          true
      ) ||
      // Fail on different frame
      req.frame?.routingId !== win.webContents.mainFrame.routingId ||
      // Whenever user is the one who most likely triggered this
      req.userGesture;

    if (!checkStatus) {
      callback(null);
      return;
    }

    lock = !app.commandLine.getSwitchValue("enable-features")
      .includes("WebRTCPipeWireCapturer") ||
      process.env["XDG_SESSION_TYPE"] !== "wayland" ||
      process.platform === "win32";

    const srcPromise = lock || apiGuard.capturer ?
      // Use desktop capturer where it doesn't crash.
      desktopCapturer.getSources({
        types: ["screen", "window"],
        fetchWindowIcons: lock,
        thumbnailSize: lock ? {width: 150, height: 150 } : {width: 0, height: 0}
      // Workaround #328: Segfault on `desktopCapturer.getSources()` since Electron 22
      }) : Promise.resolve([{
        id: "screen:1:0",
        appIcon: nativeImage.createEmpty(),
        display_id: "",
        name: "Entire Screen",
        thumbnail: nativeImage.createEmpty()
      } satisfies Electron.DesktopCapturerSource]);
    if (lock) {
      const view = new WebContentsView({
        webPreferences: {
          preload: resolve(app.getAppPath(), "app/code/renderer/preload/capturer.js"),
          nodeIntegration: false,
          contextIsolation: true,
          sandbox: false,
          enableWebSQL: false,
          transparent: true,
          webgl: false,
          autoplayPolicy: "user-gesture-required"
        }
      });
      ipcMain.handleOnce("getDesktopCapturerSources", async (event) => {
        if (event.sender === view.webContents)
          return await srcPromise;
        else
          return null;
      });
      ipcMain.handleOnce("capturer-get-settings", () => {
        return appConfig.value.screenShareStore;
      });
      ipcMain.once("closeCapturerView", (_event, data: Electron.Streams) => {
        win.contentView.removeChildView(view);
        view.webContents.delete();
        ipcMain.removeHandler("capturer-get-settings");
        callback(data);
        lock = false;
      });
      win.contentView.addChildView(view);
      void view.webContents.loadFile(resolve(app.getAppPath(), "sources/assets/web/html/capturer.html"));
    } else srcPromise.then(sources => {
      let allowAudioSharing = false;
      // FIXME: L10N
      if (apiGuard.unixAudioSharing) allowAudioSharing = dialog.showMessageBoxSync(win, {
        message: format(l10nStrings.dialog.permission.question.message, l10nStrings.dialog.permission.question.systemAudio),
        title: "Wayland: "+l10nStrings.dialog.permission.question.title,
        buttons: [l10nStrings.dialog.common.yes, l10nStrings.dialog.common.no],
        type: "question",
        normalizeAccessKeys: true,
        cancelId: 1,
        defaultId: 1
      }) == 0;
      if (sources[0]) callback({
        video: sources[0],
        ...(allowAudioSharing ? { audio: "loopback" } : {})
      }); else callback(null);
    }).catch(async (error: unknown) => {
      if (error === "Failed to get sources.") {
        if((await dialog.showMessageBox({
          title: "Wayland: Caught Electron bug",
          message: [
            "Looks like you've canceled the the screen share!",
            "While this is fine, Electron has a bug that might not",
            "let you share screen unless Discord will be reloaded.",
            "Do you want to do this now?"
          ].join(" "),
          buttons: [l10nStrings.dialog.common.yes, l10nStrings.dialog.common.no],
          cancelId: 1,
          defaultId: 0,
          type: "question",
          normalizeAccessKeys: true
        })).response == 0) win.reload();
      } else commonCatches.print(error);
    });
  },{ useSystemPicker: true });
  return win;
}