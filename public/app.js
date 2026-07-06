const grid = document.getElementById('grid');
const statusEl = document.getElementById('status');
const saveBar = document.getElementById('save-bar');
const saveBtn = document.getElementById('save-btn');
const clearBtn = document.getElementById('clear-btn');
const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');

const selected = new Map(); // "source:id" -> item
// Blobs fetched during a save attempt, kept so a second tap can re-share
// immediately if iOS revokes the user-activation window after long fetches.
let preparedFiles = null;
let preparedKey = '';
let searchToken = 0;

function setStatus(message) {
  statusEl.hidden = !message;
  statusEl.textContent = message || '';
}

function itemKey(item) {
  return `${item.source}:${item.id}`;
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return results;
}

// --- Museum APIs (called directly from the browser; both are CORS-enabled) ---

const AIC_FIELDS = 'id,title,artist_display,date_display,image_id,is_public_domain';

async function searchAic(q, limit = 24) {
  const params = new URLSearchParams({
    'query[term][is_public_domain]': 'true',
    limit: String(limit),
    fields: AIC_FIELDS,
  });
  if (q) params.set('q', q);
  const res = await fetch(`https://api.artic.edu/api/v1/artworks/search?${params}`);
  if (!res.ok) throw new Error(`AIC ${res.status}`);
  const data = await res.json();
  return (data.data || [])
    .filter((a) => a.image_id && a.is_public_domain)
    .map((a) => ({
      source: 'aic',
      id: String(a.id),
      title: a.title || 'Untitled',
      artist: a.artist_display || '',
      thumb: `https://www.artic.edu/iiif/2/${a.image_id}/full/400,/0/default.jpg`,
      // Candidate full-res URLs, best first; 843px wide is always available.
      full: [
        `https://www.artic.edu/iiif/2/${a.image_id}/full/1686,/0/default.jpg`,
        `https://www.artic.edu/iiif/2/${a.image_id}/full/843,/0/default.jpg`,
      ],
    }));
}

const MET_API = 'https://collectionapi.metmuseum.org/public/collection/v1';

async function searchMet(q, limit = 24) {
  if (!q) return [];
  const res = await fetch(`${MET_API}/search?q=${encodeURIComponent(q)}&hasImages=true`);
  if (!res.ok) throw new Error(`MET ${res.status}`);
  const data = await res.json();
  // Search only returns IDs; over-fetch objects because many lack a
  // public-domain image.
  const ids = (data.objectIDs || []).slice(0, limit * 2.5);
  const objects = await mapLimit(ids, 6, (id) =>
    fetch(`${MET_API}/objects/${id}`)
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null)
  );
  return objects
    .filter((o) => o && o.isPublicDomain && o.primaryImage)
    .slice(0, limit)
    .map((o) => ({
      source: 'met',
      id: String(o.objectID),
      title: o.title || 'Untitled',
      artist: o.artistDisplayName || '',
      thumb: o.primaryImageSmall || o.primaryImage,
      full: [o.primaryImage],
    }));
}

function interleave(a, b) {
  const out = [];
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    if (a[i]) out.push(a[i]);
    if (b[i]) out.push(b[i]);
  }
  return out;
}

// --- UI ---

function updateSaveBar() {
  const n = selected.size;
  saveBar.hidden = n === 0;
  saveBtn.textContent = n === 1 ? 'Save 1 to Photos' : `Save ${n} to Photos`;
  saveBtn.disabled = false;
}

function renderResults(results) {
  grid.replaceChildren();
  for (const item of results) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'card';
    if (selected.has(itemKey(item))) card.classList.add('selected');

    const img = document.createElement('img');
    img.src = item.thumb;
    img.alt = item.title;
    img.loading = 'lazy';

    const caption = document.createElement('span');
    caption.className = 'caption';
    caption.textContent = item.artist ? `${item.title} — ${item.artist}` : item.title;

    const check = document.createElement('span');
    check.className = 'check';
    check.textContent = '✓';

    card.append(img, check, caption);
    card.addEventListener('click', () => toggleSelect(item, card));
    grid.append(card);
  }
}

function toggleSelect(item, card) {
  const key = itemKey(item);
  if (selected.has(key)) {
    selected.delete(key);
    card.classList.remove('selected');
  } else {
    selected.set(key, item);
    card.classList.add('selected');
  }
  preparedFiles = null;
  updateSaveBar();
}

async function search(q) {
  const token = ++searchToken;
  setStatus('Loading…');
  grid.replaceChildren();
  const [aic, met] = await Promise.all([
    searchAic(q).catch((e) => (console.error(e), null)),
    searchMet(q).catch((e) => (console.error(e), null)),
  ]);
  if (token !== searchToken) return; // a newer search superseded this one
  if (aic === null && met === null) {
    setStatus('Could not reach the museum APIs. Check your connection and try again.');
    return;
  }
  const results = interleave(aic || [], met || []);
  setStatus(results.length ? '' : 'No public-domain artworks found. Try another search.');
  renderResults(results);
}

// --- Saving ---

function safeFilename(item) {
  const base = `${item.title} - ${item.artist}`.replace(/[^\w\s-]/g, '').trim();
  return `${base.slice(0, 80) || 'artwork'}.jpg`;
}

async function fetchImageBlob(item) {
  // Try the museum CDN directly (needs CORS), then our proxy fallback.
  const attempts = [
    ...item.full,
    ...item.full.map((u) => `/api/image?url=${encodeURIComponent(u)}`),
  ];
  for (const url of attempts) {
    try {
      const res = await fetch(url);
      if (!res.ok) continue;
      const blob = await res.blob();
      if (blob.type.startsWith('image/')) return blob;
    } catch {
      // CORS or network failure — try the next candidate.
    }
  }
  throw new Error(`All image sources failed for ${itemKey(item)}`);
}

async function fetchSelectedFiles(items) {
  const files = [];
  for (let i = 0; i < items.length; i++) {
    saveBtn.textContent = `Preparing ${i + 1} of ${items.length}…`;
    const blob = await fetchImageBlob(items[i]);
    files.push(new File([blob], safeFilename(items[i]), { type: blob.type }));
  }
  return files;
}

async function saveSelected() {
  const items = [...selected.values()];
  if (!items.length) return;
  const key = items.map(itemKey).join('|');
  saveBtn.disabled = true;
  setStatus('');
  try {
    let files = preparedKey === key ? preparedFiles : null;
    if (!files) {
      files = await fetchSelectedFiles(items);
      preparedFiles = files;
      preparedKey = key;
    }
    if (navigator.canShare && navigator.canShare({ files })) {
      await navigator.share({ files });
      selected.clear();
      preparedFiles = null;
      document.querySelectorAll('.card.selected').forEach((c) => c.classList.remove('selected'));
    } else {
      // Desktop / unsupported browsers: download instead.
      for (const file of files) {
        const a = document.createElement('a');
        a.href = URL.createObjectURL(file);
        a.download = file.name;
        a.click();
        URL.revokeObjectURL(a.href);
      }
    }
  } catch (err) {
    if (err.name === 'NotAllowedError') {
      // iOS revoked the tap's activation while we fetched; blobs are cached now.
      setStatus('Images ready — tap Save again to open the share sheet.');
    } else if (err.name !== 'AbortError') {
      setStatus('Saving failed. Please try again.');
      console.error(err);
    }
  } finally {
    updateSaveBar();
  }
}

searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  searchInput.blur();
  search(searchInput.value.trim());
});
saveBtn.addEventListener('click', saveSelected);
clearBtn.addEventListener('click', () => {
  selected.clear();
  preparedFiles = null;
  document.querySelectorAll('.card.selected').forEach((c) => c.classList.remove('selected'));
  updateSaveBar();
});

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js');
}

search('');
