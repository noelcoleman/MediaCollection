import { decryptSecret, isValidPin, WrongPinError } from './crypto.js';
import { GitHubRepo, GitHubError } from './github.js';
import { searchArtwork, findBestArtwork, lookupImdb, imdbUrl, wikiUrl } from './artwork.js';

const DATA_PATH = 'collection.json';
const AUTH_PATH = 'auth.json';
const FORMATS = ['DVD', 'Blu-ray', '4K UHD'];
const STICKER_TEXT = { 'DVD': 'DVD', 'Blu-ray': 'BLU\nRAY', '4K UHD': '4K\nUHD' };
const TOKEN_KEY = 'mediacollection:token';
const PREFS_KEY = 'mediacollection:prefs';
const DEFAULT_TITLE = 'My DVD & Blu-ray Collection';

const ICONS = {
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 10 0v3"/><rect x="4" y="10" width="16" height="11" rx="2"/></svg>',
  unlock: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 10V7a5 5 0 0 1 9.6-2"/><rect x="4" y="10" width="16" height="11" rx="2"/></svg>',
};

const $ = (sel) => document.querySelector(sel);
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const state = {
  collection: emptyCollection(),
  loaded: false,
  loadError: null,
  auth: null,      // contents of auth.json (null when editing isn't set up)
  repo: null,      // GitHubRepo while unlocked
  query: '',
  format: 'all',
  sort: 'title',
  view: 'shelf',
  lastFormat: 'Blu-ray',
  editing: null,   // the item open in the edit dialog (null when adding)
  art: null,       // cover art chosen in the edit dialog
  busy: false,
  cols: 0,
  broken: new Set(), // poster URLs that failed to load
};

// ---------- data helpers ----------

function emptyCollection() {
  return { title: DEFAULT_TITLE, updated: null, items: [] };
}

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
}

function fold(text) {
  return String(text ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();
}

function parseYear(value) {
  const n = parseInt(value, 10);
  return n >= 1880 && n <= 2100 ? n : null;
}

function normalizeFormat(value) {
  const v = fold(value).replace(/[^a-z0-9]/g, '');
  if (!v) return null;
  if (v.includes('4k') || v.includes('uhd')) return '4K UHD';
  if (v.includes('blu') || v === 'bd' || v === 'br') return 'Blu-ray';
  if (v.includes('dvd')) return 'DVD';
  return null;
}

function formatClass(format) {
  return { 'DVD': 'dvd', 'Blu-ray': 'bluray', '4K UHD': 'uhd' }[format] || 'other';
}

function validPoster(url) {
  return typeof url === 'string' && /^https:\/\/\S+$/i.test(url.trim()) ? url.trim() : null;
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title ?? '').trim();
  if (!title) return null;
  const item = {
    ...raw,
    id: String(raw.id || newId()),
    title,
    year: parseYear(raw.year),
    format: normalizeFormat(raw.format) || String(raw.format ?? '').trim() || 'DVD',
    notes: String(raw.notes ?? '').trim(),
    added: raw.added || null,
  };
  // Optional fields are left out of the file when empty.
  const optional = {
    poster: validPoster(raw.poster),
    wiki: typeof raw.wiki === 'string' && raw.wiki.trim() ? raw.wiki.trim() : null,
    imdb: /^tt\d+$/.test(raw.imdb || '') ? raw.imdb : null,
    noArt: raw.noArt === true ? true : null,
  };
  for (const [key, value] of Object.entries(optional)) {
    if (value) item[key] = value;
    else delete item[key];
  }
  return item;
}

function normalizeCollection(data) {
  const src = Array.isArray(data) ? { items: data } : (data && typeof data === 'object' ? data : {});
  return {
    ...src,
    title: typeof src.title === 'string' && src.title.trim() ? src.title.trim() : DEFAULT_TITLE,
    updated: src.updated || null,
    items: (Array.isArray(src.items) ? src.items : []).map(normalizeItem).filter(Boolean),
  };
}

const sortTitle = (title) => fold(title).replace(/^(the|a|an)\s+/, '');
const sameDisc = (a, b) => fold(a.title) === fold(b.title) && a.format === b.format;
const describeItem = (item) => `${item.title}${item.year ? ` (${item.year})` : ''}, ${item.format}`;
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Finds an item in a freshly fetched list: by id, or by its contents if the id was regenerated.
function findIndex(items, target) {
  const i = items.findIndex((it) => it.id === target.id);
  if (i >= 0) return i;
  return items.findIndex((it) => it.title === target.title && it.format === target.format
    && it.year === target.year && it.notes === target.notes);
}

function groupLetter(title) {
  const c = sortTitle(title).charAt(0).toUpperCase();
  return /[A-Z]/.test(c) ? c : '#';
}

function visibleItems() {
  const terms = fold(state.query).split(/\s+/).filter(Boolean);
  const items = state.collection.items.filter((it) => {
    if (state.format !== 'all' && it.format !== state.format) return false;
    if (!terms.length) return true;
    const hay = fold(`${it.title} ${it.year ?? ''} ${it.format} ${it.notes}`);
    return terms.every((t) => hay.includes(t));
  });
  const byTitle = (a, b) => collator.compare(sortTitle(a.title), sortTitle(b.title)) || (a.year ?? 0) - (b.year ?? 0);
  const compare = {
    'title': byTitle,
    'year-desc': (a, b) => (b.year ?? 0) - (a.year ?? 0) || byTitle(a, b),
    'year-asc': (a, b) => (a.year ?? 9999) - (b.year ?? 9999) || byTitle(a, b),
    'added': (a, b) => String(b.added ?? '').localeCompare(String(a.added ?? '')) || byTitle(a, b),
  }[state.sort] || byTitle;
  return items.sort(compare);
}

function parseBulk(text, defaultFormat) {
  const out = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let title; let year = null; let format = null; let notes = '';
    if (line.includes('\t')) {
      // Pasted spreadsheet row: title, year, format, notes
      const cols = line.split('\t').map((s) => s.trim());
      title = cols[0];
      year = parseYear(cols[1]);
      format = normalizeFormat(cols[2]);
      notes = cols[3] || '';
      if (fold(title) === 'title') continue; // header row
    } else {
      const m = line.match(/^(.*?)\s*[([](\d{4})[)\]]\s*$/);
      title = m ? m[1] : line;
      year = m ? parseYear(m[2]) : null;
    }
    title = title.trim();
    if (title) out.push({ title, year, format: format || defaultFormat, notes });
  }
  return out;
}

function withTimeout(promise, ms) {
  return Promise.race([promise, sleep(ms).then(() => null)]);
}

// ---------- DOM helpers ----------

function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children.filter((c) => c != null && c !== false));
  return node;
}

function field(form, name) {
  return form.elements.namedItem(name);
}

let toastTimer;
function toast(message, isError = false) {
  const t = $('#toast');
  t.textContent = message;
  t.classList.toggle('error', isError);
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), isError ? 7000 : 3500);
}

function describeError(err) {
  if (err instanceof GitHubError) {
    switch (err.status) {
      case 0: return err.message;
      case 401: return 'GitHub rejected the access token. It may have expired or been revoked. Open setup to add a new one.';
      case 403: return /rate limit/i.test(err.message)
        ? 'GitHub rate limit reached. Try again in a few minutes.'
        : 'The access token can’t write to this repository. It needs “Contents: Read and write” permission.';
      case 404: return 'Repository not found. Check the token has access to it, or run setup again.';
      default: return `GitHub error (${err.status}): ${err.message}`;
    }
  }
  if (err instanceof SyntaxError) return 'collection.json on GitHub isn’t valid JSON. Fix the file in the repository and try again.';
  return err?.message || String(err);
}

function fillFormatSelect(select, selected) {
  // Keep a hand-entered format (e.g. "VHS") selectable so editing doesn't silently change it.
  const formats = !selected || FORMATS.includes(selected) ? FORMATS : [...FORMATS, selected];
  select.replaceChildren(...formats.map((f) => el('option', { value: f, textContent: f })));
  select.value = formats.includes(selected) ? selected : FORMATS[0];
}

function formatDate(iso, month = 'short') {
  return new Date(iso).toLocaleDateString(undefined, { day: 'numeric', month, year: 'numeric' });
}

// ---------- tape boxes ----------

function hue(text) {
  let h = 0;
  for (const ch of String(text)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

function cssUrl(url) {
  return `url("${url.replace(/["\\\n\r]/g, (c) => encodeURIComponent(c))}")`;
}

function fallbackCover(item) {
  const cover = el('span', { className: 'cover-fallback' },
    el('span', { className: 'cf-brand', textContent: 'HI-FI' }),
    el('span', { className: 'cf-title', textContent: item.title }),
    item.year ? el('span', { className: 'cf-year', textContent: String(item.year) }) : null);
  cover.style.setProperty('--h', String(hue(item.title)));
  return cover;
}

function renderBox(item, { sticker = true } = {}) {
  const box = el('span', { className: 'box' });
  box.setAttribute('aria-hidden', 'true');
  const poster = item.poster && !state.broken.has(item.poster) ? item.poster : null;
  if (poster) {
    const img = el('img', { className: 'art', alt: '', loading: 'lazy', decoding: 'async', referrerPolicy: 'no-referrer' });
    img.addEventListener('load', () => {
      // Landscape pictures sit on a blurred copy of themselves instead of being cropped.
      if (img.naturalWidth / img.naturalHeight > 0.8) {
        box.classList.add('wide');
        box.style.setProperty('--art', cssUrl(poster));
      }
    });
    img.addEventListener('error', () => {
      state.broken.add(poster);
      box.classList.remove('wide');
      img.replaceWith(fallbackCover(item));
    });
    img.src = poster;
    box.append(img);
  } else {
    box.append(fallbackCover(item));
  }
  if (sticker) {
    box.append(el('span', {
      className: `sticker sticker-${formatClass(item.format)}`,
      textContent: STICKER_TEXT[item.format] || item.format.toUpperCase(),
    }));
  }
  return box;
}

function miniSticker(item) {
  return el('span', { className: `mini-sticker sticker-${formatClass(item.format)}`, textContent: item.format });
}

// ---------- rendering ----------

function render() {
  const { collection } = state;
  const editing = !!state.repo;
  document.body.classList.toggle('editing', editing);
  document.title = collection.title;
  $('#collection-title').textContent = collection.title;

  const total = collection.items.length;
  $('#summary').textContent = !state.loaded ? 'Rewinding…' : `${plural(total, 'title')} on the shelves`;

  const lockBtn = $('#lock-btn');
  lockBtn.innerHTML = editing ? `${ICONS.unlock}<span>Lock</span>` : `${ICONS.lock}<span>Edit</span>`;
  lockBtn.title = editing ? 'Stop editing on this device' : 'Enter your PIN to edit';

  $('#updated').textContent = collection.updated ? `Last restocked ${formatDate(collection.updated)} ·` : '';

  for (const b of document.querySelectorAll('#view-toggle [data-view]')) {
    b.setAttribute('aria-pressed', String(b.dataset.view === state.view));
  }

  renderTicker();
  renderChips();
  renderList();
}

function renderTicker() {
  const items = state.collection.items;
  const track = $('#ticker');
  track.parentElement.hidden = !items.length;
  if (!items.length) return;
  const recent = [...items]
    .sort((a, b) => String(b.added ?? '').localeCompare(String(a.added ?? '')))
    .slice(0, 5)
    .map((it) => it.title.toUpperCase());
  const text = `★ ${plural(items.length, 'TITLE')} ON THE SHELVES ★ JUST IN: ${recent.join(' · ')} ★ BE KIND, REWIND ★ NO LATE FEES`;
  if (track.dataset.text === text) return; // don't restart the scroll
  track.dataset.text = text;
  track.replaceChildren(el('span', { textContent: text }), el('span', { textContent: text }));
  track.style.setProperty('--dur', `${Math.max(20, Math.round(text.length * 0.22))}s`);
}

function renderChips() {
  const counts = new Map();
  for (const it of state.collection.items) counts.set(it.format, (counts.get(it.format) || 0) + 1);
  const extra = [...counts.keys()].filter((f) => !FORMATS.includes(f)).sort();
  const formats = [...FORMATS, ...extra];
  if (state.format !== 'all' && !formats.includes(state.format)) state.format = 'all';

  const chips = [['all', 'All', state.collection.items.length], ...formats.map((f) => [f, f, counts.get(f) || 0])];
  $('#format-chips').replaceChildren(...chips.map(([value, label, n]) => {
    const b = el('button', { type: 'button', className: `chip chip-${value === 'all' ? 'all' : formatClass(value)}` },
      el('span', { textContent: label }), el('span', { className: 'chip-count', textContent: String(n) }));
    b.dataset.format = value;
    b.setAttribute('aria-pressed', String(state.format === value));
    return b;
  }));
}

function shelfColumns() {
  const width = $('#collection').clientWidth - 26; // unit padding and border
  const min = width < 500 ? 104 : 142;
  return Math.max(2, Math.floor(width / min));
}

function tapeButton(item) {
  const btn = el('button', { type: 'button', className: 'tape', title: describeItem(item) },
    renderBox(item),
    el('span', { className: 'ledge' }),
    el('span', { className: 'tag' },
      el('span', { className: 'tag-title', textContent: item.title }),
      item.year ? el('span', { className: 'tag-year', textContent: String(item.year) }) : null));
  btn.dataset.id = item.id;
  btn.setAttribute('aria-label', describeItem(item));
  return btn;
}

function renderShelves(items) {
  const cols = shelfColumns();
  state.cols = cols;
  const unit = el('div', { className: 'unit' });
  for (let i = 0; i < items.length; i += cols) {
    const row = items.slice(i, i + cols);
    const shelf = el('ul', { className: 'shelf' });
    shelf.style.setProperty('--cols', String(cols));
    for (const item of row) shelf.append(el('li', { className: 'slot' }, tapeButton(item)));
    // Fill the rest of the last shelf so the plank runs the full width.
    for (let k = row.length; k < cols; k++) {
      const filler = el('li', { className: 'slot' }, el('span', { className: 'box ghost' }), el('span', { className: 'ledge' }));
      filler.setAttribute('aria-hidden', 'true');
      shelf.append(filler);
    }
    unit.append(shelf);
  }
  return unit;
}

function renderSpines(items) {
  const list = el('ul', { className: 'spines' });
  const grouped = state.sort === 'title' && items.length > 12;
  let lastGroup = null;
  for (const item of items) {
    if (grouped) {
      const g = groupLetter(item.title);
      if (g !== lastGroup) {
        lastGroup = g;
        list.append(el('li', { className: 'spine-group', textContent: g }));
      }
    }
    const btn = el('button', { type: 'button', className: 'spine', title: describeItem(item) },
      el('span', { className: 'spine-thumb' }, renderBox(item, { sticker: false })),
      el('span', { className: 'spine-label' },
        el('span', { className: 't', textContent: item.title }),
        item.year ? el('span', { className: 'y', textContent: String(item.year) }) : null),
      item.notes ? el('span', { className: 'spine-notes', textContent: item.notes }) : null,
      miniSticker(item));
    btn.dataset.id = item.id;
    btn.setAttribute('aria-label', describeItem(item));
    list.append(el('li', {}, btn));
  }
  return list;
}

function renderList() {
  const editing = !!state.repo;
  const items = visibleItems();
  const total = state.collection.items.length;
  const host = $('#collection');

  if (items.length) host.replaceChildren(state.view === 'list' ? renderSpines(items) : renderShelves(items));
  else host.replaceChildren();

  $('.list-head').hidden = !total;
  const filtered = state.query.trim() || state.format !== 'all';
  $('#result-count').textContent = state.loaded && filtered && total ? `Showing ${items.length} of ${total}` : '';

  const empty = $('#empty');
  empty.replaceChildren();
  empty.hidden = !state.loaded || items.length > 0;
  if (empty.hidden) return;

  if (state.loadError) {
    empty.append(el('p', { className: 'empty-title', textContent: 'Tracking error' }),
      el('p', { textContent: `Couldn’t load the collection. ${state.loadError}` }));
  } else if (!total) {
    empty.append(el('p', { className: 'empty-title', textContent: 'The shelves are empty' }),
      el('p', { textContent: editing
        ? 'Add your first disc with the + button, or paste a whole list with Bulk add.'
        : 'Tap Edit and enter your PIN to start stocking up.' }));
  } else {
    const q = state.query.trim();
    empty.append(el('p', { className: 'empty-title', textContent: q ? 'Not in stock' : 'Nothing in this aisle' }));
    if (q) empty.append(el('p', { textContent: `No matches for “${q}”.` }));
    if (q && editing) {
      const add = el('button', { type: 'button', className: 'btn primary', textContent: `Add “${q}”` });
      add.addEventListener('click', () => openItemDialog(null, q));
      empty.append(add);
    }
  }
}

function openDetail(item) {
  $('#detail-art').replaceChildren(renderBox(item));
  $('#detail-title').textContent = item.title;
  $('#detail-meta').replaceChildren(miniSticker(item), item.year ? el('span', { textContent: String(item.year) }) : '');
  $('#detail-notes').textContent = item.notes;
  $('#detail-added').textContent = item.added ? `On the shelf since ${formatDate(item.added, 'long')}` : '';
  const links = [el('a', { className: 'btn small', href: imdbUrl(item), target: '_blank', rel: 'noopener', textContent: item.imdb ? 'IMDb ↗' : 'Search IMDb ↗' })];
  if (item.wiki) links.push(el('a', { className: 'btn small', href: wikiUrl(item.wiki), target: '_blank', rel: 'noopener', textContent: 'Wikipedia ↗' }));
  $('#detail-links').replaceChildren(...links);
  $('#detail-dialog').showModal();
}

// ---------- loading ----------

async function loadPublic() {
  const res = await fetch(`${DATA_PATH}?v=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${DATA_PATH} returned HTTP ${res.status}.`);
  return normalizeCollection(await res.json());
}

async function loadAuth() {
  try {
    const res = await fetch(`${AUTH_PATH}?v=${Date.now()}`, { cache: 'no-store' });
    if (!res.ok) return null;
    const auth = await res.json();
    return auth && auth.owner && auth.repo && auth.secret ? auth : null;
  } catch {
    return null;
  }
}

function makeRepo(token) {
  const { owner, repo, branch } = state.auth;
  return new GitHubRepo({ owner, repo, branch, token });
}

async function refreshFromGitHub() {
  try {
    state.collection = normalizeCollection(await state.repo.readJson(DATA_PATH, emptyCollection()));
    state.loadError = null;
    render();
  } catch (err) {
    if (err instanceof GitHubError && err.status === 401) lock();
    toast(describeError(err), true);
  }
}

// ---------- editing ----------

function lock() {
  sessionStorage.removeItem(TOKEN_KEY);
  state.repo = null;
  render();
}

async function commit(mutate, message) {
  try {
    const next = await state.repo.updateJson(DATA_PATH, (data) => {
      const c = normalizeCollection(data);
      mutate(c.items);
      c.items = c.items.map(normalizeItem).filter(Boolean);
      c.updated = new Date().toISOString();
      return c;
    }, message, { fallback: emptyCollection() });
    state.collection = next;
    state.loadError = null;
    render();
  } catch (err) {
    if (err instanceof GitHubError && err.status === 401) lock();
    throw err;
  }
}

async function runBusy(button, busyLabel, task) {
  if (state.busy) return;
  state.busy = true;
  const label = button.textContent;
  button.textContent = busyLabel;
  const controls = button.form?.querySelectorAll('button, input, select, textarea') ?? [];
  controls.forEach((n) => { n.disabled = true; });
  try {
    await task();
  } finally {
    state.busy = false;
    button.textContent = label;
    controls.forEach((n) => { n.disabled = false; });
  }
}

function openPinDialog() {
  if (!state.auth) {
    $('#setup-dialog').showModal();
    return;
  }
  const form = $('#pin-form');
  form.reset();
  $('#pin-error').textContent = '';
  $('#pin-dialog').showModal();
  field(form, 'pin').focus();
}

async function onPinSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const input = field(form, 'pin');
  const pin = input.value.trim();
  const error = $('#pin-error');
  if (!isValidPin(pin)) {
    error.textContent = 'Enter all 6 digits.';
    return;
  }
  error.textContent = '';
  await runBusy($('#pin-submit'), 'Unlocking…', async () => {
    try {
      const token = await decryptSecret(state.auth.secret, pin);
      const repo = makeRepo(token);
      const data = await repo.readJson(DATA_PATH, emptyCollection()); // also proves the token works
      sessionStorage.setItem(TOKEN_KEY, token);
      state.repo = repo;
      state.collection = normalizeCollection(data);
      state.loadError = null;
      $('#pin-dialog').close();
      render();
      toast('Unlocked. Staff mode on.');
    } catch (err) {
      error.textContent = err instanceof WrongPinError ? 'That PIN isn’t right.' : describeError(err);
    }
  });
  if ($('#pin-dialog').open) {
    input.value = '';
    input.focus();
  }
}

// ----- add / edit dialog, with cover art -----

let artSearchSeq = 0;

function openItemDialog(item = null, presetTitle = '') {
  state.editing = item;
  state.art = {
    poster: item?.poster || null,
    wiki: item?.wiki || null,
    imdb: item?.imdb || null,
    qid: null,
    noArt: !!item?.noArt,
  };
  const form = $('#item-form');
  form.reset();
  fillFormatSelect(field(form, 'format'), item ? item.format : state.lastFormat);
  field(form, 'title').value = item ? item.title : presetTitle;
  field(form, 'year').value = item?.year ?? '';
  field(form, 'notes').value = item?.notes ?? '';
  $('#item-dialog-title').textContent = item ? 'Edit disc' : 'Add a disc';
  $('#item-delete').hidden = !item;
  $('#item-error').textContent = '';
  $('#art-picker').hidden = true;
  $('#art-results').replaceChildren();
  $('#art-status').textContent = '';
  $('#art-url').value = '';
  updateArtPreview();
  $('#item-dialog').showModal();
  field(form, 'title').focus();
}

function readItemForm(form) {
  return {
    title: field(form, 'title').value.trim(),
    year: parseYear(field(form, 'year').value),
    format: field(form, 'format').value,
    notes: field(form, 'notes').value.trim(),
  };
}

function updateArtPreview() {
  const values = readItemForm($('#item-form'));
  const a = state.art;
  $('#art-preview').replaceChildren(renderBox({ ...values, title: values.title || 'Untitled', poster: a.poster }));
  $('#art-source').textContent = a.poster
    ? (a.wiki ? `From Wikipedia: ${a.wiki}` : 'Your own image link')
    : a.noArt ? 'Plain cover. No artwork will be looked up.'
    : 'None yet. It’s looked up automatically when you save.';
  $('#art-remove').hidden = !a.poster;
}

function openArtPicker() {
  const { title, year } = readItemForm($('#item-form'));
  $('#art-picker').hidden = false;
  $('#art-query').value = `${title}${year ? ` ${year}` : ''} film`.trim();
  runArtSearch();
}

async function runArtSearch() {
  const query = $('#art-query').value.trim();
  const status = $('#art-status');
  const results = $('#art-results');
  if (!query) {
    status.textContent = 'Type what to search for.';
    return;
  }
  const { title, year } = readItemForm($('#item-form'));
  const seq = ++artSearchSeq;
  status.textContent = 'Searching Wikipedia…';
  results.replaceChildren();
  try {
    const found = await searchArtwork(title || query, year, {
      query,
      onWait: (s) => { if (seq === artSearchSeq) status.textContent = `Wikipedia is busy. Trying again in ${s} seconds…`; },
    });
    if (seq !== artSearchSeq) return;
    status.textContent = found.length
      ? 'Tap the right cover.'
      : 'No pictures found. Try other words, or paste an image link below.';
    results.replaceChildren(...found.map((c) => {
      const b = el('button', { type: 'button', className: 'art-option', title: c.description ? `${c.wiki}: ${c.description}` : c.wiki },
        el('img', { alt: '', loading: 'lazy', referrerPolicy: 'no-referrer', src: c.image }),
        el('span', { className: 'cap', textContent: c.wiki }),
        c.description ? el('span', { className: 'desc', textContent: c.description }) : null);
      b.setAttribute('aria-pressed', String(state.art.poster === c.image));
      b.addEventListener('click', () => {
        state.art = { poster: c.image, wiki: c.wiki, qid: c.qid, imdb: null, noArt: false };
        for (const other of results.querySelectorAll('.art-option')) other.setAttribute('aria-pressed', String(other === b));
        updateArtPreview();
      });
      return el('li', {}, b);
    }));
  } catch (err) {
    if (seq === artSearchSeq) status.textContent = `${err.message}. Try again in a moment.`;
  }
}

function useArtLink() {
  const url = validPoster($('#art-url').value);
  if (!url) {
    $('#art-status').textContent = 'Paste a full image link that starts with https://';
    return;
  }
  state.art = { ...state.art, poster: url, wiki: null, qid: null, noArt: false };
  for (const b of document.querySelectorAll('#art-results .art-option')) b.setAttribute('aria-pressed', 'false');
  $('#art-status').textContent = 'Using your image link.';
  updateArtPreview();
}

// Fills in cover art the user didn't choose, and the IMDb id for whatever was chosen.
async function resolveArt(values, button) {
  const art = { ...state.art };
  if (!art.poster && !art.noArt) {
    button.textContent = 'Finding art…';
    const best = await withTimeout(findBestArtwork(values.title, values.year).catch(() => null), 9000);
    if (best) Object.assign(art, { poster: best.image, wiki: best.wiki, qid: best.qid, imdb: null });
  }
  if (art.qid && !art.imdb) art.imdb = await withTimeout(lookupImdb(art.qid).catch(() => null), 6000);
  button.textContent = 'Saving…';
  return art;
}

async function onItemSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const values = readItemForm(form);
  const error = $('#item-error');
  const original = state.editing;
  if (!values.title) {
    error.textContent = 'Give the disc a title.';
    return;
  }
  const yearText = field(form, 'year').value.trim();
  if (yearText && !values.year) {
    error.textContent = 'Year should be a 4-digit year, like 1999.';
    return;
  }
  if (!original) {
    const dupe = state.collection.items.find((it) => sameDisc(it, values));
    if (dupe && !confirm(`You already have “${dupe.title}” on ${dupe.format}. Add it again?`)) return;
  }
  error.textContent = '';
  state.lastFormat = values.format;
  savePrefs();

  const saveBtn = $('#item-save');
  await runBusy(saveBtn, 'Saving…', async () => {
    try {
      const art = await resolveArt(values, saveBtn);
      const record = { ...values, poster: art.poster, wiki: art.wiki, imdb: art.imdb, noArt: art.noArt };
      await commit((items) => {
        if (original) {
          const i = findIndex(items, original);
          if (i < 0) throw new Error('This disc was removed from another device. Close this window to see the latest list.');
          items[i] = { ...items[i], ...record };
        } else {
          items.push({ id: newId(), ...record, added: new Date().toISOString() });
        }
      }, original ? `Edit: ${values.title}` : `Add: ${values.title} (${values.format})`);
      $('#item-dialog').close();
      toast(original ? 'Saved.' : `Added “${values.title}”${art.poster && !state.art.poster ? ' with cover art' : ''}.`);
    } catch (err) {
      error.textContent = describeError(err);
    }
  });
}

async function onItemDelete() {
  const original = state.editing;
  if (!original || !confirm(`Remove “${original.title}” (${original.format}) from your collection?`)) return;
  const error = $('#item-error');
  await runBusy($('#item-delete'), 'Ejecting…', async () => {
    try {
      await commit((items) => {
        const i = findIndex(items, original);
        if (i >= 0) items.splice(i, 1);
      }, `Remove: ${original.title} (${original.format})`);
      $('#item-dialog').close();
      toast(`Removed “${original.title}”.`);
    } catch (err) {
      error.textContent = describeError(err);
    }
  });
}

// ----- bulk add -----

function openBulkDialog() {
  const form = $('#bulk-form');
  form.reset();
  fillFormatSelect(field(form, 'format'), state.lastFormat);
  $('#bulk-error').textContent = '';
  updateBulkPreview();
  $('#bulk-dialog').showModal();
  field(form, 'lines').focus();
}

function planBulk(form) {
  const rows = parseBulk(field(form, 'lines').value, field(form, 'format').value);
  const skipDupes = field(form, 'skipDupes').checked;
  return { rows, skipDupes };
}

function updateBulkPreview() {
  const form = $('#bulk-form');
  const { rows, skipDupes } = planBulk(form);
  const seen = [...state.collection.items];
  let add = 0;
  let skip = 0;
  for (const row of rows) {
    if (skipDupes && seen.some((it) => sameDisc(it, row))) { skip++; continue; }
    seen.push(row);
    add++;
  }
  $('#bulk-preview').textContent = rows.length
    ? `${plural(add, 'disc')} to add${skip ? `, ${skip} already on the shelves will be skipped` : ''}.`
    : '';
  $('#bulk-save').textContent = add ? `Add ${add}` : 'Add';
}

async function onBulkSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const { rows, skipDupes } = planBulk(form);
  const error = $('#bulk-error');
  if (!rows.length) {
    error.textContent = 'Paste at least one title.';
    return;
  }
  error.textContent = '';
  state.lastFormat = field(form, 'format').value;
  savePrefs();

  let newIds = [];
  await runBusy($('#bulk-save'), 'Saving…', async () => {
    try {
      await commit((items) => {
        newIds = [];
        const now = new Date().toISOString();
        for (const row of rows) {
          if (skipDupes && items.some((it) => sameDisc(it, row))) continue;
          const id = newId();
          items.push({ id, ...row, added: now });
          newIds.push(id);
        }
        if (!newIds.length) throw new Error('Everything in the list is already on the shelves.');
      }, `Bulk add (${plural(rows.length, 'line')})`);
      $('#bulk-dialog').close();
      toast(`Added ${plural(newIds.length, 'disc')}.`);
    } catch (err) {
      newIds = [];
      error.textContent = describeError(err);
    }
  });
  if (newIds.length) {
    const ids = new Set(newIds);
    openFinder(state.collection.items.filter((it) => ids.has(it.id)), true);
  }
}

// ----- find artwork for many discs -----

const finder = { running: false, cancel: false, targets: [] };

function artTargets(items) {
  return items.filter((it) => !it.noArt && (!it.poster || state.broken.has(it.poster)));
}

function openFinder(items = state.collection.items, autoStart = false) {
  finder.targets = artTargets(items);
  const n = finder.targets.length;
  $('#finder-text').textContent = n
    ? `Looks up cover art on Wikipedia for ${n === 1 ? 'the disc' : `the ${n} discs`} without any. Anything it can’t match keeps a plain cover, and you can pick artwork for it yourself.`
    : 'Every disc already has cover art.';
  $('#finder-count').textContent = '0000';
  $('#finder-bar').style.width = '0';
  $('#finder-status').textContent = '';
  $('#finder-error').textContent = '';
  $('#finder-start').hidden = !n;
  $('#finder-close').textContent = 'Close';
  $('#finder-dialog').showModal();
  if (autoStart && n) startFinder();
}

async function startFinder() {
  if (state.busy || !finder.targets.length) return;
  const targets = finder.targets;
  const total = targets.length;
  const status = $('#finder-status');
  state.busy = true;
  finder.running = true;
  finder.cancel = false;
  $('#finder-start').hidden = true;
  $('#finder-close').textContent = 'Stop';

  let done = 0;
  let found = 0;
  let failed = 0;
  let commitError = null;
  const pending = [];
  const progress = () => {
    $('#finder-count').textContent = String(done).padStart(4, '0');
    $('#finder-bar').style.width = `${(done / total) * 100}%`;
    status.textContent = `Checked ${done} of ${total}. Found ${found}.`;
  };
  const onWait = (s) => { status.textContent = `Wikipedia asked us to slow down. Carrying on in ${s} seconds…`; };
  const flush = async () => {
    if (!pending.length || commitError) return;
    const batch = pending.splice(0);
    try {
      await commit((items) => {
        for (const { target, patch } of batch) {
          const i = findIndex(items, target);
          // Only fill in discs nobody has given artwork to in the meantime.
          if (i >= 0 && (items[i].poster || null) === (target.poster || null)) Object.assign(items[i], patch);
        }
      }, `Add cover art for ${plural(batch.length, 'disc')}`);
    } catch (err) {
      commitError = err;
      finder.cancel = true;
    }
  };

  progress();
  for (const item of targets) {
    if (finder.cancel) break;
    try {
      const best = await findBestArtwork(item.title, item.year, { onWait });
      if (best) {
        const imdb = await lookupImdb(best.qid, { onWait }).catch(() => null);
        pending.push({ target: item, patch: { poster: best.image, wiki: best.wiki, ...(imdb ? { imdb } : {}) } });
        found++;
      }
    } catch {
      failed++;
    }
    done++;
    progress();
    if (pending.length >= 20) await flush();
    await sleep(350); // be gentle with Wikipedia
  }
  await flush();

  state.busy = false;
  finder.running = false;
  $('#finder-close').textContent = 'Close';
  if (commitError) $('#finder-error').textContent = `Couldn’t save: ${describeError(commitError)}`;
  const summary = finder.cancel && !commitError
    ? `Stopped. Found cover art for ${found} of the ${done} discs checked.`
    : `Done. Found cover art for ${found} of ${plural(total, 'disc')}.`;
  status.textContent = summary
    + (failed ? ` ${failed} couldn’t be checked because Wikipedia didn’t answer. Run this again later to retry them.` : '');
}

// ---------- prefs & wiring ----------

function loadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    if (['title', 'year-desc', 'year-asc', 'added'].includes(p.sort)) state.sort = p.sort;
    if (FORMATS.includes(p.lastFormat)) state.lastFormat = p.lastFormat;
    if (['shelf', 'list'].includes(p.view)) state.view = p.view;
  } catch { /* ignore */ }
}

function savePrefs() {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify({ sort: state.sort, lastFormat: state.lastFormat, view: state.view }));
  } catch { /* ignore */ }
}

function wire() {
  const search = $('#search');
  search.addEventListener('input', () => { state.query = search.value; renderList(); });

  const sort = $('#sort');
  sort.value = state.sort;
  sort.addEventListener('change', () => { state.sort = sort.value; savePrefs(); renderList(); });

  $('#view-toggle').addEventListener('click', (e) => {
    const b = e.target.closest('[data-view]');
    if (!b || b.dataset.view === state.view) return;
    state.view = b.dataset.view;
    savePrefs();
    render();
  });

  $('#format-chips').addEventListener('click', (e) => {
    const chip = e.target.closest('[data-format]');
    if (!chip) return;
    state.format = chip.dataset.format === state.format ? 'all' : chip.dataset.format;
    renderChips();
    renderList();
  });

  $('#collection').addEventListener('click', (e) => {
    const btn = e.target.closest('.tape, .spine');
    if (!btn) return;
    const item = state.collection.items.find((it) => it.id === btn.dataset.id);
    if (!item) return;
    if (state.repo) openItemDialog(item);
    else openDetail(item);
  });

  // Re-flow the shelves when the number of boxes per shelf changes.
  new ResizeObserver(() => {
    if (state.loaded && state.view === 'shelf' && shelfColumns() !== state.cols) renderList();
  }).observe($('#collection'));

  $('#lock-btn').addEventListener('click', () => {
    if (state.repo) {
      lock();
      toast('Locked. Shop’s open.');
    } else {
      openPinDialog();
    }
  });
  $('#add-btn').addEventListener('click', () => openItemDialog());
  $('#bulk-btn').addEventListener('click', openBulkDialog);
  $('#finder-btn').addEventListener('click', () => openFinder());

  const pinForm = $('#pin-form');
  pinForm.addEventListener('submit', onPinSubmit);
  field(pinForm, 'pin').addEventListener('input', (e) => {
    const digits = e.target.value.replace(/\D/g, '').slice(0, 6);
    e.target.value = digits;
    $('#pin-error').textContent = '';
    if (digits.length === 6) pinForm.requestSubmit();
  });

  const itemForm = $('#item-form');
  itemForm.addEventListener('submit', onItemSubmit);
  itemForm.addEventListener('input', (e) => {
    if (['title', 'year'].includes(e.target.name)) updateArtPreview();
  });
  itemForm.addEventListener('change', (e) => {
    if (e.target.name === 'format') updateArtPreview();
  });
  $('#item-delete').addEventListener('click', onItemDelete);
  $('#art-find').addEventListener('click', openArtPicker);
  $('#art-remove').addEventListener('click', () => {
    state.art = { poster: null, wiki: null, imdb: null, qid: null, noArt: true };
    for (const b of document.querySelectorAll('#art-results .art-option')) b.setAttribute('aria-pressed', 'false');
    updateArtPreview();
  });
  $('#art-search-btn').addEventListener('click', runArtSearch);
  $('#art-url-btn').addEventListener('click', useArtLink);
  // Enter in the picker's boxes searches instead of saving the disc.
  $('#art-query').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); runArtSearch(); } });
  $('#art-url').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); useArtLink(); } });

  const bulkForm = $('#bulk-form');
  bulkForm.addEventListener('submit', onBulkSubmit);
  bulkForm.addEventListener('input', updateBulkPreview);
  bulkForm.addEventListener('change', updateBulkPreview);

  $('#finder-start').addEventListener('click', startFinder);
  $('#finder-close').addEventListener('click', () => {
    if (finder.running) {
      finder.cancel = true;
      $('#finder-close').textContent = 'Stopping…';
    } else {
      $('#finder-dialog').close();
    }
  });

  // Close buttons, backdrop clicks, and no closing while a save is in flight.
  document.addEventListener('click', (e) => {
    const closer = e.target.closest('[data-close]');
    if (closer && !state.busy) closer.closest('dialog').close();
  });
  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('click', (e) => {
      if (e.target !== dialog || state.busy) return;
      const r = dialog.getBoundingClientRect();
      const outside = e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      if (outside) dialog.close();
    });
    dialog.addEventListener('cancel', (e) => { if (state.busy) e.preventDefault(); });
  }

  // Press "/" to jump to search.
  document.addEventListener('keydown', (e) => {
    if (e.key !== '/' || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.target.closest('input, textarea, select, dialog')) return;
    e.preventDefault();
    search.focus();
  });
}

async function init() {
  loadPrefs();
  wire();
  render();

  const [collection, auth] = await Promise.all([
    loadPublic().catch((err) => { state.loadError = err.message; return null; }),
    loadAuth(),
  ]);
  state.auth = auth;
  if (collection) state.collection = collection;

  const token = sessionStorage.getItem(TOKEN_KEY);
  if (token && auth) {
    state.repo = makeRepo(token);
    refreshFromGitHub();
  }
  state.loaded = true;
  render();
}

init();
