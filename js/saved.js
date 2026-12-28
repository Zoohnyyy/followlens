// Saved posts, saved audio and collections, plus search history, all through the
// instagram.com tab (see ig.js).
//
// Collections and saved posts use the same endpoints instagram.com uses. Instagram
// has no public or documented API for *saved audio*, so audio handling is best
// effort: it tries several request shapes and always re-checks the result.

import { igRequest, IgError } from './ig.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const FATAL = ['rate_limit', 'action_block', 'challenge', 'logged_out'];

export const TYPE_LABEL = {
  ALL_MEDIA_AUTO_COLLECTION: 'All posts',
  AUDIO_AUTO_COLLECTION: 'Audio',
  MEDIA: 'Collection',
  PRODUCT_AUTO_COLLECTION: 'Products',
};
export const isUserCollection = c => c.type === 'MEDIA';

const TYPE_SETS = [
  ['ALL_MEDIA_AUTO_COLLECTION', 'MEDIA', 'AUDIO_AUTO_COLLECTION', 'PRODUCT_AUTO_COLLECTION'],
  ['ALL_MEDIA_AUTO_COLLECTION', 'MEDIA', 'AUDIO_AUTO_COLLECTION'],
  ['ALL_MEDIA_AUTO_COLLECTION', 'MEDIA'],
];

/** Picks a small-but-sharp thumbnail URL from a media-like object. */
function imgOf(m) {
  if (!m || typeof m !== 'object') return '';
  const c = m.image_versions2 && m.image_versions2.candidates;
  if (Array.isArray(c) && c.length) {
    const small = [...c].reverse().find(x => x.width >= 240);
    return (small || c[0]).url;
  }
  if (Array.isArray(m.carousel_media) && m.carousel_media.length) return imgOf(m.carousel_media[0]);
  return m.cover_artwork_thumbnail_uri || m.cover_artwork_uri || m.thumbnail_url || m.display_url || '';
}

/** First non-empty string found under any of `keys`, searching nested objects breadth-first. */
function findStr(obj, keys) {
  const queue = [[obj, 0]];
  while (queue.length) {
    const [o, depth] = queue.shift();
    if (!o || typeof o !== 'object' || depth > 4) continue;
    for (const k of keys) if (typeof o[k] === 'string' && o[k].trim()) return o[k].trim();
    for (const v of Object.values(o)) if (v && typeof v === 'object') queue.push([v, depth + 1]);
  }
  return '';
}

/** Every numeric id in an audio item, most audio-specific first (people's ids left out). */
function collectIds(obj) {
  const out = [];
  const seen = new Set();
  const walk = (o, path, depth) => {
    if (!o || typeof o !== 'object' || depth > 5) return;
    for (const [k, v] of Object.entries(o)) {
      const p = path + k;
      if ((typeof v === 'string' || typeof v === 'number') && /^\d{6,}$/.test(String(v))
        && /(^|_)(id|pk)$|asset_id|cluster_id|canonical_id/i.test(k)
        && !/user|artist|owner|profile|creator/i.test(p)) {
        const s = String(v);
        if (!seen.has(s)) { seen.add(s); out.push({ key: p, value: s }); }
      } else if (v && typeof v === 'object') walk(v, p + '.', depth + 1);
    }
  };
  walk(obj, '', 0);
  const score = k => (/audio_asset_id/i.test(k) ? 0 : /cluster/i.test(k) ? 1 : /audio|music|track|sound/i.test(k) ? 2 : 3);
  return out.sort((a, b) => score(a.key) - score(b.key));
}

function normCollection(c) {
  const list = c.cover_media_list || (c.cover_media ? [c.cover_media] : []);
  const covers = list.map(imgOf).filter(Boolean);
  if (!covers.length) {
    const any = findStr(c, ['cover_artwork_thumbnail_uri', 'cover_artwork_uri', 'thumbnail_url']);
    if (any) covers.push(any);
  }
  return {
    id: String(c.collection_id),
    name: c.collection_name || TYPE_LABEL[c.collection_type] || 'Collection',
    type: c.collection_type || 'MEDIA',
    count: c.collection_media_count ?? null,
    covers: covers.slice(0, 4),
  };
}

export function normSavedItem(it) {
  if (!it || typeof it !== 'object') return null;
  const m = it.media || (it.media_type != null && (it.pk || it.id) ? it : null);
  if (m) {
    const pk = String(m.pk ?? String(m.id).split('_')[0]);
    return {
      kind: 'media', id: pk, key: `m${pk}`, code: m.code || '',
      mediaType: m.media_type, product: m.product_type || '',
      thumb: imgOf(m),
      caption: ((m.caption && m.caption.text) || '').slice(0, 160),
      owner: (m.user && m.user.username) || '',
    };
  }
  const ids = collectIds(it);
  const title = findStr(it, ['title', 'original_audio_title', 'display_title', 'song_name', 'audio_title']);
  const artist = findStr(it, ['display_artist', 'artist_name', 'artist', 'username']);
  const thumb = findStr(it, ['cover_artwork_thumbnail_uri', 'cover_artwork_uri', 'thumbnail_uri', 'profile_pic_url']);
  const id = ids.length ? ids[0].value : `x${Math.random().toString(36).slice(2)}`;
  return { kind: 'audio', id, ids, key: `a${id}`, title: title || 'Untitled audio', artist, thumb, raw: it };
}

/* ------------------------------ collections ------------------------------ */

async function listWith(types) {
  const out = [];
  let maxId = null;
  for (let page = 0; page < 30; page++) {
    const qs = new URLSearchParams({
      collection_types: JSON.stringify(types), include_public_only: '0', get_cover_media_lists: 'true',
    });
    if (maxId) qs.set('max_id', maxId);
    const j = await igRequest(`/api/v1/collections/list/?${qs}`);
    if (!Array.isArray(j.items)) throw new IgError('http', 'Unexpected collections response from Instagram.');
    for (const c of j.items) out.push(normCollection(c));
    if (!j.more_available || !j.next_max_id) break;
    maxId = j.next_max_id;
    await sleep(rand(1000, 2200));
  }
  if (!out.some(c => c.type === 'ALL_MEDIA_AUTO_COLLECTION')) {
    out.unshift({ id: 'ALL_MEDIA_AUTO_COLLECTION', name: 'All posts', type: 'ALL_MEDIA_AUTO_COLLECTION', count: null, covers: [] });
  }
  return out;
}

export async function listCollections() {
  let last;
  for (const types of TYPE_SETS) {
    try { return await listWith(types); }
    catch (e) { if (e.kind !== 'http') throw e; last = e; }
  }
  throw last;
}

function itemEndpoints(c) {
  if (c.type === 'ALL_MEDIA_AUTO_COLLECTION') return ['/api/v1/feed/saved/posts/'];
  if (c.type === 'MEDIA') return [`/api/v1/feed/collection/${c.id}/posts/`, `/api/v1/feed/collection/${c.id}/`];
  if (c.type === 'AUDIO_AUTO_COLLECTION') {
    return [`/api/v1/feed/collection/${c.id}/all/`, `/api/v1/feed/collection/${c.id}/`, '/api/v1/feed/saved/audio/', `/api/v1/feed/collection/${c.id}/posts/`];
  }
  return [`/api/v1/feed/collection/${c.id}/all/`, `/api/v1/feed/collection/${c.id}/`, `/api/v1/feed/collection/${c.id}/posts/`];
}

/**
 * One page of a collection. Tries the known endpoints in order and remembers the one
 * that works on `c.endpoint`. `trace` (optional array) collects diagnostics.
 */
export async function fetchItemsPage(c, maxId, trace) {
  const eps = c.endpoint ? [c.endpoint] : itemEndpoints(c);
  let last;
  for (const ep of eps) {
    try {
      const j = await igRequest(ep + (maxId ? `?max_id=${encodeURIComponent(maxId)}` : ''));
      const raw = [j.items, j.saved_items, j.audio_items, j.saved_audio].find(Array.isArray);
      if (!raw) {
        trace && trace.push({ endpoint: ep, result: 'no item list', keys: Object.keys(j).slice(0, 25) });
        last = new IgError('http', 'Instagram returned no item list for this collection.');
        continue;
      }
      c.endpoint = ep;
      trace && trace.push({ endpoint: ep, result: 'ok', items: raw.length });
      return {
        items: raw.map(normSavedItem).filter(Boolean),
        next: j.more_available && j.next_max_id ? String(j.next_max_id) : null,
      };
    } catch (e) {
      if (FATAL.includes(e.kind)) throw e;
      trace && trace.push({ endpoint: ep, result: 'error', status: e.status, message: e.message });
      last = e;
      await sleep(rand(800, 1600));
    }
  }
  throw last || new IgError('http', 'Couldn’t load this collection.');
}

/** Loads every item of a collection, slowly. onProgress(count) is called after each page. */
export async function fetchAllItems(c, onProgress, maxPages = 200) {
  const out = [];
  let next = null;
  for (let page = 0; page < maxPages; page++) {
    const r = await fetchItemsPage(c, next);
    out.push(...r.items);
    onProgress && onProgress(out.length);
    next = r.next;
    if (!next) break;
    await sleep(page % 10 === 9 ? rand(10e3, 20e3) : rand(1200, 3000));
  }
  return out;
}

export async function deleteCollection(id) {
  const j = await igRequest(`/api/v1/collections/${id}/delete/`, { method: 'POST', body: 'module_name=collection_editor' });
  if (j.status !== 'ok') throw new IgError('http', j.message || 'Instagram didn’t delete the collection.');
}

/** Unsaves a post/reel completely (from All posts and every collection). */
export async function unsaveMedia(pk) {
  const tries = [`/api/v1/web/save/${pk}/unsave/`, `/web/save/${pk}/unsave/`, `/api/v1/media/${pk}/unsave/`];
  let last;
  for (const ep of tries) {
    try {
      const j = await igRequest(ep, { method: 'POST', body: '' });
      if (j.status === 'ok') return ep;
      last = new IgError('http', j.message || 'Unsave failed');
    } catch (e) {
      if (FATAL.includes(e.kind)) throw e;
      last = e;
    }
  }
  throw last;
}

/** Queue handlers for automation.js */
export const savedHandlers = {
  async unsave(item) {
    await unsaveMedia(item.id);
    return { result: 'done', note: 'Unsaved', counted: true };
  },
  async deleteColl(item) {
    await deleteCollection(item.id);
    return { result: 'done', note: 'Collection deleted', counted: true };
  },
};

/* ------------------------------ stuck audio ------------------------------ */

async function audioStillSaved(item, coll) {
  const ids = new Set(item.ids.map(x => x.value));
  let next = null;
  for (let page = 0; page < 6; page++) {
    const r = await fetchItemsPage(coll, next);
    if (r.items.some(i => i.kind === 'audio' && i.ids.some(x => ids.has(x.value)))) return true;
    next = r.next;
    if (!next) return false;
    await sleep(rand(1000, 2000));
  }
  return true; // couldn't scan everything, so don't claim success
}

/**
 * Experimental: tries to remove a saved audio using the ids stored in the saved item
 * (the stuck "old" ids), re-checking the Audio list after each attempt that Instagram accepts.
 * onWrite() is called before every write request so it counts toward your limits.
 * Returns { ok, via, trace }.
 */
export async function tryRemoveAudio(item, coll, onWrite) {
  const trace = [];
  const attempts = [];
  for (const { value: id, key } of item.ids.slice(0, 3)) {
    attempts.push({ how: `remove id ${id} (${key}) from the Audio collection`, ep: `/api/v1/collections/${coll.id}/edit/`,
      body: new URLSearchParams({ removed_media_ids: JSON.stringify([id]), module_name: 'collection_editor' }).toString() });
    attempts.push({ how: `unsave id ${id} (${key})`, ep: `/api/v1/media/${id}/unsave/`, body: '' });
  }
  for (const a of attempts) {
    onWrite && onWrite();
    try {
      const j = await igRequest(a.ep, { method: 'POST', body: a.body });
      trace.push({ attempt: a.how, endpoint: a.ep, response: j.status || 'no status', message: j.message });
      if (j.status === 'ok') {
        await sleep(rand(2000, 3500));
        if (!(await audioStillSaved(item, coll))) return { ok: true, via: a.how, trace };
        trace.push({ attempt: a.how, note: 'Instagram accepted it, but the audio is still in the list' });
      }
    } catch (e) {
      if (FATAL.includes(e.kind)) { trace.push({ attempt: a.how, stoppedBy: e.kind, message: e.message }); throw Object.assign(e, { trace }); }
      trace.push({ attempt: a.how, endpoint: a.ep, status: e.status, message: e.message });
    }
    await sleep(rand(2500, 5000));
  }
  return { ok: false, trace };
}

/* ------------------------------ search history ------------------------------ */

export async function getRecentSearchCount() {
  const j = await igRequest('/api/v1/fbsearch/recent_searches/');
  const list = [j.recent, j.recent_searches, j.items].find(Array.isArray);
  if (!list) throw new IgError('http', 'Couldn’t read your recent searches.');
  return list.length;
}

export async function clearSearchHistory() {
  const tries = ['/api/v1/fbsearch/clear_search_history/', '/web/search/recent_searches/clear/'];
  let last;
  for (const ep of tries) {
    try {
      const j = await igRequest(ep, { method: 'POST', body: '' });
      if (j.status === 'ok') return;
      last = new IgError('http', j.message || 'Clearing failed');
    } catch (e) {
      if (FATAL.includes(e.kind)) throw e;
      last = e;
    }
  }
  throw last;
}
