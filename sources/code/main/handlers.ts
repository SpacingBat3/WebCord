//! Default event handlers

import { session } from "electron/main"
import { appConfig } from "./modules/config";

export function registerWebRequestHandler(ses = session.defaultSession) {
  ses.webRequest.onBeforeRequest(
    {
      urls: [
        "https://*/cdn-cgi/**",
        "https://*/assets/sentry.*.js",
        "https://*/api/*/science",
        "https://*/api/*/channels/*/typing",
        "https://*/api/*/track",
        "https://*/api/*/metrics/*",
        // Additional filters
        "*://localhost:*/**",
        "*://127.0.0.1:*/**",
        "*://[::1]:*/**"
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
      if (url.pathname.endsWith("/science") || url.pathname.endsWith("/track")
        || url.pathname.includes("/metrics/"))
        callback({ cancel: science });
      else if (url.pathname.includes("/assets/sentry"))
        callback({ cancel: sentry });
      else if (url.pathname.endsWith("/typing"))
        callback({ cancel: typingIndicator });
      else if (url.pathname.endsWith("/api.js") || url.pathname.startsWith("/cdn-cgi/"))
        callback({ cancel: fingerprinting });
      else if (["127.0.0.1", "::1", "localhost"].includes(url.host))
        callback({ cancel: true });
      else
        callback({ cancel: false });
    },
  );
}