// Paced action queue: unfollows and request cancellations run one at a time with
// randomized delays, periodic breaks, hourly/daily caps, and automatic back-off
// (or a full stop) whenever Instagram signals it wants you to slow down.

import { IgError, unfollowUser, lookupUsername, friendshipStatuses, resolveUser, cancelRequest, relationship } from './ig.js';

// Errors that must stop the queue instead of being treated as "this item failed".
const HARD_KINDS = ['rate_limit', 'action_block', 'challenge', 'logged_out', 'network'];

const SEC = 1000, MIN = 60 * SEC, HOUR = 60 * MIN, DAY = 24 * HOUR;
export const rand = (a, b) => a + Math.random() * (b - a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

export const PRESETS = {
  cautious: {
    label: 'Cautious', hint: 'New accounts (under ~3 months) or accounts that were restricted recently.',
    minDelay: 60, maxDelay: 120, batchSize: 8, batchPauseMin: 10, batchPauseMax: 20, hourlyCap: 15, dailyCap: 60,
  },
  safe: {
    label: 'Safe', hint: 'Recommended for most accounts.',
    minDelay: 40, maxDelay: 90, batchSize: 10, batchPauseMin: 8, batchPauseMax: 15, hourlyCap: 25, dailyCap: 120,
  },
  faster: {
    label: 'Faster', hint: 'Older, regularly used accounts only. Higher chance of a temporary block.',
    minDelay: 25, maxDelay: 60, batchSize: 15, batchPauseMin: 5, batchPauseMax: 10, hourlyCap: 40, dailyCap: 180,
  },
};

// Hard floors/ceilings — custom settings can't go more aggressive than this.
export const BOUNDS = {
  minDelay: { min: 20, max: 600, unit: 'sec', label: 'Shortest wait between actions' },
  maxDelay: { min: 25, max: 900, unit: 'sec', label: 'Longest wait between actions' },
  batchSize: { min: 1, max: 30, unit: 'actions', label: 'Take a break after every' },
  batchPauseMin: { min: 2, max: 120, unit: 'min', label: 'Shortest break' },
  batchPauseMax: { min: 3, max: 180, unit: 'min', label: 'Longest break' },
  hourlyCap: { min: 1, max: 60, unit: 'per hour', label: 'Hourly limit' },
  dailyCap: { min: 1, max: 200, unit: 'per 24 h', label: 'Daily limit' },
};

export const DEFAULT_SETTINGS = { preset: 'safe', ...PRESETS.safe };

export function sanitizeSettings(s) {
  const out = { ...DEFAULT_SETTINGS, ...s };
  for (const [k, b] of Object.entries(BOUNDS)) {
    let v = Math.round(Number(out[k]));
    if (!Number.isFinite(v)) v = DEFAULT_SETTINGS[k];
    out[k] = Math.min(b.max, Math.max(b.min, v));
  }
  if (out.maxDelay < out.minDelay + 5) out.maxDelay = out.minDelay + 5; // always keep some randomness
  if (out.batchPauseMax < out.batchPauseMin + 1) out.batchPauseMax = out.batchPauseMin + 1;
  if (!PRESETS[out.preset] && out.preset !== 'custom') out.preset = 'custom';
  delete out.label; delete out.hint;
  return out;
}

/** Rough wall-clock estimate for n actions with settings s. */
export function estimateMs(n, s) {
  if (n <= 0) return 0;
  const perAction = (s.minDelay + s.maxDelay) / 2 + ((s.batchPauseMin + s.batchPauseMax) / 2 * 60) / s.batchSize;
  const perHour = Math.min(s.hourlyCap, 3600 / perAction);
  if (n <= s.dailyCap) return (n / perHour) * HOUR;
  const fullDays = Math.floor(n / s.dailyCap);
  return fullDays * DAY + ((n % s.dailyCap) / perHour) * HOUR;
}

/** Pause the queue after this many failed items in a row (a success resets the count). */
const MAX_FAILS_IN_A_ROW = 10;

/** Display label for a queue item, e.g. "@name", "post by @name", "collection “Trips”". */
export const itemLabel = i => i.label || `@${i.u}`;

// Default action handlers. Other modules can add more (see `handlers` in the constructor).
const DEFAULT_HANDLERS = {
  async unfollow(item) {
    try {
      await unfollowUser(item.id);
      return { result: 'done', note: 'Unfollowed', counted: true };
    } catch (e) {
      if (!(e instanceof IgError) || (e.kind !== 'not_found' && e.kind !== 'http')) throw e;
      // Never skip on a bare "not found". Ask Instagram about the relationship by account id
      // (the same check instagram.com uses), which doesn't depend on the username.
      const fail = () => new IgError('http', e.message, e.status);
      await sleep(rand(2, 4) * SEC);
      let st = null;
      try {
        st = (await friendshipStatuses([item.id]))[item.id] || null;
      } catch (e2) {
        if (e2 instanceof IgError && HARD_KINDS.includes(e2.kind)) throw e2;
        throw fail();
      }
      if (st) {
        if (st.following) throw fail(); // still followed: a real failure
        return { result: 'done', note: 'No longer followed', counted: true };
      }
      // No answer for this id: only call it deleted if the profile lookup agrees.
      await sleep(rand(2, 4) * SEC);
      try {
        const info = await lookupUsername(item.u);
        if (!info.following) return { result: 'done', note: 'No longer followed', counted: true };
      } catch (e2) {
        if (e2 instanceof IgError && HARD_KINDS.includes(e2.kind)) throw e2;
        if (e2 instanceof IgError && e2.kind === 'not_found') {
          return { result: 'skipped', note: 'Account no longer exists', counted: true, gone: true };
        }
      }
      throw fail();
    }
  },
  // Looks the account up first, which confirms the request is still pending.
  async cancel(item, auto) {
    const info = await resolveUser(item.u);
    Object.assign(item, { id: info.id, n: item.n || info.n, p: info.p || item.p });
    // 1. Ask Instagram (two ways). 2. The lookup's own flags. 3. Your Following list.
    await sleep(rand(1, 3) * SEC);
    const rel = await relationship(info.id);
    let following = rel.notes ? info.following : rel.following;
    let requested = rel.notes ? info.requested : rel.requested;
    let note = 'Request cancelled';
    if (following === undefined || requested === undefined) {
      // The only harm a cancel can do is unfollow someone who accepted. Accepted requests are in
      // your Following list, so a recently loaded list answers that. (Cancelling a request that
      // was declined does nothing.)
      const inFollowing = auto && auto.followingState ? await auto.followingState(item) : null;
      if (inFollowing === true) following = true;
      else if (inFollowing === false) { following = false; requested = true; note = 'Request cancelled (checked against your Following list)'; }
      else {
        throw new IgError('http', `Couldn’t confirm it’s still pending, so it was left alone: Instagram’s status checks failed and your Following list couldn’t be refreshed. Instagram answered: ${(rel.notes || []).join(' | ')}`);
      }
    }
    if (following) return { result: 'skipped', note: 'Already accepted, you follow them now', counted: false };
    if (!requested) return { result: 'skipped', note: 'No longer pending', counted: false };
    await sleep(rand(3, 7) * SEC);
    try {
      await cancelRequest(info.id);
    } catch (e) {
      // The account was just found, so a "not found" here is the request failing, not the account.
      if (e instanceof IgError && e.kind === 'not_found') throw new IgError('http', e.message, e.status);
      throw e;
    }
    return { result: 'done', note, counted: true };
  },
};

export class Automation {
  constructor({ getSettings, onChange, onItem, onLog, handlers = {}, followingState = null }) {
    // followingState(item) → true (in your Following list), false (not in a fresh list), null (unknown)
    Object.assign(this, { getSettings, onChange, onItem, onLog, followingState });
    this.handlers = { ...DEFAULT_HANDLERS, ...handlers };
    this.uid = null;
    this.queue = [];      // [{kind:'unfollow'|'cancel', key, id, u, n, p, status, note}]
    this.actions = [];    // timestamps of performed write actions (rolling 24 h)
    this.cooldown = null; // {until, reason, auto}
    this.state = 'idle';  // idle | running | paused | blocked
    this.wait = null;     // {until, reason} while sleeping
    this.current = null;
    this.nextAt = 0; this.nextReason = '';
    this.sinceBatch = 0; this.fails = 0; this.rateHits = 0;
    this._runId = 0; this._wake = null; this._timer = null; this._inflight = null;
  }

  async bind(uid) {
    this._halt();
    this.uid = uid;
    const keys = [`queue_${uid}`, `actions_${uid}`, `cooldown_${uid}`];
    const r = await chrome.storage.local.get(keys);
    const q = r[keys[0]] || {};
    this.queue = (q.items || []).map(i => (i.status === 'working' ? { ...i, status: 'pending' } : i));
    this.nextAt = q.nextAt || 0;
    this.sinceBatch = q.sinceBatch || 0;
    this.actions = (r[keys[1]] || []).filter(t => t > Date.now() - DAY);
    this.cooldown = r[keys[2]] || null;
    if (this.cooldown && this.cooldown.until <= Date.now()) this.cooldown = null;
    this.state = this.cooldown && !this.cooldown.auto ? 'blocked' : this.pendingCount() ? 'paused' : 'idle';
    this.emit();
  }

  persist() {
    if (!this.uid) return;
    chrome.storage.local.set({
      [`queue_${this.uid}`]: { items: this.queue, nextAt: this.nextAt, sinceBatch: this.sinceBatch },
      [`actions_${this.uid}`]: this.actions,
      [`cooldown_${this.uid}`]: this.cooldown,
    });
  }

  emit() { this.onChange && this.onChange(); }
  log(msg, level = 'info') { this.onLog && this.onLog(msg, level); }

  pendingItems() { return this.queue.filter(i => i.status === 'pending' || i.status === 'working'); }
  pendingCount() { return this.pendingItems().length; }
  isQueued(kind, key) { return this.queue.some(i => (i.status === 'pending' || i.status === 'working') && i.kind === kind && i.key === key); }

  counts() {
    const c = { done: 0, skipped: 0, failed: 0, pending: 0 };
    for (const i of this.queue) {
      if (i.status === 'working') c.pending++;
      else c[i.status] = (c[i.status] || 0) + 1;
    }
    return c;
  }

  usage() {
    const now = Date.now();
    return {
      hour: this.actions.filter(t => t > now - HOUR).length,
      day: this.actions.filter(t => t > now - DAY).length,
    };
  }

  enqueue(items) {
    const existing = new Set(this.pendingItems().map(i => `${i.kind}:${i.key}`));
    let added = 0;
    for (const it of items) {
      const k = `${it.kind}:${it.key}`;
      if (existing.has(k)) continue;
      existing.add(k);
      this.queue.push({ ...it, status: 'pending', note: '' });
      added++;
    }
    // Keep storage small: forget the oldest finished items.
    const finished = this.queue.filter(i => i.status !== 'pending' && i.status !== 'working');
    if (finished.length > 500) {
      const drop = new Set(finished.slice(0, finished.length - 500));
      this.queue = this.queue.filter(i => !drop.has(i));
    }
    this.persist();
    if (added) this.log(`Added ${added} to the queue`);
    if (added && this.state === 'idle') this.start();
    else this.emit();
    return added;
  }

  /** Returns false if blocked by a cooldown. */
  start() {
    if (!this.pendingCount()) { this.state = 'idle'; this.emit(); return false; }
    if (this.cooldown && this.cooldown.until > Date.now() && !this.cooldown.auto) {
      this.state = 'blocked'; this.emit(); return false;
    }
    if (this.state === 'running') return true;
    this.state = 'running';
    this.fails = 0;
    this.goneStreak = 0;
    this.stalled = false;
    this._loop();
    return true;
  }

  pause() {
    if (this.state !== 'running') return;
    this.state = 'paused';
    this._halt();
    this.log('Paused');
    this.persist();
    this.emit();
  }

  /** Stops and removes everything that hasn't run yet. */
  stop() {
    this._halt();
    const removed = this.queue.filter(i => i.status === 'pending').length;
    this.queue = this.queue.filter(i => i.status !== 'pending');
    this.state = this.cooldown && !this.cooldown.auto && this.cooldown.until > Date.now() ? 'blocked' : 'idle';
    if (removed) this.log(`Stopped — ${removed} item${removed === 1 ? '' : 's'} removed from the queue`);
    this.persist();
    this.emit();
  }

  clearFinished() {
    this.queue = this.queue.filter(i => i.status === 'pending' || i.status === 'working');
    this.persist();
    this.emit();
  }

  overrideCooldown() {
    this.cooldown = null;
    this.rateHits = 0;
    if (this.state === 'blocked') this.state = this.pendingCount() ? 'paused' : 'idle';
    this.log('Cooldown overridden manually', 'warn');
    this.persist();
    this.emit();
  }

  /** Called by the UI clock: lifts a lock once its time is up (the user still presses Resume). */
  expireCooldown() {
    if (!this.cooldown || this.cooldown.until > Date.now()) return;
    this.cooldown = null;
    if (this.state === 'blocked') this.state = this.pendingCount() ? 'paused' : 'idle';
    this.log('Lock ended. You can resume when ready.');
    this.persist();
    this.emit();
  }

  _halt() {
    this._runId++;
    if (this._wake) this._wake();
    this.wait = null;
  }

  _sleepUntil(ts, reason) {
    this.wait = { until: ts, reason };
    this.emit();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(this._timer);
        this._timer = null;
        if (this._wake === done) this._wake = null;
        resolve();
      };
      this._wake = done;
      this._timer = setTimeout(done, Math.max(0, ts - Date.now()));
    }).then(() => { this.wait = null; });
  }

  _capSlot(s) {
    const now = Date.now();
    this.actions = this.actions.filter(t => t > now - DAY);
    const lastHour = this.actions.filter(t => t > now - HOUR);
    let at = 0, reason = '';
    if (lastHour.length >= s.hourlyCap) {
      at = lastHour[lastHour.length - s.hourlyCap] + HOUR + rand(30, 120) * SEC;
      reason = `Hourly limit reached (${s.hourlyCap}/hour) — continuing automatically`;
    }
    if (this.actions.length >= s.dailyCap) {
      const d = this.actions[this.actions.length - s.dailyCap] + DAY + rand(60, 300) * SEC;
      if (d > at) { at = d; reason = `Daily limit reached (${s.dailyCap}/24 h) — continuing automatically`; }
    }
    return { at, reason };
  }

  async _loop() {
    const id = ++this._runId;
    const alive = () => this._runId === id && this.state === 'running';
    this.log('Automation running');
    this.emit();
    if (this._inflight) { try { await this._inflight; } catch { /* handled by the old loop */ } }

    while (alive()) {
      const s = this.getSettings();
      const item = this.queue.find(i => i.status === 'pending');
      if (!item) {
        this.state = 'idle';
        this.log('Queue finished', 'ok');
        this.persist();
        this.emit();
        return;
      }
      const now = Date.now();
      if (this.cooldown && this.cooldown.until > now) {
        if (!this.cooldown.auto) { this.state = 'blocked'; this.emit(); return; }
        await this._sleepUntil(this.cooldown.until, this.cooldown.reason);
        continue;
      }
      if (this.cooldown) { this.cooldown = null; this.persist(); }
      if (this.nextAt > now) {
        await this._sleepUntil(this.nextAt, this.nextReason || 'Waiting before the next action');
        continue;
      }
      const slot = this._capSlot(s);
      if (slot.at > now) {
        await this._sleepUntil(slot.at, slot.reason);
        continue;
      }

      item.status = 'working';
      this.current = item;
      this.emit();
      let outcome;
      this._inflight = this._perform(item);
      try { outcome = await this._inflight; }
      catch (e) { outcome = { error: e }; }
      finally { this._inflight = null; this.current = null; }
      this._apply(item, outcome, s);
      this.persist();
      this.emit();
    }
  }

  async _perform(item) {
    const handler = this.handlers[item.kind];
    if (!handler) throw new IgError('http', `Unknown action “${item.kind}”`);
    return handler(item, this);
  }

  /** Records a write action made outside the queue, so it counts toward the limits. */
  noteAction() {
    this.actions.push(Date.now());
    this.persist();
    this.emit();
  }

  /** True if one more action right now would break the hourly or daily limit. */
  atLimit() {
    const s = this.getSettings();
    const u = this.usage();
    return u.hour >= s.hourlyCap || u.day >= s.dailyCap;
  }

  _apply(item, outcome, s) {
    const now = Date.now();
    if (!outcome.error) {
      item.status = outcome.result;
      item.note = outcome.note;
      item.at = now;
      this.fails = 0;
      this.rateHits = 0;
      if (outcome.counted) { this.actions.push(now); this.sinceBatch++; }
      if (outcome.result === 'done') this.log(`${outcome.note}: ${itemLabel(item)}`, 'ok');
      else this.log(`${itemLabel(item)}: ${outcome.note}, skipped`, 'muted');
      this.onItem && this.onItem(item);
      if (this._noteGone(outcome.gone, item)) return;
      this._schedule(s, outcome.counted, false);
      return;
    }

    const e = outcome.error;
    const kind = e instanceof IgError ? e.kind : 'network';
    switch (kind) {
      case 'rate_limit': {
        item.status = 'pending';
        this.rateHits++;
        this.sinceBatch = 0;
        if (this.rateHits > 3) {
          this.cooldown = { until: now + 6 * HOUR, reason: 'Instagram kept rate-limiting', auto: false };
          this.state = 'blocked';
          this.log('Instagram kept asking to slow down. Locked for 6 hours to protect your account.', 'error');
        } else {
          const mins = [20, 45, 90][this.rateHits - 1];
          this.cooldown = { until: now + mins * MIN, reason: `Instagram asked to slow down — cooling down ${mins} min`, auto: true };
          this.log(`Instagram asked to slow down. Cooling down ${mins} min, then continuing automatically.`, 'warn');
        }
        return;
      }
      case 'action_block':
        item.status = 'pending';
        this.cooldown = { until: now + DAY, reason: 'Instagram temporarily blocked this action', auto: false, message: e.message };
        this.state = 'blocked';
        this.log(`Action blocked by Instagram: “${e.message}” Stopped. Wait at least 24 hours before trying again.`, 'error');
        return;
      case 'challenge':
      case 'logged_out':
        item.status = 'pending';
        this.state = 'paused';
        this.log(`${e.message} Then press Resume.`, 'error');
        return;
      case 'not_found':
        item.status = 'skipped';
        item.note = 'No longer exists';
        this.log(`${itemLabel(item)}: not found, skipped`, 'muted');
        this.onItem && this.onItem(item);
        if (this._noteGone(true, item)) return;
        this._schedule(s, false, false);
        return;
      default:
        item.status = 'failed';
        item.note = e.message || String(e);
        this.fails++;
        this.log(`${itemLabel(item)}: ${item.note}`, 'error');
        if (this.fails >= MAX_FAILS_IN_A_ROW) {
          this.state = 'paused';
          this.stalled = true;
          this.stalledKind = item.kind;
          const teach = item.kind === 'cancel' ? 'Teach cancel' : 'Teach unfollow';
          this.log(`${MAX_FAILS_IN_A_ROW} failures in a row, so paused. If Instagram keeps refusing, use “${teach}” in the Automation panel, then press Resume.`, 'error');
        }
        this._schedule(s, false, true);
    }
  }

  /**
   * Several "deleted" accounts in a row almost always means Instagram is answering
   * "not found" for another reason, so pause rather than skip the whole queue.
   * Returns true if it paused.
   */
  _noteGone(gone, item) {
    this.goneStreak = gone ? (this.goneStreak || 0) + 1 : 0;
    if (this.goneStreak < 3) return false;
    this.goneStreak = 0;
    this.state = 'paused';
    this.stalled = true;
    this.stalledKind = item && item.kind;
    this.log('3 accounts in a row looked deleted, which is unlikely, so paused. Use “Retry skipped” to put them back in the queue, then Resume.', 'error');
    this.persist();
    this.emit();
    return true;
  }

  /** Puts failed items and accounts skipped as "no longer exists" back in the queue. */
  retrySkipped() {
    let n = 0;
    for (const i of this.queue) {
      if (i.status === 'failed' || (i.status === 'skipped' && /no longer exists/i.test(i.note || ''))) {
        i.status = 'pending'; i.note = ''; n++;
      }
    }
    if (n) {
      if (this.state === 'idle') this.state = 'paused';
      this.log(`${n} item${n === 1 ? '' : 's'} put back in the queue`, 'muted');
      this.persist();
      this.emit();
    }
    return n;
  }

  retryableCount() {
    return this.queue.filter(i => i.status === 'failed' || (i.status === 'skipped' && /no longer exists/i.test(i.note || ''))).length;
  }

  _schedule(s, counted, failed) {
    const now = Date.now();
    if (counted && this.sinceBatch >= s.batchSize) {
      this.sinceBatch = 0;
      this.nextAt = now + rand(s.batchPauseMin, s.batchPauseMax) * MIN;
      this.nextReason = `Break after ${s.batchSize} actions`;
    } else if (counted || failed) {
      this.nextAt = now + rand(s.minDelay, s.maxDelay) * SEC;
      this.nextReason = 'Random wait between actions';
    } else {
      this.nextAt = now + rand(6, 15) * SEC;
      this.nextReason = 'Short pause';
    }
  }
}
