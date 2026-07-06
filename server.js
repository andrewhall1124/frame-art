// Frame Art — zero-dependency server: static frontend + image-proxy fallback.
// The PWA talks to the museum APIs directly (they are CORS-enabled and less
// likely to block a real browser than this server's datacenter IP). The proxy
// exists only for image hosts that lack CORS headers, so the browser can still
// obtain image bytes for the iOS share sheet.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// Only proxy known museum image hosts — never act as an open proxy.
const ALLOWED_IMAGE_HOSTS = new Set([
  'images.metmuseum.org',
  'www.artic.edu',
]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

async function handleImage(res, rawUrl) {
  let target;
  try {
    target = new URL(rawUrl);
  } catch {
    sendJson(res, 400, { error: 'Invalid url' });
    return;
  }
  if (target.protocol !== 'https:' || !ALLOWED_IMAGE_HOSTS.has(target.hostname)) {
    sendJson(res, 403, { error: 'Host not allowed' });
    return;
  }
  const upstream = await fetch(target, {
    headers: { 'user-agent': 'FrameArt/0.1 (personal art PWA)' },
  });
  const type = upstream.headers.get('content-type') || '';
  if (!upstream.ok || !type.startsWith('image/')) {
    sendJson(res, 502, { error: `Upstream ${upstream.status}` });
    return;
  }
  res.writeHead(200, {
    'content-type': type,
    'cache-control': 'public, max-age=86400',
  });
  Readable.fromWeb(upstream.body).pipe(res);
}

function serveStatic(res, urlPath) {
  const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
  const filePath = path.join(PUBLIC_DIR, path.normalize(rel));
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403).end();
    return;
  }
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('Not found');
      return;
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(filePath)] || 'application/octet-stream',
    });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (url.pathname === '/api/image') {
      await handleImage(res, url.searchParams.get('url') || '');
    } else if (req.method === 'GET') {
      serveStatic(res, url.pathname);
    } else {
      res.writeHead(405).end();
    }
  } catch (err) {
    console.error(`${req.method} ${req.url} failed:`, err.message);
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal error' });
  }
});

server.listen(PORT, () => {
  console.log(`Frame Art listening on http://localhost:${PORT}`);
});
