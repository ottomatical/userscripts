// ==UserScript==
// @name         KTH Canvas – download files
// @namespace    kth-canvas-dl
// @version      1.0.1
// @updateURL    https://raw.githubusercontent.com/ottomatical/userscripts/main/kth-canvas-download.user.js
// @downloadURL  https://raw.githubusercontent.com/ottomatical/userscripts/main/kth-canvas-download.user.js
// @homepageURL  https://github.com/ottomatical/userscripts
// @description  Download the files of a KTH Canvas course (or just the current page) as one ZIP or as separate files.
// @match        https://canvas.kth.se/courses/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @connect      kth.se
// @connect      instructure.com
// @connect      inscloudgate.net
// @connect      canvas-user-content.com
// @connect      amazonaws.com
// @connect      *
// ==/UserScript==

/*
 * How it works
 *  - Adds a "⬇ Files" button to every course page.
 *  - "Files on this page": finds the file links in the page you are looking at
 *    (wiki page, assignment, modules list, announcement, files folder, …).
 *  - "Whole course": asks Canvas' own API (with your login cookie) for the Files
 *    tab, every module, page, assignment, discussion, announcement, quiz and the
 *    syllabus, and collects every file they link to. Works even when the teacher
 *    has hidden the Files tab.
 *  - You tick what you want, then get one ZIP (folders kept) or separate files.
 * Nothing leaves your browser except requests to Canvas and its file storage.
 */

(function () {
  'use strict';

  const ID = '\\d+(?:~\\d+)?';                     // Canvas ids, incl. shard form 123~456
  const courseMatch = location.pathname.match(new RegExp(`^/courses/(${ID})`));
  if (!courseMatch) return;
  const COURSE_ID = courseMatch[1];

  const PREF_KEY = 'kthdl:prefs';
  const prefs = { layout: 'auto', saveAs: 'zip' };
  try { Object.assign(prefs, JSON.parse(localStorage.getItem(PREF_KEY) || '{}')); } catch (_) { /* ignore */ }
  if (!['auto', 'modules', 'folders', 'flat'].includes(prefs.layout)) prefs.layout = 'auto';
  if (!['zip', 'files'].includes(prefs.saveAs)) prefs.saveAs = 'zip';
  const savePrefs = () => localStorage.setItem(PREF_KEY, JSON.stringify(prefs));

  const state = {
    mode: null,          // 'page' | 'course'
    recs: new Map(),     // file id -> record
    folders: null,       // folder id -> path inside the course ('' = root)
    courseLabel: `course-${COURSE_ID}`,
    pageLabel: '',
    notes: [],
    busy: false,
    ctl: null,           // running download: { aborted, reqs:Set }
  };

  // ───────────────────────── small helpers ─────────────────────────

  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmtSize = n => n == null ? '?' : n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} kB`
    : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`;
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const collator = new Intl.Collator('sv', { numeric: true, sensitivity: 'base' });

  // One path segment that is safe on Windows, macOS and Linux.
  function cleanSeg(s, max = 100) {
    s = String(s ?? '').normalize('NFC')
      .replace(/[\u0000-\u001f\u007f]/g, '')
      .replace(/\s*:\s+/g, ' - ')
      .replace(/:/g, '-')
      .replace(/[\\/*?"<>|]/g, '_')
      .replace(/\s+/g, ' ').trim()
      .replace(/^\.+/, '_')
      .replace(/[. ]+$/, '');
    if (s.length > max) {
      const ext = (s.match(/\.[A-Za-z0-9]{1,8}$/) || [''])[0];
      s = s.slice(0, max - ext.length).trim() + ext;
    }
    return s || '_';
  }
  const cleanPath = (...parts) => parts.filter(p => p != null && p !== '')
    .flatMap(p => String(p).split('/')).filter(Boolean).map(p => cleanSeg(p)).join('/');

  function uniquePath(used, path) {
    let p = path;
    const [, base, ext = ''] = path.match(/^(.*?)(\.[^./]{1,10})?$/);
    for (let i = 2; used.has(p.toLowerCase()); i++) p = `${base} (${i})${ext}`;
    used.add(p.toLowerCase());
    return p;
  }

  async function pool(items, n, fn) {
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) { const k = next++; await fn(items[k], k); }
    }));
  }

  // ───────────────────────── Canvas API ─────────────────────────

  async function api(path) {
    const r = await fetch(new URL(path, location.origin), {
      credentials: 'same-origin',
      headers: { Accept: 'application/json+canvas-string-ids, application/json' },
    });
    if (!r.ok) { const e = new Error(`HTTP ${r.status}`); e.status = r.status; throw e; }
    const text = await r.text();
    return { data: JSON.parse(text.replace(/^while\(1\);/, '')), link: r.headers.get('Link') };
  }

  async function apiAll(path) {
    let url = path + (path.includes('?') ? '&' : '?') + 'per_page=100';
    const out = [];
    for (let page = 0; url && page < 200; page++) {
      const { data, link } = await api(url);
      if (!Array.isArray(data)) break;
      out.push(...data);
      const m = link && link.match(/<([^>]+)>;\s*rel="next"/);
      url = m ? m[1] : null;
    }
    return out;
  }

  // Runs an API step; on failure records a note instead of stopping the scan.
  async function step(label, fn, quiet = false) {
    try { return await fn(); }
    catch (e) {
      if (!quiet) state.notes.push(e.status === 401 || e.status === 403 || e.status === 404
        ? { hidden: label } : { error: `${label}: ${e.message}` });
      return null;
    }
  }

  // ───────────────────────── finding file links ─────────────────────────

  const FILE_RE = new RegExp(`^(?:/api/v1)?(?:/(courses|groups|users)/(${ID}))?/files/(${ID})(?:/|$)`);
  const FOLDER_RE = new RegExp(`^/(courses|groups|users)/(${ID})/files(?:/folder/.*)?/?$`);

  function parseFileUrl(raw) {
    if (!raw || /^(javascript|mailto|data|blob):/i.test(raw)) return null;
    let u;
    try { u = new URL(raw, location.href); } catch (_) { return null; }
    if (u.host !== location.host && !/(^|\.)instructure\.com$/.test(u.hostname)) return null;
    let m = u.pathname.match(FILE_RE);
    if (m) return { id: m[3], ctxType: m[1] || null, ctxId: m[2] || null, verifier: u.searchParams.get('verifier') };
    const pv = u.searchParams.get('preview');               // files-page rows: …/files?preview=123
    m = u.pathname.match(FOLDER_RE);
    if (m && pv && new RegExp(`^${ID}$`).test(pv)) return { id: pv, ctxType: m[1], ctxId: m[2], verifier: null };
    return null;
  }

  const linkTitle = el => (el.getAttribute('title') || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 150);
  const LINK_SEL = 'a[href], iframe[src], [data-api-endpoint]';
  const rawLink = el => el.getAttribute('data-api-endpoint') || el.getAttribute('href') || el.getAttribute('src');

  function addRef(refs, ref, hint) {
    const id = String(ref.id);
    let x = refs.get(id);
    if (!x) refs.set(id, x = { id, ctxType: ref.ctxType, ctxId: ref.ctxId, verifier: ref.verifier, title: '', hints: [] });
    if (!x.title && ref.title) x.title = ref.title;
    x.hints.push(hint);
  }

  function scanHtml(refs, html, hint) {
    if (!html) return;
    const doc = new DOMParser().parseFromString(html, 'text/html');   // inert: no scripts, no loads
    doc.querySelectorAll(LINK_SEL).forEach(el => {
      const ref = parseFileUrl(rawLink(el));
      if (ref) addRef(refs, { ...ref, title: linkTitle(el) }, hint);
    });
  }

  function applyHint(r, h) {
    if (!h) return;
    if (h.module && !r.module) r.module = h.module;
    if (h.source) r.sources.add(h.source);
  }

  function addFileObj(f, hint) {
    const id = String(f.id);
    let r = state.recs.get(id);
    if (!r) state.recs.set(id, r = { id, checked: true, sources: new Set(), module: null });
    r.name = f.display_name || f.filename || r.name || `file-${id}`;
    if (f.size != null) r.size = f.size;
    if (f.url) r.url = f.url;
    r.locked = !r.url || !!f.locked_for_user;
    if (f.folder_id != null && state.folders && state.folders.has(String(f.folder_id))) r.folder = state.folders.get(String(f.folder_id));
    r.modDate = f.modified_at || f.updated_at || r.modDate;
    r.mime = f['content-type'] || r.mime;
    r.unknownName = false;
    if (r.locked) r.checked = false;
    applyHint(r, hint);
    return r;
  }

  // Turns collected link refs into file records (one API lookup per new file).
  async function resolveRefs(refs, status) {
    const todo = [...refs.values()].filter(x => !state.recs.has(x.id));
    let done = 0;
    await pool(todo, 4, async ref => {
      const paths = [`/api/v1/files/${ref.id}`];
      if (ref.ctxType && ref.ctxId) paths.push(`/api/v1/${ref.ctxType}/${ref.ctxId}/files/${ref.id}`);
      let f = null;
      for (const p of paths) { try { f = (await api(p)).data; break; } catch (_) { /* try next */ } }
      if (f) addFileObj(f);
      else {
        // No metadata – still try the plain download link; the real name comes from the response.
        const base = ref.ctxType ? `/${ref.ctxType}/${ref.ctxId}` : '';
        const ver = ref.verifier ? `&verifier=${encodeURIComponent(ref.verifier)}` : '';
        const titled = /\.[A-Za-z0-9]{1,8}$/.test(ref.title);
        state.recs.set(ref.id, {
          id: ref.id, name: titled ? ref.title : (ref.title || `file-${ref.id}`), size: null, checked: true,
          url: `${base}/files/${ref.id}/download?download_frd=1${ver}`, locked: false,
          sources: new Set(), module: null, unknownName: !titled,
        });
      }
      status(`Looking up linked files… ${++done}/${todo.length}`);
    });
    for (const ref of refs.values()) {
      const r = state.recs.get(ref.id);
      if (r) ref.hints.forEach(h => applyHint(r, h));
    }
  }

  async function loadFolders() {
    state.folders = await step('Folders', async () => {
      const list = await apiAll(`/api/v1/courses/${COURSE_ID}/folders`);
      // full_name is "course files/Sub/Dir" – drop the root segment
      return new Map(list.map(f => [String(f.id), String(f.full_name || '').split('/').slice(1).join('/')]));
    }, true);
  }

  async function loadCourse(withSyllabus) {
    const c = await step('Syllabus', async () =>
      (await api(`/api/v1/courses/${COURSE_ID}${withSyllabus ? '?include[]=syllabus_body' : ''}`)).data, !withSyllabus);
    if (c) {
      const code = c.course_code || '', name = c.name || '';
      state.courseLabel = cleanSeg(name.includes(code) ? name : `${code} ${name}`, 80);
    }
    return c;
  }

  // Module item id -> { module path, file id } for the course's modules.
  async function readModules(onItem) {
    const mods = await step('Modules', () => apiAll(`/api/v1/courses/${COURSE_ID}/modules?include[]=items`));
    if (!mods) return false;
    const width = Math.max(2, String(mods.length).length);
    for (const [i, m] of mods.entries()) {
      const items = m.items || await step(`Module "${m.name}"`,
        () => apiAll(`/api/v1/courses/${COURSE_ID}/modules/${m.id}/items`)) || [];
      const modPath = cleanSeg(`${String(i + 1).padStart(width, '0')} ${m.name}`, 80);
      items.forEach(it => onItem(it, modPath));
    }
    return true;
  }

  // ── scan: just the page being viewed
  async function scanPage(status) {
    const refs = new Map();
    const itemIds = new Set();
    status('Reading this page…');
    document.querySelectorAll(LINK_SEL).forEach(el => {
      if (el.closest('.module-sequence-footer, #sequence_footer, #module_sequence_footer')) return; // prev/next buttons
      const raw = rawLink(el);
      const mi = raw && raw.match(new RegExp(`/courses/${ID}/modules/items/(${ID})`));
      if (mi) { itemIds.add(mi[1]); return; }
      const ref = parseFileUrl(raw);
      if (ref) addRef(refs, { ...ref, title: linkTitle(el) }, { source: 'This page' });
    });
    await loadCourse(false);
    await loadFolders();
    if (itemIds.size) {                               // modules list: items link to /modules/items/N
      status('Reading modules…');
      await readModules((it, modPath) => {
        if (it.type === 'File' && it.content_id && itemIds.has(String(it.id)))
          addRef(refs, { id: it.content_id, ctxType: 'courses', ctxId: COURSE_ID, title: it.title }, { module: modPath, source: 'This page' });
      });
    }
    await resolveRefs(refs, status);
  }

  // ── scan: everything in the course
  async function scanCourse(status) {
    const cid = COURSE_ID;
    const refs = new Map();
    const modOf = { Page: new Map(), Assignment: new Map(), Discussion: new Map(), Quiz: new Map() };

    status('Reading course…');
    const course = await loadCourse(true);
    await loadFolders();

    status('Reading the Files tab…');
    const files = await step('Files tab', () => apiAll(`/api/v1/courses/${cid}/files`));
    (files || []).forEach(f => addFileObj(f, { source: 'Files' }));

    status('Reading modules…');
    await readModules((it, modPath) => {
      if (it.type === 'File' && it.content_id)
        addRef(refs, { id: it.content_id, ctxType: 'courses', ctxId: cid, title: it.title }, { module: modPath, source: 'Modules' });
      const key = it.type === 'Page' ? it.page_url : it.content_id;
      if (modOf[it.type] && key != null && !modOf[it.type].has(String(key))) modOf[it.type].set(String(key), modPath);
    });

    status('Reading pages…');
    const pages = await step('Pages', () => apiAll(`/api/v1/courses/${cid}/pages?include[]=body`));
    const bodies = new Map();
    (pages || []).forEach(p => { if (p.body != null) bodies.set(p.url, p.body); });
    const listed = new Set((pages || []).map(p => p.url));
    const fetchSlugs = [...new Set([...listed].filter(s => !bodies.has(s)).concat([...modOf.Page.keys()].filter(s => !listed.has(s))))];
    if (!pages) fetchSlugs.push('__front_page__');
    await pool(fetchSlugs, 4, async slug => {
      const path = slug === '__front_page__' ? `/api/v1/courses/${cid}/front_page` : `/api/v1/courses/${cid}/pages/${encodeURIComponent(slug)}`;
      const p = await step(`Page ${slug}`, async () => (await api(path)).data, true);
      if (p) bodies.set(p.url || slug, p.body);
    });
    for (const [slug, body] of bodies) scanHtml(refs, body, { module: modOf.Page.get(slug), source: 'Pages' });

    status('Reading assignments…');
    const asg = await step('Assignments', () => apiAll(`/api/v1/courses/${cid}/assignments`));
    (asg || []).forEach(a => scanHtml(refs, a.description, { module: modOf.Assignment.get(String(a.id)), source: 'Assignments' }));

    status('Reading discussions and announcements…');
    const disc = await step('Discussions', () => apiAll(`/api/v1/courses/${cid}/discussion_topics`));
    const ann = await step('Announcements', () => apiAll(`/api/v1/courses/${cid}/discussion_topics?only_announcements=true`));
    for (const [list, source] of [[disc, 'Discussions'], [ann, 'Announcements']]) {
      for (const t of list || []) {
        const hint = { module: modOf.Discussion.get(String(t.id)), source };
        scanHtml(refs, t.message, hint);
        (t.attachments || []).forEach(a => addFileObj(a, hint));
      }
    }

    status('Reading quizzes…');
    const quizzes = await step('Quizzes', () => apiAll(`/api/v1/courses/${cid}/quizzes`));
    (quizzes || []).forEach(q => scanHtml(refs, q.description, { module: modOf.Quiz.get(String(q.id)), source: 'Quizzes' }));

    if (course) scanHtml(refs, course.syllabus_body, { source: 'Syllabus' });

    await resolveRefs(refs, status);
  }

  // ───────────────────────── layout ─────────────────────────

  function effectiveLayout() {
    if (prefs.layout !== 'auto') return prefs.layout;
    const recs = [...state.recs.values()];
    const withModule = recs.filter(r => r.module).length;
    if (recs.length && withModule / recs.length >= 0.5) return 'modules';
    return state.mode === 'course' ? 'folders' : 'flat';
  }

  function dirFor(r, layout) {
    if (layout === 'flat') return '';
    if (layout === 'modules') return r.module || cleanPath('Other files', r.folder);
    return r.folder ?? r.module ?? 'Other files';
  }

  // ───────────────────────── downloading ─────────────────────────

  // ZIP-BEGIN (plain "stored" ZIP with UTF-8 names; course files are mostly compressed already)
  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
    return t;
  })();
  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }
  function dosTime(d) {
    if (!(d instanceof Date) || isNaN(d) || d.getFullYear() < 1980) d = new Date(1980, 0, 1);
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }
  // entries: [{ path, blob, crc, size, date }]
  function buildZip(entries) {
    const enc = new TextEncoder();
    const parts = [], central = [];
    let offset = 0;
    for (const e of entries) {
      const name = enc.encode(e.path);
      const { time, date } = dosTime(e.date);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, 0, true);
      h.setUint16(10, time, true); h.setUint16(12, date, true); h.setUint32(14, e.crc, true);
      h.setUint32(18, e.size, true); h.setUint32(22, e.size, true); h.setUint16(26, name.length, true); h.setUint16(28, 0, true);
      parts.push(h.buffer, name, e.blob);
      const c = new DataView(new ArrayBuffer(46));
      // "made by" = Unix, so unzip tools don't re-guess the (UTF-8) names as a DOS charset
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 0x0314, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true);
      c.setUint16(10, 0, true); c.setUint16(12, time, true); c.setUint16(14, date, true); c.setUint32(16, e.crc, true);
      c.setUint32(20, e.size, true); c.setUint32(24, e.size, true); c.setUint16(28, name.length, true);
      c.setUint32(38, 0o100644 * 65536, true); c.setUint32(42, offset, true);   // -rw-r--r--
      central.push(c.buffer, name);
      offset += 30 + name.length + e.size;
    }
    const cdSize = central.reduce((n, p) => n + p.byteLength, 0);
    if (entries.length > 0xFFFF || offset + cdSize > 0xFFFFFFFF) throw new Error('too big for one ZIP (4 GB / 65535 files)');
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  }
  // ZIP-END

  function gmGet(url, ctl, onprogress) {
    return new Promise((resolve, reject) => {
      let req = null;
      const handle = {                      // cancel rejects at once, even if onabort never fires
        abort() { try { req && req.abort(); } catch (_) { /* gone */ } reject(new Error('cancelled')); },
      };
      const done = fn => x => { ctl.reqs.delete(handle); fn(x); };
      req = GM_xmlhttpRequest({
        method: 'GET', url, responseType: 'arraybuffer',
        onprogress,
        onload: done(r => (r.status >= 200 && r.status < 300 ? resolve(r) : reject(new Error(`HTTP ${r.status}`)))),
        onerror: done(() => reject(new Error('network error'))),
        ontimeout: done(() => reject(new Error('timed out'))),
        onabort: done(() => reject(new Error('cancelled'))),
      });
      ctl.reqs.add(handle);
    });
  }

  function headerName(headers) {
    const m = /^content-disposition:\s*(.*)$/im.exec(headers || '');
    if (!m) return null;
    let x = /filename\*\s*=\s*(?:utf-8|UTF-8)''([^;]+)/.exec(m[1]);
    if (x) { try { return decodeURIComponent(x[1].replace(/"/g, '').trim()); } catch (_) { /* fall through */ } }
    x = /filename\s*=\s*"([^"]*)"/.exec(m[1]) || /filename\s*=\s*([^;]+)/.exec(m[1]);
    return x ? x[1].trim() : null;
  }

  let saveChain = Promise.resolve();
  function saveBlob(blob, name) {                  // serialised, spaced out so the browser keeps up
    saveChain = saveChain.then(async () => {
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = name; a.style.display = 'none';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 120000);
      await sleep(350);
    });
    return saveChain;
  }

  async function download(ui) {
    const layout = effectiveLayout();
    const zip = prefs.saveAs === 'zip';
    const sel = [...state.recs.values()].filter(r => r.checked && !r.locked);
    if (!sel.length) return;
    const total = sel.reduce((n, r) => n + (r.size || 0), 0);
    if (zip && total > 3.9e9) { ui.result(`That is ${fmtSize(total)} – too big for one ZIP. Pick “Separate files” or untick some.`, true); return; }

    const ctl = state.ctl = { aborted: false, reqs: new Set() };
    state.busy = true; ui.refresh();
    const loaded = new Map(), entries = new Array(sel.length), failed = [];
    const usedNames = new Set();
    let finished = 0, timer = 0;
    const tick = (force) => {
      if (timer && !force) return;
      timer = setTimeout(() => { timer = 0; }, 200);
      const got = [...loaded.values()].reduce((a, b) => a + b, 0);
      ui.progress(total ? got / total : finished / sel.length,
        `Downloading ${finished}/${sel.length} · ${fmtSize(got)}${total ? ` of ${fmtSize(total)}` : ''}`);
    };
    tick(true);

    await pool(sel, 3, async (r, k) => {
      if (ctl.aborted) return;
      try {
        const res = await gmGet(new URL(r.url, location.origin).href, ctl, e => { loaded.set(r.id, e.loaded || 0); tick(); });
        if (res.finalUrl && /\/login(\/|\?|$)/.test(new URL(res.finalUrl, location.origin).pathname))
          throw new Error('Canvas asked for a login – reload the page and try again');
        const u8 = new Uint8Array(res.response);
        const name = (r.unknownName && headerName(res.responseHeaders)) || r.name;
        const blob = new Blob([u8], { type: r.mime || 'application/octet-stream' });
        if (zip) entries[k] = { dir: dirFor(r, layout), name, blob, size: u8.length, crc: crc32(u8), date: r.modDate ? new Date(r.modDate) : new Date() };
        else await saveBlob(blob, uniquePath(usedNames, cleanSeg(name, 150)));
        loaded.set(r.id, u8.length);
        finished++;
      } catch (e) {
        if (!ctl.aborted) failed.push(`${r.name} – ${e.message}`);
      }
      tick();
    });

    try {
      if (ctl.aborted) { ui.result('Cancelled.', true); return; }
      tick(true);
      if (zip) {
        const ok = entries.filter(Boolean);
        if (ok.length) {
          ui.progress(1, 'Building ZIP…');
          const root = state.mode === 'page' && state.pageLabel ? `${state.courseLabel} - ${state.pageLabel}` : state.courseLabel;
          const rootDir = cleanSeg(root, 100);
          const used = new Set();
          ok.forEach(e => { e.path = uniquePath(used, cleanPath(rootDir, e.dir, cleanSeg(e.name, 150))); });
          if (failed.length) {
            const txt = `These files could not be downloaded:\n\n${failed.join('\n')}\n`;
            const u8 = new TextEncoder().encode(txt);
            ok.push({ path: `${rootDir}/_download-errors.txt`, blob: new Blob([u8]), size: u8.length, crc: crc32(u8), date: new Date() });
          }
          await saveBlob(buildZip(ok), `${rootDir}.zip`);
        }
      }
      const msg = `${finished} of ${sel.length} file${sel.length === 1 ? '' : 's'} saved${zip && finished ? ' in one ZIP' : ''}.`;
      ui.result(failed.length ? `${msg} ${failed.length} failed:\n${failed.join('\n')}` : msg, failed.length > 0);
    } catch (e) {
      ui.result(`Failed: ${e.message}`, true);
    } finally {
      state.busy = false; state.ctl = null; ui.refresh();
    }
  }

  // ───────────────────────── UI ─────────────────────────

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; }
    [hidden] { display: none !important; }
    button { font: inherit; cursor: pointer; }
    button:disabled { cursor: default; opacity: .5; }
    .fab { position: fixed; right: 18px; bottom: 18px; z-index: 2147483000; background: #1954a6; color: #fff;
      border: 0; border-radius: 22px; padding: 9px 15px; font-size: 14px; font-weight: 600; box-shadow: 0 2px 10px rgba(0,0,0,.25); }
    .fab:hover { background: #12407f; }
    .panel { position: fixed; right: 18px; bottom: 66px; z-index: 2147483001; width: min(580px, calc(100vw - 36px));
      max-height: calc(100vh - 96px); display: flex; flex-direction: column; background: #fff; color: #1d1d1f;
      border-radius: 10px; box-shadow: 0 10px 34px rgba(0,0,0,.3); font-size: 13px; overflow: hidden; }
    header { display: flex; align-items: baseline; gap: 8px; padding: 12px 14px 8px; border-bottom: 1px solid #e6e6e9; }
    header b { font-size: 15px; white-space: nowrap; }
    header .course { color: #666; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    header .x { border: 0; background: none; font-size: 16px; color: #666; padding: 0 2px; }
    .scan { display: flex; gap: 8px; padding: 10px 14px 0; }
    .scan button, .go, .stop, .chip { border: 1px solid #c9ccd3; background: #f6f7f9; border-radius: 6px; padding: 6px 11px; color: #1d1d1f; }
    .scan button:hover:not(:disabled), .chip:hover { background: #eceef2; }
    .status { padding: 8px 14px 0; color: #555; min-height: 1em; white-space: pre-wrap; }
    .status.err { color: #b42318; }
    .opts { display: flex; gap: 16px; padding: 8px 14px 0; flex-wrap: wrap; }
    .opts select { font: inherit; margin-left: 4px; padding: 2px 4px; }
    .chips { display: flex; gap: 6px; flex-wrap: wrap; padding: 8px 14px 0; }
    .chip { padding: 2px 9px; border-radius: 12px; font-size: 12px; }
    .chip.on { background: #dce8fa; border-color: #8fb0e3; }
    .chip.part { background: linear-gradient(90deg, #dce8fa 50%, #f6f7f9 50%); border-color: #8fb0e3; }
    .list { overflow: auto; flex: 1; margin: 8px 0 0; border-top: 1px solid #e6e6e9; padding: 4px 0 8px; min-height: 0; }
    .grp { padding: 6px 14px 2px; font-weight: 600; display: flex; gap: 6px; align-items: center; position: sticky; top: -4px; background: #fff; }
    .grp em { font-weight: 400; color: #777; font-style: normal; margin-left: auto; white-space: nowrap; }
    .f { display: flex; gap: 6px; align-items: center; padding: 2px 14px 2px 34px; }
    .f:hover { background: #f4f6fa; }
    .f .n { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .f .s { color: #777; white-space: nowrap; font-variant-numeric: tabular-nums; }
    .f.locked { color: #999; }
    .empty { padding: 14px; color: #666; }
    .notes { padding: 6px 14px 0; color: #777; font-size: 12px; }
    footer { display: flex; gap: 8px; align-items: center; padding: 10px 14px 12px; border-top: 1px solid #e6e6e9; }
    .bar { flex: 1; height: 6px; background: #eceef2; border-radius: 3px; overflow: hidden; }
    .bar i { display: block; height: 100%; width: 0; background: #1954a6; transition: width .2s; }
    .go { background: #1954a6; color: #fff; border-color: #1954a6; font-weight: 600; }
    .go:hover:not(:disabled) { background: #12407f; }
  `;

  function buildUI() {
    const host = document.createElement('div');
    host.id = 'kth-canvas-dl';
    document.body.appendChild(host);
    const root = host.attachShadow({ mode: 'open' });
    try { const sheet = new CSSStyleSheet(); sheet.replaceSync(CSS); root.adoptedStyleSheets = [sheet]; }
    catch (_) { const st = document.createElement('style'); st.textContent = CSS; root.appendChild(st); }

    const wrap = root.appendChild(document.createElement('div'));
    wrap.innerHTML = (`
      <button class="fab" title="Download files from this course">⬇ Files</button>
      <div class="panel" hidden>
        <header><b>Download files</b><span class="course"></span><button class="x" title="Close (Esc)">✕</button></header>
        <div class="scan">
          <button data-scan="page" title="Files linked on the page you are looking at">Files on this page</button>
          <button data-scan="course" title="Files tab, modules, pages, assignments, discussions, announcements, quizzes, syllabus">Whole course</button>
        </div>
        <div class="status">Pick what to look through.</div>
        <div class="opts" hidden>
          <label>Folders<select data-pref="layout">
            <option value="auto">Auto</option><option value="modules">By module</option>
            <option value="folders">Canvas folders</option><option value="flat">No folders</option></select></label>
          <label>Save as<select data-pref="saveAs">
            <option value="zip">One ZIP</option><option value="files">Separate files</option></select></label>
        </div>
        <div class="chips" hidden></div>
        <div class="list" hidden></div>
        <div class="notes" hidden></div>
        <footer hidden><div class="bar"><i></i></div>
          <button class="stop" hidden>Cancel</button><button class="go">Download</button></footer>
      </div>`);

    const $ = s => root.querySelector(s);
    const panel = $('.panel'), status = $('.status'), list = $('.list'), chips = $('.chips');
    let groups = [];

    const setStatus = (msg, err = false) => { status.textContent = msg; status.classList.toggle('err', err); };
    const selected = () => [...state.recs.values()].filter(r => r.checked && !r.locked);
    const extOf = r => ((r.name || '').match(/\.([A-Za-z0-9]{1,8})$/) || [, 'other'])[1].toLowerCase();

    const ui = {
      progress(frac, msg) { $('.bar i').style.width = `${Math.round(Math.min(1, frac) * 100)}%`; setStatus(msg); },
      result(msg, err) { setStatus(msg, err); },
      refresh() {
        root.querySelectorAll('[data-scan]').forEach(b => { b.disabled = state.busy; });
        $('.go').hidden = state.busy; $('.stop').hidden = !state.busy;
        root.querySelectorAll('.list input, .chip, select').forEach(el => { el.disabled = state.busy; });
        if (!state.busy) updateFooter();
      },
    };

    function updateFooter() {
      const sel = selected();
      const size = sel.reduce((n, r) => n + (r.size || 0), 0);
      const unknown = sel.some(r => r.size == null);
      const go = $('.go');
      go.disabled = !sel.length || state.busy;
      go.textContent = sel.length ? `Download ${sel.length} file${sel.length === 1 ? '' : 's'} · ${fmtSize(size)}${unknown ? '+' : ''}` : 'Download';
    }

    function render() {
      const recs = [...state.recs.values()];
      const layout = effectiveLayout();
      const autoName = { modules: 'by module', folders: 'Canvas folders', flat: 'no folders' };
      $('[data-pref="layout"] option[value="auto"]').textContent = `Auto (${autoName[layout]})`;
      $('[data-pref="layout"]').value = prefs.layout;
      $('[data-pref="saveAs"]').value = prefs.saveAs;
      $('.opts').hidden = $('.list').hidden = $('footer').hidden = false;

      // type chips
      const byExt = new Map();
      recs.filter(r => !r.locked).forEach(r => { const e = extOf(r); byExt.set(e, (byExt.get(e) || []).concat(r)); });
      chips.hidden = recs.length === 0;
      chips.innerHTML = `<button class="chip" data-all="1">All</button><button class="chip" data-all="0">None</button>` +
        [...byExt].sort((a, b) => b[1].length - a[1].length).map(([e, rs]) => {
          const n = rs.filter(r => r.checked).length;
          return `<button class="chip ${n === rs.length ? 'on' : n ? 'part' : ''}" data-ext="${esc(e)}">${esc(e)} ${rs.length}</button>`;
        }).join('');

      // grouped list
      const map = new Map();
      recs.forEach(r => { const d = dirFor(r, layout); map.set(d, (map.get(d) || []).concat(r)); });
      groups = [...map].sort((a, b) => collator.compare(a[0], b[0]));
      if (!recs.length) { list.innerHTML = `<div class="empty">No files found.</div>`; updateFooter(); return; }
      const scroll = list.scrollTop;
      list.innerHTML = groups.map(([dir, rs], gi) => {
        rs.sort((a, b) => collator.compare(a.name, b.name));
        const open = rs.filter(r => !r.locked);
        const n = open.filter(r => r.checked).length;
        const size = rs.reduce((s, r) => s + (r.size || 0), 0);
        const head = layout === 'flat' ? '' :
          `<label class="grp"><input type="checkbox" data-grp="${gi}" ${n && n === open.length ? 'checked' : ''} ${!open.length ? 'disabled' : ''}>
           <span>${esc(dir || '(top level)')}</span><em>${rs.length} · ${fmtSize(size)}</em></label>`;
        return head + rs.map(r => `
          <label class="f ${r.locked ? 'locked' : ''}" title="${esc(r.name)}${r.sources.size ? ` — from ${esc([...r.sources].join(', '))}` : ''}">
            <input type="checkbox" data-id="${esc(r.id)}" ${r.checked ? 'checked' : ''} ${r.locked ? 'disabled' : ''}>
            <span class="n">${r.locked ? '🔒 ' : ''}${esc(r.name)}</span><span class="s">${fmtSize(r.size)}</span></label>`).join('');
      }).join('');
      list.querySelectorAll('[data-grp]').forEach(cb => {
        const open = groups[cb.dataset.grp][1].filter(r => !r.locked);
        const n = open.filter(r => r.checked).length;
        cb.indeterminate = n > 0 && n < open.length;
      });
      list.scrollTop = scroll;

      const hidden = state.notes.filter(n => n.hidden).map(n => n.hidden);
      const errors = state.notes.filter(n => n.error).map(n => n.error);
      const notes = $('.notes');
      notes.hidden = !hidden.length && !errors.length;
      notes.textContent = [hidden.length ? `Not available to you in this course: ${hidden.join(', ')}.` : '', ...errors].filter(Boolean).join(' ');
      updateFooter();
    }

    async function runScan(mode) {
      state.mode = mode; state.recs = new Map(); state.notes = []; state.busy = true;
      state.pageLabel = mode === 'page' ? document.title.split(':')[0].trim() : '';
      ui.refresh(); list.hidden = chips.hidden = true; $('.bar i').style.width = '0';
      try {
        await (mode === 'page' ? scanPage(setStatus) : scanCourse(setStatus));
        $('.course').textContent = state.courseLabel;
        const recs = [...state.recs.values()];
        const locked = recs.filter(r => r.locked).length;
        setStatus(recs.length
          ? `Found ${recs.length} file${recs.length === 1 ? '' : 's'}${locked ? ` (${locked} locked)` : ''}${mode === 'page' ? ' on this page' : ' in the course'}.`
          : mode === 'page' ? 'No file links on this page – try “Whole course”.' : 'No files found in this course.');
      } catch (e) {
        setStatus(`Scan failed: ${e.message}`, true);
      } finally {
        state.busy = false;
        render(); ui.refresh();
      }
    }

    $('.fab').addEventListener('click', () => { panel.hidden = !panel.hidden; });
    $('.x').addEventListener('click', () => { panel.hidden = true; });
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && !panel.hidden) panel.hidden = true; });
    root.querySelectorAll('[data-scan]').forEach(b => b.addEventListener('click', () => runScan(b.dataset.scan)));
    $('.go').addEventListener('click', () => download(ui));
    $('.stop').addEventListener('click', () => {
      const ctl = state.ctl; if (!ctl) return;
      ctl.aborted = true; [...ctl.reqs].forEach(r => r.abort());
    });

    root.addEventListener('change', e => {
      const t = e.target;
      if (t.dataset.pref) { prefs[t.dataset.pref] = t.value; savePrefs(); render(); return; }
      if (t.dataset.id) { const r = state.recs.get(t.dataset.id); if (r) r.checked = t.checked; }
      else if (t.dataset.grp) groups[t.dataset.grp][1].forEach(r => { if (!r.locked) r.checked = t.checked; });
      else return;
      render();
    });
    chips.addEventListener('click', e => {
      const b = e.target.closest('.chip'); if (!b || state.busy) return;
      const open = [...state.recs.values()].filter(r => !r.locked);
      if (b.dataset.all) open.forEach(r => { r.checked = b.dataset.all === '1'; });
      else {
        const rs = open.filter(r => extOf(r) === b.dataset.ext);
        const all = rs.every(r => r.checked);
        rs.forEach(r => { r.checked = !all; });
      }
      render();
    });
  }

  buildUI();
})();
