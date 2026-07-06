# Frame Art

A small PWA for browsing open-access museum art (Art Institute of Chicago and
The MET) and saving selected pieces to your photo library.

Live: https://frame-art-production.up.railway.app — deployed on Railway,
auto-deploys from `main`.

## How it works

- `server.js` — zero-dependency Node server. Serves the frontend and provides
  a host-allowlisted image proxy for museum CDNs that lack CORS headers (the
  browser needs the raw image bytes to attach them to the share sheet).
- `public/` — vanilla JS PWA. It calls the AIC and MET APIs directly from the
  browser (both are CORS-enabled, and museum WAFs are friendlier to real
  browsers than to server IPs). Search, tap artworks to select them, then
  **Save N to Photos** opens the share sheet with the full-res images attached;
  on iOS choose "Save Images" to drop them into your photo library. On
  browsers without file sharing the images download instead.

Only public-domain works with images are shown.

## Run

```sh
npm start           # serves on :3000 (PORT env var to override)
npm run gen-icons   # regenerate PWA icons (committed, rarely needed)
```

Note: installing as a PWA and the share-sheet save require HTTPS (or
localhost), so put it behind a TLS proxy when hosting.
