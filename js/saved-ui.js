// "Saved" page: collections, saved posts and saved audio.
import { listCollections, fetchItemsPage, fetchAllItems, tryRemoveAudio, isUserCollection } from './saved.js';
import { icon } from './icons.js';

export function createSavedPage(ctx) {
  const { $, esc, fmt, plural, toast, openDialog, auto, IG_ORIGIN } = ctx;
  const st = {
    collections: null, loading: false, err: null,
    open: null, items: [], next: null, itemsLoading: false, itemsErr: null, trace: [],
    sel: new Set(),
  };
  const root = () => $('#pageSaved');
  const visible = () => !root().hidden;

  /* ---------------- data ---------------- */

  async function loadCollections() {
    if (st.loading) return;
    st.loading = true;
    st.err = null;
    render();
    try {
      st.collections = await listCollections();
    } catch (e) {
      st.err = e.message || String(e);
      ctx.handleIgError(e, 'Saved');
    } finally {
      st.loading = false;
      render();
    }
  }

  function openCollection(c) {
    Object.assign(st, { open: c, items: [], next: null, itemsErr: null, trace: [] });
    st.sel.clear();
    loadMore();
  }

  async function loadMore() {
    if (st.itemsLoading || !st.open) return;
    st.itemsLoading = true;
    render();
    const c = st.open;
    try {
      const r = await fetchItemsPage(c, st.next, st.trace);
      if (st.open !== c) return;
      const seen = new Set(st.items.map(i => i.key));
      st.items.push(...r.items.filter(i => !seen.has(i.key)));
      st.next = r.next;
      st.itemsErr = null;
    } catch (e) {
      st.itemsErr = e.message || String(e);
      ctx.handleIgError(e, 'Saved');
    } finally {
      st.itemsLoading = false;
      render();
    }
  }

  /* ---------------- rendering ---------------- */

  const img = src => (src ? `<img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer">` : '');

  function collCard(c) {
    const deleting = auto.isQueued('deleteColl', `c${c.id}`);
    const n = Math.min(c.covers.length, 4);
    const covers = n
      ? c.covers.slice(0, n === 3 ? 1 : n).map(img).join('')
      : `<span class="coll-ic">${icon(c.type === 'AUDIO_AUTO_COLLECTION' ? 'music' : 'bookmark', 28)}</span>`;
    return `
      <div class="coll" data-id="${esc(c.id)}">
        <button class="coll-cover thumb n${n === 3 ? 1 : n}" type="button" data-s="open" aria-label="Open ${esc(c.name)}">${covers}</button>
        <div class="coll-body">
          <b>${esc(c.name)}</b>
          <span>${c.count != null ? plural(c.count, 'item') : ''}${isUserCollection(c) ? '' : `${c.count != null ? ' · ' : ''}Built in`}</span>
        </div>
        <div class="coll-actions">
          <button class="btn sm" type="button" data-s="open">Open</button>
          ${isUserCollection(c)
            ? deleting ? '<span class="tag q">Queued for delete</span>'
              : `<button class="btn sm danger-ghost" type="button" data-s="delete">Delete</button>`
            : ''}
        </div>
      </div>`;
  }

  function collectionsView() {
    let body;
    if (st.loading) body = `<div class="empty"><div class="big">Loading your collections…</div></div>`;
    else if (st.err) {
      body = `<div class="empty"><div class="big">Couldn’t load your saved collections</div><p>${esc(st.err)}</p>
        <div class="actions"><button class="btn primary" type="button" data-s="reload">Try again</button></div></div>`;
    } else if (!st.collections) body = '';
    else body = `<div class="colls">${st.collections.map(collCard).join('')}</div>`;
    return `
      <div class="list-head">
        <div><h2>Saved</h2><p>Your saved posts, audio and collections. Open one to unsave items in bulk, or delete a collection you made.</p></div>
        <div class="head-actions"><button class="btn sm ghost" type="button" data-s="reload" ${st.loading ? 'disabled' : ''}>${icon('refresh')} Refresh</button></div>
      </div>
      ${body}`;
  }

  function tile(i) {
    const queued = auto.isQueued('unsave', i.key);
    const sel = !queued && st.sel.has(i.key);
    const typeIc = i.product === 'clips' || i.mediaType === 2 ? 'film' : i.mediaType === 8 ? 'layers' : '';
    return `
      <div class="tile${sel ? ' sel' : ''}${queued ? ' queued' : ''}" data-key="${esc(i.key)}" title="${esc(i.caption || '')}">
        <span class="thumb"><span class="tile-fallback">${esc(i.owner ? '@' + i.owner : 'Post')}</span>${img(i.thumb)}</span>
        <input type="checkbox" class="tcb" ${sel ? 'checked' : ''} ${queued ? 'disabled' : ''} aria-label="Select post${i.owner ? ' by @' + esc(i.owner) : ''}">
        ${typeIc ? `<span class="tile-type">${icon(typeIc, 14)}</span>` : ''}
        ${queued ? '<span class="tile-q">Queued</span>' : ''}
        ${i.code ? `<a class="tile-open" href="${IG_ORIGIN}/p/${encodeURIComponent(i.code)}/" target="_blank" rel="noopener noreferrer" title="Open on Instagram">${icon('external', 13)}</a>` : ''}
      </div>`;
  }

  function audioRow(i) {
    return `
      <div class="row audio-row" data-key="${esc(i.key)}">
        <span class="av sq thumb">${icon('music', 18)}${img(i.thumb)}</span>
        <div class="who">
          <div class="uline"><b class="uname">${esc(i.title)}</b></div>
          <div class="fname">${esc(i.artist || 'Unknown artist')}${i.ids.length ? ` · ID ${esc(i.ids[0].value)}` : ''}</div>
        </div>
        <div class="ra"><button class="btn sm" type="button" data-s="fix">${icon('wrench')} Fix / remove</button></div>
      </div>`;
  }

  function itemsView() {
    const c = st.open;
    const media = st.items.filter(i => i.kind === 'media');
    const audio = st.items.filter(i => i.kind === 'audio');
    const selectable = media.filter(i => !auto.isQueued('unsave', i.key));
    const nSel = selectable.filter(i => st.sel.has(i.key)).length;
    const isAudio = c.type === 'AUDIO_AUTO_COLLECTION';

    let body = '';
    if (media.length) {
      body += `
        <div class="select-row">
          <label><input type="checkbox" id="savedAll" ${selectable.length && nSel === selectable.length ? 'checked' : ''} ${selectable.length ? '' : 'disabled'}> Select all loaded (${fmt(selectable.length)})</label>
          ${nSel ? `<span class="sel-actions"><b>${fmt(nSel)} selected</b>
            <button class="btn sm danger" type="button" data-s="unsave">${icon('bookmark')} Unsave ${fmt(nSel)}</button>
            <button class="btn sm ghost" type="button" data-s="clearSel">Clear</button></span>` : ''}
        </div>
        <div class="tiles">${media.map(tile).join('')}</div>`;
    }
    if (audio.length) body += `<div class="audio-list">${audio.map(audioRow).join('')}</div>`;

    if (st.itemsErr && !st.items.length) {
      body += `<div class="empty"><div class="big">Couldn’t load this collection</div><p>${esc(st.itemsErr)}</p>
        ${isAudio ? '<p>Instagram may only show saved audio inside the app. The diagnostics below show exactly what Instagram answered.</p>' : ''}
        <div class="actions"><button class="btn primary" type="button" data-s="more">Try again</button>
        <button class="btn ghost" type="button" data-s="copyTrace">${icon('copy')} Copy diagnostics</button></div></div>`;
    } else if (!st.items.length && st.itemsLoading) {
      body += `<div class="empty"><div class="big">Loading…</div></div>`;
    } else if (!st.items.length) {
      body += `<div class="empty"><div class="big">Nothing in here</div>
        ${isAudio ? `<p>Instagram returned an empty Audio list on the web. If the app still shows saved audio here, it only exposes it in the app.</p>
          <div class="actions"><button class="btn ghost" type="button" data-s="copyTrace">${icon('copy')} Copy diagnostics</button></div>` : ''}</div>`;
    }

    const foot = st.next
      ? `<div class="list-foot"><button class="btn" type="button" data-s="more" ${st.itemsLoading ? 'disabled' : ''}>${st.itemsLoading ? 'Loading…' : `Load more (${fmt(st.items.length)} loaded)`}</button></div>`
      : '';

    const desc = isAudio
      ? 'Your saved audio. If one won’t unsave in the app, press “Fix / remove” on it.'
      : 'Unsaving removes a post from Saved completely, including every collection it’s in.';

    return `
      <div class="list-head">
        <div>
          <button class="link back" type="button" data-s="back">${icon('arrowLeft', 14)} All collections</button>
          <h2>${esc(c.name)} <span class="count">${fmt(c.count ?? st.items.length)}</span></h2>
          <p>${desc}</p>
        </div>
        <div class="head-actions">
          ${isUserCollection(c) && !auto.isQueued('deleteColl', `c${c.id}`) ? `<button class="btn sm danger-ghost" type="button" data-s="delete">Delete collection</button>` : ''}
        </div>
      </div>
      ${body}${foot}`;
  }

  function fixerCard() {
    const audioColl = st.collections && st.collections.find(c => c.type === 'AUDIO_AUTO_COLLECTION');
    if (st.open && st.open.type === 'AUDIO_AUTO_COLLECTION') return '';
    return `
      <section class="panel fixer">
        <span class="fixer-ic">${icon('music', 20)}</span>
        <div class="grow">
          <h3>Saved audio that won’t unsave?</h3>
          <p>${audioColl
            ? 'Open your <b>Audio</b> collection and press <b>Fix / remove</b> on the stuck audio.'
            : st.collections
              ? 'Instagram didn’t return an Audio collection on the web for your account. Try Refresh. If it still doesn’t appear, Instagram only shows saved audio in the app.'
              : 'Load your collections, then open <b>Audio</b> and press <b>Fix / remove</b> on the stuck audio.'}</p>
        </div>
        ${audioColl ? `<button class="btn" type="button" data-s="openAudio">${icon('music')} Open Audio</button>` : ''}
      </section>`;
  }

  function render() {
    if (!visible()) return;
    root().innerHTML = `<section class="panel saved-panel">${st.open ? itemsView() : collectionsView()}</section>${fixerCard()}`;
    const all = $('#savedAll');
    if (all) {
      const media = st.items.filter(i => i.kind === 'media' && !auto.isQueued('unsave', i.key));
      const n = media.filter(i => st.sel.has(i.key)).length;
      all.indeterminate = n > 0 && n < media.length;
    }
  }

  /* ---------------- actions ---------------- */

  async function unsaveSelected() {
    const chosen = st.items.filter(i => i.kind === 'media' && st.sel.has(i.key) && !auto.isQueued('unsave', i.key));
    if (!chosen.length) return;
    const items = chosen.map(i => ({
      kind: 'unsave', key: i.key, id: i.id, u: i.owner || i.code,
      label: i.owner ? `post by @${i.owner}` : `post ${i.code || i.id}`,
    }));
    const preview = `<div class="tile-stack">${chosen.slice(0, 6).map(i => `<span class="thumb">${img(i.thumb)}</span>`).join('')}${
      chosen.length > 6 ? `<span class="more">+${fmt(chosen.length - 6)} more</span>` : ''}</div>`;
    const added = await ctx.queueWithConfirm({
      items,
      title: `Unsave ${plural(chosen.length, 'post')}?`,
      okLabel: `Unsave ${fmt(chosen.length)}`,
      previewHtml: preview,
      notes: '<p>Each post is removed from Saved completely, including every collection it’s in.</p>',
    });
    if (added != null) { st.sel.clear(); render(); }
  }

  function deleteFlow(c) {
    const d = openDialog({
      title: `Delete “${esc(c.name)}”?`,
      body: `
        <label class="opt"><input type="radio" name="dmode" value="keep" checked>
          <span><b>Delete the collection only</b><small>The posts stay saved under All posts.</small></span></label>
        <label class="opt"><input type="radio" name="dmode" value="unsave">
          <span><b>Delete it and unsave its ${c.count != null ? plural(c.count, 'post') : 'posts'}</b>
          <small>Each post is unsaved at your safe pace${c.count ? ` (about ${ctx.eta(c.count + 1)})` : ''}, then the collection is deleted. Posts that are also in other collections are removed from those too.</small></span></label>
        <p>Deleting a collection can’t be undone.</p>
        <div class="err" id="delErr" role="alert"></div>`,
      footer: `<button class="btn ghost" type="button" data-x="cancel">Cancel</button><button class="btn danger" type="button" data-x="go">Delete</button>`,
    });
    d.querySelector('[data-x="cancel"]').onclick = () => d.close();
    const btn = d.querySelector('[data-x="go"]');
    const delItem = { kind: 'deleteColl', key: `c${c.id}`, id: c.id, u: c.name, label: `collection “${c.name}”` };
    btn.onclick = async () => {
      const mode = d.querySelector('input[name="dmode"]:checked').value;
      if (mode === 'keep') {
        auto.enqueue([delItem]);
        d.close();
        toast(`“${c.name}” queued for deletion`, 'ok');
        render();
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Loading posts…';
      try {
        const all = await fetchAllItems(c, n => { btn.textContent = `Loading posts… ${fmt(n)}`; });
        const media = all.filter(i => i.kind === 'media');
        auto.enqueue([
          ...media.map(i => ({ kind: 'unsave', key: i.key, id: i.id, u: i.owner || i.code, label: i.owner ? `post by @${i.owner}` : `post ${i.code || i.id}` })),
          delItem,
        ]);
        d.close();
        toast(`Queued ${plural(media.length, 'unsave')}, then the collection delete. About ${ctx.eta(media.length + 1)}.`, 'ok');
        render();
      } catch (e) {
        $('#delErr', d).textContent = e.message || String(e);
        ctx.handleIgError(e, 'Saved');
        btn.disabled = false;
        btn.textContent = 'Delete';
      }
    };
  }

  function fixDialog(item) {
    const c = st.open;
    const ids = item.ids.slice(0, 4);
    const links = ids.map(({ key, value }) => {
      const url = `${IG_ORIGIN}/reels/audio/${value}/`;
      return `<div class="idlink"><div class="grow"><code>${esc(url)}</code><small>${esc(key)}</small></div>
        <button class="btn sm ghost" type="button" data-copy="${esc(url)}">${icon('copy')} Copy</button>
        <a class="btn sm ghost" href="${esc(url)}" target="_blank" rel="noopener noreferrer">${icon('external')} Open</a></div>`;
    }).join('');
    const details = JSON.stringify({ title: item.title, artist: item.artist, ids: item.ids, raw: item.raw }, null, 2).slice(0, 20000);

    const d = openDialog({
      title: `Remove “${esc(item.title)}”`,
      wide: true,
      body: `
        <p>When an audio gets a new ID, the app shows it as not saved, but your Saved list still holds the old ID. There are two ways to clear it.</p>
        <h4 class="h4">1. Open it with its old ID (most reliable)</h4>
        ${ids.length ? `<p>Open one of these links on your phone. It should open the audio under its old ID, where it shows as saved, and you can tap to unsave it. To get a link onto your phone, send it to yourself, for example in Notes or a DM to yourself.</p>${links}`
          : '<p>Instagram didn’t include an ID for this item, so there’s no link to open.</p>'}
        <h4 class="h4">2. Let FollowLens try (experimental)</h4>
        <p>Instagram doesn’t document how saved audio is removed. FollowLens tries up to ${Math.min(ids.length, 3) * 2} requests with the old IDs, spaced a few seconds apart, and checks your Audio list after each one Instagram accepts. Each request counts toward your hourly and daily limits.</p>
        <div id="fixOut" class="fix-out" role="status"></div>
        <details class="details"><summary>Technical details</summary><pre>${esc(details)}</pre></details>`,
      footer: `<button class="btn ghost" type="button" data-x="copyRaw">${icon('copy')} Copy details</button>
        <span style="flex:1"></span>
        <button class="btn ghost" type="button" data-x="cancel">Close</button>
        <button class="btn primary" type="button" data-x="try" ${ids.length ? '' : 'disabled'}>${icon('wrench')} Try removing</button>`,
    });
    let lastTrace = null;
    const out = $('#fixOut', d);
    d.addEventListener('click', e => {
      const b = e.target.closest('[data-copy]');
      if (b) ctx.copy(b.dataset.copy);
    });
    d.querySelector('[data-x="cancel"]').onclick = () => d.close();
    d.querySelector('[data-x="copyRaw"]').onclick = () =>
      ctx.copy(JSON.stringify({ item: { title: item.title, ids: item.ids, raw: item.raw }, attempts: lastTrace, collectionTrace: st.trace }, null, 2));
    const btn = d.querySelector('[data-x="try"]');
    btn.onclick = async () => {
      if (auto.state === 'running') { out.innerHTML = `<span class="warn">Pause the automation first, so requests don’t pile up.</span>`; return; }
      if (auto.atLimit()) { out.innerHTML = `<span class="warn">You’ve reached your hourly or daily limit. Try again later.</span>`; return; }
      btn.disabled = true;
      btn.textContent = 'Trying…';
      out.innerHTML = '<span>Working. This can take up to a minute…</span>';
      try {
        const r = await tryRemoveAudio(item, c, () => auto.noteAction());
        lastTrace = r.trace;
        if (r.ok) {
          out.innerHTML = `<span class="ok">${icon('check')} Removed. The audio is no longer in your saved list.</span>`;
          ctx.addLog(`Removed stuck saved audio “${item.title}”`, 'ok');
          st.items = st.items.filter(i => i.key !== item.key);
          render();
        } else {
          out.innerHTML = `<span class="warn">None of the requests removed it. Use the old-ID links above on your phone. “Copy details” copies what Instagram answered, which helps if you want to troubleshoot further.</span>`;
          ctx.addLog(`Couldn’t remove saved audio “${item.title}” automatically`, 'warn');
        }
      } catch (e) {
        lastTrace = e.trace || lastTrace;
        out.innerHTML = `<span class="warn">${esc(e.message || String(e))}</span>`;
        ctx.handleIgError(e, 'Saved audio');
      } finally {
        btn.disabled = false;
        btn.innerHTML = `${icon('wrench')} Try removing`;
      }
    };
  }

  /* ---------------- events ---------------- */

  root().addEventListener('click', e => {
    const a = e.target.closest('[data-s]')?.dataset.s;
    const card = e.target.closest('.coll');
    const coll = card && st.collections && st.collections.find(c => c.id === card.dataset.id);
    if (a === 'reload') { st.open = null; loadCollections(); return; }
    if (a === 'open' && coll) { openCollection(coll); return; }
    if (a === 'delete') { const c = coll || st.open; if (c) deleteFlow(c); return; }
    if (a === 'back') { st.open = null; st.sel.clear(); render(); return; }
    if (a === 'more') { loadMore(); return; }
    if (a === 'unsave') { unsaveSelected(); return; }
    if (a === 'clearSel') { st.sel.clear(); render(); return; }
    if (a === 'copyTrace') { ctx.copy(JSON.stringify({ collection: st.open, attempts: st.trace }, null, 2)); return; }
    if (a === 'openAudio') { const c = st.collections.find(x => x.type === 'AUDIO_AUTO_COLLECTION'); if (c) openCollection(c); return; }
    if (a === 'fix') {
      const row = e.target.closest('.audio-row');
      const item = row && st.items.find(i => i.key === row.dataset.key);
      if (item) fixDialog(item);
      return;
    }
    const t = e.target.closest('.tile');
    if (t && !e.target.closest('a')) {
      const key = t.dataset.key;
      if (auto.isQueued('unsave', key)) return;
      st.sel.has(key) ? st.sel.delete(key) : st.sel.add(key);
      render();
    }
  });

  root().addEventListener('change', e => {
    if (e.target.id !== 'savedAll') return;
    for (const i of st.items) {
      if (i.kind !== 'media' || auto.isQueued('unsave', i.key)) continue;
      e.target.checked ? st.sel.add(i.key) : st.sel.delete(i.key);
    }
    render();
  });

  return {
    render,
    show() {
      render();
      if (!st.collections && !st.loading && !st.err) loadCollections();
    },
    reset() {
      Object.assign(st, { collections: null, loading: false, err: null, open: null, items: [], next: null, itemsErr: null, trace: [] });
      st.sel.clear();
    },
    onItem(item) {
      if (item.kind === 'unsave' && (item.status === 'done' || item.status === 'skipped')) {
        const before = st.items.length;
        st.items = st.items.filter(i => i.key !== item.key);
        if (st.open && st.open.count && st.items.length < before) st.open.count--;
        st.sel.delete(item.key);
        render();
      } else if (item.kind === 'deleteColl' && item.status === 'done') {
        if (st.collections) st.collections = st.collections.filter(c => c.id !== item.id);
        if (st.open && st.open.id === item.id) st.open = null;
        render();
      }
    },
  };
}
