/* YouTube web proxy client shim.
 *
 * Runs before the page's own scripts. It does four things:
 *   1. keeps the page aligned with the proxied origin (relay + UA flags),
 *   2. strips ad slots from InnerTube JSON,
 *   3. optionally forces H.264 (the safe codec on VIDAA),
 *   4. adds SponsorBlock skips and sends small diagnostics to /__tt/log.
 *
 * It is intentionally dependency-free and fail-open: every feature is wrapped
 * so a failure here never prevents the app from booting.
 */
(function () {
  'use strict';

  var TT = window.__TT__ = window.__TT__ || {};
  TT.version = '0.1.3';
  // Codec policy: 'auto' keeps what this browser reports it can decode,
  // 'force' keeps H.264 only, 'off' leaves the format list untouched.
  var avcFlag = window.__TT_AVC__;
  TT.avcMode = avcFlag === false || avcFlag === 'off' ? 'off'
    : (avcFlag === true || avcFlag === 'force' ? 'force' : 'auto');
  TT.avc = TT.avcMode !== 'off';
  TT.ua = window.__TT_UA__ || '';
  TT.mode = window.__TT_MODE__ || 'web';
  // Relay googlevideo/media through this origin. The browser refuses the
  // cross-origin UMP POST/GET responses, so the shim rewrites those absolute
  // URLs to /__tt/gv/ at request time (the player still sees the real URL and
  // therefore enables UMP). Disable with __TT_MEDIA_RELAY__=false.
  TT.mediaRelay = window.__TT_MEDIA_RELAY__ !== false;
  TT.videoId = '';

  var SB_CATEGORIES = ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro',
    'preview', 'hook', 'exclusive_access'];
  var SB = { id: '', segments: [], skipped: {} };
  var watchedVideo = null;
  var lastWaiting = 0;
  var lastStalled = 0;
  var lastErrorUi = '';
  var lastPlayerState = -1;

  function idFromUrl() {
    try {
      var u = new URL(location.href);
      var v = u.searchParams.get('v');
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      var m = u.pathname.match(/\/(?:watch|embed)\/([A-Za-z0-9_-]{11})/);
      if (m) return m[1];
      var hash = u.hash.replace(/^#/, '');
      var q = hash.indexOf('?');
      if (q >= 0) {
        var hp = new URLSearchParams(hash.slice(q + 1));
        v = hp.get('v');
        if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      }
    } catch (e) {}
    return '';
  }

  function report(event, data) {
    try {
      var body = {
        event: String(event || 'event').slice(0, 40),
        t: Date.now(),
        href: String(location.href || '').slice(0, 200),
        id: TT.videoId || idFromUrl(),
      };
      if (data && typeof data === 'object') {
        for (var k in data) {
          if (Object.prototype.hasOwnProperty.call(data, k)) body[k] = data[k];
        }
      }
      fetch('/__tt/log', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        keepalive: true,
      }).catch(function () {});
    } catch (e) {}
  }

  // --- same-origin relay for media hosts ---------------------------------
  // The browser cannot read googlevideo/gstatic responses because those hosts
  // send no Access-Control-Allow-Origin for a LAN origin. Route the app's own
  // XHR/fetch calls through the proxy so they become same-origin. The Pi only
  // relays bytes; it does not decode media.
  var RELAY = '/__tt/gv/';
  var RELAY_HOSTS = ['googlevideo.com', 'gstatic.com', 'ggpht.com',
    'googleusercontent.com', 'googleapis.com', 'ytimg.com'];

  function relayUrl(url) {
    if (!TT.mediaRelay) return url;
    try {
      if (typeof url !== 'string' || !url) return url;
      var u = new URL(url, location.href);
      if (u.origin === location.origin) return url;
      var h = u.hostname.toLowerCase();
      // The app assumes its origin is https://www.youtube.com. Any absolute
      // URL aimed back at this host:port should stay on this origin (and on
      // the page's scheme) instead of failing a TLS handshake.
      if (h === location.hostname && u.port === location.port) {
        return u.pathname + u.search + u.hash;
      }
      for (var i = 0; i < RELAY_HOSTS.length; i++) {
        var suffix = RELAY_HOSTS[i];
        if (h === suffix ||
            (h.length > suffix.length &&
             h.slice(-(suffix.length + 1)) === '.' + suffix)) {
          return RELAY + h + u.pathname + u.search + u.hash;
        }
      }
      if (h === 'youtube.com' || h === 'www.youtube.com' ||
          h === 'm.youtube.com' || h === 'youtube-nocookie.com' ||
          h === 'www.youtube-nocookie.com') {
        return u.pathname + u.search + u.hash;
      }
    } catch (e) {}
    return url;
  }

  TT.relay = 0;
  TT.relayFirst = '';
  function noteRelay(url) {
    TT.relay++;
    if (!TT.relayFirst && url) {
      TT.relayFirst = String(url).slice(0, 160);
      report('relay', { url: TT.relayFirst });
    }
  }

  // Upload streaming (fetch(body: ReadableStream), duplex:'half') is only
  // allowed by Chromium over HTTP/2+. This proxy is HTTP/1.1 on the LAN, so
  // Chromium fails those UMP POSTs with ERR_ALPN_NEGOTIATION_FAILED. The UMP
  // request bodies are small protobufs, so read them first and send a normal
  // body. Responses still stream normally.
  var BODY_LIMIT = 1024 * 1024;
  function bufferedFetch(native, url, req) {
    return req.arrayBuffer().then(function (buf) {
      if (buf.byteLength > BODY_LIMIT) throw new Error('request body too large');
      var init = {
        method: req.method,
        headers: req.headers,
        body: buf,
        credentials: req.credentials,
        cache: req.cache,
        redirect: req.redirect,
        mode: 'cors',
        signal: req.signal,
      };
      if (req.keepalive) init.keepalive = true;
      return native.call(window, url, init);
    }, function () {
      return native.call(window, req);
    }).catch(function (err) {
      report('fetcherr', { url: String(url).slice(0, 120), msg: String(err).slice(0, 120) });
      throw err;
    });
  }

  // Buffered fallback for streaming request bodies with a string URL + init.
  // (Request objects go through bufferedFetch above.)
  function bufferedInit(native, url, init) {
    var body = init.body;
    return new Response(body).arrayBuffer().then(function (buf) {
      if (buf.byteLength > BODY_LIMIT) throw new Error('request body too large');
      var next = {};
      for (var k in init) {
        if (Object.prototype.hasOwnProperty.call(init, k)) next[k] = init[k];
      }
      next.body = buf;
      delete next.duplex;
      return native.call(window, url, next);
    }, function () {
      return native.call(window, url, init);
    }).catch(function (err) {
      report('fetcherr', { url: String(url).slice(0, 120), msg: String(err).slice(0, 120) });
      throw err;
    });
  }

  try {
    var xhrOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var next = relayUrl(url);
      if (next !== url) noteRelay(next);
      var args = Array.prototype.slice.call(arguments);
      args[1] = next;
      var xhr = this;
      xhr.addEventListener('error', function () {
        report('xhrerror', { url: String(next).slice(0, 160) });
      });
      return xhrOpen.apply(this, args);
    };
  } catch (e) {}

  try {
    var nativeFetch = window.fetch;
    if (typeof nativeFetch === 'function') {
      window.fetch = function (input, init) {
        var original = null;
        var nextUrl = '';
        var changed = false;
        try {
          if (typeof input === 'string') {
            nextUrl = relayUrl(input);
            if (nextUrl !== input) { noteRelay(nextUrl); input = nextUrl; changed = true; }
          } else if (input && typeof input === 'object' && input.url) {
            nextUrl = relayUrl(input.url);
            if (nextUrl !== input.url) { noteRelay(nextUrl); original = input; input = nextUrl; changed = true; }
          }
        } catch (e) {}
        if (original) {
          // Request object: preserve method/headers/signal. A body (including a
          // ReadableStream) is buffered so HTTP/1.1 can send it.
          if (original.body) return bufferedFetch(nativeFetch, nextUrl, original);
          try { return nativeFetch.call(this, new Request(nextUrl, original)); } catch (e) {}
        }
        if (changed && init && init.body &&
            typeof init.body.getReader === 'function') {
          return bufferedInit(nativeFetch, nextUrl, init);
        }
        return nativeFetch.call(this, input, init);
      };
    }
  } catch (e) {}

  try {
    var nativeBeacon = navigator.sendBeacon;
    if (typeof nativeBeacon === 'function') {
      navigator.sendBeacon = function (url, data) {
        try { url = relayUrl(url); } catch (e) {}
        return nativeBeacon.call(navigator, url, data);
      };
    }
  } catch (e) {}

  // Capability probe. If EME/Widevine is the reason playback never starts, the
  // boot line will show `secure:false` and/or `eme:false` on the TV.
  function probe() {
    var out = {};
    try { out.secure = !!window.isSecureContext; } catch (e) {}
    try { out.eme = typeof navigator.requestMediaKeySystemAccess === 'function'; } catch (e) {}
    try { out.mse = !!(window.MediaSource || window.ManagedMediaSource); } catch (e) {}
    try {
      var v = document.createElement('video');
      out.h264 = v.canPlayType('video/mp4; codecs="avc1.42E01E"') || 'no';
      out.vp9 = v.canPlayType('video/webm; codecs="vp9"') || 'no';
      out.av1 = v.canPlayType('video/mp4; codecs="av01.0.05M.08"') || 'no';
    } catch (e) {}
    return out;
  }

  // Best-effort fullscreen for a Home-tile launch. It only runs once, after the
  // first remote key/click, so it never fights the app for focus.
  function goFullscreen() {
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(function () {});
      }
    } catch (e) {}
  }
  try {
    window.addEventListener('keydown', goFullscreen, { once: true });
    window.addEventListener('pointerdown', goFullscreen, { once: true });
  } catch (e) {}

  // --- 1. Navigator identity ------------------------------------------------
  function defineGetter(obj, name, getter) {
    try {
      Object.defineProperty(obj, name, { configurable: true, get: getter });
      return true;
    } catch (e) {
      return false;
    }
  }
  if (TT.ua) {
    defineGetter(Navigator.prototype, 'userAgent', function () { return TT.ua; }) ||
      defineGetter(navigator, 'userAgent', function () { return TT.ua; });
    defineGetter(Navigator.prototype, 'appVersion', function () {
      return TT.ua.replace(/^Mozilla\//, '');
    }) || defineGetter(navigator, 'appVersion', function () {
      return TT.ua.replace(/^Mozilla\//, '');
    });
    defineGetter(Navigator.prototype, 'platform', function () {
      return 'Linux arm64-v8a';
    }) || defineGetter(navigator, 'platform', function () {
      return 'Linux arm64-v8a';
    });
  }

  // --- 2. Do not let an old service worker serve a stale shell --------------
  try {
    if (navigator.serviceWorker) {
      if (navigator.serviceWorker.getRegistrations) {
        navigator.serviceWorker.getRegistrations().then(function (regs) {
          (regs || []).forEach(function (reg) {
            try { reg.unregister(); } catch (e) {}
          });
        }).catch(function () {});
      }
      try {
        navigator.serviceWorker.register = function () {
          return Promise.reject(new Error('service worker disabled by leanback proxy'));
        };
      } catch (e) {}
      try {
        Object.defineProperty(ServiceWorkerContainer.prototype, 'register', {
          configurable: true,
          value: function () {
            return Promise.reject(new Error('service worker disabled by leanback proxy'));
          },
        });
      } catch (e) {}
    }
  } catch (e) {}

  // --- 3. Rewrite absolute YouTube API calls back to this origin ------------
  function proxyUrl(raw) {
    try {
      var s = String(raw || '');
      if (!s) return raw;
      var u = new URL(s, location.href);
      if (u.origin === location.origin) return raw;
      var host = u.hostname;
      if (host !== 'youtube.com' && host !== 'www.youtube.com' && host !== 'm.youtube.com') {
        return raw;
      }
      // Static files and media can stay direct. The app shell, feeds, player
      // and player APIs must come back through the proxy so cookies and the
      // injected shim stay on the same origin.
      if (/^\/(?:videoplayback|s\/|img\/|generate_204|favicon\.ico)/.test(u.pathname)) {
        return raw;
      }
      return new URL(u.pathname + u.search + u.hash, location.origin).toString();
    } catch (e) {
      return raw;
    }
  }

  try {
    var origFetch = window.fetch;
    if (origFetch) {
      window.fetch = function (input, init) {
        try {
          if (typeof input === 'string' || input instanceof URL) {
            input = proxyUrl(String(input));
          } else if (typeof Request !== 'undefined' && input instanceof Request) {
            var next = proxyUrl(input.url);
            if (next !== input.url) input = new Request(next, input);
          }
        } catch (e) {}
        return origFetch.call(this, input, init);
      };
    }
  } catch (e) {}

  try {
    var origOpen = XMLHttpRequest.prototype.open;
    XMLHttpRequest.prototype.open = function (method, url) {
      var args = Array.prototype.slice.call(arguments);
      try { args[1] = proxyUrl(String(url)); } catch (e) {}
      return origOpen.apply(this, args);
    };
  } catch (e) {}

  try {
    if (navigator.sendBeacon) {
      var origBeacon = navigator.sendBeacon;
      navigator.sendBeacon = function (url, data) {
        try { url = proxyUrl(String(url)); } catch (e) {}
        return origBeacon.call(this, url, data);
      };
    }
  } catch (e) {}

  // --- 4. InnerTube JSON filters -------------------------------------------
  // Adaptive formats are filtered by codec so the player is not offered a
  // stream this browser cannot decode. In 'auto' mode a codec stays when
  // canPlayType or MediaSource reports it, and unknown codecs stay too. On a
  // 4K panel that leaves VP9/AV1 in the list (1440p/2160p); a browser that
  // only decodes H.264 still gets a clean list. 'force' keeps H.264 only and
  // 'off' leaves the response untouched.
  var codecCaps = null;
  function codecSupport() {
    if (codecCaps) return codecCaps;
    var caps = { h264: true, vp9: true, av1: true };
    try {
      var v = document.createElement('video');
      function ok(type) {
        try {
          if (v.canPlayType(type)) return true;
        } catch (e) {}
        try {
          return !!(window.MediaSource && MediaSource.isTypeSupported(type));
        } catch (e) {}
        return false;
      }
      caps.vp9 = ok('video/webm; codecs="vp9"') ||
        ok('video/mp4; codecs="vp09.00.10.08"') ||
        ok('video/webm; codecs="vp09.00.10.08"');
      caps.av1 = ok('video/mp4; codecs="av01.0.05M.08"') ||
        ok('video/mp4; codecs="av01.0.08M.08"');
    } catch (e) {}
    codecCaps = caps;
    return caps;
  }

  function codecFamily(format) {
    var id = String((format && format.vcodec) || '') + ' ' +
      String((format && format.mimeType) || '');
    if (/avc1|avc3/i.test(id)) return 'h264';
    if (/vp0?9/i.test(id)) return 'vp9';
    if (/av01/i.test(id)) return 'av1';
    return '';
  }

  function filterFormats(streamingData, mode) {
    if (!streamingData || mode === 'off') return;
    var caps = codecSupport();
    var max = 0;
    var kept = {};
    ['formats', 'adaptiveFormats'].forEach(function (key) {
      var list = streamingData[key];
      if (!Array.isArray(list) || !list.length) return;
      var keep = [];
      var keptVideo = 0;
      for (var i = 0; i < list.length; i++) {
        var f = list[i] || {};
        var mime = String(f.mimeType || '');
        if (!/^video\//i.test(mime)) { keep.push(f); continue; }
        var family = codecFamily(f);
        var allowed = family
          ? (mode === 'force' ? family === 'h264' : caps[family] !== false)
          : true;
        if (allowed) {
          keep.push(f);
          keptVideo++;
          kept[family || 'other'] = 1;
          if (f.height > max) max = f.height;
        }
      }
      // Never empty a list: if nothing looks usable, let the player fall back.
      if (keptVideo) streamingData[key] = keep;
    });
    if (TT.mode === 'tv') {
      var vid = TT.videoId || '?';
      if (!TT.formatLog) TT.formatLog = {};
      if (!TT.formatLog[vid]) {
        TT.formatLog[vid] = 1;
        report('formats', {
          mode: mode,
          max: max,
          codecs: Object.keys(kept).join('+')
        });
      }
    }
  }

  function stripAdSlots(node, depth) {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (Array.isArray(node)) {
      for (var i = node.length - 1; i >= 0; i--) {
        var item = node[i];
        if (item && (item.adSlotRenderer || item.adPlacements)) {
          node.splice(i, 1);
          continue;
        }
        stripAdSlots(item, depth + 1);
      }
      return;
    }
    for (var key in node) {
      if (!Object.prototype.hasOwnProperty.call(node, key)) continue;
      if (key === 'adPlacements' || key === 'adSlots') {
        if (Array.isArray(node[key]) && node[key].length) {
          report('ads', { n: node[key].length, key: key });
        }
        node[key] = [];
        continue;
      }
      if (key === 'playerAds') { node[key] = false; continue; }
      stripAdSlots(node[key], depth + 1);
    }
  }

  function clean(value) {
    if (!value || typeof value !== 'object') return;
    try {
      if (value.adPlacements) value.adPlacements = [];
      if (value.playerAds) value.playerAds = false;
      if (value.adSlots) value.adSlots = [];
      if (value.paidContentOverlay) value.paidContentOverlay = null;
      if (value.videoDetails && value.videoDetails.videoId) {
        TT.videoId = String(value.videoDetails.videoId);
      }
      if (value.playerResponse && value.playerResponse.videoDetails) {
        TT.videoId = String(value.playerResponse.videoDetails.videoId);
      }
      if (TT.avc) {
        filterFormats(value.streamingData, TT.avcMode);
        if (value.playerResponse) {
          filterFormats(value.playerResponse.streamingData, TT.avcMode);
        }
      }
      stripAdSlots(value, 0);
    } catch (e) {}
  }

  try {
    var origParse = JSON.parse;
    JSON.parse = function (text, reviver) {
      var value = origParse.call(this, text, reviver);
      try {
        var s = typeof text === 'string' ? text : '';
        if (value && typeof value === 'object' && s && (
          s.indexOf('adPlacements') >= 0 ||
          s.indexOf('adSlots') >= 0 ||
          s.indexOf('playerAds') >= 0 ||
          s.indexOf('videoDetails') >= 0 ||
          s.indexOf('streamingData') >= 0
        )) {
          clean(value);
        }
      } catch (e) {}
      return value;
    };
  } catch (e) {}

  // --- 5. SponsorBlock ------------------------------------------------------
  function loadSponsorSegments() {
    var id = idFromUrl() || TT.videoId;
    if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id)) return;
    if (SB.id === id) return;
    SB.id = id;
    SB.segments = [];
    SB.skipped = {};
    fetch('/__tt/sb?id=' + encodeURIComponent(id), { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : []; })
      .then(function (rows) {
        if (SB.id !== id) return;
        SB.segments = Array.isArray(rows) ? rows : [];
        if (SB.segments.length) {
          report('sponsor-segments', { n: SB.segments.length });
        }
      })
      .catch(function () {});
  }

  function toast(message) {
    try {
      if (!document.body) return;
      var el = document.createElement('div');
      el.textContent = message;
      el.style.cssText = 'position:fixed;right:2vw;bottom:8vh;z-index:2147483647;' +
        'background:rgba(0,0,0,.82);color:#fff;font:500 22px Roboto,sans-serif;' +
        'padding:10px 16px;border-radius:6px;pointer-events:none;' +
        'transition:opacity .35s;max-width:38vw;';
      document.body.appendChild(el);
      setTimeout(function () {
        el.style.opacity = '0';
        setTimeout(function () { el.remove(); }, 450);
      }, 2600);
    } catch (e) {}
  }

  function skipSponsor() {
    if (!SB.segments.length) return;
    var v = watchedVideo || document.querySelector('video');
    if (!v || v.seeking || v.paused || v.readyState < 2) return;
    var t = v.currentTime || 0;

    Object.keys(SB.skipped).forEach(function (key) {
      var span = SB.skipped[key];
      if (span && (t < span.from - 1 || t > span.to + 1)) delete SB.skipped[key];
    });

    for (var i = 0; i < SB.segments.length; i++) {
      var s = SB.segments[i];
      if (!s || !s.segment) continue;
      if (s.actionType && s.actionType !== 'skip') continue;
      if (s.category && SB_CATEGORIES.indexOf(s.category) < 0) continue;
      var from = Number(s.segment[0]);
      var to = Number(s.segment[1]);
      if (!isFinite(from) || !isFinite(to) || !(to > from)) continue;
      if (t < from - 0.15 || t >= to) continue;
      var key = s.UUID || (from + '-' + to);
      if (SB.skipped[key]) continue;
      var dest = to + 0.05;
      if (isFinite(v.duration) && v.duration > 0) {
        dest = Math.min(dest, Math.max(0, v.duration - 0.2));
      }
      SB.skipped[key] = { from: from, to: dest };
      try { v.currentTime = dest; } catch (e) {}
      var label = s.category || 'segment';
      toast('Skipped ' + label + ' \u00b7 SponsorBlock');
      report('sponsor-skip', { cat: label, from: Math.round(from), to: Math.round(dest) });
      break;
    }
  }

  // --- 5b. DOM ad cleanup (backup to the JSON/InnerTube stripping) ----------
  function injectAdCss() {
    try {
      if (document.getElementById('__tt_adcss')) return;
      var st = document.createElement('style');
      st.id = '__tt_adcss';
      st.textContent = '#player-ads,#masthead-ad,ytd-ad-slot-renderer,' +
        'ytd-display-ad-renderer,ytd-promoted-sparkles-web-renderer,' +
        'ytd-promoted-sparkles-text-search-renderer,' +
        'ytd-in-feed-ad-layout-renderer,ytm-promoted-sparkles-web-renderer,' +
        '.ytp-ad-overlay-container,.ytp-ad-image-overlay,.ytp-ad-text-overlay' +
        '{display:none!important;visibility:hidden!important}';
      (document.head || document.documentElement).appendChild(st);
    } catch (e) {}
  }

  // The Leanback shell draws a red diagnostic watermark at the bottom-left
  // ("NO DEBUG ACCESS ... Cookie storage: NEW ...") when its debug service is
  // unreachable. It is not an error the viewer can act on.
  function hideTvChrome() {
    if (TT.mode !== 'tv') return;
    try {
      if (document.getElementById('__tt_tvcss')) return;
      var st = document.createElement('style');
      st.id = '__tt_tvcss';
      st.textContent = 'yt-debug-watermark,.yt-debug-watermark' +
        '{display:none!important;visibility:hidden!important}';
      (document.head || document.documentElement).appendChild(st);
    } catch (e) {}
  }

  // --- 5c. TV remote back ------------------------------------------------
  // On the TV the shell treats the remote's back key as "show/hide the player
  // HUD" and never leaves a playing video. Outside the player it only maps
  // Escape, while VIDAA sends 461/GoBack, so channel/browse pages never go
  // back. Catch the TV back key before the shell does, replay the shell's own
  // back action, and drive the video exit ourselves. The set of codes/keys
  // comes from what VIDAA (and similar) browsers send.
  var TV_BACK_CODES = { 4: 1, 8: 1, 27: 1, 166: 1, 461: 1, 10009: 1 };
  var TV_BACK_NAMES = /^(?:esc|escape|back|goback|browserback|backspace)$/i;
  var tvBackBusy = 0;
  var tvForceExit = 0;
  var tvStuckCount = 0;
  var tvKeySeen = {};

  // Which dismissible layer is on top right now: a menu opened from the HUD
  // (settings, description, channel, comments), the HUD itself, or nothing.
  function tvLayerNow() {
    if (tvNestedVisible()) return 'menu';
    if (tvHudVisible()) return 'hud';
    return '';
  }

  // True when focus is on the player surface itself. Related-video tiles,
  // comments and the rest of the watch page are "inner" areas: back should
  // return to the player from there, not leave the video.
  function tvPlayerFocused() {
    var a = document.activeElement;
    if (!a || a === document.body || a === document.documentElement) return false;
    var tag = String(a.tagName || '').toLowerCase();
    // `ytlr-watch-default` is the player's own focus stop, but it also wraps
    // the related-video shelves in this shell, so match the element itself and
    // the real player subtree only.
    if (tag === 'video' || tag === 'ytlr-player' || tag === 'ytlr-watch-default') {
      return true;
    }
    try {
      return !!(a.closest && a.closest('ytlr-player'));
    } catch (e) { return false; }
  }

  function tvInnerFocus() {
    var a = document.activeElement;
    if (!a || tvPlayerFocused()) return false;
    try {
      return !!(a.closest && a.closest('ytlr-watch-page'));
    } catch (e) { return false; }
  }

  function isWatchRoute() {
    return /#\/watch(?:\?|$)/.test(location.href) ||
      /[?&]v=[A-Za-z0-9_-]{11}/.test(location.hash);
  }

  function isTvBackKey(e) {
    var code = (e && (e.keyCode || e.which)) || 0;
    if (TV_BACK_CODES[code]) return true;
    return TV_BACK_NAMES.test(String((e && e.key) || ''));
  }

  function watchVisible() {
    try {
      var el = document.querySelector('ytlr-watch-page');
      if (!el) return false;
      var r = el.getBoundingClientRect();
      if (r.height < 2) return false;
      var cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' &&
        +cs.opacity > 0.05;
    } catch (e) { return false; }
  }

  // The HUD is the player's overlay (title/channel block) that any key press
  // brings up. While it is on screen, back should only dismiss it; the next
  // press then leaves the video. Detecting it lets the shell handle that first
  // press itself instead of forcing a reload.
  function tvHudVisible() {
    try {
      var el = document.querySelector('ytlr-watch-metadata');
      if (!el) return false;
      var r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 12) return false;
      var cs = getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' &&
        +cs.opacity > 0.05;
    } catch (e) { return false; }
  }

  // Menus that open from the player HUD (settings, description, channel,
  // comments) are their own layer: back must close them, not the video.
  function tvNestedVisible() {
    var sel = '[role="dialog"],[role="menu"],[role="menuitem"],[aria-modal="true"],' +
      'ytlr-menu-item,ytlr-sidesheet-item,' +
      'ytlr-overlay-panel-header-renderer,' +
      'ytlr-overlay-panel-renderer,' +
      'ytlr-overlay-section-renderer,' +
      'ytlr-structured-description-content-renderer,' +
      'ytlr-surface-dialog-renderer,ytlr-select-dialog-renderer,' +
      'ytlr-action-sheet-dialog-renderer,ytlr-playback-settings-overlay-renderer,' +
      'ytlr-dropdown-renderer,ytlr-settings-list-renderer';
    try {
      var els = document.querySelectorAll(sel);
      for (var i = 0; i < els.length; i++) {
        var el = els[i];
        var r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) continue;
        var cs = getComputedStyle(el);
        if (cs.display === 'none' || cs.visibility === 'hidden' ||
            +cs.opacity < 0.06) continue;
        return true;
      }
    } catch (e) {}
    return false;
  }

  // The shell's own back action is what knows how to restore the previous
  // screen; replay it as Escape.
  function replayBack() {
    try {
      var target = document.activeElement || document.body;
      var evt = new KeyboardEvent('keydown', {
        key: 'Escape', code: 'Escape', keyCode: 27, which: 27,
        bubbles: true, cancelable: true
      });
      try {
        Object.defineProperty(evt, 'keyCode', { get: function () { return 27; } });
        Object.defineProperty(evt, 'which', { get: function () { return 27; } });
      } catch (e) {}
      target.dispatchEvent(evt);
    } catch (e) {}
  }

  // If replaying back does not leave the video, reset the URL and reload: on
  // some TV browsers a history change alone leaves the old watch view on
  // screen. The reload is a last resort, never the first press.
  function exitWatch() {
    replayBack();
    setTimeout(function () {
      if (!isWatchRoute() && !watchVisible()) return;
      // A missed overlay (e.g. resolution/settings) can consume the back
      // press while leaving us on the watch route. If an overlay is visible
      // now, or focus moved into watch-page chrome (not the player), treat it
      // as a handled dismiss and do not exit the video.
      if (tvNestedVisible()) { tvForceExit = 0; return; }
      if (!tvForceExit && tvInnerFocus()) { tvForceExit = 0; return; }
      try { location.hash = '#/'; } catch (e) {}
      try {
        location.reload();
      } catch (e) {
        try { location.href = location.pathname + '?exit=1#/'; } catch (e2) {}
      }
    }, 1600);
  }

  function tvBack(e) {
    if (TT.mode !== 'tv' || tvBackBusy) return;
    if (!isTvBackKey(e)) return;
    var code = (e.keyCode || e.which) || 0;
    var key = String(e.key || '').slice(0, 16);
    // Outside the player the shell only sees back as its own key (Escape) and
    // VIDAA sends 461/GoBack, so a channel page or any browse sub-page traps
    // the viewer: the unhandled key never reaches the shell's back action.
    // Replay the shell's own back key. Escape/Backspace are already understood
    // natively, so leave those alone to avoid handling them twice.
    if (!isWatchRoute()) {
      if (code === 8 || code === 27) return;
      try {
        e.preventDefault();
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      } catch (err) {}
      tvKeySeen[code] = 1;
      // An overlay opened on top of a browse page (dialog, menu) closes first.
      if (tvNestedVisible()) {
        report('tvback-page-menu', { code: code, key: key, href: location.hash });
        tvBackBusy = 1;
        replayBack();
        setTimeout(function () { tvBackBusy = 0; }, 900);
        return;
      }
      report('tvback-page', { code: code, key: key, href: location.hash });
      tvBackBusy = 1;
      var before = location.href;
      // Let the shell's own back action try first: it knows about in-app panels
      // and tab levels. It is a no-op on plain browse screens in the web build
      // (the TV key is Escape there, which the app does not route), so if the
      // route did not move, pop the hash-entry stack instead.
      replayBack();
      setTimeout(function () {
        if (location.href !== before) {
          tvBackBusy = 0;
          return;
        }
        try { history.back(); } catch (e2) {}
        setTimeout(function () {
          tvBackBusy = 0;
          // A view that has no own back target (channel root reached by a deep
          // link) would otherwise stay stuck. Falling back to home is better
          // than trapping the viewer outside the player.
          if (location.href === before && location.hash !== '#/') {
            try { location.hash = '#/'; } catch (e3) {}
          }
        }, 900);
      }, 700);
      return;
    }
    // A menu/panel opened from the player, or the HUD itself, is the top layer.
    // Back dismisses that layer only; the next press then leaves the video.
    var layer = tvLayerNow();
    if (!tvForceExit && layer) {
      try {
        e.preventDefault();
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      } catch (err) {}
      report(layer === 'menu' ? 'tvback-menu' : 'tvback-hud',
        { code: code, key: key });
      tvKeySeen[code] = 1;
      tvBackBusy = 1;
      setTimeout(function () { tvBackBusy = 0; }, 1200);
      replayBack();
      setTimeout(function () {
        // Only a layer that refused to close should force the next press to
        // exit. Going from a menu back to the HUD is normal, not stuck.
        tvForceExit = tvLayerNow() === layer ? 1 : 0;
      }, 1000);
      return;
    }
    // Related videos, comments and other watch-page sections are one level in
    // from the player. Back returns to the player; only a press with the player
    // focused leaves the video.
    if (!tvForceExit && tvInnerFocus()) {
      try {
        e.preventDefault();
        e.stopPropagation();
        if (e.stopImmediatePropagation) e.stopImmediatePropagation();
      } catch (err) {}
      report('tvback-inner', { code: code, key: key });
      tvKeySeen[code] = 1;
      tvBackBusy = 1;
      setTimeout(function () { tvBackBusy = 0; }, 1200);
      replayBack();
      setTimeout(function () {
        tvForceExit = tvInnerFocus() ? 1 : 0;
      }, 1000);
      return;
    }
    try {
      e.preventDefault();
      e.stopPropagation();
      if (e.stopImmediatePropagation) e.stopImmediatePropagation();
    } catch (err) {}
    report('tvback', { code: code, key: key });
    tvKeySeen[code] = 1;
    tvForceExit = 0;
    tvBackBusy = 1;
    setTimeout(function () { tvBackBusy = 0; }, 1500);
    exitWatch();
  }

  // Any other non-navigation key is reported once so an unknown TV back code
  // shows up in the proxy log instead of failing silently.
  function tvKeyProbe(e) {
    if (TT.mode !== 'tv') return;
    var code = (e.keyCode || e.which) || 0;
    if (!code || TV_BACK_CODES[code]) return;
    if (code >= 37 && code <= 40) return;             // arrows
    if (code === 9 || code === 13 || code === 32) return; // tab/ok/space
    if ((code >= 48 && code <= 90) ||
        (code >= 96 && code <= 105)) return;          // letters/digits
    if (tvKeySeen[code] && Date.now() - tvKeySeen[code] < 5000) return;
    tvKeySeen[code] = Date.now();
    report('tvkey', { code: code, key: String(e.key || '').slice(0, 16) });
  }

  if (TT.mode === 'tv') {
    window.addEventListener('keydown', tvBack, true);
    window.addEventListener('keydown', tvKeyProbe, true);
    // A platform that turns back into history navigation lands here instead.
    // Some TV browsers change the URL but leave the old watch view painted;
    // if that happens, make the exit real. Wait for the shell to settle:
    // closing a settings/resolution overlay can leave the watch DOM visible
    // briefly, and a normal dismiss must not trigger a reload.
    window.addEventListener('popstate', function () {
      report('tvpop', { href: String(location.href).slice(0, 140) });
      var tries = 0;
      (function checkStale() {
        setTimeout(function () {
          if (isWatchRoute() || !watchVisible()) return;
          if (++tries < 4) { checkStale(); return; }
          report('tvstale', { href: String(location.href).slice(0, 140) });
          // Reload the route the back navigation landed on; forcing home would
          // throw away the screen the viewer returned to (channel, results...).
          try { location.reload(); } catch (e) {}
        }, 2000);
      })();
    });
  }

  function skipDomAd() {
    try {
      var player = document.querySelector('.html5-video-player');
      var showing = player && player.classList &&
        player.classList.contains('ad-showing');
      if (!showing) return;
      var btn = document.querySelector('.ytp-ad-skip-button,' +
        '.ytp-ad-skip-button-modern,.ytp-skip-ad-button');
      if (btn) {
        btn.click();
        report('ad-skip', { how: 'button' });
        return;
      }
      var v = watchedVideo || document.querySelector('video');
      if (v && isFinite(v.duration) && v.duration > 0) {
        try { v.currentTime = v.duration; } catch (e) {}
        report('ad-skip', { how: 'seek', dur: Math.round(v.duration) });
      }
    } catch (e) {}
  }

  // --- 6. Diagnostics and playback watch -----------------------------------
  function watchVideo() {
    var v = null;
    try { v = document.querySelector('video'); } catch (e) {}
    if (!v || v === watchedVideo) return;
    watchedVideo = v;
    report('video', {
      duration: isFinite(v.duration) ? Math.round(v.duration) : 0,
      rs: v.readyState,
      ns: v.networkState,
    });
    v.addEventListener('loadedmetadata', function () {
      report('metadata', {
        duration: isFinite(v.duration) ? Math.round(v.duration) : 0,
        w: v.videoWidth || 0,
        h: v.videoHeight || 0,
      });
    });
    v.addEventListener('playing', function () {
      report('playing', { t: Math.round(v.currentTime || 0), h: v.videoHeight || 0 });
    });
    v.addEventListener('waiting', function () {
      if (Date.now() - lastWaiting < 10000) return;
      lastWaiting = Date.now();
      report('waiting', {
        t: Math.round(v.currentTime || 0),
        rs: v.readyState,
        ns: v.networkState,
        h: v.videoHeight || 0,
      });
    });
    v.addEventListener('stalled', function () {
      if (Date.now() - lastStalled < 10000) return;
      lastStalled = Date.now();
      report('stalled', {
        t: Math.round(v.currentTime || 0),
        rs: v.readyState,
        ns: v.networkState,
      });
    });
    v.addEventListener('error', function () {
      report('videoerror', {
        code: v.error && v.error.code || 0,
        msg: String(v.error && v.error.message || '').slice(0, 160),
      });
    });
    v.addEventListener('encrypted', function (e) {
      report('encrypted', { init: String(e.initDataType || '') });
    });
  }

  // YouTube's own error card ("Something went wrong") is not a <video> error,
  // so report its text separately. This is what distinguishes a player/API
  // failure from a stalled media element.
  function checkErrorUi() {
    try {
      var el = document.querySelector('.ytp-error-content, .ytp-error');
      if (!el) { lastErrorUi = ''; return; }
      var msg = String(el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240);
      if (!msg || msg === lastErrorUi) return;
      lastErrorUi = msg;
      var v = watchedVideo || document.querySelector('video');
      report('tverrorui', {
        msg: msg,
        t: v ? Math.round(v.currentTime || 0) : 0,
        rs: v ? v.readyState : 0,
        ns: v ? v.networkState : 0,
        h: v ? (v.videoHeight || 0) : 0,
      });
    } catch (e) {}
  }

  // Player state changes show pause/buffer/ended transitions that the media
  // element events miss (e.g. YouTube pausing itself).
  function checkPlayerState() {
    try {
      var p = document.getElementById('movie_player');
      if (!p || typeof p.getPlayerState !== 'function') return;
      var s = p.getPlayerState();
      if (s === lastPlayerState) return;
      lastPlayerState = s;
      var v = watchedVideo || document.querySelector('video');
      report('state', {
        s: s,
        t: v ? Math.round(v.currentTime || 0) : 0,
        rs: v ? v.readyState : 0,
        ns: v ? v.networkState : 0,
      });
    } catch (e) {}
  }

  function describe(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try {
      if (value && typeof value.message === 'string') {
        var out = value.message;
        if (value.name && value.name !== 'Error') out = value.name + ': ' + out;
        if (value.status) out += ' status=' + value.status;
        if (value.code) out += ' code=' + value.code;
        return out;
      }
      return JSON.stringify(value);
    } catch (e) {
      try { return String(value); } catch (e2) { return '[unserializable]'; }
    }
  }

  window.addEventListener('error', function (e) {
    var detail = (e && e.error) ? describe(e.error) : String(e && e.message || '');
    report('error', {
      msg: detail.slice(0, 300),
      src: String((e && e.filename) || '').slice(0, 120),
      line: (e && e.lineno) || 0,
    });
  });
  window.addEventListener('unhandledrejection', function (e) {
    report('rejection', { msg: describe(e && e.reason).slice(0, 300) });
  });

  setInterval(function () {
    injectAdCss();
    hideTvChrome();
    watchVideo();
    loadSponsorSegments();
    skipSponsor();
    skipDomAd();
    checkErrorUi();
    checkPlayerState();
  }, 500);

  try {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', injectAdCss, { once: true });
      document.addEventListener('DOMContentLoaded', hideTvChrome, { once: true });
    } else {
      injectAdCss();
      hideTvChrome();
    }
  } catch (e) {}

  var boot = {
    v: TT.version,
    mode: TT.mode,
    avc: TT.avcMode,
    ua: TT.ua ? 'spoof' : 'native',
    relay: TT.mediaRelay
  };
  var caps = probe();
  for (var cap in caps) {
    if (Object.prototype.hasOwnProperty.call(caps, cap)) boot[cap] = caps[cap];
  }
  report('boot', boot);

  // History and resume points are account features. `ytcfg` is created by the
  // shell's own bundle, after this shim, so report the session once it exists.
  // A "history is not updating" report can then be read as "signed out" rather
  // than a proxy bug: watch-time beacons are forwarded either way.
  var acctTries = 0;
  (function reportAccount() {
    try {
      if (window.ytcfg && typeof window.ytcfg.get === 'function') {
        var sess = window.ytcfg.get('SESSION_INDEX');
        var login = window.ytcfg.get('LOGGED_IN');
        var dsi = window.ytcfg.get('DELEGATED_SESSION_ID');
        var pageCl = window.ytcfg.get('PAGE_CL');
        report('acct', {
          login: login === true || login === 'true' || login === 1,
          loginRaw: login === undefined ? 'undefined' : JSON.stringify(login).slice(0, 20),
          session: sess === undefined ? null : sess,
          delegated: dsi ? 'yes' : 'no',
          pageCl: pageCl ? 1 : 0
        });
        return;
      }
    } catch (e) {}
    if (++acctTries < 10) setTimeout(reportAccount, 1500);
  })();
})();
