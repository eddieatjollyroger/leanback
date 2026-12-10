# YouTube web proxy for VIDAA (self-hosted)

This serves the normal `www.youtube.com` web player through a small Node
process on the Pi. The TV opens one URL, the proxy strips CSP, removes ad slots
from InnerTube responses, injects a compatibility shim, and relays UMP media so
the browser can play it from a LAN origin.

It does **not** use TizenTube code. TizenTube is GPL-3.0 and depends on Tizen
APIs; this is a dependency-free reimplementation of the useful behavior.

## Why the web player

The `/tv` (Leanback/Cobalt) app was tried first and abandoned: its player uses
UMP/onesie, a bidirectional streaming POST that the TV-side client speaks but a
plain page cannot. It also gates playback on Cobalt checks and sign-in.

The standard web player works, with one constraint: its adaptive formats have
**no plain media URL** and **no cipher** — playback goes through
`serverAbrStreamingUrl` (UMP, a POST to `googlevideo`). The browser cannot make
that call cross-origin, so:

- the server keeps `serverAbrStreamingUrl` **absolute** (the player only enables
  UMP when it recognizes a googlevideo endpoint),
- the client shim rewrites the actual request to `/__tt/gv/...`,
- the server forwards it to `googlevideo` over HTTP/1.1 and streams the reply.

The tradeoff the user accepted: desktop-style web UI instead of the 10-foot
Leanback grid, in exchange for reliable playback.

## What works (verified locally)

- `/watch?v=…` loads the real web player with `playabilityStatus=OK` and 34
  adaptive formats.
- The shim relays `videoplayback` UMP POSTs: `200 application/vnd.yt-ump`,
  ~1 MB streamed, `video.readyState=4`, buffer grows to ~20 s.
- `gstatic` lottie/icons and `generateIT` calls go through the same relay (no
  CORS/XHR errors in a clean run).
- Inline `ytInitialPlayerResponse` and `/youtubei/v1/player` ad arrays are
  removed server-side; DOM ads are hidden client-side.

## URLs

```text
http://192.168.1.69:8500/              # web YouTube (proxied)
http://192.168.1.69:8500/tv            # 302 -> / (keeps the existing tile)
http://192.168.1.69:8500/__tt/health   # health check
```

The existing VIDAA Home tile may keep pointing at `/tv`. No TV-side reinstall is
needed when this server changes: the page and shim are fetched from the Pi on
every launch (`cache-control: no-store`).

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

- `tv boot` — shim loaded; includes `mode`, `relay`, `secure`, `eme`, codec
  support
- `tv video` / `tv playing` — player found and started
- `tv waiting` / `tv stalled` — buffering; includes current height
- `tv videoerror` — media element error
- `tv relay` / `relay` — a media URL was rewritten to `/__tt/gv/`
- `ump POST` — relayed UMP response and byte count (server log)
- `tv ads` — an ad array was cleared
- `tv sponsor-segments` / `tv sponsor-skip` — SponsorBlock worked
- `tv rejection` / `xhrerror` / `fetcherr` — something the shim could not route

Health:

```text
http://192.168.1.69:8500/__tt/health
```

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
| `FORCE_AVC` | `1` | Filter formats to H.264 where the response exposes choices |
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
- **Codecs.** The web player negotiates formats inside UMP. The AVC filter only
  affects responses that expose codec choices, so treat `tt_avc` as best-effort
  and watch the reported height in `tv playing`.
- **First load.** The watch page is large (~1.5 MB) and rebuilt on every load;
  the TV may take a few seconds before the player appears.

## Next tests (on the TV)

1. Open `http://192.168.1.69:8500/tv`. It should redirect to the web YouTube
   home and render, not show an App Store / unsupported-browser page.
2. Open a normal video. In the Pi log, look for `tv relay`, `ump POST 200`, and
   `tv playing`. Video bytes now come through the Pi, so `ump POST` byte counts
   should grow.
3. If it stalls, report the `tv waiting` height and any `tv videoerror`,
   `xhrerror`, or `fetcherr` lines.
4. If ads remain, note whether they are UI slots (removed) or burned into the
   stream (not removable here).
5. If SponsorBlock fires, look for `tv sponsor-skip`. Disable it if it ever
   stalls playback.
