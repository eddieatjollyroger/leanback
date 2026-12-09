/* Leanback proxy client shim.
 *
 * Runs before the YouTube TV app shell. It does four things:
 *   1. makes the TV look like the Cobalt client the server fetched,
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
  TT.version = '0.1.0';
  TT.avc = window.__TT_AVC__ !== false;
  TT.ua = window.__TT_UA__ || '';
  TT.videoId = '';

  var SB_CATEGORIES = ['sponsor', 'selfpromo', 'interaction', 'intro', 'outro',
    'preview', 'hook', 'exclusive_access'];
  var SB = { id: '', segments: [], skipped: {} };
  var watchedVideo = null;
  var lastWaiting = 0;
  var lastStalled = 0;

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
  function forceAvc(streamingData) {
    if (!streamingData) return;
    ['formats', 'adaptiveFormats'].forEach(function (key) {
      var list = streamingData[key];
      if (!Array.isArray(list)) return;
      var hasAvcVideo = false;
      var keep = [];
      for (var i = 0; i < list.length; i++) {
        var f = list[i] || {};
        var mime = String(f.mimeType || '');
        var codec = String(f.vcodec || '');
        if (/^audio\//i.test(mime)) { keep.push(f); continue; }
        if (/^video\//i.test(mime)) {
          if (/codecs\s*=\s*"?avc1/i.test(mime) || /^avc1/i.test(codec)) {
            keep.push(f);
            hasAvcVideo = true;
          }
          continue;
        }
        keep.push(f);
      }
      if (hasAvcVideo) streamingData[key] = keep;
    });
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
        forceAvc(value.streamingData);
        if (value.playerResponse) forceAvc(value.playerResponse.streamingData);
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
  }

  window.addEventListener('error', function (e) {
    report('error', {
      msg: String(e.message || '').slice(0, 200),
      src: String(e.filename || '').slice(0, 120),
      line: e.lineno || 0,
    });
  });
  window.addEventListener('unhandledrejection', function (e) {
    var reason = e && e.reason;
    report('rejection', {
      msg: String((reason && reason.message) || reason || '').slice(0, 200),
    });
  });

  setInterval(function () {
    watchVideo();
    loadSponsorSegments();
    skipSponsor();
  }, 500);

  report('boot', { avc: TT.avc, ua: TT.ua ? 'cobalt' : 'native' });
})();
