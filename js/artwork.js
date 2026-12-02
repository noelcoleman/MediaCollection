// Cover art lookup. IMDb has no public API, so artwork comes from Wikipedia
// (no key needed) and IMDb ids come from Wikidata.

const WIKI_API = 'https://en.wikipedia.org/w/api.php';
const WIKIDATA_API = 'https://www.wikidata.org/w/api.php';

// Scores at or above this are trusted enough to use without asking.
export const AUTO_SCORE = 6;

const LOOKS_LIKE_SCREEN = /\b(film|movie|miniseries|series|documentary|anime|animated|cartoon|special|sitcom|serial|show|concert)\b/i;
const NOT_A_FILM = /\b(soundtrack|album|novel|book|song|video game|franchise|film series|character|species|disambiguation|topics referred|episode|list of)\b/i;

export function normTitle(text) {
  return String(text ?? '')
    .normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/^(the|a|an) /, '');
}

export function scoreCandidate(c, title, year) {
  const text = `${c.disambiguation} ${c.description}`;
  let score = 0;
  if (NOT_A_FILM.test(text)) score -= 10;
  score += LOOKS_LIKE_SCREEN.test(text) ? 4 : -4;

  const found = normTitle(c.baseTitle);
  const wanted = normTitle(title);
  if (found === wanted) score += 5;
  else if (found && wanted && (found.startsWith(wanted) || wanted.startsWith(found))) score += 1;

  if (year) {
    const years = (text.match(/\b(18|19|20)\d{2}\b/g) || []).map(Number);
    if (years.includes(year)) score += 4;
    else if (years.some((y) => Math.abs(y - year) === 1)) score += 2; // release dates differ by country
    else if (years.length) score -= 3;
  }
  return score - (c.rank - 1) * 0.5;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Wikimedia rate-limits busy clients with HTTP 429; wait and retry a few times.
async function getJson(url, onWait) {
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await fetch(url);
    } catch {
      throw new Error('Couldn’t reach Wikipedia');
    }
    if ((res.status === 429 || res.status === 503) && attempt <= 4) {
      const seconds = Number(res.headers.get('Retry-After')) || 10 * attempt;
      onWait?.(seconds);
      await sleep(seconds * 1000);
      continue;
    }
    if (!res.ok) throw new Error(`Wikipedia answered HTTP ${res.status}`);
    return res.json();
  }
}

async function wikiSearch(query, limit, onWait) {
  const params = new URLSearchParams({
    action: 'query',
    format: 'json',
    formatversion: '2',
    origin: '*',
    generator: 'search',
    gsrsearch: query,
    gsrlimit: String(limit),
    gsrnamespace: '0',
    prop: 'pageimages|description|pageprops',
    ppprop: 'wikibase_item',
    piprop: 'thumbnail',
    pithumbsize: '500',
    pilicense: 'any', // film posters are non-free images; the default only returns free ones
  });
  const data = await getJson(`${WIKI_API}?${params}`, onWait);
  return (data.query?.pages || [])
    .sort((a, b) => a.index - b.index)
    .map((p, i) => {
      const m = p.title.match(/^(.*?)\s*\(([^)]*)\)$/);
      return {
        wiki: p.title,
        baseTitle: m ? m[1] : p.title,
        disambiguation: m ? m[2] : '',
        description: p.description || '',
        image: p.thumbnail ? p.thumbnail.source.split('?')[0] : null,
        width: p.thumbnail?.width || 0,
        height: p.thumbnail?.height || 0,
        qid: p.pageprops?.wikibase_item || null,
        rank: i + 1,
      };
    });
}

// Returns pictures that might be the cover for `title`, best match first.
// With `query`, searches for exactly that text instead.
export async function searchArtwork(title, year, { query = null, limit = 8, onWait } = {}) {
  const queries = query
    ? [query]
    : [...new Set([`${title} ${year || ''} film`, `${title} ${year || ''}`].map((q) => q.replace(/\s+/g, ' ').trim()))];
  const seen = new Map();
  for (const q of queries) {
    for (const c of await wikiSearch(q, query ? 12 : limit, onWait)) {
      if (!c.image || seen.has(c.wiki)) continue;
      c.score = scoreCandidate(c, title, year);
      seen.set(c.wiki, c);
    }
    const best = Math.max(-Infinity, ...[...seen.values()].map((c) => c.score));
    if (best >= AUTO_SCORE) break; // good enough; skip the broader search
  }
  return [...seen.values()].sort((a, b) => b.score - a.score);
}

export async function findBestArtwork(title, year, { onWait } = {}) {
  const [best] = await searchArtwork(title, year, { limit: 6, onWait });
  return best && best.score >= AUTO_SCORE ? best : null;
}

export async function lookupImdb(qid, { onWait } = {}) {
  if (!qid) return null;
  const params = new URLSearchParams({ action: 'wbgetclaims', entity: qid, property: 'P345', format: 'json', origin: '*' });
  const data = await getJson(`${WIKIDATA_API}?${params}`, onWait);
  const value = data.claims?.P345?.[0]?.mainsnak?.datavalue?.value;
  return /^tt\d+$/.test(value || '') ? value : null;
}

export function imdbUrl(item) {
  if (item.imdb) return `https://www.imdb.com/title/${item.imdb}/`;
  return `https://www.imdb.com/find/?s=tt&q=${encodeURIComponent(`${item.title}${item.year ? ` ${item.year}` : ''}`)}`;
}

export function wikiUrl(page) {
  return `https://en.wikipedia.org/wiki/${encodeURIComponent(page.replace(/ /g, '_'))}`;
}
