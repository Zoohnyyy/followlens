// "Reset feed" page. Instagram's real "Reset suggested content" button exists only in
// the mobile app, so this page automates what the web allows (clearing search
// history) and guides you through the rest.
import { getRecentSearchCount, clearSearchHistory } from './saved.js';
import { icon } from './icons.js';

export function createResetPage(ctx) {
  const { $, esc, fmt, plural, toast, auto } = ctx;
  const st = { count: null, checking: false, clearing: false, done: {}, loadedFor: null };
  const root = () => $('#pageReset');
  const key = () => `reset_${ctx.getUid()}`;
  const save = () => ctx.store.set(key(), st.done);
  const when = ts => new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });

  async function checkSearches() {
    if (st.checking) return;
    st.checking = true;
    render();
    try {
      st.count = await getRecentSearchCount();
    } catch (e) {
      st.count = null;
      ctx.handleIgError(e, 'Search history');
    } finally {
      st.checking = false;
      render();
    }
  }

  async function clearSearches() {
    if (st.clearing) return;
    if (auto.atLimit()) { toast('You’ve reached your hourly or daily action limit. Try again later.', 'warn'); return; }
    st.clearing = true;
    render();
    try {
      auto.noteAction();
      await clearSearchHistory();
      await new Promise(r => setTimeout(r, 1500));
      try { st.count = await getRecentSearchCount(); } catch { st.count = null; }
      if (st.count) {
        toast(`Instagram still lists ${plural(st.count, 'recent search', 'recent searches')}. Try again in a minute.`, 'warn');
      } else {
        st.done.search = Date.now();
        save();
        toast('Search history cleared', 'ok');
        ctx.addLog('Cleared Instagram search history', 'ok');
      }
    } catch (e) {
      ctx.handleIgError(e, 'Search history');
    } finally {
      st.clearing = false;
      render();
    }
  }

  const doneTag = ts => (ts ? `<span class="tag keep">${icon('check', 12)} Done ${when(ts)}</span>` : '');

  function render() {
    if (root().hidden) return;
    const d = st.done;
    const searchStatus = st.checking ? 'Checking…'
      : st.count == null ? ''
      : st.count === 0 ? 'Your search history is empty.'
      : `${plural(st.count, 'recent search', 'recent searches')} saved.`;

    root().innerHTML = `
      <section class="panel reset">
        <div class="reset-hero">
          <span class="reset-ic">${icon('sparkles', 22)}</span>
          <div>
            <h2>Reset your For You recommendations</h2>
            <p>Start Explore, Reels and suggested posts from a clean slate.</p>
          </div>
        </div>
        <div class="note">${icon('info')}<span>Instagram’s real reset, <b>Reset suggested content</b>, only exists in the mobile app. The website has no way to trigger it, so no tool can fully automate it. FollowLens does the parts that work here and walks you through the rest. It takes about 2 minutes.</span></div>

        <ol class="rsteps">
          <li>
            <span class="num">1</span>
            <div class="grow">
              <div class="rs-title"><b>Clear your search history</b>${doneTag(d.search)}<span class="tag q">Automatic</span></div>
              <p>Your searches are one of the signals Instagram uses for recommendations.</p>
              ${searchStatus ? `<p class="rs-status">${esc(searchStatus)}</p>` : ''}
            </div>
            <div class="rs-actions">
              <button class="btn ghost sm" type="button" data-r="check" ${st.checking ? 'disabled' : ''}>${icon('refresh')} Check</button>
              <button class="btn primary sm" type="button" data-r="clear" ${st.clearing || st.count === 0 ? 'disabled' : ''}>${st.clearing ? 'Clearing…' : 'Clear search history'}</button>
            </div>
          </li>

          <li>
            <span class="num">2</span>
            <div class="grow">
              <div class="rs-title"><b>Review who you follow</b>${doneTag(d.review)}</div>
              <p>Accounts you follow keep shaping what you’re shown, and the official reset asks you to review them anyway. Unfollow the ones you’re no longer into. The Followers page does this in bulk at a safe pace.</p>
            </div>
            <div class="rs-actions">
              <button class="btn sm" type="button" data-r="notBack">Not following you back</button>
              <button class="btn sm ghost" type="button" data-r="following">All following</button>
              <button class="btn sm ghost" type="button" data-r="markReview">Mark done</button>
            </div>
          </li>

          <li>
            <span class="num">3</span>
            <div class="grow">
              <div class="rs-title"><b>Run Instagram’s reset in the app</b>${doneTag(d.app)}<span class="tag">On your phone</span></div>
              <ol class="howto">
                <li>Open the Instagram app and go to your profile.</li>
                <li>Tap the <b>☰</b> menu (top right), then <b>Settings and activity</b>.</li>
                <li>Under <b>What you see</b>, tap <b>Content preferences</b>.</li>
                <li>Tap <b>Reset suggested content</b>.</li>
                <li>Review the accounts and topics it shows, then tap <b>Reset suggested content</b> again to confirm.</li>
              </ol>
              <p class="rs-status">Don’t see the option? It’s still rolling out, so update the app first. Steps 1, 2 and 4 help either way.</p>
            </div>
            <div class="rs-actions">
              <button class="btn sm" type="button" data-r="markApp">${d.app ? 'Did it again' : 'I’ve done it'}</button>
            </div>
          </li>

          <li>
            <span class="num">4</span>
            <div class="grow">
              <div class="rs-title"><b>Teach it what you want, over the next few days</b></div>
              <ul class="tips">
                <li>On posts and reels you don’t want in Explore and Reels, tap <b>⋯</b> then <b>Not interested</b>.</li>
                <li>Scroll past unwanted reels quickly. Watch time is a strong signal.</li>
                <li>Search for, like, save and follow the topics you <i>do</i> want, so the fresh start has something to learn from.</li>
              </ul>
            </div>
          </li>
        </ol>
      </section>`;
  }

  root().addEventListener('click', e => {
    const a = e.target.closest('[data-r]')?.dataset.r;
    if (a === 'check') checkSearches();
    else if (a === 'clear') clearSearches();
    else if (a === 'notBack' || a === 'following') ctx.goFollowTab(a);
    else if (a === 'markReview') { st.done.review = Date.now(); save(); render(); }
    else if (a === 'markApp') { st.done.app = Date.now(); save(); render(); ctx.addLog('Marked Instagram’s in-app reset as done', 'ok'); }
  });

  return {
    render,
    async show() {
      if (st.loadedFor !== ctx.getUid()) {
        st.loadedFor = ctx.getUid();
        st.done = (await ctx.store.get(key())) || {};
        st.count = null;
        render();
        checkSearches();
      } else render();
    },
    reset() { st.loadedFor = null; st.count = null; st.done = {}; },
  };
}
