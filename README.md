# YouTube TV proxy for VIDAA (self-hosted)

This serves YouTube's 10-foot Leanback app (`/tv`) and the normal web player
(`/`) through a small Node process on the Pi. The TV opens one URL; the proxy
strips CSP, rewrites the player/experiment responses, injects a compatibility
shim, removes ad slots from InnerTube responses, and relays UMP media so the
browser can play it from a LAN origin.

It does **not** use TizenTube code. TizenTube is GPL-3.0 and depends on Tizen
APIs; this is a dependency-free reimplementation of the useful behavior.

## What the TV opens

- `/tv` — the real Leanback UI. Two things are needed and both are handled by
  this server:
  1. YouTube only serves `/tv` to a TV user agent. The proxy sends one for
     requests that belong to the `/tv` UI; the choice is remembered in the
     local `TT_UI` cookie so the web UI at `/` keeps the device's own UA.
  2. The app asks YouTube to play with `attestationRequest.omitBotguardData`
     and therefore gets `CONTENT_CHECK_REQUIRED` ("…was requested from outside
     the YouTube app"). The server adds `contentCheckOk`/`racyCheckOk` to the
     `/youtubei/v1/player` POST, which is what the client does after the user
     confirms. Playback then returns `playabilityStatus=OK`.
- `/` — the normal web player, kept as a fallback. It needs no UA override and
  uses the same shim and media relay.

Both UIs play through the same `/__tt/gv/` relay: the player's adaptive formats
have **no plain media URL** and **no cipher** — playback goes through
`serverAbrStreamingUrl` (UMP, a bidirectional POST to `googlevideo`). The
browser cannot make that call cross-origin, so:

- the server keeps `serverAbrStreamingUrl` **absolute** (the player only enables
  UMP when it recognizes a googlevideo endpoint),
- the client shim rewrites the actual request to `/__tt/gv/...`,
- the server forwards it to `googlevideo` over HTTP/1.1 and streams the reply.

UMP streams are long-lived and bidirectional: the player leaves one idle for
minutes while paused or buffered, then reuses it. `/__tt/gv/*` and
`/api/lounge/bc/*` therefore have **no upstream idle timeout**; everything else
still times out after 45 s. Killing the UMP stream on idle is what produced the
intermittent "Something went wrong" and endless reconnects.

## What works (verified locally)

- `/tv` boots the Leanback app (`YouTube na TV`, ~230 KB) with `mode:"tv"`.
- Leanback fonts and icon fonts load through the relay: the shell's CSS uses
  protocol-relative `//www.gstatic.com/...` URLs, which are rewritten so they do
  not fall back to `http://` (gstatic's http endpoint has no CORS header, which
  made every icon render as an empty box).
- The red `NO DEBUG ACCESS` watermark the shell draws at the bottom-left is
  hidden by the shim; it is a debug-service message, not a playback error.
- Remote **Back** behaves like a TV app: menus opened from the player
  (settings, description, channel, comments) close first, then the player HUD
  dismisses, then the next press leaves the video. Related-video tiles and the
  rest of the watch page are one level in: Back returns to the player instead of
  leaving. Outside the player, Back closes an open dialog/menu and then goes to
  the previous browse screen (channel page, channel sub-page, search results).
  The shell treats back as "show/hide the HUD" and never leaves, so the shim
  catches the TV back key on the watch route and replays the shell's own back
  action one layer at a time. The same translation is needed on browse routes:
  VIDAA sends `461`/`GoBack`, while the shell only listens for Escape, so a
  channel page would otherwise trap the viewer. There the shim replays the
  shell's back action first (it knows about panels and tab levels) and pops one
  hash route if the screen did not move. A reload is used only if a layer
  refuses to dismiss, the watch view stays painted after leaving, or a browse
  page has no back target at all (then it falls back to home). Back elsewhere is
  untouched.
- `/tv#/watch?v=…` reaches the player: `player rewrite … status=OK`,
  the adaptive list (up to 2160p when the browser reports VP9/AV1), `tv playing`,
  and `ump POST 200 application/vnd.yt-ump` responses.
- Pausing for 150 s and resuming does not trigger an upstream timeout.
- `/watch?v=…` (web UI) loads the real web player with `playabilityStatus=OK`
  and 34 adaptive formats.
- The shim relays `videoplayback` UMP POSTs: `200 application/vnd.yt-ump`,
  ~1 MB streamed, `video.readyState=4`, buffer grows to ~20 s.
- `gstatic` lottie/icons and `generateIT` calls go through the same relay (no
  CORS/XHR errors in a clean run; the only expected `xhrerror` is the
  `googleads.g.doubleclick.net/pagead/id` ad beacon, which is blocked).
- Inline `ytInitialPlayerResponse` and `/youtubei/v1/player` ad arrays are
  removed server-side; DOM ads are hidden client-side.

## URLs

```text
http://192.168.1.69:8500/tv                  # Leanback UI (Home-tile target)
http://192.168.1.69:8500/                    # web YouTube fallback (proxied)
http://192.168.1.69:8500/__tt/health         # health check
http://192.168.1.69:8500/__tt/tile-install.html  # Home-tile installer
```

The existing VIDAA Home tile may keep pointing at `/tv`. No TV-side reinstall is
needed when this server changes: the page and shim are fetched from the Pi on
every launch (`cache-control: no-store`).

## Add a Home tile

The installer is part of this proxy (`public/tile-install.html`), so nothing
else on the Pi is used. It adds one `websdk/Appinfo.json` entry and backs that
file up first.

Open this on the TV:

```text
http://192.168.1.69:8500/__tt/tile-install.html
```

- `1 INSTALL TILE` registers `http://192.168.1.69:8500/tv` directly. No extra
  file is written on the TV.
- `2 LOCAL LAUNCHER` writes `file:///APPS/emanual/Local_ebook/youtube-tv.html`
  (a small redirect stub) and registers that instead, as a fallback.
- `3 CHECK` prints the stub and the matching entries.
- `4 REMOVE TILE` removes only this tile.
- AppInfo backup: `websdk/Appinfo.json.youtubebak-local`.

The icon is an HTTPS gstatic PNG, so the launcher never needs a local image.
If the tile does not show up, restart the TV or the Home launcher.


## Run locally first (Mac)

The Homebrew `node` on this Mac is broken; use the system Node:

```sh
cd ~/youtube-leanback-proxy
/usr/local/bin/node server.js
```

Then:

```sh
curl -sS http://127.0.0.1:8500/__tt/health
curl -sS http://127.0.0.1:8500/tv | head -c 300
```

The HTML should contain `/__tt/inject.js`, and the response should not contain
`content-security-policy`.

## Docker

The image is built locally (`leanback-proxy:latest`); the only pull is the
`node:22-bookworm-slim` base. There are no npm dependencies. Compose uses
`network_mode: host` and an absolute build context, so it matches the other Pi
services.

To build/run it on a machine that is not the Pi:

```sh
docker build -t leanback-proxy .
docker run --rm -p 8500:8500 leanback-proxy
curl -sS http://127.0.0.1:8500/__tt/health
```

## Deploy to the Pi

Run this yourself; the assistant does not SSH to the Pi. It rsyncs the source
and runs `docker compose up -d --build` on the Pi:

```sh
cd ~/youtube-leanback-proxy
./deploy.sh
```

Defaults:

- Pi: `eddie@192.168.1.69`
- Directory: `/mnt/ssd1/leanback-proxy`
- Container: `leanback-proxy`
- Port: `8500`

Override the target or the listen port:

```sh
./deploy.sh eddie@192.168.1.69
LEANBACK_PORT=8600 ./deploy.sh eddie@192.168.1.69
```

With `network_mode: host`, `LEANBACK_PORT` is the port the process binds on the
Pi (there is no `ports:` mapping).

## Diagnostics

The shim posts small events to `/__tt/log`. The server prints them as `tv ...`
lines in the container log. On the Pi:

```sh
docker logs -f leanback-proxy
# or, from the source directory:
docker compose logs -f leanback-proxy
```

Events to look for:

- `tv boot` — shim loaded; includes `mode`, `avc` policy, `relay`, `secure`,
  `eme`, and `h264`/`vp9`/`av1` support
- `tv formats` — first player response for a video after codec filtering:
  `mode`, the highest height kept (`max`) and the codec families kept
- `tv video` / `tv playing` — player found and started
- `tv waiting` / `tv stalled` — buffering; includes current height
- `tv videoerror` — media element error
- `tv relay` / `relay` — a media URL was rewritten to `/__tt/gv/`
- `ump req` / `ump POST` — relayed UMP request and response with byte count
- `player request contentCheckOk` — the TV player request was patched so
  YouTube returns `status=OK` instead of the content check prompt
- `player rewrite … status=… adaptive=…` — player JSON seen by the proxy
- `tv ads` — an ad array was cleared
- `tv sponsor-segments` / `tv sponsor-skip` — SponsorBlock worked
- `tv rejection` / `xhrerror` / `fetcherr` — something the shim could not route
- `tv tvback` — the remote's back key left a playing video, with its
  `code`/`key`; this is how to confirm which code the TV sends
- `tv tvback-menu` — back closed a panel opened from the player (settings,
  description, channel); the video kept playing
- `tv tvback-hud` — back dismissed the player HUD only (the next press exits)
- `tv tvback-inner` — back moved focus from the related-video shelves or the
  watch-page chrome back to the player (the next press exits)
- `tv tvback-page` — back outside the player: the shim replays the shell's back
  action, then pops one hash route if the screen did not move (channel page,
  browse page, search results); includes the hash it was pressed on
- `tv tvback-page-menu` — back closed a dialog/menu on a browse page first
- `tv tvkey` — a non-arrow, non-back key was seen once (diagnostic)
- `tv tvpop` / `tv tvstale` — a history change, and a watch view that stayed on
  screen after the URL changed (the shim then reloads the route it landed on)
- `tv acct` — the session the shell sees: `login` (true/false) and `session`
  index. `login:false` means YouTube has no account, so history, resume points
  and "Continue watching" cannot be written by anyone
- `stats` — a watch-history beacon was forwarded. `auth=yes` means the request
  carried an account cookie, `auth=no` means it was anonymous; also prints
  `docid`, `cpn`, `st` and `et` (seconds watched)

Health:

```text
http://192.168.1.69:8500/__tt/health
```

## History and resume points

Watch history and "Continue watching" are account features: the player records
them with `/api/stats/playback` and `/api/stats/watchtime` beacons, which this
proxy forwards untouched apart from restoring the canonical
`https://www.youtube.com/tv...` URL in their `euri`/`referrer` fields. Nothing is
stored on the proxy or on the TV itself, so there is no local list to lose.

If history does not update:

1. Open `http://192.168.1.69:8500/__tt/diag` after playing a video for a
   minute. It reports the shell's login state (`acct.login`), the last watch-time
   beacons (`auth`, `docid`, `st`/`et`), and a plain-language verdict.
2. Sign in **inside this proxy's `/tv` app**, not in the TV's native YouTube
   app: they are different clients with different sessions. The proxy's sign-in
   screen shows a short activation code; open `yt.be/activate` on a phone or PC
   already signed into the account, enter the code, then reload `/tv`.
3. `docker logs leanback-proxy | grep ' tv acct '` — `login:true` is required.
   With `login:false` the TV app is signed out; history and resume cannot be
   written until it has a session. If the activation does not stick, it is the
   plain-HTTP origin dropping Google's `__Secure-` cookies — use the TV code
   flow again or the HTTPS origin described below.
4. `docker logs leanback-proxy | grep ' stats '` — watch a video for a minute
   and confirm `auth=yes` and `et` growing. `auth=no` means the beacons are
   anonymous even though the shell shows an account.
5. Check the account itself: YouTube → Settings → History must not be paused,
   and the videos must still be available in the region.
6. The TV shell caches its shelves, so a new entry can take a reload of `/tv`
   (or another device) to appear in the History row.

## HTTPS (needed for sign-in and DRM)

HTTP on the LAN is not a secure context, so Widevine/DRM and Google sign-in
(`__Secure-` cookies) are unreliable. Two options:

1. Put this server behind an existing HTTPS reverse proxy and set:

   ```sh
   PUBLIC_ORIGIN=https://your.host.name
   ```

   `PUBLIC_ORIGIN` tells the proxy to keep `Secure` cookies; the Node process
   itself can stay on HTTP behind the reverse proxy.

2. Give it a certificate directly. With Docker, uncomment the `volumes:` block
   in `docker-compose.yml` and add the certificate variables:

   ```yaml
   environment:
     - TLS_KEY=/certs/privkey.pem
     - TLS_CERT=/certs/fullchain.pem
     - PUBLIC_ORIGIN=https://your.host.name
   volumes:
     - /mnt/ssd1/leanback-proxy/certs:/certs:ro
   ```

   Without Docker:

   ```sh
   TLS_KEY=/path/to/privkey.pem TLS_CERT=/path/to/fullchain.pem \
     PUBLIC_ORIGIN=https://your.host.name node server.js
   ```

A valid certificate is required. The TV cannot install a private CA, so a
self-signed certificate will not work.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `PORT` | `8500` | Listen port |
| `BIND` | `0.0.0.0` | Listen address |
| `UPSTREAM` | `https://www.youtube.com` | Fixed upstream; do not point at other hosts |
| `UPSTREAM_UA` | empty | Force an upstream user agent (implies `SPOOF_UA`) |
| `SPOOF_UA` | `0` | `1` also overrides `navigator.userAgent` in the page |
| `TV_UA` | SHIELD Android TV UA | Upstream UA for requests that belong to `/tv` (set empty to send the device UA) |
| `FORCE_AVC` | `auto` | Codec policy: `auto` keeps codecs the browser reports, `1`/`force` keeps H.264 only (max 1080p), `0`/`off` leaves formats untouched |
| `PUBLIC_ORIGIN` | empty | Public HTTPS origin, for cookie security |
| `REWRITE_SECURE_COOKIES` | `1` | Rename `__Secure-`/`__Host-` cookies over HTTP |
| `TLS_KEY` / `TLS_CERT` | empty | Serve HTTPS directly |

## Security / scope

- LAN-only. There is no authentication. Do not expose port `8500` to the
  internet.
- The proxy only forwards to the configured `youtube.com` plus the media-host
  allowlist (`googlevideo`, `gstatic`, `ggpht`, `googleusercontent`,
  `googleapis`, `ytimg`); it is not an open proxy.
- Cookies pass through the proxy. The TV's cookies for this origin are sent
  upstream; do not run this on a shared/untrusted host.
- UMP media is relayed through the Pi, so the Pi carries the video bytes. On a
  LAN this is fine; the CPU limit leaves headroom for a 1080p stream.
- Service workers are disabled so a stale shell cannot bypass the shim.

## Known limits

- **Ads.** Clearing `adPlacements`, `playerAds`, `adSlots`, and inline player
  ads is best-effort. Ads stitched into the UMP stream cannot be removed by any
  page-level shim.
- **Sign-in.** Over HTTP the cookie rename is only a partial workaround. If the
  flow jumps to `accounts.google.com`, the TV leaves the proxy; use HTTPS.
- **DRM.** Free videos may play over HTTP; rented/DRM titles need a secure
  context and Widevine.
- **Codecs and 1440p/2160p.** YouTube only serves above 1080p as VP9 or
  AV1; there is no H.264 4K for normal videos. The default `auto` policy keeps
  those formats when the browser reports support, so a 4K panel can expose
  1440p/2160p. `FORCE_AVC=1` (or `?tt_avc=1`) restores the old H.264-only list
  and caps playback at 1080p. `?tt_avc=0` disables filtering completely. Check
  `tv boot` for `vp9`/`av1` and `tv formats` for the kept `max`; if the browser
  reports those codecs as unsupported, the TV itself is the limit. The shell's
  720p autoplay/up-next cap is lifted in `/tv`.
- **Content check.** The `/tv` playback patch assumes the player request is
  plain JSON without `content-encoding`. If YouTube changes that, the TV shows
  its own confirmation screen; pressing OK there still plays.
- **First load.** The watch page is large (~1.5 MB) and rebuilt on every load;
  the TV may take a few seconds before the player appears.

## Next tests (on the TV)

1. Open `http://192.168.1.69:8500/tv`. It should show the Leanback home
   ("YouTube on TV"), not an App Store / unsupported-browser page and not the
   desktop web home.
2. Open a normal video. In the Pi log, look for `player request contentCheckOk`,
   `player rewrite … status=OK`, `tv relay`, `ump POST 200`, and `tv playing`.
   Video bytes come through the Pi, so `ump POST` byte counts should grow.
3. Pause for a couple of minutes, then resume. There should be no
   `proxy error … upstream timeout` and playback should continue.
4. If it stalls, report the `tv waiting` height and any `tv videoerror`,
   `xhrerror`, or `fetcherr` lines.
5. If ads remain, note whether they are UI slots (removed) or burned into the
   stream (not removable here).
6. If SponsorBlock fires, look for `tv sponsor-skip`. Disable it if it ever
   stalls playback.
7. Open Settings → Quality. If `tv boot` reports `vp9`/`av1` and `tv formats`
   reports `max:2160`, 1440p/2160p should be listed. If playback stalls on a
   high format, set `FORCE_AVC=1` in `docker-compose.yml` and rebuild; that
   returns to the H.264-only list (max 1080p).
8. Press Back with the HUD up, with a settings/description panel open, and with
   focus on a related video: it should dismiss one layer at a time and only
   leave the video from the player itself.
9. Open a channel page, move into a channel sub-page (Videos, Playlists, a
   shelf), then press Back: it should close any dialog first and then return to
   the channel page. If it instead jumps home, the log shows `tvback-page` for
   the hash you were on; report that hash.
