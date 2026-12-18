// Server-side watch history/progress sync (TubeTV-style).
// The Leanback web UI on VIDAA cannot hold a Google account session cookie, so
// /api/stats beacons go out anonymous. If the user signed in via /__tt/signin
// (TV device-code OAuth, token stored on the Pi), we mirror those beacons with
// an Authorization: Bearer token so YouTube records history/resume for the account.
import { getAccessToken, isSignedIn, status as authStatus } from './auth.js';

const UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const seen = new Map(); // dedupe key -> ts
const last = { ok: 0, err: 0, lastOk: null, lastErr: null, lastDoc: null };

export function syncStatus() {
  return { ...authStatus(), sync: { ...last } };
}

function shouldSend(key) {
  const now = Date.now();
  const prev = seen.get(key);
  if (prev && now - prev < 8000) return false; // same position within 8s
  seen.set(key, now);
  if (seen.size > 800) {
    for (const [k, t] of seen) { if (now - t > 10 * 60 * 1000) seen.delete(k); }
  }
  return true;
}

export async function mirrorStatsBeacon(url) {
  try {
    if (!isSignedIn()) return;
    if (!/^\/api\/stats\/(watchtime|playback)/.test(url.pathname)) return;
    const q = url.searchParams;
    const docid = q.get('docid') || '';
    const cpn = q.get('cpn') || '';
    const et = q.get('et') || q.get('cmt') || '';
    const st = q.get('st') || '0';
    // Skip the very-noisy 0-length heartbeats except first playback ping.
    const isPlayback = /playback/.test(url.pathname);
    const key = `${isPlayback ? 'p' : 'w'}|${docid}|${cpn}|${st}|${et}`;
    if (!shouldSend(key)) return;

    const token = await getAccessToken();
    if (!token) return;

    const target = new URL('https://www.youtube.com' + url.pathname + url.search);
    // Make sure required params are present (they already are).
    if (!target.searchParams.get('ver')) target.searchParams.set('ver', '2');
    if (cpn) target.searchParams.set('cpn', cpn);

    const headers = {
      'user-agent': UA,
      'origin': 'https://www.youtube.com',
      'referer': 'https://www.youtube.com/tv',
      'authorization': `Bearer ${token}`,
    };
    const r = await fetch(target, { method: 'GET', headers, signal: AbortSignal.timeout(8000) });
    // Some endpoints prefer POST with empty body; retry once on 4xx (except 401/403 handled below).
    let status = r.status;
    if (status >= 400 && status !== 401 && status !== 403) {
      const r2 = await fetch(target, { method: 'POST', headers, signal: AbortSignal.timeout(8000) });
      status = r2.status;
    }
    if (status === 401 || status === 403) {
      // token may be stale; one refresh attempt
      // getAccessToken() already refreshes when expired; force-clear by refetching status next time.
      last.err++; last.lastErr = `${status} auth`; last.lastDoc = docid;
      console.log(new Date().toISOString(), 'sync', url.pathname, 'docid=' + docid, 'et=' + et, 'status=' + status, 'authfail');
      return;
    }
    if (status >= 200 && status < 400) {
      last.ok++; last.lastOk = new Date().toISOString(); last.lastDoc = docid;
      console.log(new Date().toISOString(), 'sync', url.pathname, 'docid=' + docid, 'st=' + st, 'et=' + et, 'status=' + status);
    } else {
      last.err++; last.lastErr = `http ${status}`; last.lastDoc = docid;
      console.log(new Date().toISOString(), 'sync', url.pathname, 'docid=' + docid, 'et=' + et, 'status=' + status);
    }
  } catch (e) {
    last.err++; last.lastErr = String(e.message || e).slice(0, 120);
    console.log(new Date().toISOString(), 'sync err', String(e.message || e).slice(0, 160));
  }
}
