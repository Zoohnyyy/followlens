// Instagram bridge.
//
// Every request runs *inside* a real instagram.com tab, so it uses your normal
// logged-in browser session: the same cookies, IP, user agent and headers as when
// you browse Instagram yourself. Your password never touches this extension.

export const IG_ORIGIN = 'https://www.instagram.com';
const APP_ID = '936619743392459'; // Instagram's public web-app id (instagram.com sends it on every API call)

export class IgError extends Error {
  /**
   * kind: rate_limit | action_block | challenge | logged_out | not_found | http | network
   */
  constructor(kind, message, status = 0) {
    super(message);
    this.name = 'IgError';
    this.kind = kind;
    this.status = status;
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

let igTabId = null;

/** Returns the logged-in user's id, or null if not logged in to instagram.com in this browser. */
export async function getSessionUserId() {
  const [sid, uid] = await Promise.all([
    chrome.cookies.get({ url: IG_ORIGIN, name: 'sessionid' }),
    chrome.cookies.get({ url: IG_ORIGIN, name: 'ds_user_id' }),
  ]);
  return sid && uid ? uid.value : null;
}

async function waitForComplete(tabId, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId);
    if (t.status === 'complete') return t;
    await sleep(300);
  }
  return chrome.tabs.get(tabId);
}

/** Finds (or quietly opens, in the background) an instagram.com tab to run requests in. */
export async function ensureIgTab() {
  if (igTabId != null) {
    try {
      const t = await chrome.tabs.get(igTabId);
      if (t.url && t.url.startsWith(IG_ORIGIN) && !t.discarded) {
        if (t.status !== 'complete') await waitForComplete(t.id);
        return t.id;
      }
    } catch { /* tab closed */ }
    igTabId = null;
  }
  const tabs = await chrome.tabs.query({ url: `${IG_ORIGIN}/*` });
  let tab = tabs.find(t => t.status === 'complete' && !t.discarded) || tabs.find(t => !t.discarded);
  if (!tab) tab = await chrome.tabs.create({ url: `${IG_ORIGIN}/`, active: false });
  igTabId = tab.id;
  // Long runs: stop the browser from unloading this tab to save memory.
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  await waitForComplete(tab.id);
  return tab.id;
}

/** Brings an Instagram tab to the front (for logging in or completing a security check). */
export async function openInstagram(path = '/') {
  const tabs = await chrome.tabs.query({ url: `${IG_ORIGIN}/*` });
  if (tabs[0]) {
    const props = { active: true };
    if (path !== '/') props.url = IG_ORIGIN + path;
    await chrome.tabs.update(tabs[0].id, props);
    await chrome.windows.update(tabs[0].windowId, { focused: true });
    igTabId = tabs[0].id;
    return;
  }
  const t = await chrome.tabs.create({ url: IG_ORIGIN + path, active: true });
  igTabId = t.id;
}

// Runs inside the instagram.com page. Must be self-contained (it is serialized).
async function pageRequest(req) {
  const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
  const headers = {
    'X-IG-App-ID': req.appId,
    'X-Requested-With': 'XMLHttpRequest',
    'X-ASBD-ID': '129477',
  };
  try {
    const claim = sessionStorage.getItem('www-claim-v2');
    if (claim) headers['X-IG-WWW-Claim'] = claim;
  } catch { /* ignore */ }
  // instagram.com sends the CSRF token on every API call, GETs included.
  if (m) headers['X-CSRFToken'] = decodeURIComponent(m[1]);
  const init = { method: req.method, headers, credentials: 'include' };
  if (req.method === 'POST') {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = req.body || '';
  }
  try {
    const res = await fetch(req.url, init);
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    const title = json ? null : ((text.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '').trim();
    return { status: res.status, json, snippet: json ? null : text.slice(0, 300), title, finalUrl: res.url };
  } catch (e) {
    return { status: 0, error: String(e && e.message || e) };
  }
}

function classify(r) {
  if (r.status === 0) return new IgError('network', `Network error: ${r.error || 'request failed'}`);
  const j = r.json || {};
  const msg = typeof j.message === 'string' ? j.message : '';
  const detail = `HTTP ${r.status}${msg ? `, “${msg}”` : ''}`;
  if (msg === 'checkpoint_required' || msg === 'challenge_required' || j.checkpoint_url || j.challenge) {
    return new IgError('challenge', 'Instagram wants to confirm it’s you. Open the Instagram tab and complete the check.', r.status);
  }
  if (msg === 'login_required' || j.require_login || r.status === 401 || /\/accounts\/login/.test(r.finalUrl || '')) {
    return new IgError('logged_out', 'You’re logged out of Instagram. Log in again in the Instagram tab.', r.status);
  }
  if (j.spam || msg === 'feedback_required' || j.feedback_required || j.feedback_title) {
    const text = j.feedback_message || j.feedback_title || 'Instagram restricted this action for now.';
    return new IgError('action_block', text, r.status);
  }
  if (r.status === 429 || /wait a few minutes|try again later|rate.?limit/i.test(msg)) {
    return new IgError('rate_limit', `Instagram asked to slow down (${detail}).`, r.status);
  }
  if (r.status === 404) return new IgError('not_found', `Not found (${detail})`, 404);
  if (r.status >= 400) return new IgError('http', msg || `Instagram returned HTTP ${r.status}`, r.status);
  if (!r.json) {
    // Say what came back instead of data (usually a web page), so the cause can be seen.
    let where = '';
    try { where = r.finalUrl ? new URL(r.finalUrl).pathname : ''; } catch { /* ignore */ }
    const what = r.title ? `a page titled “${r.title}”` : r.snippet ? `“${r.snippet.replace(/\s+/g, ' ').slice(0, 60)}”` : 'an empty reply';
    return new IgError('http', `Unexpected response from Instagram (HTTP ${r.status}, ${what}${where ? `, at ${where}` : ''})`, r.status);
  }
  if (j.status === 'fail') return new IgError('http', msg || 'Instagram rejected the request', r.status);
  return null;
}

/** Performs an Instagram web-API request through the instagram.com tab. Throws IgError. */
export async function igRequest(path, { method = 'GET', body = null } = {}) {
  const req = { url: IG_ORIGIN + path, method, body, appId: APP_ID };
  let results;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const tabId = await ensureIgTab();
      // MAIN world: the request runs in the page itself, exactly like instagram.com's own calls.
      results = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageRequest, args: [req] });
      break;
    } catch (e) {
      igTabId = null; // tab closed / navigating / discarded — try a fresh one once
      if (attempt === 1) throw new IgError('network', `Couldn’t reach the Instagram tab (${e.message || e}).`);
      await sleep(1500);
    }
  }
  const r = results && results[0] && results[0].result;
  if (!r) throw new IgError('network', 'No response from the Instagram tab.');
  const err = classify(r);
  if (err) {
    err.path = path.split('?')[0];
    if (err.kind === 'network') err.message += ` (${err.path})`;
    throw err;
  }
  return r.json;
}

/** Compact user record stored by the dashboard. */
export function normUser(u) {
  return {
    id: String(u.pk_id ?? u.pk ?? u.id),
    u: u.username,
    n: u.full_name || '',
    p: u.profile_pic_url || '',
    v: !!u.is_verified,
    pr: !!u.is_private,
  };
}

/** Profile of the logged-in account (with follower/following counts). */
// Errors that mean "stop now", as opposed to "this particular endpoint didn't work".
const HARD = ['challenge', 'logged_out', 'action_block'];

export async function getUserInfo(userId) {
  const errors = [];
  // 1. Your username, from the endpoint instagram.com's own "Edit profile" page uses.
  let username = null;
  try {
    const f = await igRequest('/api/v1/accounts/edit/web_form_data/');
    username = (f && f.form_data && f.form_data.username) || null;
  } catch (e) {
    if (HARD.includes(e.kind)) throw e;
    errors.push(e);
  }
  // 2. Picture and counts, from the endpoint instagram.com profile pages use.
  if (username) {
    await sleep(rand(600, 1400));
    try {
      const prof = await lookupUsername(username);
      return { ...prof, id: String(userId) };
    } catch (e) {
      if (HARD.includes(e.kind)) throw e;
      return { id: String(userId), u: username, n: '', p: '', v: false, pr: false, followerCount: null, followingCount: null };
    }
  }
  // 3. Last resort: the phone-app endpoint, which the website often rate-limits.
  try {
    const j = await igRequest(`/api/v1/users/${userId}/info/`);
    if (j.user) {
      return { ...normUser(j.user), followerCount: j.user.follower_count ?? null, followingCount: j.user.following_count ?? null };
    }
  } catch (e) {
    if (HARD.includes(e.kind)) throw e;
    errors.push(e);
  }
  throw errors.find(e => e.kind === 'rate_limit') || errors[0] || new IgError('http', 'Couldn’t read your profile.');
}

/** One page of followers or following (kind = 'followers' | 'following'). */
export async function fetchFollowPage(kind, userId, maxId) {
  const qs = new URLSearchParams({ count: '50' });
  if (kind === 'followers') qs.set('search_surface', 'follow_list_page');
  if (maxId) qs.set('max_id', maxId);
  const j = await igRequest(`/api/v1/friendships/${userId}/${kind}/?${qs}`);
  if (!Array.isArray(j.users)) throw new IgError('http', `Unexpected ${kind} response from Instagram.`);
  return { users: j.users.map(normUser), next: j.next_max_id ? String(j.next_max_id) : null };
}

/** Looks up a profile by username, including whether you follow / have requested them. */
export async function lookupUsername(username) {
  const j = await igRequest(`/api/v1/users/web_profile_info/?username=${encodeURIComponent(username)}`);
  const u = j && j.data && j.data.user;
  if (!u) throw new IgError('not_found', 'Account not found', 404);
  return {
    id: String(u.id),
    u: u.username,
    n: u.full_name || '',
    p: u.profile_pic_url || '',
    v: !!u.is_verified,
    pr: !!u.is_private,
    requested: !!u.requested_by_viewer,
    following: !!u.followed_by_viewer,
    followerCount: u.edge_followed_by ? u.edge_followed_by.count : null,
    followingCount: u.edge_follow ? u.edge_follow.count : null,
  };
}

/* ------------------------------------------------------------------------------------------
 * Learned unfollow request.
 * If Instagram refuses the built-in unfollow requests, you can unfollow one account yourself
 * in the Instagram tab while FollowLens watches. It records that exact request and repeats it
 * with other account ids. This keeps working when Instagram changes its internal API.
 * ---------------------------------------------------------------------------------------- */

let unfollowTemplate = null; // {uid, url, headers, body, id, name, learnedAt}
export function setUnfollowTemplate(t) { unfollowTemplate = t || null; }
export function getUnfollowTemplate() { return unfollowTemplate; }

// Learned "cancel a sent follow request" call, kept separately (same shape).
let cancelTemplate = null;
export function setCancelTemplate(t) { cancelTemplate = t || null; }
export function getCancelTemplate() { return cancelTemplate; }

// Runs in the page (MAIN world): records POST requests made by instagram.com itself.
function pageArmRecorder() {
  if (window.__flRec) return true;
  const rec = (window.__flRec = { log: [] });
  const push = e => { rec.log.push(e); if (rec.log.length > 40) rec.log.shift(); };
  const toStr = b => {
    if (b == null) return '';
    if (typeof b === 'string') return b;
    if (b instanceof URLSearchParams) return b.toString();
    if (b instanceof FormData) return new URLSearchParams([...b.entries()].filter(([, v]) => typeof v === 'string')).toString();
    return null;
  };
  const origFetch = window.fetch;
  window.fetch = function (input, init) {
    init = init || {};
    const p = origFetch.apply(this, arguments);
    try {
      const method = String(init.method || (input instanceof Request ? input.method : 'GET')).toUpperCase();
      if (method === 'POST') {
        const h = {};
        new Headers(init.headers || (input instanceof Request ? input.headers : undefined)).forEach((v, k) => { h[k] = v; });
        const e = { t: Date.now(), url: new URL(String(input instanceof Request ? input.url : input), location.href).href, headers: h, body: toStr(init.body) };
        push(e);
        p.then(r => { e.status = r.status; r.clone().text().then(t => { e.resp = t.slice(0, 3000); }).catch(() => {}); }).catch(() => {});
      }
    } catch { /* never break the page */ }
    return p;
  };
  const X = XMLHttpRequest.prototype;
  const xOpen = X.open, xSend = X.send, xHeader = X.setRequestHeader;
  X.open = function (m, u) {
    try { this.__fl = { method: String(m).toUpperCase(), url: new URL(u, location.href).href, headers: {} }; } catch { /* ignore */ }
    return xOpen.apply(this, arguments);
  };
  X.setRequestHeader = function (k, v) {
    if (this.__fl) this.__fl.headers[String(k).toLowerCase()] = v;
    return xHeader.apply(this, arguments);
  };
  X.send = function (b) {
    const f = this.__fl;
    if (f && f.method === 'POST') {
      const e = { t: Date.now(), url: f.url, headers: f.headers, body: toStr(b) };
      push(e);
      this.addEventListener('loadend', () => { e.status = this.status; try { e.resp = String(this.responseText).slice(0, 3000); } catch { /* ignore */ } });
    }
    return xSend.apply(this, arguments);
  };
  return true;
}
function pageReadRecorder() { return window.__flRec ? window.__flRec.log.slice() : []; }

/** Starts watching the Instagram tab's own requests. Safe to call repeatedly. */
export async function armRecorder() {
  const tabId = await ensureIgTab();
  await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageArmRecorder });
  return tabId;
}
export async function readRecorder() {
  const tabId = await ensureIgTab();
  const r = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageReadRecorder });
  return (r && r[0] && r[0].result) || [];
}

/**
 * From recorded requests, picks the one that unfollowed somebody you follow.
 * ids: Set of account ids you follow (or have requested). Returns a template or null.
 */
// Instagram's own tracking calls also mention "unfollow" and account ids; they must never be learned.
const TRACKING = /\/(ajax\/bz|ajax\/qm|logging|falco|api\/v1\/qp\/|batch_log)/i;

/** True if a learned request is an action on instagram.com itself (not tracking, not another server). */
export function isReplayable(t) {
  try {
    const u = new URL(t.url);
    return u.origin === IG_ORIGIN && !TRACKING.test(u.pathname);
  } catch {
    return false;
  }
}

/**
 * Is this recorded request the action itself? Only the operation's name (GraphQL)
 * or the endpoint path (REST) counts, not words buried somewhere in the body.
 * Returns {score, name, decoded} or null. Higher score = stronger evidence.
 */
function actionCandidate(e, words) {
  if (!e || e.status !== 200 || e.body == null || !isReplayable(e)) return null;
  let json = null;
  try { json = JSON.parse(String(e.resp || '').replace(/^for \(;;\);/, '')); } catch { /* ignore */ }
  if (!json || json.status === 'fail' || json.errors) return null;
  const u = new URL(e.url);
  let name = e.headers['x-fb-friendly-name'] || '';
  if (!name) { try { name = new URLSearchParams(e.body).get('fb_api_req_friendly_name') || ''; } catch { /* ignore */ } }
  let decoded = `${e.url} ${e.body}`;
  try { decoded = decodeURIComponent(decoded); } catch { /* keep raw */ }
  if (name && words.test(name)) return { score: 2, name, decoded };
  if (/\/friendships\/(?:destroy\/|\d+\/(?:unfollow|cancel))|\/unfollow\//i.test(u.pathname)) return { score: 1, name: u.pathname, decoded };
  return null;
}

export function findUnfollowRequest(log, ids) {
  let best = null;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    const c = actionCandidate(e, /unfollow|destroy/i);
    if (!c || (best && best.score >= c.score)) continue;
    const hit = (c.decoded.match(/\d{5,}/g) || []).find(d => ids.has(d));
    if (hit) best = { score: c.score, t: { url: e.url, headers: e.headers, body: e.body, id: hit, name: c.name, learnedAt: Date.now() } };
  }
  return best ? best.t : null;
}

/**
 * From recorded requests, picks the one that cancelled a sent follow request.
 * Imported requests have no account ids, so the target id is read from the request itself
 * (named fields like target_user_id / user_id, or a /friendships/.../{id}/ path).
 * selfId: your own account id, which also appears in many requests and is never the target.
 */
export function findCancelRequest(log, selfId) {
  const NAMED = /(?:target_user_id|target_id|user_id|userID|userId|friend_id)"?\s*[:=]\s*"?(\d{5,})/g;
  let best = null;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i];
    const c = actionCandidate(e, /unfollow|destroy|cancel|withdraw|unrequest/i);
    if (!c || (best && best.score >= c.score)) continue;
    const ids = [];
    const path = new URL(e.url).pathname.match(/\/friendships\/(?:[a-z_]+\/)?(\d{5,})\//i);
    if (path) ids.push(path[1]);
    for (const m of c.decoded.matchAll(NAMED)) ids.push(m[1]);
    const id = ids.find(x => x !== String(selfId));
    if (id) best = { score: c.score, t: { url: e.url, headers: e.headers, body: e.body, id, name: c.name, learnedAt: Date.now() } };
  }
  return best ? best.t : null;
}

// Runs in the page: repeats a learned request with fresh CSRF token.
async function pageReplay(req) {
  const m = document.cookie.match(/(?:^|;\s*)csrftoken=([^;]+)/);
  const headers = {};
  for (const [k, v] of Object.entries(req.headers || {})) {
    if (/^(content-length|cookie|host|origin|referer|user-agent|accept-encoding|connection|sec-)/i.test(k)) continue;
    headers[k] = k.toLowerCase() === 'x-csrftoken' && m ? decodeURIComponent(m[1]) : v;
  }
  let lastErr = '';
  // A "Failed to fetch" is usually a dropped connection or the tab navigating; try once more.
  for (let attempt = 0; attempt < 2; attempt++) {
    if (attempt) await new Promise(r => setTimeout(r, 3000));
    try {
      const res = await fetch(req.url, { method: 'POST', headers, body: req.body, credentials: 'include' });
      const text = await res.text();
      let json = null;
      try { json = JSON.parse(text.replace(/^for \(;;\);/, '')); } catch { /* not JSON */ }
      return { status: res.status, json, snippet: json ? null : text.slice(0, 300), finalUrl: res.url };
    } catch (e) {
      lastErr = String(e && e.message || e);
    }
  }
  return { status: 0, error: `${lastErr} (from ${location.host}${location.pathname}, ${navigator.onLine ? 'online' : 'offline'})` };
}

async function replayUnfollow(userId, t = unfollowTemplate) {
  // The id may follow a percent-escape such as %22 (an encoded quote), whose last character is a digit.
  const swap = s => String(s).replace(new RegExp(`(?:(?<=%[0-9A-Fa-f]{2})|(?<!\\d))${t.id}(?!\\d)`, 'g'), userId);
  const tabId = await ensureIgTab();
  const res = await chrome.scripting.executeScript({
    target: { tabId }, world: 'MAIN', func: pageReplay,
    args: [{ url: swap(t.url), headers: t.headers, body: swap(t.body) }],
  });
  const r = res && res[0] && res[0].result;
  if (!r) throw new IgError('network', 'No response from the Instagram tab.');
  if (r.status === 0) {
    const u = new URL(t.url);
    throw Object.assign(new IgError('network', `Network error sending the learned request (${t.name} → ${u.host}${u.pathname}): ${r.error}`), { path: `learned: ${t.name}` });
  }
  const err = classify(r);
  if (err) { err.path = `learned: ${t.name}`; throw err; }
  if (r.json && r.json.errors) {
    const msg = (r.json.errors[0] && (r.json.errors[0].message || r.json.errors[0].summary)) || 'Instagram rejected the learned request';
    throw Object.assign(new IgError('http', `${msg} (learned request; teach FollowLens again if this keeps happening)`), { path: `learned: ${t.name}` });
  }
}

/**
 * Unfollows a user, or withdraws a pending follow request (Instagram uses the same call for both).
 * Uses the learned request first if there is one, then the built-in requests.
 * On failure, throws the most informative error, not just the last one.
 */
export async function unfollowUser(userId) {
  const errors = [];
  const soft = e => e instanceof IgError && (e.kind === 'http' || e.kind === 'not_found');
  if (unfollowTemplate) {
    try { await replayUnfollow(userId); return {}; }
    catch (e) { if (!soft(e)) throw e; errors.push(e); }
  }
  const attempts = [
    [`/api/v1/friendships/destroy/${userId}/`, new URLSearchParams({ container_module: 'profile', user_id: userId }).toString()],
    [`/web/friendships/${userId}/unfollow/`, ''],
  ];
  for (const [path, body] of attempts) {
    try {
      const j = await igRequest(path, { method: 'POST', body });
      if (j.status === 'ok') return j.friendship_status || {};
      errors.push(Object.assign(new IgError('http', j.message || 'Unfollow failed'), { path }));
    } catch (e) {
      if (!soft(e)) throw e;
      errors.push(e);
    }
  }
  // A 404 from an endpoint usually means the endpoint, not the account, is gone.
  const best = errors.find(e => e.kind !== 'not_found') || errors[0];
  const summary = errors.map(e => `${e.path || '?'} → ${e.message}`).join(' | ');
  throw Object.assign(new IgError(best.kind, `Instagram refused the unfollow. ${summary}`, best.status), { path: best.path });
}

/**
 * Withdraws a sent follow request. Uses the learned cancel request if there is one,
 * otherwise the unfollow methods (Instagram treats a cancel as an unfollow).
 */
export async function cancelRequest(userId) {
  if (cancelTemplate && !isReplayable(cancelTemplate)) {
    throw new IgError('http', 'The learned cancel request isn’t usable (it was one of Instagram’s tracking calls, not the cancel). Press “Re-teach cancel”.');
  }
  if (cancelTemplate) {
    try { await replayUnfollow(userId, cancelTemplate); return {}; }
    catch (e) {
      if (!(e instanceof IgError && (e.kind === 'http' || e.kind === 'not_found'))) throw e;
      throw Object.assign(new IgError('http', `Instagram refused the cancel. learned: ${cancelTemplate.name} → ${e.message}. Teach cancel again if this keeps happening.`, e.status), { path: e.path });
    }
  }
  return unfollowUser(userId);
}

/**
 * Username → account, with a second source if the profile lookup fails
 * (it sometimes answers "not found" for accounts that exist).
 * following / requested are undefined when the source doesn't say.
 */
// Runs in the page: opens a profile page's HTML (like visiting it) and reads the account id from it.
async function pageProfileId(username) {
  const self = (document.cookie.match(/(?:^|;\s*)ds_user_id=(\d+)/) || [])[1] || '';
  try {
    const res = await fetch(`/${encodeURIComponent(username)}/`, { credentials: 'include', headers: { accept: 'text/html' } });
    const html = await res.text();
    if (/\/accounts\/login/.test(res.url)) return { error: 'logged_out' };
    const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || '';
    if (res.status === 404 || /page not found|isn.t available|isn&#x27;t available/i.test(title)) return { gone: true };
    const esc = username.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const found = [];
    const add = re => { for (const m of html.matchAll(re)) found.push(m[1]); };
    add(/"profilePage_(\d+)"/g);
    add(/"profile_id":"(\d+)"/g);
    add(/"id":"(\d+)","render_surface":"PROFILE"/g);
    add(/"props":\{"id":"(\d+)"/g);
    // Ids written right next to this username.
    const around = new RegExp(`"username":"${esc}"`, 'gi');
    for (const m of html.matchAll(around)) {
      const win = html.slice(Math.max(0, m.index - 500), m.index + 500);
      for (const k of win.matchAll(/"(?:pk|pk_id|id)":"?(\d{3,})"?/g)) found.push(k[1]);
    }
    const id = found.find(x => x !== self);
    return id ? { id } : { error: `no account number in the page (HTTP ${res.status})` };
  } catch (e) {
    return { error: String(e && e.message || e) };
  }
}

// After a few "not found" answers, stop asking the profile-info endpoint this session.
let profileInfoMisses = 0;
let profileInfoWorks = false;

export async function resolveUser(username) {
  const notes = [];
  // 1. Profile info (also says whether you follow / requested them).
  if (profileInfoWorks || profileInfoMisses < 3) {
    try {
      const r = await lookupUsername(username);
      profileInfoWorks = true;
      return r;
    } catch (e) {
      if (HARD.includes(e.kind) || e.kind === 'rate_limit') throw e;
      if (e.kind === 'not_found') profileInfoMisses++;
      notes.push(`profile info → ${e.message}`);
    }
    await sleep(rand(1500, 3000));
  }
  // 2. The profile page itself, the same page the Instagram tab shows.
  let gone = false;
  try {
    const tabId = await ensureIgTab();
    const res = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageProfileId, args: [username] });
    const r = (res && res[0] && res[0].result) || {};
    if (r.error === 'logged_out') throw new IgError('logged_out', 'You’re logged out of Instagram. Log in again in the Instagram tab.');
    if (r.id) return { id: String(r.id), u: username, n: '', p: '', v: false, pr: true, following: undefined, requested: undefined };
    if (r.gone) gone = true;
    else notes.push(`profile page → ${r.error || 'nothing found'}`);
  } catch (e) {
    if (e instanceof IgError) throw e;
    notes.push(`profile page → ${e.message || e}`);
  }
  if (gone) throw new IgError('not_found', 'Instagram says this account doesn’t exist', 404);
  // 3. Search.
  await sleep(rand(1500, 3000));
  try {
    const j = await igRequest(`/api/v1/web/search/topsearch/?context=blended&include_reel=false&query=${encodeURIComponent(username)}`);
    const hit = (j.users || []).map(x => x && x.user).find(u => u && String(u.username).toLowerCase() === username.toLowerCase());
    if (hit) {
      const fs = hit.friendship_status || {};
      return {
        ...normUser(hit),
        following: typeof fs.following === 'boolean' ? fs.following : undefined,
        requested: typeof fs.outgoing_request === 'boolean' ? fs.outgoing_request : undefined,
      };
    }
    notes.push('search → no exact match');
  } catch (e) {
    if (HARD.includes(e.kind) || e.kind === 'rate_limit') throw e;
    notes.push(`search → ${e.message}`);
  }
  // Not confirmed gone, so this is a failure (it pauses after 10 in a row), never a silent skip.
  throw new IgError('http', `Couldn’t find the account number. ${notes.join(' | ')}`);
}

/**
 * Whether you follow / have a pending request to one account, asked two ways.
 * Returns {following, requested} or {notes} with what Instagram answered if neither worked.
 */
// If both status checks keep failing on this account, stop spending requests on them this session.
let relationshipMisses = 0;
let relationshipWorks = false;

export async function relationship(userId) {
  if (!relationshipWorks && relationshipMisses >= 3) {
    return { notes: ['status checks skipped: Instagram refused them 3 times this session'] };
  }
  const r = await relationshipAsk(userId);
  if (r.notes) relationshipMisses++;
  else relationshipWorks = true;
  return r;
}

async function relationshipAsk(userId) {
  const notes = [];
  const pick = st => (st && typeof st.following === 'boolean'
    ? { following: st.following, requested: !!st.outgoing_request } : null);
  try {
    const r = pick((await friendshipStatuses([userId]))[userId]);
    if (r) return r;
    notes.push('status list → no answer for this account');
  } catch (e) {
    if (HARD.includes(e.kind) || e.kind === 'rate_limit') throw e;
    notes.push(`status list → ${e.message}`);
  }
  await sleep(rand(1500, 3000));
  try {
    const r = pick(await igRequest(`/api/v1/friendships/show/${userId}/`));
    if (r) return r;
    notes.push('single status → no answer');
  } catch (e) {
    if (HARD.includes(e.kind) || e.kind === 'rate_limit') throw e;
    notes.push(`single status → ${e.message}`);
  }
  return { notes };
}

/** Your relationship with up to ~50 accounts at once: {id: {following, outgoing_request, ...}}. */
export async function friendshipStatuses(ids) {
  const j = await igRequest('/api/v1/friendships/show_many/', {
    method: 'POST', body: new URLSearchParams({ user_ids: ids.join(',') }).toString(),
  });
  return j.friendship_statuses || {};
}

/** Accounts in your recent searches (people you looked up are likely request targets). */
export async function recentSearchUsers() {
  const j = await igRequest('/api/v1/fbsearch/recent_searches/');
  const list = [j.recent, j.recent_searches, j.items].find(Array.isArray) || [];
  return list.map(x => x && x.user).filter(u => u && (u.pk || u.pk_id || u.id)).map(normUser);
}

/**
 * Best effort: Instagram's "current follow requests" access tool.
 * Returns [{u, t}] or null if Instagram no longer serves it (then use the data-download import).
 */
export async function fetchPendingAccessTool() {
  const out = [];
  let cursor = null;
  try {
    for (let guard = 0; guard < 100; guard++) {
      const qs = new URLSearchParams({ __a: '1', __d: 'dis' });
      if (cursor) qs.set('cursor', cursor);
      const j = await igRequest(`/accounts/access_tool/current_follow_requests?${qs}`);
      const block = j && j.data;
      if (!block || !Array.isArray(block.data)) return out.length ? out : null;
      for (const r of block.data) {
        if (r && r.text) out.push({ u: String(r.text).replace(/^@/, ''), t: r.timestamp ? r.timestamp * 1000 : null });
      }
      cursor = block.cursor || null;
      if (!cursor) break;
      await sleep(rand(1500, 3000));
    }
    return out;
  } catch (e) {
    if (['rate_limit', 'action_block', 'challenge', 'logged_out'].includes(e.kind)) throw e;
    return null;
  }
}

