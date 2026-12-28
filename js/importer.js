// Reads "pending follow requests" from Instagram's own data download
// (Accounts Center → Download your information, JSON format), either the ZIP
// itself or the extracted pending_follow_requests.json. Everything stays local.

const USERNAME_RE = /^[a-z0-9._]{1,30}$/i;

/** Extracts matching files from a ZIP without loading the whole archive into memory. */
async function extractFromZip(file, match) {
  const tailSize = Math.min(file.size, 65557 + 20);
  const tailStart = file.size - tailSize;
  const tail = new DataView(await file.slice(tailStart).arrayBuffer());
  let eocd = -1;
  for (let i = tail.byteLength - 22; i >= 0; i--) {
    if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('That file isn’t a valid ZIP archive.');

  let count = tail.getUint16(eocd + 10, true);
  let cdSize = tail.getUint32(eocd + 12, true);
  let cdOffset = tail.getUint32(eocd + 16, true);

  // ZIP64 archives (large data downloads)
  if (cdOffset === 0xffffffff || count === 0xffff || cdSize === 0xffffffff) {
    const loc = eocd - 20;
    if (loc < 0 || tail.getUint32(loc, true) !== 0x07064b50) throw new Error('Unsupported ZIP format.');
    const z64Offset = Number(tail.getBigUint64(loc + 8, true));
    const z64 = new DataView(await file.slice(z64Offset, z64Offset + 56).arrayBuffer());
    if (z64.getUint32(0, true) !== 0x06064b50) throw new Error('Unsupported ZIP format.');
    count = Number(z64.getBigUint64(32, true));
    cdSize = Number(z64.getBigUint64(40, true));
    cdOffset = Number(z64.getBigUint64(48, true));
  }

  const cd = new DataView(await file.slice(cdOffset, cdOffset + cdSize).arrayBuffer());
  const dec = new TextDecoder();
  const results = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.byteLength; n++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const method = cd.getUint16(p + 10, true);
    let comp = cd.getUint32(p + 20, true);
    let uncomp = cd.getUint32(p + 24, true);
    const nameLen = cd.getUint16(p + 28, true);
    const extraLen = cd.getUint16(p + 30, true);
    const commentLen = cd.getUint16(p + 32, true);
    let offset = cd.getUint32(p + 42, true);
    const name = dec.decode(new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nameLen));

    let e = p + 46 + nameLen;
    const extraEnd = e + extraLen;
    while (e + 4 <= extraEnd) {
      const id = cd.getUint16(e, true), size = cd.getUint16(e + 2, true);
      if (id === 0x0001) {
        let q = e + 4;
        if (uncomp === 0xffffffff) { uncomp = Number(cd.getBigUint64(q, true)); q += 8; }
        if (comp === 0xffffffff) { comp = Number(cd.getBigUint64(q, true)); q += 8; }
        if (offset === 0xffffffff) { offset = Number(cd.getBigUint64(q, true)); q += 8; }
      }
      e += 4 + size;
    }
    p = extraEnd + commentLen;
    if (!match(name)) continue;

    const lh = new DataView(await file.slice(offset, offset + 30).arrayBuffer());
    const dataStart = offset + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
    const blob = file.slice(dataStart, dataStart + comp);
    let text;
    if (method === 0) text = await blob.text();
    else if (method === 8) text = await new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).text();
    else throw new Error(`Unsupported compression in ${name}.`);
    results.push({ name, text });
  }
  return results;
}

/**
 * Instagram's exports store UTF-8 text as if each byte were a separate character
 * ("ðŸŒ»" instead of "🌻"). This turns it back into the real text.
 */
export function fixMojibake(s) {
  s = String(s || '');
  if (!/[\u0080-ÿ]/.test(s) || /[^\u0000-ÿ]/.test(s)) return s;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(s, c => c.charCodeAt(0)));
  } catch {
    return s;
  }
}

function usernameFrom(item) {
  item = item || {};
  const s = (Array.isArray(item.string_list_data) && item.string_list_data[0]) || {};
  // Newer exports: { timestamp, label_values: [{label:"Username", value}, {label:"Name", value}, ...] }
  const labels = {};
  if (Array.isArray(item.label_values)) {
    for (const lv of item.label_values) if (lv && lv.label) labels[String(lv.label).toLowerCase()] = lv.value;
  }
  let u = labels.username || s.value || item.title || item.username || '';
  // (labels.url is the person's bio link, not their profile, so it's never used here.)
  if (!u && s.href) {
    const m = s.href.match(/instagram\.com\/(?:_u\/)?([^/?#]+)/i);
    if (m) u = m[1];
  }
  const ts = item.timestamp || s.timestamp;
  return {
    u: String(u).trim().replace(/^@/, ''),
    t: ts ? ts * 1000 : null,
    n: fixMojibake(labels.name || ''),
  };
}

/** Parses pending_follow_requests.json (several historical shapes). */
export function parsePendingJson(text) {
  let obj;
  try { obj = JSON.parse(text); } catch { throw new Error('That JSON file couldn’t be read.'); }
  let list = [];
  if (Array.isArray(obj)) list = obj;
  else if (obj && typeof obj === 'object') {
    list = obj.relationships_follow_requests_sent
      || obj.relationships_permanent_follow_requests
      || Object.values(obj).find(Array.isArray)
      || [];
  }
  return list.map(usernameFrom).filter(x => USERNAME_RE.test(x.u));
}

const RESERVED = new Set(['accounts', 'p', 'reel', 'reels', 'explore', 'stories', 'direct', 'about', 'legal', 'privacy', 'help', 'developer', 'tv']);

/** Parses the HTML version of the export: every linked profile is a pending request. */
export function parsePendingHtml(text) {
  const out = [];
  const re = /href="https?:\/\/(?:www\.)?instagram\.com\/(?:_u\/)?([A-Za-z0-9._]{1,30})\/?"/g;
  let m;
  while ((m = re.exec(text))) if (!RESERVED.has(m[1].toLowerCase())) out.push({ u: m[1], t: null });
  return out;
}

const PENDING_FILE = /(pending_follow_requests|current_follow_requests)[^/]*\.(json|html)$/i;

/** Pasted text → usernames (accepts @names, profile links, commas/newlines). */
export function parseUsernames(text) {
  const out = [];
  for (let tok of String(text).split(/[\s,;]+/)) {
    tok = tok.trim();
    if (!tok) continue;
    const m = tok.match(/instagram\.com\/(?:_u\/)?([^/?#]+)/i);
    if (m) tok = m[1];
    tok = tok.replace(/^@/, '').replace(/\/$/, '');
    if (USERNAME_RE.test(tok)) out.push({ u: tok, t: null });
  }
  return out;
}

/** Reads one or more user-selected files (.zip or .json) and returns pending requests. */
export async function readPendingFiles(files) {
  const found = [];
  for (const file of files) {
    const lower = file.name.toLowerCase();
    if (lower.endsWith('.zip')) {
      const entries = await extractFromZip(file, n => PENDING_FILE.test(n));
      if (!entries.length) {
        throw new Error(`There’s no pending-requests file inside ${file.name}. Instagram leaves it out when you have no pending requests, or when “Followers and following” wasn’t included. Use “Scan” instead.`);
      }
      for (const e of entries) found.push(...(/\.html$/i.test(e.name) ? parsePendingHtml(e.text) : parsePendingJson(e.text)));
    } else if (lower.endsWith('.json')) {
      found.push(...parsePendingJson(await file.text()));
    } else if (lower.endsWith('.html')) {
      found.push(...parsePendingHtml(await file.text()));
    } else {
      throw new Error(`${file.name}: choose a .zip, .json or .html file.`);
    }
  }
  return dedupe(found);
}

export function dedupe(list) {
  const seen = new Map();
  for (const x of list) {
    const k = x.u.toLowerCase();
    if (!seen.has(k)) seen.set(k, x);
  }
  return [...seen.values()];
}
