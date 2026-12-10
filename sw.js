/* Kings & Dice service worker — offline solo play + Web Push for async invites.
 *
 * Publish as /sw.js at the site root (its own commit). Registered by the game
 * (and by the kd-offline layer) with root scope, so it covers both the English
 * game at / and the Greek game at /el/.
 *
 * Cache strategy
 *  - App shell (both game documents, manifest, icons) is precached on install,
 *    so Vs Computer / local 2P / campaigns work fully offline after one visit.
 *  - HTML navigations are NETWORK-FIRST: online players always get the fresh
 *    build (stale cached builds are a known support problem); the cached copy
 *    is only an offline fallback.
 *  - Static assets (/sfx-pack/, /sfx/, /music/, icons, manifest) are
 *    CACHE-FIRST with runtime caching: first online play populates them,
 *    later plays (incl. offline) serve them from cache. They are deliberately
 *    NOT precached (86 sfx files + music would bloat install).
 *  - Cross-origin traffic is never touched: the game server
 *    (kings-and-dice-server.onrender.com API/WebSocket), Google Fonts, etc.
 *    pass straight through. Non-GET requests likewise.
 *  - Caches are versioned; bumping KD_SW_VERSION abandons old caches, which
 *    are deleted on activate. skipWaiting + clients.claim let an updated
 *    worker take over promptly, but nothing here ever force-reloads a page —
 *    a match in progress is never interrupted. Fresh HTML arrives on the
 *    next navigation via network-first.
 *
 * The push / notificationclick handlers below are carried over from the
 * previous worker (parked-invite Web Push), with one fix: the notification
 * icon pointed at /assets/icon-192.png, which 404s; the real file is
 * /icon-192.png.
 */
"use strict";

var KD_SW_VERSION = "v3";
var SHELL_CACHE = "kd-shell-" + KD_SW_VERSION;
var ASSET_CACHE = "kd-assets-" + KD_SW_VERSION;
var KEEP_CACHES = [SHELL_CACHE, ASSET_CACHE];

/* Game documents: fetched once at install, stored under every alias key so
   /, /index.html, /el/ and /el/index.html all resolve offline. */
var SHELL_DOCS = [
  { fetch: "/index.html", keys: ["/", "/index.html"] }
  // Greek doc deliberately not precached (halves the background
  // download); /el/ runtime-caches itself on first online visit via
  // the network-first navigation handler below.
];
var SHELL_FILES = [
  "/manifest.webmanifest",
  "/apple-touch-icon.png",
  "/favicon-32.png",
  "/icon-192.png",
  "/icon-512.png",
  "/icon-maskable-512.png"
];
/* Paths whose offline fallback is a game document. Other navigations
   (e.g. /privacy.html) only fall back to their own cached copy. */
var GAME_PATHS = {
  "/": "/index.html",
  "/index.html": "/index.html",
  "/dice-chess.html": "/index.html",
  "/el": "/el/index.html",
  "/el/": "/el/index.html",
  "/el/index.html": "/el/index.html"
};
var ASSET_PREFIXES = ["/sfx-pack/", "/sfx/", "/music/"];
var ASSET_EXTS = [".png", ".webmanifest", ".mp3", ".wav", ".ogg"];

function isAssetPath(pathname) {
  for (var i = 0; i < ASSET_PREFIXES.length; i++) {
    if (pathname.indexOf(ASSET_PREFIXES[i]) === 0) return true;
  }
  var lower = pathname.toLowerCase();
  for (var j = 0; j < ASSET_EXTS.length; j++) {
    if (lower.slice(-ASSET_EXTS[j].length) === ASSET_EXTS[j]) return true;
  }
  return false;
}

/* Fetch bypassing the HTTP cache so precache/freshness checks never store a
   stale copy. Falls back to a plain fetch if the cache option is rejected. */
function fetchFresh(url) {
  return fetch(url, { cache: "reload", credentials: "same-origin" }).catch(function () {
    return fetch(url, { credentials: "same-origin" });
  });
}

function precache() {
  return caches.open(SHELL_CACHE).then(function (cache) {
    var jobs = [];
    SHELL_DOCS.forEach(function (doc) {
      jobs.push(
        fetchFresh(doc.fetch).then(function (resp) {
          if (!resp.ok) throw new Error("precache " + doc.fetch + " " + resp.status);
          var puts = doc.keys.map(function (key) {
            return cache.put(key, resp.clone());
          });
          return Promise.all(puts);
        })
      );
    });
    SHELL_FILES.forEach(function (url) {
      jobs.push(
        fetchFresh(url).then(function (resp) {
          if (!resp.ok) throw new Error("precache " + url + " " + resp.status);
          return cache.put(url, resp);
        })
      );
    });
    /* One missing file must not kill offline for everything else. */
    return Promise.allSettled(jobs);
  });
}

self.addEventListener("install", function (event) {
  event.waitUntil(precache().then(function () { return self.skipWaiting(); }));
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    caches.keys().then(function (names) {
      return Promise.all(
        names.map(function (name) {
          if (KEEP_CACHES.indexOf(name) === -1) return caches.delete(name);
          return null;
        })
      );
    }).then(function () { return clients.claim(); })
  );
});

function offlinePage() {
  var html = "<!doctype html><meta charset=utf-8>" +
    "<meta name=viewport content='width=device-width,initial-scale=1'>" +
    "<title>Kings &amp; Dice — offline</title>" +
    "<body style='background:#05070f;color:#e8e2d0;font-family:system-ui,sans-serif;" +
    "display:flex;min-height:100svh;align-items:center;justify-content:center;margin:0'>" +
    "<div style='text-align:center;padding:24px'>" +
    "<div style='font-size:44px'>&#9822;</div>" +
    "<p>You're offline and the game isn't cached yet.<br>" +
    "Connect once and it will work offline after that.</p></div>";
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/* Network-first document handling. The successful response is stored under
   its alias keys (query string stripped, so ?room=CODE invite links don't
   pollute the cache) for use as the offline fallback. */
function handleNavigation(event, url) {
  var pathname = url.pathname;
  return fetchFresh(url.href).then(function (resp) {
    if (resp.ok) {
      var finalPath = new URL(resp.url).pathname;
      var keys = [];
      SHELL_DOCS.forEach(function (doc) {
        if (doc.keys.indexOf(finalPath) !== -1) keys = doc.keys;
      });
      if (!keys.length) keys = [finalPath];
      var copy = resp.clone();
      event.waitUntil(
        caches.open(SHELL_CACHE).then(function (cache) {
          return Promise.all(keys.map(function (key) { return cache.put(key, copy.clone()); }));
        }).catch(function () {})
      );
    }
    return resp;
  }).catch(function () {
    return caches.open(SHELL_CACHE).then(function (cache) {
      return cache.match(pathname, { ignoreSearch: true }).then(function (hit) {
        if (hit) return hit;
        var shellKey = GAME_PATHS[pathname];
        if (shellKey) {
          return cache.match(shellKey).then(function (shell) {
            return shell || offlinePage();
          });
        }
        return offlinePage();
      });
    });
  });
}

/* Cache-first assets with runtime population. Media elements send Range
   requests; those pass through to the network while online (seeking stays
   native) and a full copy is fetched into cache in the background so the
   file is available offline. Offline, the cached full file is served. */
function handleAsset(event, request, url) {
  var isRange = request.headers.has("range");
  return caches.open(ASSET_CACHE).then(function (cache) {
    return cache.match(url.pathname).then(function (hit) {
      if (hit && !isRange) return hit;
      if (isRange) {
        return fetch(request).then(function (resp) {
          if (!hit) {
            event.waitUntil(
              fetchFresh(url.pathname).then(function (full) {
                if (full.ok) return cache.put(url.pathname, full);
              }).catch(function () {})
            );
          }
          return resp;
        }).catch(function () {
          if (hit) return hit;
          throw new Error("offline asset miss: " + url.pathname);
        });
      }
      return fetch(request).then(function (resp) {
        if (resp.ok && resp.status === 200) {
          var copy = resp.clone();
          event.waitUntil(cache.put(url.pathname, copy).catch(function () {}));
        }
        return resp;
      });
    });
  });
}

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;
  var url;
  try { url = new URL(request.url); } catch (e) { return; }
  if (url.origin !== self.location.origin) return; /* server API/WS, fonts: untouched */
  if (url.pathname === "/sw.js") return; /* never cache the worker itself */

  if (request.mode === "navigate") {
    event.respondWith(handleNavigation(event, url));
    return;
  }
  if (isAssetPath(url.pathname)) {
    event.respondWith(handleAsset(event, request, url));
    return;
  }
  /* Anything else same-origin passes through uncached. */
});

/* ---- Web Push for async invites (carried over; icon path fixed) ---- */
self.addEventListener("push", function (event) {
  var data = { title: "Kings & Dice", body: "Your friend is ready to play!", url: "https://ranagames.github.io/" };
  try {
    if (event.data) {
      var parsed = event.data.json();
      if (parsed) {
        if (parsed.title) data.title = String(parsed.title);
        if (parsed.body) data.body = String(parsed.body);
        if (parsed.url) data.url = String(parsed.url);
      }
    }
  } catch (e) {
    try { var t = event.data && event.data.text(); if (t) data.body = t; } catch (e2) {}
  }
  var tag = "kd-invite";
  try {
    var m = /[?&]room=([A-Za-z0-9]+)/.exec(data.url);
    if (m) tag = "kd-invite-" + m[1].toUpperCase();
  } catch (e) {}
  event.waitUntil(
    self.registration.showNotification(data.title, {
      body: data.body,
      tag: tag,
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: data.url }
    })
  );
});
self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || "https://ranagames.github.io/";
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
      for (var i = 0; i < list.length; i++) {
        var c = list[i];
        if (c.url && c.url.indexOf("ranagames.github.io") !== -1 && "focus" in c) {
          if ("navigate" in c) { try { c.navigate(url); } catch (e) {} }
          return c.focus();
        }
      }
      if (clients.openWindow) return clients.openWindow(url);
    })
  );
});
