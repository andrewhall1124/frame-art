const grid = document.getElementById('grid');
const statusEl = document.getElementById('status');
const saveBar = document.getElementById('save-bar');
const saveBtn = document.getElementById('save-btn');
const clearBtn = document.getElementById('clear-btn');
const searchForm = document.getElementById('search-form');
const searchInput = document.getElementById('search-input');
const presetsEl = document.getElementById('presets');
const loadMoreBtn = document.getElementById('load-more');
const lightbox = document.getElementById('lightbox');
const lbImg = document.getElementById('lb-img');
const lbTitle = document.getElementById('lb-title');
const lbMeta = document.getElementById('lb-meta');
const lbSelect = document.getElementById('lb-select');
const lbClose = document.getElementById('lb-close');

const selected = new Map(); // "source:id" -> item
// Blobs fetched during a save attempt, kept so a second tap can re-share
// immediately if iOS revokes the user-activation window after long fetches.
let preparedFiles = null;
let preparedKey = '';
let searchToken = 0;
let feed = null;

// Neither museum treats art periods as first-class searchable concepts (AIC's
// style tag covers only a handful of works), so presets fan out curated
// artist queries instead and merge the streams.
const PRESETS = [
  {
    key: 'baroque',
    label: 'Baroque',
    terms: [
      { q: 'caravaggio', artist: true },
      { q: 'rembrandt', artist: true },
      { q: 'peter paul rubens', artist: true },
      { q: 'anthony van dyck', artist: true },
      { q: 'velazquez', artist: true },
      { q: 'johannes vermeer', artist: true },
      { q: 'frans hals', artist: true },
      { q: 'nicolas poussin', artist: true },
      { q: 'murillo', artist: true },
      { q: 'artemisia gentileschi', artist: true },
      { q: 'jusepe de ribera', artist: true },
      { q: 'claude lorrain', artist: true },
      { q: 'guercino', artist: true },
      { q: 'jan steen', artist: true },
      { q: 'baroque' },
    ],
  },
  {
    key: 'renaissance',
    label: 'Renaissance',
    terms: [
      { q: 'botticelli', artist: true },
      { q: 'titian', artist: true },
      { q: 'raphael', artist: true },
      { q: 'albrecht durer', artist: true },
      { q: 'giovanni bellini', artist: true },
      { q: 'el greco', artist: true },
      { q: 'hans holbein', artist: true },
      { q: 'lucas cranach', artist: true },
      { q: 'renaissance' },
    ],
  },
  {
    key: 'impressionism',
    label: 'Impressionism',
    terms: [
      { q: 'claude monet', artist: true },
      { q: 'pierre-auguste renoir', artist: true },
      { q: 'edgar degas', artist: true },
      { q: 'camille pissarro', artist: true },
      { q: 'berthe morisot', artist: true },
      { q: 'mary cassatt', artist: true },
      { q: 'alfred sisley', artist: true },
      { q: 'impressionism' },
    ],
  },
];

function setStatus(message) {
  statusEl.hidden = !message;
  statusEl.textContent = message || '';
}

function itemKey(item) {
  return `${item.source}:${item.id}`;
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
}

function interleave(...lists) {
  const out = [];
  const max = Math.max(0, ...lists.map((l) => l.length));
  for (let i = 0; i < max; i++) {
    for (const list of lists) if (list[i]) out.push(list[i]);
  }
  return out;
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

// --- Museum feeds (APIs called directly from the browser; both CORS-enabled).
// A feed yields batches of normalized items via next() until done.

const AIC_FIELDS = 'id,title,artist_display,date_display,image_id,is_public_domain';
const AIC_MAX_PAGES = 8;

function mapAic(a) {
  return {
    source: 'aic',
    id: String(a.id),
    title: a.title || 'Untitled',
    artist: a.artist_display || '',
    date: a.date_display || '',
    thumb: `https://www.artic.edu/iiif/2/${a.image_id}/full/400,/0/default.jpg`,
    view: `https://www.artic.edu/iiif/2/${a.image_id}/full/843,/0/default.jpg`,
    // Candidate full-res URLs, best first; 843px wide is always available.
    full: [
      `https://www.artic.edu/iiif/2/${a.image_id}/full/1686,/0/default.jpg`,
      `https://www.artic.edu/iiif/2/${a.image_id}/full/843,/0/default.jpg`,
    ],
  };
}

function createAicFeed(term, pageSize = 10) {
  let page = 1;
  let done = false;
  return {
    get done() {
      return done;
    },
    async next() {
      if (done) return [];
      const params = new URLSearchParams({
        'query[term][is_public_domain]': 'true',
        limit: String(pageSize),
        page: String(page),
        fields: AIC_FIELDS,
      });
      if (term.q) params.set('q', term.q);
      const res = await fetch(`https://api.artic.edu/api/v1/artworks/search?${params}`);
      if (!res.ok) {
        done = true;
        throw new Error(`AIC ${res.status}`);
      }
      const data = (await res.json()).data || [];
      page += 1;
      if (data.length < pageSize || page > AIC_MAX_PAGES) done = true;
      return data.filter((a) => a.image_id && a.is_public_domain).map(mapAic);
    },
  };
}

const MET_API = 'https://collectionapi.metmuseum.org/public/collection/v1';
const MET_MAX_IDS = 120; // bound per-query object fan-out

function mapMet(o) {
  return {
    source: 'met',
    id: String(o.objectID),
    title: o.title || 'Untitled',
    artist: o.artistDisplayName || '',
    date: o.objectDate || '',
    thumb: o.primaryImageSmall || o.primaryImage,
    view: o.primaryImage,
    full: [o.primaryImage],
  };
}

function createMetFeed(term, batchSize = 10) {
  let ids = null;
  let pos = 0;
  let done = !term.q; // MET has no useful browse-without-query mode
  return {
    get done() {
      return done;
    },
    async next() {
      if (done) return [];
      if (!ids) {
        // Note: the API's artistOrCulture flag returns 0 results for any
        // query (verified 2026-07); plain q matches artist names well.
        const params = new URLSearchParams({ q: term.q, hasImages: 'true' });
        const res = await fetch(`${MET_API}/search?${params}`);
        if (!res.ok) {
          done = true;
          throw new Error(`MET ${res.status}`);
        }
        ids = ((await res.json()).objectIDs || []).slice(0, MET_MAX_IDS);
      }
      // Search only returns IDs; page through them, keeping public-domain
      // objects that actually have an image.
      const out = [];
      while (out.length < batchSize && pos < ids.length) {
        const chunk = ids.slice(pos, pos + 25);
        pos += chunk.length;
        const objects = await mapLimit(chunk, 6, (id) =>
          fetch(`${MET_API}/objects/${id}`)
            .then((r) => (r.ok ? r.json() : null))
            .catch(() => null)
        );
        out.push(...objects.filter((o) => o && o.isPublicDomain && o.primaryImage).map(mapMet));
      }
      if (pos >= ids.length) done = true;
      return out;
    },
  };
}

function createTermFeed(term) {
  const sources = [createAicFeed(term), createMetFeed(term)];
  return {
    get done() {
      return sources.every((s) => s.done);
    },
    async next() {
      const batches = await Promise.all(
        sources.map((s) => (s.done ? [] : s.next().catch(() => [])))
      );
      return interleave(...batches);
    },
  };
}

// Draws from a couple of term feeds at a time, replacing exhausted ones with
// the next term, and dedupes since one artwork can match several terms.
function createPresetFeed(preset) {
  const terms = shuffle([...preset.terms]);
  const pool = [];
  const seen = new Set();
  return {
    get done() {
      return terms.length === 0 && pool.length === 0;
    },
    async next() {
      while (pool.length < 2 && terms.length) pool.push(createTermFeed(terms.shift()));
      const batches = await Promise.all(pool.map((f) => f.next()));
      for (let i = pool.length - 1; i >= 0; i--) {
        if (pool[i].done) pool.splice(i, 1);
      }
      const items = [];
      for (const item of interleave(...batches)) {
        const key = itemKey(item);
        if (seen.has(key)) continue;
        seen.add(key);
        items.push(item);
      }
      return items;
    },
  };
}

// --- UI ---

function updateSaveBar() {
  const n = selected.size;
  saveBar.hidden = n === 0;
  saveBtn.textContent = n === 1 ? 'Save 1 to Photos' : `Save ${n} to Photos`;
  saveBtn.disabled = false;
}

function buildCard(item) {
  const card = document.createElement('div');
  card.className = 'card';
  if (selected.has(itemKey(item))) card.classList.add('selected');

  const img = document.createElement('img');
  img.src = item.thumb;
  img.alt = item.title;
  img.loading = 'lazy';

  const caption = document.createElement('span');
  caption.className = 'caption';
  caption.textContent = item.artist ? `${item.title} — ${item.artist}` : item.title;

  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'check';
  check.setAttribute('aria-label', 'Select artwork');
  check.textContent = '✓';
  check.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleSelect(item, card);
  });

  card.append(img, check, caption);
  card.addEventListener('click', () => openLightbox(item, card));
  return card;
}

// --- Lightbox ---

let lbItem = null;
let lbCard = null;

function updateLbSelect() {
  if (!lbItem) return;
  const isSelected = selected.has(itemKey(lbItem));
  lbSelect.textContent = isSelected ? '✓ Selected' : 'Select';
  lbSelect.classList.toggle('on', isSelected);
}

function openLightbox(item, card) {
  lbItem = item;
  lbCard = card;
  // Show the (already cached) thumb instantly, swap in the sharper render
  // once it has loaded.
  lbImg.src = item.thumb;
  if (item.view && item.view !== item.thumb) {
    const hi = new Image();
    hi.onload = () => {
      if (lbItem === item) lbImg.src = item.view;
    };
    hi.src = item.view;
  }
  lbImg.alt = item.title;
  lbTitle.textContent = item.title;
  lbMeta.textContent = [item.artist, item.date].filter(Boolean).join(' · ');
  updateLbSelect();
  lightbox.hidden = false;
}

function closeLightbox() {
  lightbox.hidden = true;
  lbItem = null;
  lbCard = null;
  lbImg.src = '';
}

function appendResults(items) {
  for (const item of items) grid.append(buildCard(item));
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

// Pull batches from the current feed until something rendered (a preset
// round can come back empty when every hit was a duplicate).
async function pullMore(token) {
  let appended = 0;
  let failed = false;
  for (let round = 0; round < 3 && appended === 0 && !feed.done; round++) {
    let items = [];
    try {
      items = await feed.next();
    } catch (err) {
      console.error(err);
      failed = true;
      break;
    }
    if (token !== searchToken) return 0;
    appendResults(items);
    appended += items.length;
  }
  if (token === searchToken) {
    loadMoreBtn.hidden = feed.done;
    if (grid.children.length === 0) {
      setStatus(
        failed
          ? 'Could not reach the museum APIs. Check your connection and try again.'
          : 'No public-domain artworks found. Try another search.'
      );
    }
  }
  return appended;
}

async function startFeed(newFeed) {
  const token = ++searchToken;
  feed = newFeed;
  grid.replaceChildren();
  loadMoreBtn.hidden = true;
  setStatus('Loading…');
  await pullMore(token);
  if (token === searchToken && grid.children.length > 0) setStatus('');
}

function setActivePreset(key) {
  presetsEl.querySelectorAll('.chip').forEach((c) => {
    c.classList.toggle('active', c.dataset.key === key);
  });
}

function renderPresets() {
  for (const preset of PRESETS) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip';
    chip.dataset.key = preset.key;
    chip.textContent = preset.label;
    chip.addEventListener('click', () => {
      searchInput.value = '';
      setActivePreset(preset.key);
      startFeed(createPresetFeed(preset));
    });
    presetsEl.append(chip);
  }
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

// --- Wiring ---

searchForm.addEventListener('submit', (e) => {
  e.preventDefault();
  searchInput.blur();
  setActivePreset(null);
  startFeed(createTermFeed({ q: searchInput.value.trim() }));
});

loadMoreBtn.addEventListener('click', async () => {
  loadMoreBtn.disabled = true;
  loadMoreBtn.textContent = 'Loading…';
  await pullMore(searchToken);
  loadMoreBtn.disabled = false;
  loadMoreBtn.textContent = 'Load more';
});

lbSelect.addEventListener('click', () => {
  if (!lbItem) return;
  toggleSelect(lbItem, lbCard);
  updateLbSelect();
});
lbClose.addEventListener('click', closeLightbox);
lightbox.addEventListener('click', (e) => {
  if (e.target === lightbox) closeLightbox();
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !lightbox.hidden) closeLightbox();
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

renderPresets();
// Default landing: the owner's main use case.
setActivePreset('baroque');
startFeed(createPresetFeed(PRESETS[0]));
