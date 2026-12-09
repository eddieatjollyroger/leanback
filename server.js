#!/usr/bin/env node
// Leanback proxy: serve YouTube TV through this origin, strip CSP, and inject
// a small compatibility/ad-filter script before the app boots.
//
// This is a prototype. It intentionally proxies only the configured upstream
// (www.youtube.com), never arbitrary URLs. Video streams stay on googlevideo
// and are loaded directly by the TV, so the Pi does not carry video traffic.

import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 8500);
const BIND = process.env.BIND || '0.0.0.0';
const UPSTREAM = new URL(process.env.UPSTREAM || 'https://www.youtube.com');
const TLS_KEY = process.env.TLS_KEY || '';
const TLS_CERT = process.env.TLS_CERT || '';
const PUBLIC_ORIGIN = process.env.PUBLIC_ORIGIN || '';
const HTTPS_ORIGIN = Boolean(TLS_KEY && TLS_CERT) ||
  /^https:/i.test(PUBLIC_ORIGIN);
const SPOOF_UA = process.env.SPOOF_UA !== '0';
const REWRITE_SECURE_COOKIES = process.env.REWRITE_SECURE_COOKIES !== '0';
const COBALT_UA = process.env.UPSTREAM_UA ||
  'Mozilla/5.0 (Linux arm64-v8a; Android 10) Cobalt/25.lts.30.1034958-gold ' +
  '(unlike Gecko) v8/8.8.278.17-jit gles Starboard/15, ' +
  'Sony_ATV_sdm845_13140765/52.1.C.0.268 (KDDI, SOV38) ' +
  'com.google.android.youtube.tv/5.30.301';
const INJECT_FILE = path.join(__dirname, 'public', 'inject.js');
const PID_FILE = process.env.PID_FILE || '';
const HTML_LIMIT = 16 * 1024 * 1024;
const LOG_LIMIT = 16 * 1024;

const agent = UPSTREAM.protocol === 'http:'
  ? new http.Agent({ keepAlive: true, maxSockets: 32 })
  : new https.Agent({ keepAlive: true, maxSockets: 32 });
const requestUpstream = UPSTREAM.protocol === 'http:' ? http.request : https.request;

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
  if (HTTPS_ORIGIN || !REWRITE_SECURE_COOKIES) return value;
  return String(value)
    .replace(/(^|;\s*)TT_Secure-([^=]+)=/g, '$1__Secure-$2=')
    .replace(/(^|;\s*)TT_Host-([^=]+)=/g, '$1__Host-$2=');
}

function rewriteLocation(value) {
  try {
    const loc = new URL(String(value), UPSTREAM);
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

function rewriteHtml(html, avc) {
  // The app uses nonce-based CSP + Trusted Types. Both headers and the meta
  // tag are removed so the injected script can run before the app.
  html = html.replace(
    /<meta[^>]+http-equiv\s*=\s*["']?content-security-policy["']?[^>]*>/gi,
    ''
  );
  html = html.replace(/<base\b[^>]*>/gi, '');
  const boot = '<script>window.__TT_PROXY__=true;' +
    'window.__TT_UA__=' + JSON.stringify(SPOOF_UA ? COBALT_UA : '') + ';' +
    'window.__TT_AVC__=' + (avc ? 'true' : 'false') + ';</script>' +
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
  const target = upstreamTarget(url);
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
  headers.host = UPSTREAM.host;
  headers['accept-encoding'] = 'identity';
  headers['user-agent'] = COBALT_UA;
  headers.origin = UPSTREAM.origin;
  headers.referer = UPSTREAM.origin + '/tv';
  if (headers.cookie) headers.cookie = upstreamCookieHeader(headers.cookie);

  const upReq = requestUpstream(target, {
    method: req.method,
    headers,
    agent,
    maxHeaderSize: 128 * 1024,
  }, (upRes) => onUpstream(req, res, upRes, url));

  upReq.setTimeout(45_000, () => upReq.destroy(new Error('upstream timeout')));
  upReq.on('error', (err) => {
    log('proxy error', req.method, url.pathname, String(err.message || err));
    if (!res.headersSent) text(res, 502, 'upstream error\n');
    else res.destroy();
  });
  req.on('aborted', () => upReq.destroy());
  req.pipe(upReq);
}

function onUpstream(req, res, up, url) {
  const status = up.statusCode || 502;
  const type = String(up.headers['content-type'] || '');
  const isHtml = /text\/html/i.test(type);
  const isHead = req.method === 'HEAD';

  if (isHead || !isHtml || status >= 400) {
    const headers = cleanHeaders(up.headers);
    res.writeHead(status, headers);
    if (isHead) {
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
    const avc = url.searchParams.get('tt_avc') !== '0';
    const body = Buffer.from(rewriteHtml(html, avc));
    const headers = cleanHeaders(up.headers);
    delete headers['content-encoding'];
    headers['cache-control'] = 'no-store';
    headers['content-length'] = body.length;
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
      headers: { 'user-agent': COBALT_UA, 'x-client-name': 'leanback-proxy' },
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

  if (url.pathname === '/') {
    res.writeHead(302, { location: '/tv' });
    return res.end();
  }
  if (url.pathname === '/__tt/health') return health(res);
  // YouTube TV sends a lot of telemetry. It is not needed for playback and
  // some log_event calls hang when the client fingerprint is not Cobalt.
  if (req.method === 'POST' && /\/youtubei\/v1\/(?:att\/)?log_event$/.test(url.pathname)) {
    req.resume();
    res.writeHead(204);
    return res.end();
  }
  if (url.pathname === '/__tt/inject.js') return serveInject(req, res);
  if (url.pathname === '/__tt/sb') return sponsorBlock(url, res);
  if (url.pathname === '/__tt/log') {
    if (req.method !== 'POST') return json(res, 405, { error: 'POST only' });
    return tvLog(req, res);
  }
  if (url.pathname.startsWith('/__tt/')) return json(res, 404, { error: 'not found' });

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
