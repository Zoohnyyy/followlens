import {
  IG_ORIGIN, IgError, getSessionUserId, openInstagram, getUserInfo, fetchFollowPage, fetchPendingAccessTool,
  friendshipStatuses, recentSearchUsers,
  armRecorder, readRecorder, findUnfollowRequest, setUnfollowTemplate, getUnfollowTemplate,
  findCancelRequest, setCancelTemplate, getCancelTemplate, isReplayable,
} from './js/ig.js';
import { Automation, PRESETS, BOUNDS, DEFAULT_SETTINGS, sanitizeSettings, estimateMs, rand, itemLabel } from './js/automation.js';
import { readPendingFiles, parseUsernames, dedupe } from './js/importer.js';
import { icon, verifiedBadge } from './js/icons.js';
import { savedHandlers } from './js/saved.js';
import { createSavedPage } from './js/saved-ui.js';
import { createResetPage } from './js/reset-ui.js';

/* ============================== helpers ============================== */

const PAGE = 200;
const MIN = 60 * 1000;
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const nf = new Intl.NumberFormat();
const fmt = n => (n == null ? '—' : nf.format(n));
const plural = (n, one, many = one + 's') => `${fmt(n)} ${n === 1 ? one : many}`;

function fmtDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60), h = Math.floor(m / 60), d = Math.floor(h / 24);
  if (d) return `${d}d ${h % 24}h`;
  if (h) return `${h}h ${m % 60}m`;
  return `${m}m`;
}
function fmtClock(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const mm = String(m).padStart(h ? 2 : 1, '0'), ss = String(sec).padStart(2, '0');
  return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
const timeAgo = ts => (!ts ? 'never' : Date.now() - ts < 60e3 ? 'just now' : `${fmtDuration(Date.now() - ts)} ago`);
const fmtDate = ts => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const fmtTime = ts => new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
function fmtWhen(ts) {
  const d = new Date(ts);
  return d.toDateString() === new Date().toDateString()
    ? `today at ${fmtTime(ts)}`
    : d.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' });
}
function hue(s) { let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 360; return h; }

const store = {
  get: async k => (await chrome.storage.local.get(k))[k],
  set: (k, v) => chrome.storage.local.set({ [k]: v }),
};

/* ============================== state ============================== */

const TABS = {
  followers: { title: 'Followers', desc: 'Everyone who follows you.', action: null, empty: 'No followers yet.' },
  following: { title: 'Following', desc: 'Everyone you follow.', action: 'unfollow', empty: 'You don’t follow anyone.' },
  notBack: { title: 'Not following you back', desc: 'Accounts you follow that don’t follow you back.', action: 'unfollow', empty: 'Everyone you follow follows you back.' },
  fans: { title: 'You don’t follow back', desc: 'Accounts that follow you that you don’t follow back.', action: null, empty: 'You follow back everyone who follows you.' },
  pending: { title: 'Pending requests', desc: 'Follow requests you sent to private accounts that haven’t been accepted or declined yet.', action: 'cancel' },
};

const S = {
  uid: null,
  account: null,
  data: emptyData(),
  L: { followers: [], following: [], notBack: [], fans: [], pending: [], mutual: 0 },
  keep: new Set(),
  settings: { ...DEFAULT_SETTINGS },
  page: 'follow',
  tab: 'notBack',
  q: '', hideVerified: false, hideKept: false, sort: 'default',
  sel: new Set(), limit: PAGE, visible: [], shown: [], lastIdx: null,
  loading: null, banner: null, log: [],
};
let QS = new Set(); // queued "kind:key" set, refreshed on render

function emptyData() {
  return { followers: [], following: [], pending: [], fetchedAt: {}, pendingSource: null };
}
function normalizeData(d) {
  return {
    followers: d?.followers || [], following: d?.following || [], pending: d?.pending || [],
    fetchedAt: d?.fetchedAt || {}, pendingSource: d?.pendingSource || null,
  };
}

const auto = new Automation({
  getSettings: () => S.settings,
  onChange: onAutoChange,
  onItem: onItemDone,
  onLog: addLog,
  handlers: savedHandlers,
  // For cancels when Instagram won't say whether a request is still pending.
  followingState: item => followingState(item),
});

let followingRefresh = null;
/**
 * true: you follow them (the request was accepted). false: not in a Following list loaded in
 * the last 6 hours. null: unknown. Reloads the Following list first if it's older than that
 * (small accounts only: about 1 request per 50 accounts you follow).
 */
async function followingState(item) {
  const fresh = () => Date.now() - (S.data.fetchedAt.following || 0) < 6 * 60 * MIN;
  if (!fresh() && Math.max(S.account?.followingCount || 0, S.data.following.length) <= 3000) {
    if (!followingRefresh) {
      followingRefresh = (async () => {
        addLog('Reloading your Following list to check which requests were accepted…', 'muted');
        const out = new Map();
        let next = null, page = 0;
        do {
          const r = await fetchFollowPage('following', S.uid, next);
          for (const u of r.users) out.set(u.id, u);
          next = r.next;
          if (next) await sleep(rand(1200, 3200));
        } while (next && ++page < 100);
        S.data.following = [...out.values()];
        S.data.fetchedAt.following = Date.now();
        recompute();
        persistData();
        renderStats();
        renderList();
        addLog(`Following list reloaded (${fmt(out.size)})`, 'ok');
      })().finally(() => { followingRefresh = null; });
    }
    try {
      await followingRefresh;
    } catch (e) {
      // Limits and security checks must stop the queue; anything else just leaves it unknown.
      if (e instanceof IgError && ['rate_limit', 'action_block', 'challenge', 'logged_out'].includes(e.kind)) throw e;
      addLog(`Couldn’t reload your Following list: ${e.message || e}`, 'warn');
    }
  }
  const lower = String(item.u || '').toLowerCase();
  if (S.data.following.some(u => (item.id && u.id === item.id) || u.u.toLowerCase() === lower)) return true;
  return fresh() ? false : null;
}

const KIND_NOW = { unfollow: 'Unfollowing', cancel: 'Cancelling request to', unsave: 'Unsaving', deleteColl: 'Deleting' };
const KIND_SHORT = { unfollow: 'unfollow', cancel: 'cancel request', unsave: 'unsave', deleteColl: 'delete' };

// Shared helpers handed to the Saved and Reset pages.
const ctx = {
  $, $$, esc, fmt, plural, icon, toast, openDialog, confirmDialog, auto, store, IG_ORIGIN,
  getUid: () => S.uid,
  handleIgError: (e, c) => handleIgError(e, c),
  addLog: (m, l) => addLog(m, l),
  queueWithConfirm: o => queueWithConfirm(o),
  eta: n => fmtDuration(estimateMs(n + auto.pendingCount(), S.settings)),
  goFollowTab: tab => { showPage('follow'); switchTab(tab); },
  copy: async text => {
    try { await navigator.clipboard.writeText(text); toast('Copied', 'ok'); }
    catch { toast('Couldn’t copy. Select the text and copy it by hand.', 'warn'); }
  },
};
const savedPage = createSavedPage(ctx);
const resetPage = createResetPage(ctx);

function showPage(p) {
  S.page = p;
  $('#pageFollow').hidden = p !== 'follow';
  $('#pageSaved').hidden = p !== 'saved';
  $('#pageReset').hidden = p !== 'reset';
  for (const b of $$('#nav [data-page]')) {
    if (b.dataset.page === p) b.setAttribute('aria-current', 'page');
    else b.removeAttribute('aria-current');
  }
  renderBulkbar();
  if (p === 'saved') savedPage.show();
  if (p === 'reset') resetPage.show();
  window.scrollTo({ top: 0 });
}

const keyOf = u => (S.tab === 'pending' ? '@' + u.u.toLowerCase() : u.id);
const isReady = tab => {
  const f = S.data.fetchedAt;
  if (tab === 'followers') return !!f.followers;
  if (tab === 'following') return !!f.following;
  if (tab === 'pending') return true;
  return !!(f.followers && f.following);
};
const profileName = s => (PRESETS[s.preset] ? PRESETS[s.preset].label : 'Custom');

function recompute() {
  const d = S.data;
  const fol = new Set(d.followers.map(u => u.id));
  const ing = new Set(d.following.map(u => u.id));
  S.L = {
    followers: d.followers,
    following: d.following,
    notBack: d.following.filter(u => !fol.has(u.id)),
    fans: d.followers.filter(u => !ing.has(u.id)),
    pending: d.pending,
    mutual: d.following.reduce((n, u) => n + (fol.has(u.id) ? 1 : 0), 0),
  };
}

let saveDataT;
function persistData() {
  if (!S.uid) return;
  const uid = S.uid, data = S.data;
  clearTimeout(saveDataT);
  saveDataT = setTimeout(() => store.set(`data_${uid}`, data), 400);
}
const persistKeep = () => S.uid && store.set(`keep_${S.uid}`, [...S.keep]);
let saveLogT;
function persistLog() {
  if (!S.uid) return;
  const uid = S.uid;
  clearTimeout(saveLogT);
  saveLogT = setTimeout(() => store.set(`log_${uid}`, S.log), 800);
}

/* ============================== connect ============================== */

let connecting = false;
async function connect({ silent = false } = {}) {
  if (connecting) return;
  connecting = true;
  const msg = $('#connectMsg');
  try {
    const uid = await getSessionUserId();
    if (!uid) {
      showView('connect');
      msg.textContent = silent ? '' : 'You’re not logged in to Instagram in this browser yet. Do step 1 first.';
      return;
    }
    msg.textContent = 'Connecting…';
    if (S.uid && S.uid !== uid && auto.state === 'running') auto.pause();
    S.uid = uid;
    const [acct, data, keep, log] = await Promise.all([
      store.get(`account_${uid}`), store.get(`data_${uid}`), store.get(`keep_${uid}`), store.get(`log_${uid}`),
    ]);
    S.account = acct || null;
    S.data = normalizeData(data);
    S.keep = new Set(keep || []);
    S.log = log || [];
    S.sel.clear();
    S.banner = null;
    savedPage.reset();
    resetPage.reset();
    // Learned requests: drop any that are Instagram's tracking calls rather than the action itself.
    for (const [key, set, label] of [['unfollowTemplate', setUnfollowTemplate, 'unfollow'], ['cancelTemplate', setCancelTemplate, 'cancel']]) {
      const t = await store.get(key);
      if (t && t.uid === uid && !isReplayable(t)) {
        store.set(key, null);
        set(null);
        addLog(`The learned ${label} request was Instagram’s tracking call (${t.name}), not the ${label} itself, so it was discarded. Please teach ${label} again.`, 'warn');
      } else {
        set(t && t.uid === uid ? t : null);
      }
    }
    recompute();
    await auto.bind(uid);
    if (S.account) { showView('app'); renderAll(); }

    // Profile details (name, picture, counts) are nice to have. The lists only need your
    // user id, so a failure here doesn't block connecting, unless you're logged out or
    // Instagram wants a security check.
    let profileOk = true;
    try {
      const info = await getUserInfo(uid);
      S.account = info;
      store.set(`account_${uid}`, info);
    } catch (e) {
      if (e instanceof IgError && (e.kind === 'logged_out' || e.kind === 'challenge')) {
        if (!S.account) throw e;
        handleIgError(e);
        return;
      }
      profileOk = false;
      if (!S.account) S.account = { id: uid, u: '', n: '', p: '', followerCount: null, followingCount: null };
      const limited = e instanceof IgError && e.kind === 'rate_limit';
      S.banner = {
        type: 'warn',
        text: limited
          ? `Connected, but Instagram is rate-limiting requests right now${e.status ? ` (HTTP ${e.status})` : ''}, so FollowLens won’t load your lists automatically. Wait 15–30 minutes, then press Load lists.`
          : `Connected, but your profile details couldn’t be read: ${String(e.message).replace(/\.$/, '')}. Your lists can still load.`,
      };
      addLog(`Profile details unavailable: ${e.message}${e.path ? ` [${e.path}]` : ''}`, 'warn');
      if (!limited) profileOk = true;
    }
    showView('app');
    renderAll();
    msg.textContent = '';
    if (profileOk && (!S.data.fetchedAt.following || !S.data.fetchedAt.followers)) refreshAll({ initial: true });
  } catch (e) {
    if (!S.account) {
      showView('connect');
      msg.textContent = `${e.message || String(e)}${e.path ? ` [${e.path}]` : ''}`;
    } else handleIgError(e);
  } finally {
    connecting = false;
  }
}

let cookieT;
function onCookie({ cookie, removed, cause }) {
  if (!cookie.domain.includes('instagram.com')) return;
  if (cookie.name !== 'sessionid' && cookie.name !== 'ds_user_id') return;
  clearTimeout(cookieT);
  cookieT = setTimeout(async () => {
    const uid = await getSessionUserId();
    if (!uid && S.uid && removed && cause !== 'overwrite') {
      if (auto.state === 'running') auto.pause();
      S.banner = { type: 'error', text: 'You were logged out of Instagram. Log in again to keep going.', btn: 'openIg' };
      renderBanners();
    } else if (uid && uid !== S.uid) {
      connect({ silent: true });
    } else if (uid && S.banner && /logged out/i.test(S.banner.text)) {
      S.banner = null;
      renderBanners();
    }
  }, 1500);
}

/* ============================== loading lists ============================== */

function setLoading(label, done = null, total = null) {
  S.loading = { label, done, total };
  renderLoader();
}

async function withBackoff(fn, label) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      const kind = e instanceof IgError ? e.kind : 'network';
      if (kind === 'rate_limit' && attempt < 3) {
        const mins = [3, 8, 15][attempt];
        setLoading(`${label}: Instagram asked to slow down. Trying again in ${mins} min…`, S.loading?.done, S.loading?.total);
        addLog(`Instagram asked to slow down while loading. Waiting ${mins} min.`, 'warn');
        await sleep(mins * MIN);
        continue;
      }
      if (kind === 'network' && attempt < 2) { await sleep(5000); continue; }
      throw e;
    }
  }
}

async function loadList(kind, expected) {
  const label = kind === 'followers' ? 'Loading followers' : 'Loading following';
  const out = new Map();
  let next = null, page = 0;
  setLoading(label, 0, expected);
  do {
    const r = await withBackoff(() => fetchFollowPage(kind, S.uid, next), label);
    for (const u of r.users) out.set(u.id, u);
    next = r.next;
    page++;
    setLoading(label, out.size, expected);
    if (next) {
      // Paced paging, with a longer breather every 12 pages, to keep request volume low.
      if (page % 12 === 0) {
        setLoading(`${label}: short break to keep requests low`, out.size, expected);
        await sleep(rand(15e3, 30e3));
      } else {
        await sleep(rand(1200, 3200));
      }
    }
  } while (next && page < 2000);
  return [...out.values()];
}

function mergePending(fresh, old) {
  const m = new Map(old.map(o => [o.u.toLowerCase(), o]));
  return dedupe(fresh).map(x => {
    const o = m.get(x.u.toLowerCase());
    return o ? { ...o, u: x.u, t: x.t ?? o.t ?? null, n: o.n || x.n || '' } : { u: x.u, t: x.t ?? null, n: x.n || '' };
  });
}

async function refreshAll({ initial = false } = {}) {
  if (S.loading) return;
  if (auto.state === 'running') {
    toast('Pause the automation before refreshing. That keeps the total number of requests low.', 'warn');
    return;
  }
  const a = S.account || {};
  const total = (a.followerCount || 0) + (a.followingCount || 0);
  if (total > 15000) {
    const ok = await confirmDialog({
      title: 'Large account',
      body: `<p>Loading ${fmt(total)} accounts takes about ${fmtDuration((total / 50) * 3500)} because FollowLens pages through them slowly on purpose. Keep this tab open while it runs.</p>`,
      ok: 'Load lists',
    });
    if (!ok) return;
  } else if (!initial && Date.now() - Math.min(S.data.fetchedAt.followers || 0, S.data.fetchedAt.following || 0) < 10 * MIN) {
    const ok = await confirmDialog({
      title: 'Refresh again?',
      body: '<p>Your lists were loaded less than 10 minutes ago. Reloading them often adds requests for no benefit.</p>',
      ok: 'Refresh anyway',
    });
    if (!ok) return;
  }

  S.banner = null;
  setLoading('Starting…');
  renderAll();
  try {
    const following = await loadList('following', a.followingCount);
    const followers = await loadList('followers', a.followerCount);
    S.data.following = following;
    S.data.followers = followers;
    S.data.fetchedAt.following = S.data.fetchedAt.followers = Date.now();
    recompute();
    persistData();
    setLoading('Checking pending follow requests…');
    try {
      const pending = await fetchPendingAccessTool();
      if (pending) {
        S.data.pending = mergePending(pending, S.data.pending);
        S.data.pendingSource = 'instagram';
        S.data.fetchedAt.pending = Date.now();
      }
    } catch (e) {
      addLog(`Couldn’t check pending requests: ${e.message}`, 'warn');
    }
    recompute();
    persistData();
    addLog(`Loaded ${plural(followers.length, 'follower')} and ${fmt(following.length)} following`, 'ok');
    toast(`Loaded ${plural(followers.length, 'follower')} and ${fmt(following.length)} following`, 'ok');
  } catch (e) {
    handleIgError(e, 'Loading stopped');
  } finally {
    S.loading = null;
    renderAll();
  }
}

async function reloadPending() {
  if (S.loading) return;
  setLoading('Checking pending follow requests…');
  renderList();
  try {
    const pending = await fetchPendingAccessTool();
    if (pending) {
      S.data.pending = mergePending(pending, S.data.pending);
      S.data.pendingSource = 'instagram';
      S.data.fetchedAt.pending = Date.now();
      recompute();
      persistData();
      toast(`Found ${plural(pending.length, 'pending request')}`, 'ok');
    } else {
      toast('Instagram didn’t return your sent requests here. Import them from your data download instead.', 'warn');
    }
  } catch (e) {
    handleIgError(e);
  } finally {
    S.loading = null;
    renderAll();
  }
}

/**
 * Finds pending requests without the data download. Instagram has no list of the
 * requests you sent, but it reports, per account, whether a request from you is
 * pending. So FollowLens checks the accounts most likely to have one: private
 * accounts that follow you but you don't follow back, private accounts in your
 * recent searches, and anything already on the pending list.
 */
async function scanPending() {
  if (S.loading) return;
  if (!isReady('notBack')) { toast('Load your followers and following first.', 'warn'); return; }
  setLoading('Collecting accounts to check…');
  renderList();
  try {
    const following = new Set(S.data.following.map(u => u.id));
    const cand = new Map();
    for (const u of S.L.fans) if (u.pr) cand.set(u.id, u);
    let searched = 0;
    try {
      for (const u of await recentSearchUsers()) {
        if (u.pr && !following.has(u.id) && u.id !== S.uid && !cand.has(u.id)) { cand.set(u.id, u); searched++; }
      }
    } catch (e) {
      if (e instanceof IgError && ['rate_limit', 'challenge', 'logged_out', 'action_block'].includes(e.kind)) throw e;
    }
    for (const u of S.data.pending) if (u.id && !cand.has(u.id)) cand.set(u.id, u);

    const all = [...cand.values()];
    const found = [];
    const checked = new Set();
    for (let i = 0; i < all.length; i += 50) {
      const batch = all.slice(i, i + 50);
      setLoading('Checking accounts for requests you sent', i, all.length);
      const st = await withBackoff(() => friendshipStatuses(batch.map(u => u.id)), 'Checking requests');
      for (const u of batch) {
        checked.add(u.id);
        if (st[u.id] && st[u.id].outgoing_request) found.push({ id: u.id, u: u.u, n: u.n || '', p: u.p || '', v: !!u.v, pr: true, t: u.t ?? null });
      }
      if (i + 50 < all.length) await sleep(rand(2500, 4500));
    }
    // Keep imported entries that weren't checked; drop checked ones that are no longer pending.
    const keep = S.data.pending.filter(p => !(p.id && checked.has(p.id)));
    S.data.pending = dedupe([...found, ...keep]);
    if (!S.data.pendingSource) S.data.pendingSource = 'scan';
    S.data.fetchedAt.pending = Date.now();
    recompute();
    persistData();
    const fans = S.L.fans.filter(u => u.pr).length;
    const msg = `Checked ${plural(all.length, 'account')}: ${plural(fans, 'private follower')} you don’t follow back and ${plural(searched, 'account')} from recent searches. Found ${plural(found.length, 'pending request')}.`;
    toast(msg, 'ok');
    addLog(msg, 'ok');
  } catch (e) {
    handleIgError(e, 'Scan stopped');
  } finally {
    S.loading = null;
    renderAll();
  }
}

function handleIgError(e, ctx = '') {
  const kind = e instanceof IgError ? e.kind : 'network';
  const pre = ctx ? `${ctx}: ` : '';
  const text = e.message || String(e);
  if (kind === 'challenge' || kind === 'logged_out') S.banner = { type: 'error', text, btn: 'openIg' };
  else if (kind === 'rate_limit') S.banner = { type: 'warn', text: `${pre}Instagram asked to slow down. Wait 15–30 minutes before trying again.` };
  else if (kind === 'action_block') S.banner = { type: 'error', text: `${pre}${text}` };
  else toast(pre + text, 'error');
  addLog(pre + text, 'error');
  renderBanners();
}

/* ============================== rendering ============================== */

function showView(v) {
  $('#viewConnect').hidden = v !== 'connect';
  $('#viewApp').hidden = v !== 'app';
  $('#acctChip').hidden = v !== 'app';
  $('#nav').hidden = v !== 'app';
}

function avatarHtml(u, size = 0) {
  const name = u.u || '?';
  const dim = size ? `;width:${size}px;height:${size}px;font-size:${Math.round(size * 0.42)}px` : '';
  return `<span class="av" style="--h:${hue(name)}${dim}">${esc(name[0].toUpperCase())}${
    u.p ? `<img src="${esc(u.p)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : ''}</span>`;
}

function renderAll() {
  QS = new Set(auto.pendingItems().map(i => `${i.kind}:${i.key}`));
  renderChip();
  renderProfile();
  renderStats();
  renderBanners();
  renderLoader();
  renderList();
  renderAuto();
  renderLog();
  renderBulkbar();
  if (S.page === 'saved') savedPage.render();
  if (S.page === 'reset') resetPage.render();
}

function renderChip() {
  const a = S.account;
  $('#acctChip').innerHTML = a
    ? `${avatarHtml(a, 26)}<span>${a.u ? '@' + esc(a.u) : 'Connected'}</span><span class="dot" title="Connected"></span>`
    : '';
}

function renderProfile() {
  const a = S.account || {};
  const f = S.data.fetchedAt;
  const ready = f.followers && f.following;
  const busy = !!S.loading || auto.state === 'running';
  $('#profile').innerHTML = `
    ${avatarHtml(a)}
    <div class="pinfo">
      <div class="pname">${esc(a.n || a.u || 'Your account')}</div>
      <div class="puser">${a.u ? '@' + esc(a.u) : `User ID ${esc(a.id || S.uid || '')}`}${a.pr ? ' · Private account' : ''}</div>
      <div class="pmeta">${ready ? `Lists updated ${timeAgo(Math.min(f.followers, f.following))} · ${plural(S.L.mutual, 'mutual follow')}` : 'Lists not loaded yet'}</div>
    </div>
    <div class="profile-actions">
      <button class="btn" type="button" data-p="refresh" ${busy ? 'disabled' : ''} title="${auto.state === 'running' ? 'Pause the automation to refresh' : 'Reload followers and following'}">${icon('refresh')} ${S.loading ? 'Loading…' : 'Refresh lists'}</button>
      ${a.u ? `<a class="btn ghost" href="${IG_ORIGIN}/${encodeURIComponent(a.u)}/" target="_blank" rel="noopener noreferrer">${icon('external')} Open profile</a>` : ''}
    </div>`;
}

function statNumber(id) {
  if (isReady(id)) {
    if (id === 'pending' && !S.data.pendingSource && !S.L.pending.length) return '—';
    return fmt(S.L[id].length);
  }
  if (S.loading) return '<span class="skeleton"></span>';
  if (id === 'followers') return fmt(S.account?.followerCount);
  if (id === 'following') return fmt(S.account?.followingCount);
  return '—';
}

function renderStats() {
  const cards = [
    ['followers', 'Followers', 'Follow you', ''],
    ['following', 'Following', 'You follow them', ''],
    ['notBack', 'Not following you back', 'You follow, they don’t', 'hl'],
    ['fans', 'You don’t follow back', 'They follow, you don’t', ''],
    ['pending', 'Pending requests', 'Sent, not answered yet', 'amber'],
  ];
  $('#stats').innerHTML = cards.map(([id, label, sub, cls]) => `
    <button class="stat ${cls}" type="button" role="tab" aria-selected="${S.tab === id}" data-tab="${id}">
      <span class="stat-label">${label}</span>
      <span class="stat-num">${statNumber(id)}</span>
      <span class="stat-sub">${sub}</span>
    </button>`).join('');
}

function renderBanners() {
  const out = [];
  const bn = (type, text, actions = '', dismiss = false) => `
    <div class="banner ${type}">${icon(type === 'info' ? 'info' : 'alert', 18)}
      <div class="grow">${esc(text)}</div>
      <div class="actions">${actions}${dismiss ? `<button class="icon-btn" type="button" data-bn="dismiss" aria-label="Dismiss">${icon('x')}</button>` : ''}</div>
    </div>`;
  if (S.banner) {
    out.push(bn(S.banner.type, S.banner.text,
      S.banner.btn === 'openIg' ? `<button class="btn sm" type="button" data-bn="openIg">${icon('external')} Open Instagram</button>` : '', true));
  }
  if (auto.state === 'blocked' && auto.cooldown) {
    out.push(bn('error',
      `${auto.cooldown.message ? `Instagram said: “${auto.cooldown.message}” ` : ''}Automation is locked until ${fmtWhen(auto.cooldown.until)} to protect your account. Use Instagram normally until then, and don’t retry early.`));
  } else if (auto.state === 'paused' && auto.stalled) {
    const retryN = auto.retryableCount();
    const isCancel = auto.stalledKind === 'cancel';
    out.push(bn('error', isCancel
      ? 'Instagram is refusing FollowLens’s cancels. Teach it by cancelling one sent request yourself, then resume. The Activity panel shows Instagram’s exact answer.'
      : 'Instagram is refusing FollowLens’s unfollow requests. Teach it by unfollowing one account yourself, then resume. The Activity panel shows Instagram’s exact answer.',
      `<button class="btn sm primary" type="button" data-bn="${isCancel ? 'teachCancel' : 'teach'}">${icon('wrench')} ${isCancel ? 'Teach cancel' : 'Teach unfollow'}</button>${
        retryN ? `<button class="btn sm ghost" type="button" data-bn="retry">Retry skipped (${fmt(retryN)})</button>` : ''
      }<button class="btn sm ghost" type="button" data-bn="resume">Resume</button>`));
  } else if (auto.state === 'paused' && auto.pendingCount()) {
    out.push(bn('info', `You have an unfinished queue: ${plural(auto.pendingCount(), 'action')} left.`,
      `<button class="btn sm primary" type="button" data-bn="resume">${icon('play')} Resume</button><button class="btn sm ghost" type="button" data-bn="discard">Discard</button>`));
  }
  $('#banners').innerHTML = out.join('');
}

function renderLoader() {
  const el = $('#loader');
  if (!S.loading) { el.hidden = true; return; }
  const { label, done, total } = S.loading;
  const pct = total && done != null ? Math.min(100, (done / total) * 100) : null;
  el.hidden = false;
  el.innerHTML = `
    <div class="loader-top"><span>${esc(label)}</span><span>${done != null ? `${fmt(done)}${total ? ` / ${fmt(total)}` : ''}` : ''}</span></div>
    <div class="progress ${pct == null ? 'indeterminate' : ''}"><div style="width:${pct ?? 0}%"></div></div>`;
}

function visible() {
  let arr = S.L[S.tab] || [];
  const q = S.q.trim().toLowerCase().replace(/^@/, '');
  if (q) arr = arr.filter(u => u.u.toLowerCase().includes(q) || (u.n || '').toLowerCase().includes(q));
  if (S.hideVerified) arr = arr.filter(u => !u.v);
  if (S.hideKept && TABS[S.tab].action === 'unfollow') arr = arr.filter(u => !S.keep.has(u.id));
  if (S.sort === 'az') arr = [...arr].sort((a, b) => a.u.localeCompare(b.u));
  else if (S.sort === 'za') arr = [...arr].sort((a, b) => b.u.localeCompare(a.u));
  return arr;
}

function canSelect(u) {
  const kind = TABS[S.tab].action;
  if (!kind) return false;
  if (QS.has(`${kind}:${keyOf(u)}`)) return false;
  return !(kind === 'unfollow' && S.keep.has(u.id));
}

function rowHtml(u) {
  const kind = TABS[S.tab].action;
  const key = keyOf(u);
  const queued = kind && QS.has(`${kind}:${key}`);
  const kept = kind === 'unfollow' && S.keep.has(u.id);
  const selectable = kind && !queued && !kept;
  const checked = selectable && S.sel.has(key);
  const sub = u.n ? esc(u.n) : u.t ? `Requested ${fmtDate(u.t)}` : '';
  return `
    <div class="row${kind ? '' : ' no-check'}${checked ? ' sel' : ''}${queued ? ' queued' : ''}" role="listitem" data-key="${esc(key)}">
      ${kind ? `<input type="checkbox" class="cb" ${checked ? 'checked' : ''} ${selectable ? '' : 'disabled'} aria-label="Select @${esc(u.u)}">` : ''}
      ${avatarHtml(u)}
      <div class="who">
        <div class="uline">
          <a class="uname" href="${IG_ORIGIN}/${encodeURIComponent(u.u)}/" target="_blank" rel="noopener noreferrer">${esc(u.u)}</a>
          ${u.v ? verifiedBadge : ''}${u.pr ? `<span title="Private account">${icon('lock', 13)}</span>` : ''}
          ${kept ? '<span class="tag keep">Kept</span>' : ''}${queued ? '<span class="tag q">Queued</span>' : ''}
        </div>
        ${sub ? `<div class="fname">${sub}</div>` : ''}
      </div>
      <div class="ra">
        ${kind === 'unfollow' ? `<button class="icon-btn${kept ? ' on' : ''}" type="button" data-act="keep" title="${kept ? 'Remove from keep list' : 'Keep: never unfollow this account'}" aria-pressed="${kept}">${icon(kept ? 'shieldCheck' : 'shield')}</button>` : ''}
        ${selectable ? `<button class="btn sm danger-ghost" type="button" data-act="one">${kind === 'unfollow' ? 'Unfollow' : 'Cancel request'}</button>` : ''}
      </div>
    </div>`;
}

function emptyHtml(total) {
  if (S.tab === 'pending' && !total) {
    const checked = !!S.data.pendingSource;
    return `<div class="empty">
      <div class="big">${checked ? 'No pending requests found' : 'Find your pending requests'}</div>
      <p>Instagram has no list of the follow requests you’ve sent. <b>Scan</b> checks the accounts you most likely requested: private accounts that follow you but you don’t follow back, and private accounts in your recent searches. For a complete list, import your Instagram data download.</p>
      <div class="actions">
        <button class="btn primary" type="button" data-h="scan" ${S.loading ? 'disabled' : ''}>${icon('search')} Scan</button>
        <button class="btn" type="button" data-h="import">${icon('upload')} Import data download</button>
      </div>
    </div>`;
  }
  if (!total) return `<div class="empty"><div class="big">${esc(TABS[S.tab].empty || 'Nothing here')}</div></div>`;
  return '<div class="empty"><div class="big">No matches</div><p>Try a different search or turn off a filter.</p></div>';
}

function notReadyHtml() {
  if (S.loading) {
    return `<div class="empty"><div class="big">Loading your lists…</div>
      <p>Pages load slowly on purpose to keep the number of requests low. A few thousand accounts take a couple of minutes.</p></div>`;
  }
  return `<div class="empty"><div class="big">Lists not loaded</div><p>Load your followers and following to see this list.</p>
    <div class="actions"><button class="btn primary" type="button" data-h="refresh">${icon('refresh')} Load lists</button></div></div>`;
}

function renderList() {
  QS = new Set(auto.pendingItems().map(i => `${i.kind}:${i.key}`));
  const t = TABS[S.tab];
  const ready = isReady(S.tab);
  const all = ready ? S.L[S.tab] || [] : [];
  const arr = ready ? visible() : [];
  S.visible = arr;
  S.shown = arr.slice(0, S.limit);

  let desc = t.desc;
  if (S.tab === 'pending' && S.data.fetchedAt.pending) {
    desc += ` ${S.data.pendingSource === 'import' ? 'Imported' : S.data.pendingSource === 'scan' ? 'Scanned' : 'Checked'} ${timeAgo(S.data.fetchedAt.pending)}. Each one is re-checked before it’s cancelled.`;
  }
  let actions = '';
  if (S.tab === 'pending') {
    actions += `<button class="btn sm" type="button" data-h="scan" ${S.loading ? 'disabled' : ''}>${icon('search')} Scan</button>`;
    actions += `<button class="btn sm ghost" type="button" data-h="import">${icon('upload')} Import</button>`;
    actions += `<button class="btn sm ghost" type="button" data-h="teachCancel" title="Show FollowLens how your Instagram cancels a request">${icon('wrench')} ${getCancelTemplate() ? 'Re-teach cancel' : 'Teach cancel'}</button>`;
  }
  if (all.length) actions += `<button class="btn sm ghost" type="button" data-h="csv">${icon('download')} Export CSV</button>`;
  $('#listHead').innerHTML = `
    <div><h2 id="listTitle">${esc(t.title)}${ready ? ` <span class="count">${fmt(all.length)}</span>` : ''}</h2><p>${esc(desc)}</p></div>
    <div class="head-actions">${actions}</div>`;

  const selRow = $('#selectRow');
  if (t.action && arr.length) {
    const selectable = arr.filter(canSelect);
    const nSel = selectable.filter(u => S.sel.has(keyOf(u))).length;
    const filtered = S.q || S.hideVerified || S.hideKept;
    selRow.innerHTML = `
      <label><input type="checkbox" id="selAll" ${selectable.length && nSel === selectable.length ? 'checked' : ''} ${selectable.length ? '' : 'disabled'}>
        Select all${filtered ? ' matching' : ''} (${fmt(selectable.length)})</label>
      <span class="hint">Shift-click selects a range${t.action === 'unfollow' ? ' · Kept accounts are never unfollowed' : ''}</span>`;
    const box = $('#selAll');
    box.indeterminate = nSel > 0 && nSel < selectable.length;
  } else selRow.innerHTML = '';

  const list = $('#list');
  if (!ready) list.innerHTML = notReadyHtml();
  else if (!arr.length) list.innerHTML = emptyHtml(all.length);
  else list.innerHTML = S.shown.map(rowHtml).join('');

  $('#listFoot').innerHTML = ready && arr.length > S.limit
    ? `<button class="btn" type="button" data-h="more">Show more (${fmt(S.limit)} of ${fmt(arr.length)} shown)</button>`
    : '';

  for (const c of $$('.chip')) {
    c.setAttribute('aria-pressed', String(!!S[c.dataset.filter]));
    if (c.dataset.filter === 'hideKept') c.hidden = t.action !== 'unfollow';
  }
}

function renderBulkbar() {
  const t = TABS[S.tab];
  const n = S.sel.size;
  const bar = $('#bulkbar');
  if (!n || !t.action || S.page !== 'follow') { bar.hidden = true; return; }
  bar.hidden = false;
  bar.innerHTML = `
    <span class="n">${fmt(n)} selected</span>
    ${t.action === 'unfollow'
      ? `<button class="btn" type="button" data-b="keep">${icon('shield')} Keep</button>
         <button class="btn danger" type="button" data-b="go">${icon('userMinus')} Unfollow ${fmt(n)}</button>`
      : `<button class="btn danger" type="button" data-b="go">${icon('userX')} Cancel ${plural(n, 'request')}</button>`}
    <button class="icon-btn" type="button" data-b="clear" title="Clear selection" aria-label="Clear selection">${icon('x')}</button>`;
}

function renderAuto() {
  const st = auto.state;
  const c = auto.counts();
  const s = S.settings;
  const usage = auto.usage();
  const finished = c.done + c.skipped + c.failed;
  const total = finished + c.pending;
  const pending = auto.pendingItems();
  const next = pending.find(i => i !== auto.current);

  const pill = {
    idle: ['idle', 'Idle'],
    running: ['running', auto.current ? 'Working' : auto.wait ? 'Waiting' : 'Running'],
    paused: ['paused', 'Paused'],
    blocked: ['blocked', 'Locked'],
  }[st];

  let now;
  if (auto.current) {
    now = `<div class="now-label">${KIND_NOW[auto.current.kind] || 'Working on'}</div>
           <div class="now-main">${esc(itemLabel(auto.current))}</div>`;
  } else if (st === 'running' && auto.wait) {
    now = `<div class="now-label">${esc(auto.wait.reason)}</div>
           <div class="countdown" id="countdown">${fmtClock(auto.wait.until - Date.now())}</div>
           ${next ? `<div class="now-label">Next: ${KIND_SHORT[next.kind] || ''} ${esc(itemLabel(next))}</div>` : ''}`;
  } else if (st === 'blocked' && auto.cooldown) {
    now = `<div class="now-label">Locked to protect your account</div>
           <div class="now-main">${esc(auto.cooldown.reason)}</div>
           <div class="now-label">Unlocks ${fmtWhen(auto.cooldown.until)}</div>`;
  } else if (st === 'paused') {
    now = `<div class="now-label">Paused</div><div class="now-main">${plural(c.pending, 'action')} left in the queue</div>`;
  } else {
    now = `<div class="now-label">Nothing queued</div><div class="now-main">Pick accounts or saved posts, then press Unfollow, Cancel or Unsave.</div>`;
  }

  let btns = '';
  if (st === 'running') {
    btns = `<button class="btn" type="button" data-a="pause">${icon('pause')} Pause</button>
            <button class="btn danger-ghost" type="button" data-a="stop">${icon('stop')} Stop</button>`;
  } else if (st === 'paused') {
    btns = `<button class="btn primary" type="button" data-a="resume" ${c.pending ? '' : 'disabled'}>${icon('play')} Resume</button>
            <button class="btn danger-ghost" type="button" data-a="stop">${icon('stop')} Stop</button>`;
  } else if (st === 'blocked') {
    btns = `<button class="btn danger-ghost" type="button" data-a="unlock">Unlock early</button>
            ${c.pending ? `<button class="btn" type="button" data-a="stop">${icon('stop')} Clear queue</button>` : ''}`;
  } else if (finished) {
    btns = `<button class="btn ghost" type="button" data-a="clear">Clear finished</button>`;
  }
  const retryN = st !== 'running' ? auto.retryableCount() : 0;
  if (retryN) btns += `<button class="btn ghost" type="button" data-a="retry" title="Failed items and accounts skipped as “no longer exists”">${icon('refresh')} Retry skipped (${fmt(retryN)})</button>`;

  const waitLeft = auto.wait ? Math.max(0, auto.wait.until - Date.now()) : 0;
  const eta = c.pending && st !== 'blocked'
    ? `<div class="eta">${icon('clock', 14)} About ${fmtDuration(estimateMs(c.pending, s) + waitLeft)} left at this pace</div>` : '';

  const meter = (used, cap) => {
    const pct = Math.min(100, (used / cap) * 100);
    return `<div class="meter ${pct >= 100 ? 'full' : pct >= 75 ? 'mid' : ''}"><div style="width:${pct}%"></div></div>`;
  };

  const upnext = pending.filter(i => i !== auto.current).slice(0, 4);

  $('#autoPanel').innerHTML = `
    <div class="auto-head"><h3>Automation</h3><span class="pill ${pill[0]}">${pill[1]}</span></div>
    <div class="now">${now}</div>
    ${total ? `<div class="progress"><div style="width:${(finished / total) * 100}%"></div></div>
      <div class="auto-counts">
        <div><b>${fmt(c.done)}</b><span>done</span></div>
        <div><b>${fmt(c.skipped)}</b><span>skipped</span></div>
        <div><b>${fmt(c.failed)}</b><span>failed</span></div>
        <div><b>${fmt(c.pending)}</b><span>left</span></div>
      </div>` : ''}
    ${btns ? `<div class="auto-btns">${btns}</div>` : ''}
    ${eta}
    <div class="meters" style="margin-top:12px">
      <div><div class="meter-top"><span>Last hour</span><b>${usage.hour} / ${s.hourlyCap}</b></div>${meter(usage.hour, s.hourlyCap)}</div>
      <div><div class="meter-top"><span>Last 24 hours</span><b>${usage.day} / ${s.dailyCap}</b></div>${meter(usage.day, s.dailyCap)}</div>
    </div>
    <div class="safety-line">${icon('shieldCheck')}<span class="grow"><b>${profileName(s)}</b> pace · ${s.minDelay}–${s.maxDelay}s apart, break every ${s.batchSize}</span><button class="link" type="button" data-a="settings">Change</button></div>
    <div class="method-line">${icon('userMinus', 14)}<span class="grow">Unfollow method: <b>${getUnfollowTemplate() ? `learned ${timeAgo(getUnfollowTemplate().learnedAt)}` : 'built-in'}</b></span><button class="link" type="button" data-a="teach">${getUnfollowTemplate() ? 'Re-teach' : 'Teach unfollow'}</button></div>
    <div class="method-line">${icon('x', 14)}<span class="grow">Cancel method: <b title="${getCancelTemplate() ? esc(getCancelTemplate().name + ' → ' + getCancelTemplate().url) : ''}">${getCancelTemplate() ? `learned ${timeAgo(getCancelTemplate().learnedAt)}` : 'same as unfollow'}</b></span><button class="link" type="button" data-a="teachCancel">${getCancelTemplate() ? 'Re-teach' : 'Teach cancel'}</button></div>
    ${upnext.length ? `<div class="upnext"><h4>Up next</h4><ol>${upnext.map(i =>
      `<li><b>${esc(itemLabel(i))}</b><span>${KIND_SHORT[i.kind] || i.kind}</span></li>`).join('')}</ol></div>` : ''}`;
}

function renderLog() {
  $('#log').innerHTML = S.log.slice(0, 120)
    .map(l => `<li><time>${fmtTime(l.t)}</time><span class="${l.level}">${esc(l.msg)}</span></li>`).join('');
}

function addLog(msg, level = 'info') {
  S.log.unshift({ t: Date.now(), msg, level });
  if (S.log.length > 200) S.log.length = 200;
  renderLog();
  persistLog();
}

/* ============================== automation glue ============================== */

let lastAutoSig = '';
let lastAutoState = '';
function onAutoChange() {
  renderAuto();
  renderBanners();
  const sig = `${auto.queue.length}:${auto.pendingCount()}`;
  if (sig !== lastAutoSig) {
    lastAutoSig = sig;
    renderList();
    renderBulkbar();
    if (S.page === 'saved') savedPage.render();
  }
  if (auto.state !== lastAutoState) {
    lastAutoState = auto.state;
    renderProfile();
  }
}

function retrySkipped() {
  const n = auto.retryableCount();
  if (!n) return;
  // Accounts that were wrongly skipped are shown in Following again.
  const back = auto.queue.filter(i => i.status === 'skipped' && /no longer exists/i.test(i.note || ''));
  auto.retrySkipped();
  const have = new Set(S.data.following.map(u => u.id));
  const add = back.filter(i => i.kind === 'unfollow' && i.id && !have.has(i.id)).map(i => ({ id: i.id, u: i.u, n: i.n || '', p: i.p || '', v: !!i.v, pr: !!i.pr }));
  const pend = new Set(S.data.pending.map(p => p.u.toLowerCase()));
  const addPending = back.filter(i => i.kind === 'cancel' && !pend.has(i.u.toLowerCase())).map(i => ({ u: i.u, t: i.t ?? null, n: i.n || '', ...(i.id ? { id: i.id } : {}) }));
  if (add.length || addPending.length) {
    S.data.following = [...add, ...S.data.following];
    S.data.pending = [...addPending, ...S.data.pending];
    recompute(); persistData(); renderStats(); renderList();
  }
  renderAll();
  toast(`${plural(n, 'item')} back in the queue. Press Resume when you’re ready.`, 'ok');
}

function onItemDone(item) {
  savedPage.onItem(item);
  if (item.kind !== 'unfollow' && item.kind !== 'cancel') return;
  if (item.status !== 'done' && item.status !== 'skipped') return;
  if (item.kind === 'unfollow') {
    // A skipped account stays in the list until the next refresh confirms it's gone.
    if (item.status !== 'done') return;
    S.data.following = S.data.following.filter(u => u.id !== item.id);
  } else {
    // "No longer exists" is left in the list: that answer has been wrong before.
    if (item.status === 'skipped' && /no longer exists/i.test(item.note || '')) return;
    const lower = item.u.toLowerCase();
    S.data.pending = S.data.pending.filter(u => u.u.toLowerCase() !== lower);
    if (/accepted/i.test(item.note || '') && item.id && !S.data.following.some(u => u.id === item.id)) {
      S.data.following = [{ id: item.id, u: item.u, n: item.n || '', p: item.p || '', v: false, pr: true }, ...S.data.following];
    }
  }
  recompute();
  persistData();
  renderStats();
  renderProfile();
  renderList();
  renderBulkbar();
}

async function confirmQueue(users) {
  const kind = TABS[S.tab].action;
  if (!kind) return;
  QS = new Set(auto.pendingItems().map(i => `${i.kind}:${i.key}`));
  const list = users.filter(canSelect);
  if (!list.length) { toast('Nothing to add. Those accounts are kept or already queued.', 'warn'); return; }

  const n = list.length;
  const stack = list.slice(0, 7).map(u => avatarHtml(u)).join('') + (n > 7 ? `<span class="more">+${fmt(n - 7)} more</span>` : '');
  const names = list.slice(0, 3).map(u => '@' + esc(u.u)).join(', ') + (n > 3 ? ` and ${fmt(n - 3)} more` : '');
  const added = await queueWithConfirm({
    items: list.map(u => ({ kind, key: keyOf(u), id: u.id || null, u: u.u, n: u.n || '', p: u.p || '' })),
    title: kind === 'unfollow' ? `Unfollow ${plural(n, 'account')}?` : `Cancel ${plural(n, 'follow request')}?`,
    okLabel: kind === 'unfollow' ? `Unfollow ${fmt(n)}` : `Cancel ${fmt(n)}`,
    previewHtml: `<div class="av-stack">${stack}</div><p>${names}</p>`,
    notes: kind === 'cancel' ? '<p>Each request is checked first. If it was already accepted or declined, it’s skipped.</p>' : '',
  });
  if (added == null) return;
  for (const u of list) S.sel.delete(keyOf(u));
  renderAll();
}

/** Shows the pacing summary, then queues `items`. Returns the number added, or null if cancelled. */
async function queueWithConfirm({ items, title, okLabel, previewHtml = '', notes = '' }) {
  const s = S.settings;
  const n = items.length;
  const ahead = auto.pendingCount();
  const eta = estimateMs(n + ahead, s);
  const usage = auto.usage();
  const body = `
    ${previewHtml}
    <div class="pace-box">
      <div class="row2"><span>Safety profile</span><b>${profileName(s)}</b></div>
      <div class="row2"><span>Wait between actions</span><b>${s.minDelay}–${s.maxDelay}s, random</b></div>
      <div class="row2"><span>Breaks</span><b>${s.batchPauseMin}–${s.batchPauseMax} min after every ${s.batchSize}</b></div>
      <div class="row2"><span>Limits</span><b>${s.hourlyCap} per hour · ${s.dailyCap} per 24 h</b></div>
      <div class="row2"><span>Estimated time</span><b>about ${fmtDuration(eta)}${ahead ? ` (includes ${fmt(ahead)} already queued)` : ''}</b></div>
    </div>
    ${n + ahead > s.dailyCap - usage.day ? `<div class="note">${icon('info')}<span>This goes past the daily limit of ${s.dailyCap}. When it’s reached, the queue waits for the 24-hour window and then continues by itself. Keep this tab open, or come back later and press Resume.</span></div>` : ''}
    ${notes}
    <p>Keep this tab and one instagram.com tab open while it runs. You can pause or stop at any time.</p>`;

  const ok = await confirmDialog({ title, body, ok: okLabel, cancel: 'Back', danger: true });
  if (!ok) return null;

  const added = auto.enqueue(items);
  renderAll();
  if (auto.state === 'paused') toast(`${plural(added, 'action')} queued. Press Resume to continue.`, 'ok');
  else if (auto.state === 'blocked') toast(`${plural(added, 'action')} queued. They’ll run after the lock ends.`, 'warn');
  else toast(`${plural(added, 'action')} queued`, 'ok');
  return added;
}

function toggleKeep(u) {
  if (S.keep.has(u.id)) S.keep.delete(u.id);
  else { S.keep.add(u.id); S.sel.delete(keyOf(u)); }
  persistKeep();
  renderList();
  renderBulkbar();
}

/* ============================== dialogs ============================== */

function openDialog({ title, body, footer, wide = false }) {
  const d = $('#dlg');
  if (d.open) d.close();
  d.className = `dlg${wide ? ' wide' : ''}`;
  d.innerHTML = `
    <div class="dlg-head"><h2>${title}</h2><button class="icon-btn" type="button" data-x="close" aria-label="Close">${icon('x')}</button></div>
    <div class="dlg-body">${body}</div>
    <div class="dlg-foot">${footer}</div>`;
  d.querySelector('[data-x="close"]').onclick = () => d.close();
  d.showModal();
  return d;
}

function confirmDialog({ title, body, ok = 'Continue', cancel = 'Cancel', danger = false }) {
  return new Promise(resolve => {
    const d = openDialog({
      title, body,
      footer: `<button class="btn ghost" type="button" data-x="cancel">${cancel}</button>
               <button class="btn ${danger ? 'danger' : 'primary'}" type="button" data-x="ok">${ok}</button>`,
    });
    let settled = false;
    const finish = v => { if (!settled) { settled = true; resolve(v); } };
    d.querySelector('[data-x="ok"]').onclick = () => { finish(true); d.close(); };
    d.querySelector('[data-x="cancel"]').onclick = () => { finish(false); d.close(); };
    d.addEventListener('close', () => finish(false), { once: true });
  });
}

function openSettings() {
  let draft = { ...S.settings };
  const presetCards = Object.entries(PRESETS).map(([k, p]) => `
    <button class="preset" type="button" role="radio" aria-checked="${draft.preset === k}" data-p="${k}">
      <b>${p.label}</b><span>${p.hint}</span>
      <small>${p.minDelay}–${p.maxDelay}s · ${p.hourlyCap}/hour · ${p.dailyCap}/day</small>
    </button>`).join('');
  const fields = Object.entries(BOUNDS).map(([k, b]) => `
    <label class="field">${b.label}
      <span class="inp"><input type="number" data-k="${k}" min="${b.min}" max="${b.max}" value="${draft[k]}"><em>${b.unit}</em></span>
    </label>`).join('');

  const d = openDialog({
    title: 'Safety settings',
    wide: true,
    body: `
      <p>How fast FollowLens works. Slower is safer. Instagram doesn’t publish its limits, and they’re stricter for new accounts and for accounts that were restricted before.</p>
      <div class="presets" role="radiogroup" aria-label="Safety profile">${presetCards}</div>
      <div class="fields">${fields}</div>
      <div class="summary-line" id="sum"></div>
      <p style="margin:12px 0 0;font-size:12px">The tool enforces limits you can’t go past: at least 20 seconds between actions, no more than 60 per hour, and no more than 200 per day.</p>`,
    footer: `<button class="btn ghost" type="button" data-x="cancel">Cancel</button><button class="btn primary" type="button" data-x="save">Save</button>`,
  });

  const sync = () => {
    const s = sanitizeSettings(draft);
    for (const b of $$('.preset', d)) b.setAttribute('aria-checked', String(b.dataset.p === draft.preset));
    $('#sum', d).innerHTML = `Profile: <b>${draft.preset === 'custom' ? 'Custom' : PRESETS[draft.preset].label}</b> · 100 actions take <b>about ${fmtDuration(estimateMs(100, s))}</b> · at most <b>${s.dailyCap}</b> per day`;
  };
  d.addEventListener('click', e => {
    const p = e.target.closest('[data-p]');
    if (!p) return;
    draft = { ...draft, ...PRESETS[p.dataset.p], preset: p.dataset.p };
    for (const inp of $$('input[data-k]', d)) inp.value = draft[inp.dataset.k];
    sync();
  });
  d.addEventListener('input', e => {
    const k = e.target.dataset && e.target.dataset.k;
    if (!k) return;
    draft[k] = Number(e.target.value);
    draft.preset = 'custom';
    sync();
  });
  d.querySelector('[data-x="cancel"]').onclick = () => d.close();
  d.querySelector('[data-x="save"]').onclick = () => {
    S.settings = sanitizeSettings(draft);
    store.set('settings', S.settings);
    d.close();
    renderAuto();
    toast(`Safety profile: ${profileName(S.settings)}`, 'ok');
  };
  sync();
}

function openImport() {
  const d = openDialog({
    title: 'Import pending follow requests',
    wide: true,
    body: `
      <p>The checklist doesn’t name it, but pending requests come inside the <b>Followers and following</b> part of the download, as a file called <code>pending_follow_requests</code>. If you have no pending requests, Instagram leaves the file out.</p>
      <ol class="howto">
        <li>In Instagram, open <b>Settings → Accounts Center → Your information and permissions → Download your information</b>.</li>
        <li>Pick <b>Download or transfer information</b>, then your account, then <b>Some of your information</b>, and tick <b>Followers and following</b>.</li>
        <li>Choose <b>Download to device</b>, date range <b>All time</b>, format <b>JSON</b> (HTML works too), then <b>Create files</b>.</li>
        <li>When Instagram says it’s ready, download the ZIP and drop it below. FollowLens finds the file inside it.</li>
      </ol>
      <label class="drop" id="drop">
        ${icon('upload', 22)}
        <b id="dropLabel">Drop the ZIP or the pending_follow_requests file here</b>
        <span>Or click to choose a file. It’s read on this computer and isn’t uploaded anywhere.</span>
        <input type="file" id="file" accept=".zip,.json,.html" multiple hidden>
      </label>
      <div class="or">or paste usernames</div>
      <textarea id="paste" placeholder="One per line: @name, name, or a profile link"></textarea>
      <div class="err" id="impErr" role="alert"></div>`,
    footer: `<button class="btn ghost" type="button" data-x="cancel">Cancel</button><button class="btn primary" type="button" data-x="go">Import</button>`,
  });

  let files = [];
  const drop = $('#drop', d), input = $('#file', d), label = $('#dropLabel', d), err = $('#impErr', d);
  const setFiles = list => {
    files = [...list];
    label.textContent = files.length ? files.map(f => f.name).join(', ') : 'Drop the ZIP or the pending_follow_requests file here';
  };
  input.onchange = () => setFiles(input.files);
  drop.addEventListener('dragover', e => { e.preventDefault(); drop.classList.add('over'); });
  drop.addEventListener('dragleave', () => drop.classList.remove('over'));
  drop.addEventListener('drop', e => { e.preventDefault(); drop.classList.remove('over'); setFiles(e.dataTransfer.files); });
  d.querySelector('[data-x="cancel"]').onclick = () => d.close();

  const btn = d.querySelector('[data-x="go"]');
  btn.onclick = async () => {
    err.textContent = '';
    btn.disabled = true;
    btn.textContent = 'Reading…';
    try {
      const fromFiles = files.length ? await readPendingFiles(files) : null;
      const pasted = parseUsernames($('#paste', d).value);
      if (!fromFiles && !pasted.length) throw new Error('Choose a file or paste at least one username.');
      // A file is a full snapshot, so it replaces the list. Pasted names are added.
      let list = dedupe([...(fromFiles || S.data.pending), ...pasted]);
      const followingNames = new Set(S.data.following.map(u => u.u.toLowerCase()));
      const before = list.length;
      list = list.filter(x => !followingNames.has(x.u.toLowerCase()));
      const accepted = before - list.length;
      S.data.pending = mergePending(list, S.data.pending);
      S.data.pendingSource = 'import';
      S.data.fetchedAt.pending = Date.now();
      recompute();
      persistData();
      d.close();
      switchTab('pending');
      toast(`Imported ${plural(list.length, 'pending request')}${accepted ? `. ${fmt(accepted)} already accepted, so left out` : ''}`, 'ok');
      addLog(`Imported ${plural(list.length, 'pending request')}`, 'ok');
    } catch (e) {
      err.textContent = e.message || String(e);
    } finally {
      btn.disabled = false;
      btn.textContent = 'Import';
    }
  };
}

function openTeach(mode = 'unfollow') {
  const isCancel = mode === 'cancel';
  const getT = isCancel ? getCancelTemplate : getUnfollowTemplate;
  const setT = isCancel ? setCancelTemplate : setUnfollowTemplate;
  const KEY = isCancel ? 'cancelTemplate' : 'unfollowTemplate';
  const sample = S.data.pending[0] ? `@${S.data.pending[0].u}` : 'someone';
  const d = openDialog({
    title: isCancel ? 'Teach FollowLens how to cancel a sent request' : 'Teach FollowLens how to unfollow',
    wide: true,
    body: isCancel ? `
      <p>Show FollowLens once how your Instagram cancels a follow request. It watches the Instagram tab while you cancel one request yourself, then repeats exactly that request for the others, at the same safe pace.</p>
      <ol class="howto">
        <li>Press <b>Start watching</b>. The Instagram tab comes to the front.</li>
        <li>There, open the profile of someone whose request you want to cancel (for example ${esc(sample)}), tap <b>Requested</b>, then confirm.</li>
        <li>Come back here. FollowLens confirms once it has learned the request.</li>
      </ol>
      <p style="font-size:12.5px">Cancel on a profile page in the browser tab, not in the phone app. Only that one request is kept, on this computer. It includes session tokens that expire, so after a day or so you may need to teach it again.</p>
      <div id="teachOut" class="fix-out" role="status"></div>` : `
      <p>If Instagram refuses FollowLens’s unfollows, show it once how your Instagram does it. FollowLens watches the Instagram tab while you unfollow one account yourself, then repeats exactly that request for the others, at the same safe pace.</p>
      <ol class="howto">
        <li>Press <b>Start watching</b>. The Instagram tab comes to the front.</li>
        <li>There, open the profile of someone you want to unfollow anyway, and tap <b>Following</b>, then <b>Unfollow</b>.</li>
        <li>Come back here. FollowLens confirms once it has learned the request.</li>
      </ol>
      <p style="font-size:12.5px">Only that one request is kept, on this computer. It includes session tokens that expire, so after a day or so you may need to teach it again. FollowLens tells you when.</p>
      <div id="teachOut" class="fix-out" role="status"></div>`,
    footer: `${getT() ? '<button class="btn ghost" type="button" data-x="forget">Forget learned request</button>' : ''}
      <span style="flex:1"></span>
      <button class="btn ghost" type="button" data-x="cancel">Close</button>
      <button class="btn primary" type="button" data-x="go">${icon('play')} Start watching</button>`,
  });
  const out = $('#teachOut', d);
  const btn = d.querySelector('[data-x="go"]');
  let timer = null;
  const stop = () => { clearInterval(timer); timer = null; };
  d.addEventListener('close', stop, { once: true });
  d.querySelector('[data-x="cancel"]').onclick = () => d.close();
  const forget = d.querySelector('[data-x="forget"]');
  if (forget) {
    forget.onclick = () => {
      setT(null);
      store.set(KEY, null);
      renderAuto();
      d.close();
      toast('Learned request forgotten. Using the built-in method.', 'ok');
    };
  }
  btn.onclick = async () => {
    if (auto.state === 'running') auto.pause();
    const started = Date.now();
    try {
      await openInstagram();
      await armRecorder();
    } catch (e) {
      out.innerHTML = `<span class="warn">${esc(e.message || String(e))}</span>`;
      return;
    }
    btn.disabled = true;
    btn.textContent = 'Watching…';
    out.innerHTML = `<span>Watching the Instagram tab. ${isCancel ? 'Cancel one sent request' : 'Unfollow one account'} there now.</span>`;
    const ids = new Set([...S.data.following.map(u => u.id), ...S.data.pending.filter(p => p.id).map(p => p.id)]);
    timer = setInterval(async () => {
      if (Date.now() - started > 5 * MIN) {
        stop();
        btn.disabled = false;
        btn.innerHTML = `${icon('play')} Start watching`;
        out.innerHTML = `<span class="warn">Nothing detected in 5 minutes. If you reloaded the Instagram tab or ${isCancel ? 'cancelled' : 'unfollowed'} in a different tab or the phone app, press Start watching and try again in the tab that came to the front.</span>`;
        return;
      }
      try {
        await armRecorder(); // re-arms after a reload of the Instagram tab
        const log = (await readRecorder()).filter(e => e.t >= started - 1000);
        const t = isCancel ? findCancelRequest(log, S.uid) : findUnfollowRequest(log, ids);
        if (!t) return;
        stop();
        t.uid = S.uid;
        setT(t);
        store.set(KEY, t);
        auto.noteAction();
        if (isCancel) {
          // Which pending entry was it? Imported entries have no id, so ask Instagram.
          let who = S.data.pending.find(p => p.id === t.id);
          if (!who) {
            try {
              const st = (await friendshipStatuses([t.id]))[t.id];
              if (st && st.outgoing_request) {
                out.innerHTML = `<span class="warn">FollowLens saw a cancel request, but Instagram still lists it as pending. Try again, and confirm the cancel in the Instagram tab.</span>`;
                setT(null); store.set(KEY, null); renderAuto();
                btn.disabled = false; btn.innerHTML = `${icon('play')} Start watching`;
                return;
              }
            } catch { /* not needed to continue */ }
          }
          if (who) {
            S.data.pending = S.data.pending.filter(p => p !== who);
            recompute(); persistData();
          }
          renderAll();
          const name = who ? `@${who.u}` : 'that request';
          out.innerHTML = `<span class="ok">${icon('check')} Learned from your cancel of ${esc(name)}: <b>${esc(t.name)}</b> → ${esc(new URL(t.url).host + new URL(t.url).pathname)}. FollowLens uses this request for cancels from now on. You can press Resume.</span>`;
          addLog(`Learned Instagram’s cancel request (${t.name}) from your cancel of ${name}`, 'ok');
          btn.textContent = 'Learned';
          return;
        }
        const who = S.data.following.find(u => u.id === t.id);
        S.data.following = S.data.following.filter(u => u.id !== t.id);
        recompute();
        persistData();
        renderAll();
        const name = who ? `@${who.u}` : 'that account';
        out.innerHTML = `<span class="ok">${icon('check')} Learned from your unfollow of ${esc(name)}: <b>${esc(t.name)}</b> → ${esc(new URL(t.url).host + new URL(t.url).pathname)}. FollowLens uses this request from now on. You can press Resume.</span>`;
        addLog(`Learned Instagram’s unfollow request (${t.name}) from your unfollow of ${name}`, 'ok');
        btn.textContent = 'Learned';
      } catch { /* keep watching */ }
    }, 1500);
  };
}

/* ============================== misc actions ============================== */

function switchTab(id) {
  S.tab = id;
  S.sel.clear();
  S.limit = PAGE;
  S.lastIdx = null;
  renderStats();
  renderList();
  renderBulkbar();
}

function exportCsv() {
  const arr = S.visible;
  const rows = [['username', 'full_name', 'profile_url', 'verified', 'private', 'user_id']].concat(
    arr.map(u => [u.u, u.n || '', `${IG_ORIGIN}/${u.u}/`, u.v ? 'yes' : 'no', u.pr ? 'yes' : 'no', u.id || '']));
  const csv = rows.map(r => r.map(c => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = `followlens-${S.tab}-${S.account?.u || 'account'}-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

function toast(text, type = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.innerHTML = `${icon(type === 'ok' ? 'check' : type === 'info' ? 'info' : 'alert')}<span>${esc(text)}</span>`;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), type === 'error' ? 7000 : 4000);
}

/* ============================== events ============================== */

function bindEvents() {
  $('#btnSettings').innerHTML = `${icon('sliders')} Safety settings`;
  $('#btnOpenIg').innerHTML = `${icon('external')} Open Instagram`;
  $('#btnConnect').innerHTML = `${icon('plug')} Connect`;
  $('#searchIcon').innerHTML = icon('search');

  $('#btnSettings').onclick = openSettings;
  $('#btnOpenIg').onclick = () => openInstagram('/accounts/login/');
  $('#btnConnect').onclick = () => connect();
  $('#btnClearLog').onclick = () => { S.log = []; renderLog(); persistLog(); };

  $('#profile').addEventListener('click', e => {
    if (e.target.closest('[data-p="refresh"]')) refreshAll();
  });

  $('#stats').addEventListener('click', e => {
    const b = e.target.closest('[data-tab]');
    if (b) switchTab(b.dataset.tab);
  });

  $('#banners').addEventListener('click', async e => {
    const a = e.target.closest('[data-bn]')?.dataset.bn;
    if (a === 'dismiss') { S.banner = null; renderBanners(); }
    else if (a === 'openIg') openInstagram();
    else if (a === 'resume') { if (!auto.start()) toast('Automation is locked right now.', 'warn'); }
    else if (a === 'teach') openTeach();
    else if (a === 'teachCancel') openTeach('cancel');
    else if (a === 'retry') retrySkipped();
    else if (a === 'discard') {
      if (await confirmDialog({ title: 'Discard the queue?', body: `<p>${plural(auto.pendingCount(), 'queued action')} will be removed. Nothing else changes.</p>`, ok: 'Discard', danger: true })) auto.stop();
    }
  });

  const onHeadAction = e => {
    const h = e.target.closest('[data-h]')?.dataset.h;
    if (h === 'import') openImport();
    else if (h === 'teachCancel') openTeach('cancel');
    else if (h === 'pendingReload') reloadPending();
    else if (h === 'scan') scanPending();
    else if (h === 'csv') exportCsv();
    else if (h === 'refresh') refreshAll();
    else if (h === 'more') { S.limit += PAGE; renderList(); }
  };
  $('#listHead').addEventListener('click', onHeadAction);
  $('#listFoot').addEventListener('click', onHeadAction);

  let qT;
  $('#q').addEventListener('input', e => {
    clearTimeout(qT);
    qT = setTimeout(() => { S.q = e.target.value; S.limit = PAGE; S.lastIdx = null; renderList(); }, 150);
  });
  for (const c of $$('.chip')) {
    c.onclick = () => { S[c.dataset.filter] = !S[c.dataset.filter]; S.limit = PAGE; S.lastIdx = null; renderList(); };
  }
  $('#sort').onchange = e => { S.sort = e.target.value; S.lastIdx = null; renderList(); };

  $('#selectRow').addEventListener('change', e => {
    if (e.target.id !== 'selAll') return;
    const sel = S.visible.filter(canSelect);
    for (const u of sel) e.target.checked ? S.sel.add(keyOf(u)) : S.sel.delete(keyOf(u));
    renderList();
    renderBulkbar();
  });

  $('#list').addEventListener('click', e => {
    const onEmpty = e.target.closest('[data-h]');
    if (onEmpty) { onHeadAction(e); return; }
    const row = e.target.closest('.row');
    if (!row) return;
    const key = row.dataset.key;
    const idx = S.shown.findIndex(u => keyOf(u) === key);
    const u = S.shown[idx];
    if (!u) return;
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'keep') { toggleKeep(u); return; }
    if (act === 'one') { confirmQueue([u]); return; }
    if (e.target.matches('.cb')) {
      const checked = e.target.checked;
      if (e.shiftKey && S.lastIdx != null && S.lastIdx !== idx) {
        const [a, b] = [Math.min(S.lastIdx, idx), Math.max(S.lastIdx, idx)];
        for (let i = a; i <= b; i++) {
          const x = S.shown[i];
          if (canSelect(x)) checked ? S.sel.add(keyOf(x)) : S.sel.delete(keyOf(x));
        }
        renderList();
      } else {
        checked ? S.sel.add(key) : S.sel.delete(key);
        row.classList.toggle('sel', checked);
        renderList();
      }
      S.lastIdx = idx;
      renderBulkbar();
    }
  });

  $('#bulkbar').addEventListener('click', e => {
    const b = e.target.closest('[data-b]')?.dataset.b;
    if (b === 'clear') { S.sel.clear(); renderList(); renderBulkbar(); }
    else if (b === 'keep') {
      for (const u of S.L[S.tab]) if (S.sel.has(keyOf(u))) S.keep.add(u.id);
      const n = S.sel.size;
      S.sel.clear();
      persistKeep();
      renderList();
      renderBulkbar();
      toast(`${plural(n, 'account')} added to your keep list`, 'ok');
    } else if (b === 'go') {
      confirmQueue(S.L[S.tab].filter(u => S.sel.has(keyOf(u))));
    }
  });

  $('#autoPanel').addEventListener('click', async e => {
    const a = e.target.closest('[data-a]')?.dataset.a;
    if (a === 'pause') auto.pause();
    else if (a === 'resume') { if (!auto.start()) toast('Automation is locked right now.', 'warn'); }
    else if (a === 'settings') openSettings();
    else if (a === 'teach') openTeach();
    else if (a === 'teachCancel') openTeach('cancel');
    else if (a === 'clear') auto.clearFinished();
    else if (a === 'retry') retrySkipped();
    else if (a === 'stop') {
      const n = auto.queue.filter(i => i.status === 'pending').length;
      if (await confirmDialog({ title: 'Stop and clear the queue?', body: `<p>${plural(n, 'queued action')} that haven’t run yet will be removed.</p>`, ok: 'Stop', danger: true })) auto.stop();
    } else if (a === 'unlock') {
      const ok = await confirmDialog({
        title: 'Unlock early?',
        body: '<p>Instagram restricted actions on your account. Continuing before the lock ends often makes the restriction longer, and repeated restrictions can lead to a suspension.</p><p>Only unlock early if you’re sure the restriction has been lifted (for example, you can unfollow by hand in the app again).</p>',
        ok: 'Unlock anyway', danger: true,
      });
      if (ok) auto.overrideCooldown();
    }
  });

  $('#nav').addEventListener('click', e => {
    const b = e.target.closest('[data-page]');
    if (b) showPage(b.dataset.page);
  });

  // Instagram's image CDN can refuse to show pictures inside other sites' pages. If an image
  // fails, fetch it once through the extension's CDN permission; if that fails too, the
  // initial or icon underneath stays visible.
  document.addEventListener('error', async e => {
    const img = e.target;
    if (!(img instanceof HTMLImageElement) || !img.closest('.av, .thumb')) return;
    if (img.dataset.retried || !img.src.startsWith('https://')) { img.remove(); return; }
    img.dataset.retried = '1';
    try {
      const r = await fetch(img.src, { credentials: 'omit', referrerPolicy: 'no-referrer' });
      if (!r.ok) throw new Error(String(r.status));
      img.src = URL.createObjectURL(await r.blob());
    } catch {
      img.remove();
    }
  }, true);

  document.addEventListener('keydown', e => {
    if (S.page !== 'follow') return;
    if (e.key === 'Escape' && !$('#dlg').open && S.sel.size) { S.sel.clear(); renderList(); renderBulkbar(); }
    if (e.key === '/' && document.activeElement?.tagName !== 'INPUT' && document.activeElement?.tagName !== 'TEXTAREA' && !$('#viewApp').hidden) {
      e.preventDefault();
      $('#q').focus();
    }
  });

  window.addEventListener('beforeunload', e => {
    if (auto.state === 'running' || S.loading) { e.preventDefault(); e.returnValue = ''; }
  });

  chrome.cookies.onChanged.addListener(onCookie);
}

let ticks = 0;
function tick() {
  ticks++;
  const cd = $('#countdown');
  if (cd && auto.wait) cd.textContent = fmtClock(auto.wait.until - Date.now());
  if (auto.state === 'blocked' && auto.cooldown && auto.cooldown.until <= Date.now()) auto.expireCooldown();
  if (ticks % 30 === 0 && !$('#viewApp').hidden) {
    renderProfile();
    renderAuto(); // refresh meters as the rolling windows move
  }
}

/* ============================== boot ============================== */

(async function boot() {
  bindEvents();
  S.settings = sanitizeSettings((await store.get('settings')) || DEFAULT_SETTINGS);
  setInterval(tick, 1000);
  await connect({ silent: true });
})();
