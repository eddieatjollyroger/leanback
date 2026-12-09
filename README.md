# YouTube TV leanback proxy (prototype)

This is the TizenTube architecture without Tizen: the Pi serves
`www.youtube.com/tv` through its own origin, strips the page's CSP, and injects
a small shim before the app boots. The shim removes ad slots from InnerTube
JSON, optionally forces H.264, adds SponsorBlock skips, and sends diagnostics
back to the proxy log.

It does **not** use TizenTube code. TizenTube is GPL-3.0 and depends on Tizen
APIs (`tizen`, `h5vcc`, SDB/CDP); this is a clean, dependency-free
reimplementation of the useful web-page behavior.

## What is proven

- `https://www.youtube.com/tv` returns the real TV app (**213 KB**) when the
  request uses a Cobalt user agent, not the "go to the app store" page.
- The TV app uses relative `/youtubei/v1/...` and `/s/...` URLs, so a reverse
  proxy on the LAN can serve it.
- The page has a nonce-based CSP with `require-trusted-types-for 'script'`.
  The proxy removes both the header and the meta tag; the app's own
  `trustedTypes.createPolicy` calls still work without enforcement.

## What is still unproven

- **Sign-in.** Plain HTTP cannot store `__Secure-`/`__Host-` cookies directly,
  so the proxy renames them to `TT_Secure-*` / `TT_Host-*` on the way down and
  restores the real names on the way up. That is a LAN-only workaround. If the
  sign-in flow bounces to `accounts.google.com`, the TV leaves the proxy and it
  will fail; HTTPS is the reliable path (see below).
- **DRM.** EME/Widevine needs a secure context. Free videos may play over HTTP;
  rented/DRM titles likely will not.
- **Codec forcing.** The shim filters `streamingData.adaptiveFormats` down to
  AVC. The Cobalt TV app also has a UMP/SABR path (`/initplayback`) where the
  format is negotiated internally, so the filter may not apply there. Treat
  `tt_avc` as best-effort and rely on the `tv playing` height / `tv videoerror`
  logs to see what actually played.
- **Ads.** Clearing `adPlacements`, `playerAds`, and `adSlots` is best-effort.
  Server-stitched/UMP ads cannot be removed by any page-level shim.
- **Consent.** If YouTube redirects to `consent.youtube.com`, the TV leaves the
  proxy. Accept consent once in a normal browser on the same network, or add a
  `SOCS` cookie, before testing.
- **CORS / absolute URLs.** The shim rewrites absolute `youtube.com` fetch/XHR
  calls back to the proxy. Static assets and `googlevideo` media stay direct.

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

## Docker (recommended)

The image is built locally (`leanback-proxy:latest`); the only pull is the
`node:22-bookworm-slim` base. The server has no npm dependencies. The compose
file uses `network_mode: host` and an absolute build context, so it matches the
other Pi services.

To build/run it on a machine that is not the Pi (e.g. a Mac with Docker):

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

Then open on the TV:

```text
http://192.168.1.69:8500/tv
```

To compare codec behavior, open `?tt_avc=0`:

```text
http://192.168.1.69:8500/tv?tt_avc=0
```

Default is `tt_avc=1` (force H.264 / no VP9/AV1), which is the safer choice on
VIDAA. The query is stripped before the request goes to YouTube.

## Updating

This is the part that behaves like TizenTube's auto-updating script: the TV
loads `/__tt/inject.js` from the Pi on every launch with `cache-control:
no-store`. Edit `public/inject.js` on the Pi (or redeploy), and the next launch
uses it. No TV-side install or tile change is needed.

The container is rebuilt by `./deploy.sh` (`docker compose up -d --build`). If
you only change the shim, a redeploy is still the simplest path.

## Diagnostics

The shim posts small events to `/__tt/log`. The server prints them as `tv ...`
lines in the container log. On the Pi:

```sh
docker logs -f leanback-proxy
# or, from the source directory:
docker compose logs -f leanback-proxy
```

Events to look for:

- `tv boot` — shim loaded
- `tv video` / `tv metadata` / `tv playing` — player found and started
- `tv waiting` / `tv stalled` — buffering; includes current height
- `tv videoerror` — media element error
- `tv sponsor-segments` / `tv sponsor-skip` — SponsorBlock worked
- `tv ads` — an ad array was cleared

Health:

```text
http://192.168.1.69:8500/__tt/health
```

## HTTPS (needed for sign-in and DRM)

Two ways:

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
| `UPSTREAM_UA` | Cobalt TV UA | User agent sent upstream |
| `SPOOF_UA` | `1` | Also override `navigator.userAgent` in the page |
| `PUBLIC_ORIGIN` | empty | Public HTTPS origin, for cookie security |
| `REWRITE_SECURE_COOKIES` | `1` | Rename `__Secure-`/`__Host-` cookies over HTTP |
| `TLS_KEY` / `TLS_CERT` | empty | Serve HTTPS directly |

## Security / scope

- LAN-only prototype. There is no authentication. Do not expose port `8500`
  to the internet.
- The proxy only forwards to the configured `www.youtube.com`; it is not an
  open proxy.
- Cookies pass through the proxy. The TV's cookies for this origin are sent
  upstream; do not run this on a shared/untrusted host.
- Video bytes go directly from `googlevideo` to the TV, not through the Pi.
- Service workers are disabled so a stale shell cannot bypass the shim.

## Signing in on the TV

The TV app starts signed out with a **Get started** button. Choose it and use
the on-screen QR code / `yt.be/activate` code on a phone or laptop. That flow
completes through a device-code poll, not by the TV following a Google page, so
it has a chance to work over HTTP.

After it returns, confirm the header no longer says *Get started*, then open a
video. If sign-in loops, or the TV jumps to an `accounts.google.com` URL, stop
and move to HTTPS; the HTTP cookie rename is only a partial workaround.

## Next tests (on the TV)

1. Open `http://192.168.1.69:8500/tv`. It should render the YouTube TV interface
   (title *YouTube on TV*), not a phone / App Store page.
2. Sign in with the device code (see above).
3. Play a normal video. In the Pi log, look for `tv playing` and the reported
   height. Video bytes should come straight from `googlevideo`, not the Pi.
4. If it stutters, compare the default H.264 mode with `?tt_avc=0`.
5. If ads remain, note whether they are UI ad slots (`adPlacements`, which the
   shim clears) or burned into the stream (cannot be cleared).
6. If SponsorBlock fires, look for `tv sponsor-skip`. Disable the feature if it
   ever stalls playback.
