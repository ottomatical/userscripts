// ==UserScript==
// @name         Snabbgross Club - rabatt i procent
// @namespace    local.snabbgross.discount
// @version      1.4
// @updateURL    https://raw.githubusercontent.com/ottomatical/userscripts/main/snabbgross-rabatt.user.js
// @downloadURL  https://raw.githubusercontent.com/ottomatical/userscripts/main/snabbgross-rabatt.user.js
// @homepageURL  https://github.com/ottomatical/userscripts
// @description  Laddar alla produkter och visar rabatt i procent (jämfört med ord.pris) på varje produkt. Knapp för att sortera efter rabatt. Jämför med lokala butiker.
// @match        https://www.snabbgrossclub.se/*
// @grant        GM_xmlhttpRequest
// @connect      www.hemkop.se
// @connect      hemkop.se
// @connect      handlaprivatkund.ica.se
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const ITEM_SEL = '.product-item-logged-out, .js-product-list-item';

  function parsePrice(text) {
    if (!text) return NaN;
    const m = text.replace(/\u00a0/g, ' ').match(/(\d[\d ]*(?:,\d+)?)/);
    if (!m) return NaN;
    return parseFloat(m[1].replace(/ /g, '').replace(',', '.'));
  }

  function discountOf(item) {
    const price = parsePrice(item.querySelector('.js-product-price')?.textContent);
    const regular = parsePrice(item.querySelector('.js-product-regularprice-value')?.textContent);
    if (!(price > 0) || !(regular > 0) || regular <= price) return null;
    return (1 - price / regular) * 100;
  }

  function color(pct) {
    if (pct >= 50) return '#b00020';
    if (pct >= 30) return '#e65100';
    return '#2e7d32';
  }

  function label(item) {
    if (item.dataset.discountDone) return;
    item.dataset.discountDone = '1';
    const pct = discountOf(item);
    item.dataset.discountPct = pct == null ? '-1' : String(pct);
    if (pct == null) return;
    if (getComputedStyle(item).position === 'static') item.style.position = 'relative';
    const b = document.createElement('div');
    b.className = 'x-discount-badge';
    b.textContent = '-' + Math.round(pct) + '%';
    b.title = 'Rabatt jämfört med ordinarie pris';
    Object.assign(b.style, {
      position: 'absolute', top: '6px', right: '6px', zIndex: 5,
      background: color(pct), color: '#fff', font: '700 15px/1 "Open Sans",sans-serif',
      padding: '6px 9px', borderRadius: '14px', boxShadow: '0 1px 3px rgba(0,0,0,.35)',
      pointerEvents: 'none'
    });
    item.appendChild(b);
  }

  function labelAll() {
    document.querySelectorAll(ITEM_SEL).forEach(i => { label(i); addCompareBtn(i); });
  }

  function loadAll() {
    const t = setInterval(() => {
      const btn = document.getElementById('loadMoreBtn');
      if (!btn || btn.offsetParent === null || btn.disabled) { clearInterval(t); labelAll(); sortByDiscount(); return; }
      btn.click();
    }, 1200);
  }

  function addSortButton() {
    const grid = document.querySelector('.product__listing');
    if (!grid || document.getElementById('x-sort-discount')) return;
    const btn = document.createElement('button');
    btn.id = 'x-sort-discount';
    btn.textContent = 'Sortera efter rabatt %';
    Object.assign(btn.style, {
      position: 'fixed', bottom: '16px', right: '16px', zIndex: 99999,
      padding: '12px 16px', background: '#111', color: '#fff', border: 0,
      borderRadius: '6px', font: '700 14px "Open Sans",sans-serif', cursor: 'pointer'
    });
    btn.onclick = sortByDiscount;
    document.body.appendChild(btn);
  }

  function sortByDiscount() {
    const grid = document.querySelector('.product__listing');
    if (!grid) return;
    labelAll();
    const items = [...grid.querySelectorAll(ITEM_SEL)];
    items.sort((a, b) => parseFloat(b.dataset.discountPct) - parseFloat(a.dataset.discountPct));
    const anchor = grid.querySelector('.ajaxLoadProducts');
    items.forEach(i => grid.insertBefore(i, anchor));
  }

  // ---------- Jämförelse med lokala butiker ----------
  // Ändra söklänkarna här om en butiks sökning inte fungerar.
  // fetch(q) ska returnera [{name, price, compare, unit}]. Utan fetch visas bara "Öppna"-länken.
  function gmGet(url) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET', url, timeout: 15000,
        headers: { Accept: 'application/json, text/html' },
        onload: r => (r.status >= 200 && r.status < 300) ? resolve(r.responseText) : reject(new Error('HTTP ' + r.status)),
        onerror: () => reject(new Error('nätverksfel')),
        ontimeout: () => reject(new Error('timeout'))
      });
    });
  }

  // Tolkar ett ICA-produktkort ur dess text. Mönster hämtade från riktiga kort:
  //   namnet upprepas flera gånger, "Pant 1,00 kr" kan stå före priset, "Pris15,00 kr", "0.5L(40,96 kr/l exkl pant)",
  //   flerköpserbjudanden som "2 för 105 kr" (ICA:s jämförpris visar då ordinarie pris).
  // Namn: 1) kortets titel 2) den textbit som förekommer flest gånger på kortet (namnet upprepas 2-3 gånger,
  // ibland med etiketter emellan) 3) rubrik/länk 4) direkt upprepad text.
  function parseIcaCard(raw, titleText, leaves, fallbackName) {
    const clean = t => String(t || '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
    const text = clean(raw);
    let name = clean(titleText);
    if (!name && leaves && leaves.length) {
      const cnt = new Map();
      leaves.forEach(t => { t = clean(t); if (t.length >= 6) cnt.set(t, (cnt.get(t) || 0) + 1); });
      let bestN = 1;
      cnt.forEach((n, t) => { if (n > bestN || (n === bestN && n > 1 && t.length > name.length)) { name = t; bestN = n; } });
    }
    if (!name) name = clean(fallbackName);
    if (!name) { const rep = text.match(/(.{6,}?)\s*\1/); name = rep ? rep[1].trim() : ''; }
    const pm = text.match(/Pris\s*(?:Ca\s*)?(\d[\d ]*,\d{2})\s*kr/);
    const jm = text.match(/(\d[\d ]*,\d{2})\s*kr\s*\/\s*([a-zåäö]+)/i);
    if (!name || !(pm || jm)) return null;
    let price = pm ? parsePrice(pm[1]) : NaN;
    let compare = jm ? parsePrice(jm[1]) : NaN;
    const om = text.match(/(\d+) för (\d+(?:,\d+)?) kr/);
    if (om && price > 0) {
      const each = parseFloat(om[2].replace(',', '.')) / parseInt(om[1], 10);
      if (each > 0 && each < price) {
        if (compare > 0) compare = compare * each / price;
        price = each;
        name += ' [' + om[0] + ']';
      }
    }
    return { name, price, compare, unit: jm ? jm[2].toLowerCase() : '' };
  }

  const STORES = [
    { id: 'hk',  name: 'Hemköp Gärdet',
      url: q => 'https://www.hemkop.se/sok?q=' + encodeURIComponent(q),
      // Obekräftat API-svar: antar JSON med "results" (name, manufacturer, displayVolume, priceValue, comparePrice, comparePriceUnit).
      // Priserna följer den butik du valt på hemkop.se i samma webbläsare.
      fetch: async q => {
        const txt = await gmGet('https://www.hemkop.se/search?q=' + encodeURIComponent(q) + '&size=6');
        let j;
        try { j = JSON.parse(txt); } catch (e) { throw new Error('oväntat svar (inte JSON)'); }
        return (j.results || []).map(r => ({
          name: [r.manufacturer, r.name, r.displayVolume].filter(Boolean).join(' '),
          price: r.priceValue ?? parsePrice(r.price),
          compare: parsePrice(r.comparePrice),
          unit: String(r.comparePriceUnit || '').toLowerCase()
        }));
      } },
    { id: 'ica', name: 'ICA Kvantum Värtan',
      url: q => 'https://handlaprivatkund.ica.se/stores/1003425/search?q=' + encodeURIComponent(q),
      // Sökresultatet är serverrenderad HTML. Kortens exakta markup är obekräftad, så parsern är tolerant:
      // hittar produktkort och läser pris ("17,49 kr") och jämförpris ("34,98 kr/kg") ur kortets text.
      fetch: async q => {
        const html = await gmGet('https://handlaprivatkund.ica.se/stores/1003425/search?q=' + encodeURIComponent(q));
        const doc = new DOMParser().parseFromString(html, 'text/html');
        const cards = doc.querySelectorAll('[data-test^="fop-wrapper"], [data-retailer-anchor="fop"]');
        const out = [];
        cards.forEach(c => {
          const leaves = [...c.querySelectorAll('*')].filter(e => !e.children.length).map(e => e.textContent);
          const r = parseIcaCard(c.textContent, c.querySelector('[data-test="fop-title"]')?.textContent, leaves,
            c.querySelector('h3, h4, a[href*="/products/"]')?.textContent);
          if (r) out.push(r);
        });
        return out;
      } }
  ];

  const fmt = n => (n >= 0 ? n : 0).toFixed(2).replace('.', ',');

  const fetchCache = new Map();
  const BRAND_KEY = 'x-compare-brand';
  // Varumärkesval sparas per produkt (nyckel = produktens id), standard = av.
  const brandMap = () => { try { const m = JSON.parse(localStorage.getItem(BRAND_KEY)); return m && typeof m === 'object' ? m : {}; } catch (e) { return {}; } };
  const brandPref = p => !!brandMap()[p.key];
  const setBrandPref = (p, v) => { try { const m = brandMap(); if (v) m[p.key] = 1; else delete m[p.key]; localStorage.setItem(BRAND_KEY, JSON.stringify(m)); } catch (e) {} };
  // ---- Sökregler, framtagna ur 1 270 produktnamn på Snabbgross ----
  // Ord som aldrig hjälper en butikssökning: förpackning, tillstånd, mått, fyllnadsord.
  const DROP = new Set(['burk', 'pet', 'tetra', 'glas', 'påse', 'flaska', 'förp', 'förpackning', 'låda', 'kartong',
    'pack', 'frysta', 'fryst', 'port', 'st', 'original', 'classic', 'klassisk', 'premium', 'extra', 'sverige',
    'klass', 'x', 'och', 'i', 'med', 'till', 'ca', 'cm', 'mm', 'g', 'kg', 'ml', 'cl', 'l', 'dl', 'm', 'p', 'månader', 'månad']);
  // Ord som är för allmänna för att användas som enda sökord i sista försöket.
  const GENERIC = new Set(['vatten', 'sauce', 'sås', 'dryck', 'läsk', 'chips', 'glass', 'mix', 'stand', 'lock', 'pasta',
    'ost', 'juice', 'snacks', 'energidryck', 'fruktdryck', 'kaffe', 'te', 'mjöl', 'olja']);
  // Beskrivande ord som tas bort i andra försöket om första sökningen ger inga relevanta träffar.
  const SOFT = new Set(['skivad', 'skivade', 'riven', 'hel', 'hela', 'grovmalen', 'grovmalet', 'mild', 'medium', 'hot',
    'grillad', 'grillade', 'rökt', 'rökta', 'naturell', 'laktosfri', 'glutenfri', 'ekologisk', 'ekologiska', 'ekologiskt',
    'eko', 'vit', 'ljus', 'kolsyrat', 'handskalade', 'färskfrysta', 'flytande', 'rostfri', 'vegansk', 'salted']);
  const words = s => String(s).toLowerCase().replace(/[&/()+,:;!"´`]/g, ' ').replace(/\s-+\s?|\s?-+\s/g, ' ').split(/\s+/).filter(Boolean);

  // Sökkedja: 1) rensat namn (max 5 ord) 2) utan beskrivande ord 3) längsta ordet.
  function queryChain(p) {
    const kw = [];
    const add = w => { if (!/\d/.test(w) && !DROP.has(w) && w.length > 1 && !kw.includes(w)) kw.push(w); };
    if (brandPref(p)) words(p.brand).forEach(add);
    words(p.name).forEach(add);
    const q1 = kw.slice(0, 5);
    const q2 = q1.filter(w => !SOFT.has(w));
    const chain = [q1];
    if (q2.length && q2.length < q1.length) chain.push(q2);
    const base = q2.length ? q2 : q1;
    const longest = [...base].sort((a, b) => b.length - a.length)[0];
    const last = chain[chain.length - 1];
    if (longest && !GENERIC.has(longest) && !(last.length === 1 && last[0] === longest)) chain.push([longest]);
    return chain.map(a => a.join(' ')).filter(Boolean);
  }

  // Egen söktext per produkt (om du skriver över förslaget).
  const QKEY = 'x-compare-q';
  const qMap = () => { try { const m = JSON.parse(localStorage.getItem(QKEY)); return m && typeof m === 'object' ? m : {}; } catch (e) { return {}; } };
  const customQ = p => qMap()[p.key] || '';
  const setCustomQ = (p, v) => { try { const m = qMap(); if (v) m[p.key] = v; else delete m[p.key]; localStorage.setItem(QKEY, JSON.stringify(m)); } catch (e) {} };
  const currentQuery = p => customQ(p) || queryChain(p)[0] || p.name;

  // Relevansfilter: minst hälften av sökorden (första 5 tecknen) ska finnas i träffens namn.
  function relevant(rows, query) {
    const ks = words(query).filter(w => !/\d/.test(w));
    if (!ks.length) return rows;
    const need = Math.ceil(ks.length / 2);
    return rows.filter(r => {
      const n = r.name.toLowerCase();
      return ks.filter(k => n.includes(k.slice(0, 5))).length >= need;
    });
  }
  const unitMismatch = (r, p) => !!(r.unit && r.unit !== p.unit);

  async function fetchStore(box, id, p, update, force) {
    const s = STORES.find(x => x.id === id);
    const list = box.querySelector(`[data-list="${id}"]`);
    if (!s.fetch) {
      list.textContent = 'Automatisk hämtning är inte inställd för den här butiken. Använd "Öppna" och skriv in priset.';
      return;
    }
    list.textContent = 'Hämtar…';
    const custom = customQ(p);
    const chain = custom ? [custom] : queryChain(p);
    try {
      let rows = [];
      let used = chain[0];
      for (const q of chain) {
        const ck = id + '|' + q;
        let got = fetchCache.get(ck);
        if (!got || force) { got = await s.fetch(q); fetchCache.set(ck, got); }
        rows = custom ? got : relevant(got, q);
        used = q;
        if (rows.length) break;
      }
      // Endast träffar med jämförpris; helst i samma enhet (kr/kg, kr/l ...). Billigast först, max 3.
      const withCompare = rows.filter(r => r.compare > 0);
      const sameUnit = withCompare.filter(r => !r.unit || r.unit === p.unit);
      const usable = sameUnit.length ? sameUnit : withCompare;
      if (!usable.length) { list.textContent = 'Inga relevanta träffar för "' + used + '". Ändra söktexten ovan.'; return; }
      const top = [...usable].sort((a, b) => a.compare - b.compare).slice(0, 3);
      list.textContent = '';
      const note = document.createElement('div');
      note.style.cssText = 'color:#777;font-size:12px';
      note.textContent = 'Sökte efter: ' + used;
      list.appendChild(note);
      top.forEach((r, i) => {
        const row = document.createElement('div');
        row.style.cssText = 'display:flex;justify-content:space-between;align-items:center;gap:8px;padding:4px 0;border-top:1px solid #eee';
        const t = document.createElement('span');
        const unitWarn = r.unit && r.unit !== p.unit ? ' ⚠ enhet ' + r.unit : '';
        const nm = document.createElement('div');
        nm.textContent = (i + 1) + '. ' + r.name + unitWarn;
        const pr = document.createElement('div');
        pr.style.cssText = 'font-weight:700;font-size:17px;line-height:1.3';
        pr.textContent = (r.price > 0 ? fmt(r.price) + ' kr' + '  ·  ' : '') + fmt(r.compare) + ' kr/' + (r.unit || 'enhet');
        t.append(nm, pr);
        const v = document.createElement('span');
        v.style.cssText = 'flex:none;text-align:right';
        v.innerHTML = unitWarn ? '' : verdict(p.sg, r.compare);
        row.append(t, v);
        list.appendChild(row);
      });
      // Spara billigaste träffen automatiskt så att sammanställningen fungerar.
      const input = box.querySelector(`[data-store="${id}"]`);
      if (!unitMismatch(top[0], p) && (force || !input.value)) {
        input.value = String(top[0].compare).replace('.', ',');
        update();
      }
    } catch (e) {
      list.textContent = 'Kunde inte hämta: ' + e.message + '. Använd "Öppna" och skriv in priset manuellt.';
    }
  }
  const LS_KEY = 'x-compare-v1';
  const loadData = () => { try { return JSON.parse(localStorage.getItem(LS_KEY)) || {}; } catch (e) { return {}; } };
  const saveData = d => { try { localStorage.setItem(LS_KEY, JSON.stringify(d)); } catch (e) {} };
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const num = s => parseFloat(String(s).replace(/\s/g, '').replace(',', '.'));

  function info(item) {
    const href = item.querySelector('a.thumb')?.getAttribute('href') || '';
    const key = decodeURIComponent(href.split('/produkt/')[1] || href);
    const name = (item.querySelector('.product-name')?.textContent || '').replace(/\s+/g, ' ').trim();
    const brand = (item.querySelector('.product-brand')?.textContent || '').replace(/\s+/g, ' ').trim();
    const jt = (item.querySelector('.price-per-kilo')?.textContent || '').replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
    const sg = parsePrice(jt);
    const unit = ((jt.match(/\/\s*(\S+)\s*$/) || [])[1] || 'kg').toLowerCase();
    return { key, name, brand, sg, unit };
  }

  function verdict(sg, v) {
    if (!(sg > 0) || !(v > 0)) return '';
    const cheaper = (v - sg) / v * 100;
    return cheaper >= 0
      ? '<b style="color:#2e7d32">Snabbgross ' + cheaper.toFixed(0) + '% billigare</b>'
      : '<b style="color:#b00020">Snabbgross ' + ((sg - v) / v * 100).toFixed(0) + '% dyrare</b>';
  }

  function closeModal() { document.getElementById('x-modal')?.remove(); }

  function modal(html) {
    closeModal();
    const ov = document.createElement('div');
    ov.id = 'x-modal';
    Object.assign(ov.style, { position: 'fixed', inset: 0, background: 'rgba(0,0,0,.5)', zIndex: 100000,
      display: 'flex', alignItems: 'center', justifyContent: 'center', font: '14px "Open Sans",sans-serif' });
    ov.onclick = e => { if (e.target === ov) closeModal(); };
    const box = document.createElement('div');
    Object.assign(box.style, { background: '#fff', color: '#111', padding: '20px', borderRadius: '8px',
      width: 'min(480px,92vw)', maxHeight: '85vh', overflow: 'auto' });
    box.innerHTML = html;
    ov.appendChild(box);
    document.body.appendChild(ov);
    return box;
  }

  function openCompare(item) {
    const p = info(item);
    const data = loadData();
    const cur = data[p.key] || {};
    const rows = STORES.map(s => `
      <div style="margin:12px 0">
        <div style="display:flex;justify-content:space-between;align-items:center">
          <b>${esc(s.name)}</b>
          <span>
            <button data-fetch="${s.id}" style="cursor:pointer;padding:3px 8px">Uppdatera</button>
            <a href="${esc(s.url(currentQuery(p)))}" data-open="${s.id}" target="_blank" rel="noopener" style="margin-left:6px">Öppna ↗</a>
          </span>
        </div>
        <div data-list="${s.id}" style="margin-top:6px;font-size:13px"></div>
        <div style="margin-top:6px">
          <input data-store="${s.id}" inputmode="decimal" placeholder="Jmf.pris kr/${esc(p.unit)}"
                 value="${cur[s.id] ?? ''}" style="width:150px;padding:6px;border:1px solid #999;border-radius:4px">
          <span data-res="${s.id}" style="margin-left:8px"></span>
        </div>
      </div>`).join('');
    const box = modal(`
      <div style="display:flex;justify-content:space-between"><b style="font-size:16px">Jämför pris</b>
        <button id="x-close" style="border:0;background:none;font-size:20px;cursor:pointer">×</button></div>
      <div style="margin:8px 0" id="x-title"></div>
      <label style="display:block;margin:6px 0;cursor:pointer"><input type="checkbox" id="x-brand" ${brandPref(p) ? 'checked' : ''}> Sök med varumärke (gäller bara den här varan)</label>
      <div style="margin:6px 0"><input id="x-query" value="${esc(currentQuery(p))}" placeholder="Söktext, tryck Enter"
        style="width:100%;box-sizing:border-box;padding:6px;border:1px solid #999;border-radius:4px"></div>
      <div style="font-size:17px">Snabbgross: <b>${p.sg > 0 ? p.sg.toFixed(2).replace('.', ',') : '?'} kr/${esc(p.unit)}</b></div>
      ${rows}
      <div style="color:#666;font-size:12px">Skriv in jämförpriset (kr per ${esc(p.unit)}) från hyllan eller butikens webbsida,
      så blir jämförelsen rättvis även när förpackningsstorlekarna skiljer sig. Sparas i din webbläsare.</div>`);
    box.querySelector('#x-title').textContent = (p.brand + ' ' + p.name).trim();
    box.querySelector('#x-close').onclick = closeModal;
    const update = () => {
      const d = loadData();
      const entry = { name: (p.brand + ' ' + p.name).trim(), sg: p.sg, unit: p.unit };
      STORES.forEach(s => {
        const v = num(box.querySelector(`[data-store="${s.id}"]`).value);
        if (v > 0) entry[s.id] = v;
        box.querySelector(`[data-res="${s.id}"]`).innerHTML = verdict(p.sg, v);
      });
      if (STORES.some(s => entry[s.id])) d[p.key] = entry; else delete d[p.key];
      saveData(d);
      refreshCounter();
      const btn = item.querySelector('.x-compare-btn');
      if (btn) btn.textContent = d[p.key] ? '⚖ ✓' : '⚖';
    };
    box.querySelectorAll('input[data-store]').forEach(i => i.addEventListener('input', update));
    const rerun = () => {
      STORES.forEach(s => {
        const a = box.querySelector(`[data-open="${s.id}"]`);
        if (a) a.href = s.url(currentQuery(p));
        fetchStore(box, s.id, p, update, true);
      });
    };
    box.querySelector('#x-brand').onchange = e => {
      setBrandPref(p, e.target.checked);
      setCustomQ(p, '');
      box.querySelector('#x-query').value = currentQuery(p);
      rerun();
    };
    box.querySelector('#x-query').addEventListener('keydown', ev => {
      if (ev.key !== 'Enter') return;
      const v = ev.target.value.trim();
      setCustomQ(p, v && v !== queryChain(p)[0] ? v : '');
      ev.target.value = currentQuery(p);
      rerun();
    });
    box.querySelectorAll('[data-fetch]').forEach(btn => {
      btn.onclick = () => fetchStore(box, btn.dataset.fetch, p, update, true);
      fetchStore(box, btn.dataset.fetch, p, update, false); // hämta automatiskt när fönstret öppnas
    });
    update();
  }

  function addCompareBtn(item) {
    if (item.querySelector('.x-compare-btn')) return;
    if (getComputedStyle(item).position === 'static') item.style.position = 'relative';
    const done = !!loadData()[info(item).key];
    const b = document.createElement('button');
    b.className = 'x-compare-btn';
    b.textContent = done ? '⚖ ✓' : '⚖';
    b.title = 'Jämför med ' + STORES.map(s => s.name).join(' och ');
    Object.assign(b.style, { position: 'absolute', top: '40px', right: '6px', zIndex: 6, cursor: 'pointer',
      background: '#fff', border: '1px solid #777', borderRadius: '14px', padding: '4px 8px', font: '700 13px sans-serif' });
    b.onclick = e => { e.preventDefault(); e.stopPropagation(); openCompare(item); };
    item.appendChild(b);
  }

  function openSummary() {
    const d = loadData();
    const list = Object.values(d).map(e => {
      const locals = STORES.map(s => e[s.id]).filter(v => v > 0);
      const best = Math.min(...locals);
      return { e, best, saving: e.sg > 0 ? (best - e.sg) / best * 100 : -Infinity };
    }).sort((a, b) => b.saving - a.saving);
    const rows = list.map(({ e, saving }) => `
      <tr><td style="padding:4px 6px">${esc(e.name)}</td>
      <td style="padding:4px 6px;white-space:nowrap">SG ${e.sg.toFixed(2).replace('.', ',')}</td>
      ${STORES.map(s => `<td style="padding:4px 6px;white-space:nowrap">${e[s.id] ? String(e[s.id]).replace('.', ',') : '–'}</td>`).join('')}
      <td style="padding:4px 6px;white-space:nowrap;color:${saving >= 0 ? '#2e7d32' : '#b00020'}"><b>${saving >= 0 ? '-' : '+'}${Math.abs(saving).toFixed(0)}%</b></td></tr>`).join('');
    const box = modal(`
      <div style="display:flex;justify-content:space-between"><b style="font-size:16px">Dina jämförelser</b>
        <button id="x-close" style="border:0;background:none;font-size:20px;cursor:pointer">×</button></div>
      ${list.length ? `<table style="width:100%;border-collapse:collapse;margin-top:8px">
        <tr style="text-align:left"><th style="padding:4px 6px">Vara</th><th>Snabbgross</th>${STORES.map(s => `<th>${esc(s.name.split(' ')[0])}</th>`).join('')}<th>Mot billigast</th></tr>
        ${rows}</table>
        <div style="color:#666;font-size:12px;margin-top:8px">Jämförpris kr/enhet. Grön = Snabbgross billigare än den billigaste lokala butiken.</div>`
        : '<p>Inga jämförelser ännu. Klicka på ⚖ på en produkt.</p>'}`);
    box.querySelector('#x-close').onclick = closeModal;
  }

  function refreshCounter() {
    const b = document.getElementById('x-summary-btn');
    if (b) b.textContent = 'Jämförelser (' + Object.keys(loadData()).length + ')';
  }

  function addSummaryButton() {
    if (document.getElementById('x-summary-btn')) return;
    const b = document.createElement('button');
    b.id = 'x-summary-btn';
    Object.assign(b.style, { position: 'fixed', bottom: '66px', right: '16px', zIndex: 99999, padding: '12px 16px',
      background: '#fff', color: '#111', border: '2px solid #111', borderRadius: '6px',
      font: '700 14px "Open Sans",sans-serif', cursor: 'pointer' });
    b.onclick = openSummary;
    document.body.appendChild(b);
    refreshCounter();
  }
  addSummaryButton();

  new MutationObserver(labelAll).observe(document.body, { childList: true, subtree: true });
  labelAll();
  addSortButton();
  loadAll();
})();