#!/usr/bin/env node
// YouTube web proxy for VIDAA: serve www.youtube.com through this origin,
// strip CSP, and inject a small compatibility/ad-filter script before the app
// boots.
//
// The web player's adaptive formats are UMP-only (no plain media URLs), and the
// browser cannot call googlevideo cross-origin. The shim therefore rewrites
// those requests to /__tt/gv/, and this server relays the bytes (HTTP/1.1
// accepts the UMP protocol). The proxy only forwards to the configured
// youtube.com plus the media-host allowlist below; it is not an open proxy.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import * as auth from './auth.js';
import { mirrorStatsBeacon, syncStatus } from './watch-sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8500);
const BIND = process.env.BIND || '0.0.0.0';
const UPSTREAM = new URL(process.env.UPSTREAM || 'https://www.youtube.com');
const TLS_KEY = process.env.TLS_KEY || '';
const TLS_CERT = process.env.TLS_CERT || '';
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN || '';
const HTTPS_ORIGIN = Boolean(TLS_KEY && TLS_CERT) ||
  /^https:/i.test(PUBLIC_ORIGIN);
// Web YouTube is reverse-proxied: the client's own browser UA is forwarded by
// default so YouTube serves the app the device expects. Set UPSTREAM_UA (or
// SPOOF_UA=1) only to force a specific UA.
const SPOOF_UA = process.env.SPOOF_UA === '1' || Boolean(process.env.UPSTREAM_UA);
// YouTube serves the 10-foot Leanback app at /tv only to TV user agents. A
// desktop/Chrome UA gets a "install the official app" page that then leaves
// the proxy. Requests belonging to the /tv UI therefore use this UA. The
// desktop web UI at / keeps the device's real UA. Set TV_UA='' to disable.
const TV_UA = process.env.TV_UA === undefined
  ? 'Mozilla/5.0 (Linux; Android 9; SHIELD Android TV) AppleWebKit/537.36 ' +
    '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
  : process.env.TV_UA;
const REWRITE_SECURE_COOKIES = process.env.REWRITE_SECURE_COOKIES !== '0';
const SPOOF_UA_VALUE = process.env.UPSTREAM_UA ||
  'Mozilla/5.0 (Linux arm64-v8a; Android 10) Cobalt/25.lts.30.1034958-gold ' +
  '(unlike Gecko) v8/8.8.278.17-jit gles Starboard/15, ' +
  'Sony_ATV_sdm845_13140765/52.1.C.0.268 (KDDI, SOV38) ' +
  'com.google.android.youtube.tv/5.30.301';
// Adaptive-video codec policy for the player response:
//   auto  (default) keep every codec the browser says it can play; on a 4K
//         panel this keeps VP9/AV1, so 1440p/2160p stay available
//   force keep H.264 only (the old behavior; reliable but caps at 1080p)
//   off   do not touch the format list at all
// FORCE_AVC accepts 1/force, 0/off or auto. The TV can override per page with
// ?tt_avc=1, ?tt_avc=0 or ?tt_avc=auto.
const AVC_MODE = (() => {
  const v = String(process.env.FORCE_AVC || '').trim().toLowerCase();
  if (v === '1' || v === 'force' || v === 'true') return 'force';
  if (v === '0' || v === 'off' || v === 'false') return 'off';
  return 'auto';
})();
const DEFAULT_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
const INJECT_FILE = path.join(__dirname, 'public', 'inject.js');
const MANIFEST_FILE = path.join(__dirname, 'public', 'manifest.webmanifest');
const TILE_INSTALL_FILE = path.join(__dirname, 'public', 'tile-install.html');
const PID_FILE = process.env.PID_FILE || '';
const HTML_LIMIT = 16 * 1024 * 1024;
const CSS_LIMIT = 8 * 1024 * 1024;
const LOG_LIMIT = 16 * 1024;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 32 });

const SB_CATEGORIES = [
  'sponsor', 'selfpromo', 'interaction', 'intro', 'outro',
  'preview', 'hook', 'exclusive_access',
];
const SB_TTL = 10 * 60 * 1000;
const sbCache = new Map();

const DROP_HEADERS = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
  'x-frame-options',
  'strict-transport-security',
  'cross-origin-opener-policy',
  'cross-origin-opener-policy-report-only',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'permissions-policy',
  'report-to',
  'reporting-endpoints',
  'alt-svc',
  'expect-ct',
  'public-key-pins',
  'public-key-pins-report-only',
  'origin-trial',
  'p3p',
  'accept-ch',
  'critical-ch',
]);

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

// Printable preview of a short protobuf/error body for diagnostics. Binary
// bytes become '.', but field names and messages stay readable.
function asciiPreview(buf) {
  return buf.toString('latin1').replace(/[^\x20-\x7e]/g, '.').slice(0, 400);
}

function json(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': body.length,
  });
  res.end(body);
}

function text(res, status, body) {
  const buf = Buffer.from(String(body));
  res.writeHead(status, {
    'content-type': 'text/plain; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': buf.length,
  });
  res.end(buf);
}

function decodeBody(buf, encoding) {
  let out = buf;
  const enc = String(encoding || '').toLowerCase().trim();
  if (!enc) return out;
  const parts = enc.split(',').map((s) => s.trim()).filter(Boolean).reverse();
  for (const part of parts) {
    if (part === 'br') out = zlib.brotliDecompressSync(out);
    else if (part === 'gzip' || part === 'x-gzip') out = zlib.gunzipSync(out);
    else if (part === 'deflate') out = zlib.inflateSync(out);
    else return buf;
  }
  return out;
}

function collect(stream, limit, cb) {
  const chunks = [];
  let size = 0;
  let done = false;
  stream.on('data', (chunk) => {
    if (done) return;
    size += chunk.length;
    if (size > limit) {
      done = true;
      stream.destroy();
      cb(new Error('response too large'));
      return;
    }
    chunks.push(chunk);
  });
  stream.on('end', () => {
    if (done) return;
    done = true;
    cb(null, Buffer.concat(chunks));
  });
  stream.on('error', (err) => {
    if (done) return;
    done = true;
    cb(err);
  });
}

function rewriteSetCookie(value) {
  let out = String(value).replace(/;\s*Domain=[^;]*/ig, '');
  if (!HTTPS_ORIGIN) {
    // A plain-HTTP origin cannot store __Secure-/__Host- cookies. Keep the
    // value under a local name and put the real name back on the upstream
    // request. This is a LAN-only workaround so the TV-code sign-in flow has
    // a chance to work without a certificate.
    if (REWRITE_SECURE_COOKIES) {
      const name = out.split('=')[0].trim();
      if (/^__Secure-/i.test(name)) out = 'TT_Secure-' + out.slice(9);
      else if (/^__Host-/i.test(name)) out = 'TT_Host-' + out.slice(7);
    } else {
      const name = out.split('=')[0].trim();
      if (/^(__Secure-|__Host-)/i.test(name)) return null;
    }
    out = out.replace(/;\s*Secure/ig, '');
  }
  out = out.replace(/;\s*SameSite=None/ig, '; SameSite=Lax');
  out = out.replace(/;\s*Partitioned/ig, '');
  return out;
}

function upstreamCookieHeader(value) {
  // TT_UI is local to the proxy: it selects the upstream UA for /tv vs /.
  // Never leak it to YouTube.
  const parts = String(value || '').split(/;\s*/)
    .filter((p) => p && !/^TT_UI=/i.test(p));
  let out = parts.join('; ');
  if (HTTPS_ORIGIN || !REWRITE_SECURE_COOKIES) return out;
  return out
    .replace(/(^|;\s*)TT_Secure-([^=]+)=/g, '$1__Secure-$2=')
    .replace(/(^|;\s*)TT_Host-([^=]+)=/g, '$1__Host-$2=');
}

function uiCookie(pathname) {
  return /^\/tv(?:$|\/)/.test(pathname)
    ? 'TT_UI=tv; Path=/; SameSite=Lax'
    : 'TT_UI=web; Path=/; SameSite=Lax';
}

function rewriteLocation(value) {
  try {
    const loc = new URL(String(value), UPSTREAM);
    // initplayback answers with a 302 to a *.googlevideo.com URL. Send the
    // follow-up back through the relay instead of letting the browser hit a
    // host that does not allow this origin.
    if (isAllowedGvHost(loc.hostname)) {
      return GV_PREFIX + loc.host + loc.pathname + loc.search + loc.hash;
    }
    if (loc.hostname === UPSTREAM.hostname ||
        loc.hostname === 'youtube.com' ||
        loc.hostname === 'www.youtube.com' ||
        loc.hostname === 'm.youtube.com') {
      return loc.pathname + loc.search + loc.hash;
    }
  } catch (e) {
    // Keep an unparsable Location header as-is.
  }
  return value;
}

function cleanHeaders(src) {
  const out = {};
  for (const [key, value] of Object.entries(src)) {
    const lk = key.toLowerCase();
    if (lk === 'set-cookie' || lk === 'location') continue;
    if (DROP_HEADERS.has(lk)) continue;
    out[lk] = value;
  }
  const cookies = src['set-cookie'];
  if (cookies) {
    const rewritten = (Array.isArray(cookies) ? cookies : [cookies])
      .map(rewriteSetCookie)
      .filter(Boolean);
    if (rewritten.length) out['set-cookie'] = rewritten;
  }
  if (src.location) out.location = rewriteLocation(src.location);
  return out;
}

function isAdRendererKey(key) {
  return key === 'adSlotRenderer' ||
    key === 'displayAdRenderer' ||
    key === 'inFeedAdLayoutRenderer' ||
    key === 'compactPromotedItemRenderer' ||
    /^ad[A-Z].*Renderer$/.test(key) ||
    /^promotedSparkles.*Renderer$/.test(key);
}

// Remove ad surfaces from an InnerTube JSON tree in place. Returns how many ad
// surfaces were cleared. Applied server-side because the web app parses many
// responses with native code paths that a client-side JSON.parse shim never
// sees. It is intentionally conservative: only well-known ad keys and whole
// array items that consist solely of an ad renderer are touched.
function stripInnerTubeAds(value) {
  let removed = 0;
  const seen = new Set();
  function walk(node, depth) {
    if (!node || typeof node !== 'object' || depth > 40) return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const item = node[i];
        if (item && typeof item === 'object' && !Array.isArray(item)) {
          const keys = Object.keys(item);
          if (keys.length && keys.every((k) =>
            isAdRendererKey(k) || k === 'trackingParams' || k === 'clickTrackingParams')) {
            node.splice(i, 1);
            removed++;
            continue;
          }
        }
        walk(item, depth + 1);
      }
      return;
    }
    for (const key of Object.keys(node)) {
      if (key === 'adPlacements' || key === 'adSlots') {
        if (Array.isArray(node[key]) && node[key].length) removed += node[key].length;
        if (Array.isArray(node[key]) || node[key]) node[key] = [];
        continue;
      }
      if (key === 'playerAds') {
        if (node[key]) removed++;
        node[key] = false;
        continue;
      }
      if (key === 'adBreakHeartbeatParams') {
        delete node[key];
        continue;
      }
      if (key === 'paidContentOverlay') {
        if (node[key]) removed++;
        node[key] = null;
        continue;
      }
      walk(node[key], depth + 1);
    }
  }
  walk(value, 0);
  return removed;
}

// --- Inline JSON surgery ----------------------------------------------------
// The watch page embeds ytInitialPlayerResponse directly in the HTML. That copy
// also carries serverAbrStreamingUrl, and its presence makes the web player
// speak UMP: a POST to videoplayback that a page on a plain-HTTP LAN origin
// cannot perform (CORS/ALPN). The same player response carries adaptiveFormats
// with signed URLs that work as normal Range GETs, so the key is dropped here.
function scanJsonString(s, i) {
  i++;
  while (i < s.length) {
    const c = s[i];
    if (c === '\\') { i += 2; continue; }
    if (c === '"') return i + 1;
    i++;
  }
  return i;
}

function scanJsonBalanced(s, i) {
  const open = s[i];
  const close = open === '{' ? '}' : ']';
  let depth = 0;
  while (i < s.length) {
    const c = s[i];
    if (c === '"') { i = scanJsonString(s, i); continue; }
    if (c === open) depth++;
    else if (c === close) { depth--; if (depth === 0) return i + 1; }
    i++;
  }
  return i;
}

function removeJsonProperty(html, key) {
  const needle = '"' + key + '":';
  let from = 0;
  let out = '';
  let n = 0;
  for (;;) {
    const at = html.indexOf(needle, from);
    if (at < 0) break;
    const valStart = at + needle.length;
    const c = html[valStart];
    let end;
    if (c === '"') end = scanJsonString(html, valStart);
    else if (c === '{' || c === '[') end = scanJsonBalanced(html, valStart);
    else {
      end = valStart;
      while (end < html.length && html[end] !== ',' && html[end] !== '}' && html[end] !== ']') end++;
    }
    let s = at;
    let e = end;
    if (html[e] === ',') e++;
    else if (html[s - 1] === ',') s--;
    out += html.slice(from, s);
    from = e;
    n++;
  }
  out += html.slice(from);
  return { html: out, n };
}

function rewriteInlinePlayer(html) {
  let out = html;
  let removed = 0;
  // Remove ad breaks/cards from the embedded player response. Media URLs are
  // left absolute: the player only enables UMP when it recognizes a
  // googlevideo endpoint, and the client shim rewrites that request to the
  // same-origin relay at fetch time.
  for (const key of ['adPlacements', 'playerAds',
    'adBreakHeartbeatParams', 'adSlots', 'paidContentOverlay']) {
    const r = removeJsonProperty(out, key);
    out = r.html;
    removed += r.n;
  }
  return { html: out, removed };
}

function rewriteHtml(html, avcMode, mode) {
  const inline = rewriteInlinePlayer(html);
  if (inline.removed) {
    log('inline rewrite', 'ads=' + inline.removed);
    html = inline.html;
  }
  // The app uses nonce-based CSP + Trusted Types. Both headers and the meta
  // tag are removed so the injected script can run before the app.
  html = html.replace(
    /<meta[^>]+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi,
    ''
  );
  html = html.replace(/<base\b[^>]*>/gi, '');
  // Protocol-relative gstatic URLs (icons, images in the shell) would resolve
  // to plain http on this LAN origin and some of them are CORS-checked. Send
  // them through the same-origin relay. Scoped to the TV shell: the web page
  // has hundreds of absolute gstatic URLs and works as-is.
  if (mode === 'tv') {
    html = html.replace(
      /(?:https?:)?\/\/([a-z0-9.-]*gstatic\.com)\//gi,
      GV_PREFIX + '$1/'
    );
    // The TV shell ships with autoplay/up-next capped at 720p. Lift that so a
    // 4K panel is not held back after the first video. The config is embedded
    // as a JS string, where "=" may be written as the escape \u003d.
    html = html.replace(
      /(html5_autonav_quality_cap)(=|\\u003d)(\d+)/g,
      function (m, key, sep) { return key + sep + '0'; }
    );
  }
  const boot = '<link rel="manifest" href="/__tt/manifest.webmanifest">' +
    '<meta name="theme-color" content="#0f0f0f">' +
    '<script>window.__TT_PROXY__=true;window.__TT_MODE__=' + JSON.stringify(mode || 'web') +
    ';window.__TT_MEDIA_RELAY__=true;' +
    'window.__TT_UA__=' + JSON.stringify(SPOOF_UA ? SPOOF_UA_VALUE : '') + ';' +
    'window.__TT_AVC__=' + JSON.stringify(avcMode) + ';</script>' +
    '<script src="/__tt/inject.js"></script>';
  const head = html.search(/<head[^>]*>/i);
  if (head >= 0) {
    const end = html.indexOf('>', head) + 1;
    return html.slice(0, end) + boot + html.slice(end);
  }
  return boot + html;
}

function upstreamTarget(url) {
  const target = new URL(url.pathname + url.search, UPSTREAM);
  target.protocol = UPSTREAM.protocol;
  target.host = UPSTREAM.host;
  target.searchParams.delete('tt_avc');
  return target;
}

function proxy(req, res, url) {
  forward(req, res, upstreamTarget(url), url);
}

// Watch history is recorded by the player's stats beacons, not by the ad or
// playback DOM. That only works for a signed-in account, and the account lives
// in the cookies this proxy forwards. Log one compact line per ping so a
// missing history row can be traced to "signed out" versus "ping never sent".
// The beacons also carry the page URL as euri/referrer; a LAN address there is
// meaningless to YouTube, so restore the canonical shell URL it expects.
function canonicalStatsUrl(value) {
  if (!value) return value;
  try {
    const u = new URL(value, 'http://local');
    if (!/^https?:$/.test(u.protocol)) return value;
    if (/(?:^|\.)youtube\.com$/i.test(u.hostname)) return value;
    return 'https://www.youtube.com' + (u.pathname || '/') + u.hash;
  } catch (e) {
    return value;
  }
}
const statsSeen = new Map();
// Small in-memory summary so the whole diagnosis can be read from a browser at
// /__tt/diag instead of digging through the container log.
const diagState = { boot: null, acct: null, stats: [], auth: null, setAuthCookies: [] };
function statsProbe(req, url) {
  try {
    const q = url.searchParams;
    for (const key of ['euri', 'referrer']) {
      const value = q.get(key);
      if (value) q.set(key, canonicalStatsUrl(value));
    }
    if (!/^\/api\/stats\/(?:playback|watchtime)$/.test(url.pathname)) return;
    const cpn = q.get('cpn') || '';
    const et = Number(q.get('et') || 0);
    // One line per video, then one per watched minute: enough to prove the
    // beacon works without filling the log during a two-hour film.
    const seen = statsSeen.get(cpn);
    if (seen) {
      if (seen.n >= 2 && et < seen.next) return;
      seen.n += 1;
      seen.next = Math.floor(et / 60) * 60 + 60;
    } else {
      if (statsSeen.size > 300) statsSeen.clear();
      statsSeen.set(cpn, { n: 1, next: Math.floor(et / 60) * 60 + 60 });
    }
    const cookie = String(req.headers.cookie || '');
    // Any of Google's account cookies counts; the names arrive either as-is or
    // renamed by rewriteSetCookie on an HTTP origin.
    const auth = /(?:^|;\s*)(?:TT_Secure-|__Secure-|TT_Host-|__Host-)?(?:[13]P)?(?:SID|SAPISID|APISID|SSID|HSID)=/i
      .test(cookie);
    const cookieNames = cookie
      ? cookie.split(/;\s*/).map((p) => p.split('=')[0]).filter(Boolean).slice(0, 30)
      : [];
    const entry = {
      at: new Date().toISOString(),
      path: url.pathname,
      docid: q.get('docid') || '',
      cpn: cpn,
      st: q.get('st') || '',
      et: q.get('et') || '',
      auth: auth ? 'yes' : 'no',
      cookies: cookieNames.length,
      cookieNames: cookieNames,
    };
    diagState.stats.unshift(entry);
    if (diagState.stats.length > 16) diagState.stats.pop();
    log('stats', url.pathname, 'docid=' + (entry.docid || '-'),
      'cpn=' + (cpn || '-'), 'st=' + (entry.st || '-'),
      'et=' + (entry.et || '-'), 'auth=' + (auth ? 'yes' : 'no'));
  } catch (e) {}
}

// The TV client batches latency/streamz events into log_event. Forwarding them
// keeps the account's server-side picture complete (history, resume points)
// without ever blocking the player: the body is read, acknowledged with 204,
// then replayed upstream in the background with a short timeout.
function relayTelemetry(req, res, url) {
  const chunks = [];
  let size = 0;
  let dropped = false;
  let answered = false;
  const reply = () => {
    if (answered) return;
    answered = true;
    try { res.writeHead(204); res.end(); } catch (e) {}
  };
  req.on('data', (chunk) => {
    if (dropped) return;
    size += chunk.length;
    if (size > 1024 * 1024) { dropped = true; chunks.length = 0; return; }
    chunks.push(chunk);
  });
  req.on('end', () => {
    reply();
    if (dropped) return;
    const body = Buffer.concat(chunks);
    let target;
    try {
      target = new URL(url.pathname + url.search, UPSTREAM.origin);
    } catch (e) { return; }
    const headers = { ...req.headers };
    for (const key of ['host', 'connection', 'proxy-connection', 'te', 'trailer',
      'transfer-encoding', 'expect']) {
      delete headers[key];
    }
    headers.host = target.host;
    headers['accept-encoding'] = 'identity';
    headers['content-length'] = body.length;
    if (headers.cookie) headers.cookie = upstreamCookieHeader(headers.cookie);
    const requester = target.protocol === 'http:' ? http.request : https.request;
    const agent = target.protocol === 'http:' ? httpAgent : httpsAgent;
    const upReq = requester(target, { method: 'POST', headers, agent }, (upRes) => {
      upRes.resume();
    });
    upReq.setTimeout(10_000, () => upReq.destroy());
    upReq.on('error', () => {});
    upReq.end(body);
  });
  req.on('error', reply);
  req.on('aborted', reply);
}

// A browser enforces CORS; the web player's media hosts do not allow this LAN
// origin. The client shim rewrites UMP/media requests to /__tt/gv/, and this
// server relays only the hosts the player needs.
const GV_PREFIX = '/__tt/gv/';
const GV_ALLOWED = [
  '.googlevideo.com',
  '.gstatic.com',
  '.ggpht.com',
  '.googleusercontent.com',
  '.googleapis.com',
  '.ytimg.com',
];

function isAllowedGvHost(host) {
  const h = String(host || '').toLowerCase();
  if (!/^[a-z0-9.-]+$/.test(h)) return false;
  return GV_ALLOWED.some((suffix) => h.endsWith(suffix));
}

function proxyGv(req, res, url) {
  const rest = url.pathname.slice(GV_PREFIX.length);
  const slash = rest.indexOf('/');
  if (slash < 1) return text(res, 400, 'bad gv path\n');
  const host = rest.slice(0, slash);
  if (!isAllowedGvHost(host)) return text(res, 403, 'host not allowed\n');
  let target;
  try {
    target = new URL('https://' + host + rest.slice(slash) + url.search);
  } catch (e) {
    return text(res, 400, 'bad gv url\n');
  }
  forward(req, res, target, url);
}

function forward(req, res, target, url) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.connection;
  delete headers['proxy-connection'];
  delete headers['accept-encoding'];
  delete headers.te;
  delete headers.trailer;
  for (const key of Object.keys(headers)) {
    if (key.startsWith('sec-ch-ua')) delete headers[key];
  }
  headers.host = target.host;
  headers['accept-encoding'] = 'identity';
  const tvRequest = /^\/tv(?:$|\/)/.test(url.pathname) ||
    /(?:^|;\s*)TT_UI=tv(?:;|$)/.test(String(req.headers.cookie || ''));
  if (SPOOF_UA) headers['user-agent'] = SPOOF_UA_VALUE;
  else if (tvRequest && TV_UA) headers['user-agent'] = TV_UA;
  else if (!headers['user-agent']) headers['user-agent'] = DEFAULT_UA;
  // The UMP handshake is sent without an Origin header; adding one can change
  // how googlevideo answers. Keep Origin only for youtube.com API requests.
  if (!url.pathname.startsWith(GV_PREFIX)) headers.origin = UPSTREAM.origin;
  else delete headers.origin;
  headers.referer = UPSTREAM.origin + '/';
  if (headers.cookie) headers.cookie = upstreamCookieHeader(headers.cookie);

  const isGv = url.pathname.startsWith(GV_PREFIX);
  if (isGv && req.method === 'POST') {
    log('ump req', target.host,
      'cl=' + (headers['content-length'] || '-'),
      'ct=' + (headers['content-type'] || '-'),
      'ce=' + (headers['content-encoding'] || '-'),
      'range=' + (headers['range'] || '-'));
  }
  // The 10-foot client asks YouTube to play without its Cobalt attestation, so
  // YouTube answers CONTENT_CHECK_REQUIRED ("requested from outside the YouTube
  // app") and the TV UI stops before loading media. The client would resend the
  // same request with contentCheckOk once the user confirms; doing that on the
  // server makes the TV app play directly and is what the web client already
  // does by default. Only the TV player POST is touched.
  const playerPost = tvRequest && req.method === 'POST' &&
    url.pathname === '/youtubei/v1/player' && !headers['content-encoding'];
  if (playerPost) delete headers['content-length'];

  const requester = target.protocol === 'http:' ? http.request : https.request;
  const agent = target.protocol === 'http:' ? httpAgent : httpsAgent;
  const upReq = requester(target, {
    method: req.method,
    headers,
    agent,
    maxHeaderSize: 128 * 1024,
  }, (upRes) => onUpstream(req, res, upRes, url));

  // UMP is a long-lived, bidirectional POST. The player leaves it idle for
  // minutes while paused or while its buffer is full, then reuses the same
  // stream. Destroying it on an idle timeout makes the player show
  // "Something went wrong" and never recover. Lounge polling is also
  // long-lived by design. Only ordinary page/API traffic gets a short idle
  // timeout.
  const longLived = isGv || /^\/api\/lounge\/bc\//.test(url.pathname);
  if (!longLived) {
    upReq.setTimeout(45_000, () => upReq.destroy(new Error('upstream timeout')));
  }
  upReq.on('error', (err) => {
    log('proxy error', req.method, url.pathname, String(err.message || err));
    if (!res.headersSent) text(res, 502, 'upstream error\n');
    else res.destroy();
  });
  req.on('aborted', () => upReq.destroy());
  res.on('close', () => {
    // Client navigated away or the media element dropped the stream. Release
    // the upstream socket instead of leaving it open until the OS reaps it.
    if (!res.writableEnded) upReq.destroy();
  });
  if (playerPost) {
    const chunks = [];
    let size = 0;
    let aborted = false;
    req.on('data', (chunk) => {
      if (aborted) return;
      size += chunk.length;
      if (size > 2 * 1024 * 1024) {
        aborted = true;
        // Unexpectedly large player request: pass through untouched.
        upReq.setHeader('content-length', size);
        upReq.write(chunk);
        req.pipe(upReq);
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (aborted) return;
      let body = Buffer.concat(chunks);
      try {
        const json = JSON.parse(body.toString('utf8'));
        if (json && typeof json === 'object') {
          if (json.contentCheckOk !== true) json.contentCheckOk = true;
          if (json.racyCheckOk !== true) json.racyCheckOk = true;
          body = Buffer.from(JSON.stringify(json));
          log('player request', 'contentCheckOk');
        }
      } catch (e) {
        log('player request parse', String(e.message || e));
      }
      upReq.setHeader('content-length', body.length);
      upReq.end(body);
    });
  } else {
    req.pipe(upReq);
  }
}

function onUpstream(req, res, up, url) {
  const status = up.statusCode || 502;
  const type = String(up.headers['content-type'] || '');
  const isHtml = /text\/html/i.test(type);
  const isCss = /text\/css/i.test(type);
  const isHead = req.method === 'HEAD';
  const noBody = status === 204 || status === 304;
  const isGv = url.pathname.startsWith(GV_PREFIX);
  const isMedia = isGv && /\/videoplayback$/.test(url.pathname);
  // Only the top-level TV shell is rewritten. 204s, empty bodies, media and
  // telemetry must be passed through untouched; injecting into a 204 or a
  // 0-byte beacon is a protocol error and can stall the player.
  const injectable = isHtml && status === 200 && req.method === 'GET' && !isGv;

  if (!isMedia && !/^\/(?:s\/|img\/|generate_204|favicon\.ico)/.test(url.pathname)) {
    log('res', req.method, status, url.pathname.slice(0, 100), type.slice(0, 48));
  }
  if (/\/initplayback$/.test(url.pathname)) {
    log('initplayback', status, type.slice(0, 48),
      String(up.headers.location || '').slice(0, 160));
  }

  // Fonts in YouTube's CSS point at www.gstatic.com, and a browser enforces
  // CORS on them. The URLs are protocol-relative ("//www.gstatic.com/..."),
  // which on our HTTP origin resolves to http:// and gstatic's http endpoint
  // sends no Access-Control-Allow-Origin, so every font fails. Rewrite both
  // the protocol-relative and absolute forms to the same-origin relay.
  if (isCss && status === 200 && req.method === 'GET' && !isGv) {
    collect(up, CSS_LIMIT, (err, buf) => {
      if (err) {
        log('css error', url.pathname, String(err.message || err));
        if (!res.headersSent) text(res, 502, 'upstream read error\n');
        return;
      }
      let css = '';
      try {
        css = decodeBody(buf, up.headers['content-encoding']).toString('utf8');
      } catch (e) {
        const headers = cleanHeaders(up.headers);
        res.writeHead(status, headers);
        res.end(buf);
        return;
      }
      css = css.replace(
        /(?:https?:)?\/\/([a-z0-9.-]*(?:gstatic|ggpht|ytimg)\.com)\//gi,
        GV_PREFIX + '$1/'
      );
      const body = Buffer.from(css);
      const headers = cleanHeaders(up.headers);
      delete headers['content-encoding'];
      headers['content-length'] = body.length;
      headers['cache-control'] = 'no-store';
      res.writeHead(status, headers);
      res.end(body);
    });
    return;
  }

  // The TV app hands the player a serialized experiment string from
  // /tv_config. Disable the streaming-XHR path there so the player uses plain
  // Range GETs instead of UMP (a bidirectional POST a browser cannot do over
  // HTTP/1.1). The string is a raw &-joined query, not URL-encoded.
  const isTvConfig = !isGv && status === 200 && url.pathname === '/tv_config';
  if (isTvConfig) {
    collect(up, HTML_LIMIT, (err, buf) => {
      if (err) {
        log('tv_config read error', String(err.message || err));
        if (!res.headersSent) text(res, 502, 'upstream read error\n');
        return;
      }
      let decoded = buf;
      try { decoded = decodeBody(buf, up.headers['content-encoding']); } catch (e) {}
      let body = decoded.toString('utf8');
      let added = 0;
      // Force the TV client off the "onesie"/UMP streaming protocol, which is a
      // bidirectional POST a browser cannot do over HTTP/1.1. Turning onesie
      // off makes the player use standard adaptive formats (Range GETs), which
      // do work here.
      if (body.indexOf('html5_onesie=true') >= 0) {
        body = body.split('html5_onesie=true').join('html5_onesie=false');
        added = body.split('html5_onesie=false').length - 1;
      }
      if (body.indexOf('html5_disable_streaming_xhr') < 0) {
        body = body.split('html5_onesie=false')
          .join('html5_onesie=false&html5_disable_streaming_xhr=true');
      }
      const out = Buffer.from(body);
      const headers = cleanHeaders(up.headers);
      delete headers['content-encoding'];
      headers['content-length'] = out.length;
      headers['cache-control'] = 'no-store';
      res.writeHead(status, headers);
      res.end(out);
      log('tv_config rewrite', 'added=' + added);
    });
    return;
  }

  // Player responses carry ad breaks alongside streamingData. Strip those in
  // place; leave media endpoints untouched (the client relays them).
  const isPlayer = !isGv && status === 200 && req.method === 'POST' &&
    /\/youtubei\/v1\/player$/.test(url.pathname);
  if (isPlayer) {
    collect(up, HTML_LIMIT, (err, buf) => {
      if (err) {
        log('player read error', String(err.message || err));
        if (!res.headersSent) text(res, 502, 'upstream read error\n');
        return;
      }
      let decoded = buf;
      try { decoded = decodeBody(buf, up.headers['content-encoding']); } catch (e) {}
      let body = decoded.toString('utf8');
      let nFormats = 0;
      let adsRemoved = 0;
      let playability = '';
      try {
        const json = JSON.parse(body);
        playability = String(json && json.playabilityStatus &&
          json.playabilityStatus.status || '');
        const sd = json && json.streamingData;
        if (sd) nFormats = (sd.adaptiveFormats || []).length;
        adsRemoved = stripInnerTubeAds(json);
        if (adsRemoved) body = JSON.stringify(json);
      } catch (e) {
        log('player json error', String(e.message || e));
      }
      const out = Buffer.from(body);
      const headers = cleanHeaders(up.headers);
      delete headers['content-encoding'];
      headers['content-length'] = out.length;
      headers['cache-control'] = 'no-store';
      res.writeHead(status, headers);
      res.end(out);
      log('player rewrite', 'ads=' + adsRemoved, 'adaptive=' + nFormats,
        'status=' + (playability || '-'), decoded.length + '->' + out.length);
    });
    return;
  }

  // Strip ad surfaces from the other InnerTube feeds (home/home, next, browse,
  // search, guide, comments). This is what removes promoted feed cards and the
  // mid-roll ad breaks that ride on the next/player responses.
  const isItJson = !isGv && status === 200 && !isHead &&
    /^\/youtubei\/v1\//.test(url.pathname) &&
    /application\/json\s*(?:;|$)/i.test(type) &&
    !/\/youtubei\/v1\/player$/.test(url.pathname);
  if (isItJson) {
    collect(up, HTML_LIMIT, (err, buf) => {
      const headers = cleanHeaders(up.headers);
      delete headers['content-encoding'];
      if (err) {
        if (!res.headersSent) { res.writeHead(status, headers); res.end(); }
        return;
      }
      let body = buf.toString('utf8');
      let ads = 0;
      try {
        const json = JSON.parse(body);
        ads = stripInnerTubeAds(json);
        if (ads) body = JSON.stringify(json);
      } catch (e) {}
      const out = Buffer.from(body);
      headers['content-length'] = out.length;
      headers['cache-control'] = 'no-store';
      res.writeHead(status, headers);
      res.end(out);
      if (ads) log('ads stripped', url.pathname.slice(0, 60), 'n=' + ads,
        buf.length + '->' + out.length);
    });
    return;
  }

  if (process.env.DUMP_INIT && /\/initplayback$/.test(url.pathname)) {
    collect(up, 2 * 1024 * 1024, (err, buf) => {
      const headers = cleanHeaders(up.headers);
      delete headers['content-encoding'];
      if (err) {
        log('init dump error', String(err.message || err));
        if (!res.headersSent) { res.writeHead(status, headers); res.end(); }
        return;
      }
      const tag = `${status}-${req.method}-${Date.now()}`;
      try { fs.writeFileSync(`/tmp/lb-init-${tag}.bin`, buf); } catch (e) {}
      const text = buf.toString('latin1');
      log('init dump', tag, 'bytes=' + buf.length,
        'ump1=' + (text.split('ump=1').length - 1),
        'vp=' + (text.split('videoplayback').length - 1));
      headers['content-length'] = buf.length;
      res.writeHead(status, headers);
      res.end(buf);
    });
    return;
  }

  if (isMedia) {
    let sent = 0;
    let captured = 0;
    const head = [];
    up.on('data', (chunk) => {
      sent += chunk.length;
      if (captured < 2048) {
        const take = chunk.subarray(0, 2048 - captured);
        head.push(Buffer.from(take));
        captured += take.length;
      }
    });
    res.on('finish', () => {
      log('ump', req.method, status, 'sent=' + sent,
        'cl=' + (up.headers['content-length'] || '-'),
        'te=' + (up.headers['transfer-encoding'] || '-'),
        'reqcl=' + (req.headers['content-length'] || '-'),
        'reqct=' + (req.headers['content-type'] || '-'),
        'ctype=' + String(up.headers['content-type'] || '-').slice(0, 40),
        String(url.pathname).slice(-24));
      if (sent > 0 && sent <= 4096) {
        log('ump body', sent, asciiPreview(Buffer.concat(head)));
      }
    });
  }
  if (isHead || noBody || !injectable) {
    const headers = cleanHeaders(up.headers);
    if (noBody) {
      delete headers['content-length'];
      delete headers['content-encoding'];
    }
    res.writeHead(status, headers);
    if (isHead || noBody) {
      up.resume();
      res.end();
    } else {
      up.pipe(res);
      up.on('error', () => res.destroy());
    }
    return;
  }

  collect(up, HTML_LIMIT, (err, buf) => {
    if (err) {
      log('html error', url.pathname, String(err.message || err));
      if (!res.headersSent) text(res, 502, 'upstream read error\n');
      return;
    }
    let html;
    try {
      html = decodeBody(buf, up.headers['content-encoding']).toString('utf8');
    } catch (e) {
      // If decoding fails, do not inject into compressed bytes. Pass the
      // original response through untouched instead.
      log('decode error', url.pathname, String(e.message || e));
      const headers = cleanHeaders(up.headers);
      res.writeHead(status, headers);
      res.end(buf);
      return;
    }
    const avcParam = String(url.searchParams.get('tt_avc') || '').toLowerCase();
    const avcMode = avcParam === '1' || avcParam === 'force' ? 'force'
      : avcParam === '0' || avcParam === 'off' ? 'off'
        : avcParam === 'auto' ? 'auto' : AVC_MODE;
    if (!buf.length || html.indexOf('<head') < 0) {
      // A 200 HTML response that is not the TV shell (an error page, an empty
      // beacon) is not ours to rewrite.
      const headers = cleanHeaders(up.headers);
      delete headers['content-encoding'];
      headers['content-length'] = buf.length;
      res.writeHead(status, headers);
      res.end(buf);
      return;
    }
    try {
      const pick = (key) => {
        const m = html.match(new RegExp('"' + key + '"\\s*:\\s*(true|false|[0-9]+|"[^"]{0,120}")'));
        return m ? m[1] : null;
      };
      if (html.indexOf('LOGGED_IN') >= 0 || html.indexOf('SESSION_INDEX') >= 0) {
        diagState.auth = {
          at: new Date().toISOString(),
          path: url.pathname,
          LOGGED_IN: pick('LOGGED_IN'),
          SESSION_INDEX: pick('SESSION_INDEX'),
          DELEGATED_SESSION_ID: pick('DELEGATED_SESSION_ID') ? 'set' : null,
          PAGE_CL: pick('PAGE_CL') ? 'set' : null,
        };
      }
    } catch (e) {}
    const mode = /^\/tv(?:$|\/)/.test(url.pathname) ? 'tv' : 'web';
    const body = Buffer.from(rewriteHtml(html, avcMode, mode));
    const headers = cleanHeaders(up.headers);
    delete headers['content-encoding'];
    headers['cache-control'] = 'no-store';
    headers['content-length'] = body.length;
    const cookie = uiCookie(url.pathname);
    const cookies = headers['set-cookie'];
    headers['set-cookie'] = (Array.isArray(cookies) ? cookies : cookies ? [cookies] : [])
      .concat(cookie);
    res.writeHead(status, headers);
    res.end(body);
    log('html', url.pathname, status, html.length + '->' + body.length);
  });
}

function serveInject(req, res) {
  fs.readFile(INJECT_FILE, (err, buf) => {
    if (err) {
      log('inject read error', String(err.message || err));
      return text(res, 500, 'inject script missing\n');
    }
    res.writeHead(200, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': buf.length,
    });
    res.end(buf);
  });
}

function serveManifest(res) {
  fs.readFile(MANIFEST_FILE, (err, buf) => {
    if (err) {
      log('manifest read error', String(err.message || err));
      return text(res, 500, 'manifest missing\n');
    }
    res.writeHead(200, {
      'content-type': 'application/manifest+json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': buf.length,
    });
    res.end(buf);
  });
}

// Standalone Home-tile installer. It is served from this proxy so nothing in
// the Moonlight bundle or web root is involved. Open it on the TV:
//   http://<pi-lan-ip>:8500/__tt/tile-install.html
function serveTileInstall(res) {
  fs.readFile(TILE_INSTALL_FILE, (err, buf) => {
    if (err) {
      log('tile install read error', String(err.message || err));
      return text(res, 500, 'installer missing\n');
    }
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': buf.length,
    });
    res.end(buf);
  });
}

const SIGNIN_FILE = path.join(__dirname, 'public', 'signin.html');
function serveSignin(res) {
  fs.readFile(SIGNIN_FILE, (err, buf) => {
    if (err) return text(res, 500, 'signin page missing\n');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'content-length': buf.length });
    res.end(buf);
  });
}

function readJsonBody(req, limit, cb) {
  const chunks = [];
  let size = 0;
  let done = false;
  req.on('data', (chunk) => {
    if (done) return;
    size += chunk.length;
    if (size > limit) {
      done = true;
      req.destroy();
      cb(new Error('body too large'));
      return;
    }
    chunks.push(chunk);
  });
  req.on('end', () => {
    if (done) return;
    done = true;
    try {
      cb(null, JSON.parse(Buffer.concat(chunks).toString('utf8')));
    } catch (e) {
      cb(e);
    }
  });
  req.on('error', (err) => {
    if (done) return;
    done = true;
    cb(err);
  });
}

function tvLog(req, res) {
  readJsonBody(req, LOG_LIMIT, (err, data) => {
    if (err) return json(res, 400, { ok: false });
    if (!data || typeof data !== 'object') return json(res, 200, { ok: true });
    const event = String(data.event || 'event').slice(0, 40);
    const id = String(data.id || '').slice(0, 20);
    const href = String(data.href || '').slice(0, 200);
    const rest = { ...data };
    delete rest.event;
    delete rest.href;
    if (event === 'acct') {
      diagState.acct = {
        at: new Date().toISOString(),
        login: data.login === true,
        session: data.session,
      };
    } else if (event === 'boot') {
      diagState.boot = {
        at: new Date().toISOString(),
        v: data.v, mode: data.mode, avc: data.avc,
      };
    }
    log('tv', event, id, href, JSON.stringify(rest).slice(0, 400));
    json(res, 200, { ok: true });
  });
}

async function sponsorBlock(url, res) {
  const id = url.searchParams.get('id') || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(id)) {
    return json(res, 400, { error: 'bad id' });
  }
  const hit = sbCache.get(id);
  if (hit && Date.now() - hit.at < SB_TTL) return json(res, 200, hit.data);

  const u = new URL('https://sponsor.ajay.app/api/skipSegments');
  u.searchParams.set('videoID', id);
  u.searchParams.set('categories', JSON.stringify(SB_CATEGORIES));
  u.searchParams.set('actionTypes', JSON.stringify(['skip']));
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 6000);
    const up = await fetch(u, {
      headers: { 'user-agent': DEFAULT_UA, 'x-client-name': 'leanback-proxy' },
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (up.status === 404) {
      sbCache.set(id, { at: Date.now(), data: [] });
      return json(res, 200, []);
    }
    if (!up.ok) throw new Error('upstream ' + up.status);
    const rows = await up.json();
    const data = (Array.isArray(rows) ? rows : []).filter((s) =>
      s && Array.isArray(s.segment) && s.segment.length === 2 &&
      (!s.actionType || s.actionType === 'skip')
    );
    if (sbCache.size > 500) sbCache.clear();
    sbCache.set(id, { at: Date.now(), data });
    return json(res, 200, data);
  } catch (e) {
    // SponsorBlock must never stop playback. An empty list is the fail-open
    // answer; the next player load will try again.
    log('sponsorblock', id, String(e.message || e).slice(0, 120));
    return json(res, 200, []);
  }
}

function health(res) {
  json(res, 200, {
    ok: true,
    upstream: UPSTREAM.origin,
    spoofUa: SPOOF_UA,
    https: HTTPS_ORIGIN,
    uptime: Math.round(process.uptime()),
    node: process.version,
  });
}

function handle(req, res) {
  let url;
  try {
    url = new URL(req.url || '/', 'http://local');
  } catch (e) {
    return text(res, 400, 'bad request\n');
  }

  // /tv is the 10-foot Leanback UI. It works through this proxy now that UMP
  // requests are relayed, so keep it as the primary Home-tile target. The
  // desktop web UI remains at /.
  if (url.pathname === '/__tt/health') return health(res);
  // Casting handoff is useless here (this is not a cast receiver) and hangs
  // when the client fingerprint is not Cobalt. Drop it fast.
  if (req.method === 'POST' && /\/youtubei\/v1\/mdx\/handoff$/.test(url.pathname)) {
    req.resume();
    res.writeHead(204);
    return res.end();
  }
  // Playback/latency telemetry is relayed in the background and acknowledged
  // immediately: it is harmless to forward, an account may use it alongside the
  // stats pings, and a slow upstream must never stall the player.
  if (req.method === 'POST' &&
      /\/youtubei\/v1\/(?:att\/)?log_event$/.test(url.pathname)) {
    return relayTelemetry(req, res, url);
  }
  if (url.pathname === '/__tt/inject.js') return serveInject(req, res);
  if (url.pathname === '/__tt/manifest.webmanifest') return serveManifest(res);
  if (url.pathname === '/__tt/tile-install.html' ||
      url.pathname === '/__tt/tile-install') return serveTileInstall(res);
  if (url.pathname.startsWith(GV_PREFIX)) return proxyGv(req, res, url);
  if (url.pathname === '/__tt/sb') return sponsorBlock(url, res);
  if (url.pathname === '/__tt/log') {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    return tvLog(req, res);
  }

  // --- account sync (TV device-code OAuth, TubeTV-style) ------------------
  // Signs the proxy itself into YouTube so it can mirror watch history/progress
  // beacons with a Bearer token. Needed because the TV Leanback web UI cannot
  // hold a Google account session cookie on this device/origin.
  if (url.pathname === '/__tt/signin') return serveSignin(res);
  if (url.pathname === '/__tt/api/signin/status') {
    return json(res, 200, syncStatus());
  }
  if (url.pathname === '/__tt/api/signin/start') {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    return auth.startLogin({ force: url.searchParams.get('force') === '1' })
      .then((p) => json(res, 200, { ...syncStatus(), pending: { status: 'waiting', ...p } }))
      .catch((e) => json(res, 200, { error: String(e.message || e), ...syncStatus() }));
  }
  if (url.pathname === '/__tt/api/signin/poll') {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    return auth.pollLogin()
      .then((r) => json(res, 200, { ...syncStatus(), poll: r }))
      .catch((e) => json(res, 200, { error: String(e.message || e), ...syncStatus() }));
  }
  if (url.pathname === '/__tt/api/signin/signout') {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    auth.signOut();
    return json(res, 200, syncStatus());
  }

  if (url.pathname === '/__tt/diag') {
    const a = diagState.acct;
    const s = diagState.stats;
    const ss = syncStatus();
    let verdict = 'No report from the TV yet: open /tv on the TV first.';
    if (a && a.login === false) {
      verdict = 'The TV shell is signed out (no browser account session). ' +
        'History/resume cannot be written by browser cookies in this setup. ' +
        (ss.signedIn
          ? 'Proxy account sync IS signed in, so watch beacons are being mirrored to your account via the Pi.'
          : 'Fix: sign the proxy into your account at /__tt/signin (TV code) so the Pi can mirror watch history for you.');
    } else if (a && !s.length) {
      verdict = 'Signed in but no watch-time beacon has arrived yet. Play a ' +
        'video for at least 10 seconds, then reload this page.';
    } else if (a && s.length && s[0].auth !== 'yes') {
      verdict = 'No Google account session cookie was seen on watch-time beacons ' +
        '(missing SID/APISID/__Secure-*PSID or TT_Secure-* rewrites). ' +
        (ss.signedIn
          ? 'Proxy account sync IS signed in, so beacons are mirrored by the Pi (check sync.lastOk).'
          : 'Sign the proxy into your account at /__tt/signin so the Pi can mirror history.');
    } else if (a) {
      verdict = 'Signed in and the beacons carry an account cookie. If ' +
        'history is still empty, check the account history setting and reload ' +
        '/tv; the TV shelves are cached.';
    }
    return json(res, 200, {
      now: new Date().toISOString(),
      boot: diagState.boot,
      acct: a,
      auth: diagState.auth,
      sync: ss,
      stats: s,
      verdict: verdict,
    });
  }
  if (url.pathname.startsWith('/__tt/')) return json(res, 404, { error: 'not found' });

  // YouTube's watch-history beacons. Logged, not altered: the proxy must not
  // break the only path that tells a signed-in account what was watched.
  // If the proxy itself is signed in (TubeTV-style device-code OAuth at
  // /__tt/signin), also mirror the beacon with a Bearer token so YouTube
  // records history/progress for the account even though the TV browser can't
  // hold a Google session cookie.
  if (req.method === 'POST' && /^\/api\/stats\//.test(url.pathname)) {
    statsProbe(req, url);
    // fire-and-forget; never delay or break playback
    mirrorStatsBeacon(url).catch(() => {});
  }

  try {
    proxy(req, res, url);
  } catch (e) {
    log('handler error', String(e.stack || e));
    if (!res.headersSent) text(res, 502, 'proxy error\n');
    else res.destroy();
  }
}

const serverOptions = { maxHeaderSize: 128 * 1024 };
const server = HTTPS_ORIGIN && TLS_KEY && TLS_CERT
  ? https.createServer({
      ...serverOptions,
      key: fs.readFileSync(TLS_KEY),
      cert: fs.readFileSync(TLS_CERT),
    }, handle)
  : http.createServer(serverOptions, handle);

server.requestTimeout = 60_000;
server.headersTimeout = 30_000;
server.listen(PORT, BIND, () => {
  if (PID_FILE) {
    try {
      fs.writeFileSync(PID_FILE, String(process.pid));
    } catch (e) {
      log('pid write error', String(e.message || e));
    }
  }
  log('leanback proxy', `http://${BIND}:${PORT}`, '->', UPSTREAM.origin);
  log('open', `http://<pi-lan-ip>:${PORT}/tv`, '| health /__tt/health');
});

function shutdown(signal) {
  log('shutdown', signal);
  if (PID_FILE) {
    try { fs.unlinkSync(PID_FILE); } catch (e) {}
  }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
