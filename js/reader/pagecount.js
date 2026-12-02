// 책 전체 쪽 번호(전자책 보기) — 2026-12-02 사용자 "특정 챕터 페이지뿐 아니라 문서의 전체 페이지 수도 옆에… 챕터는 괄호에".
// 쪽 수는 화면 크기·글자 크기·여백에 따라 달라서 모양마다 세어야 한다. 화면과 똑같이 짠 보이지 않는 칸(측정 칸)에 장(구획)을
// 하나씩 넣어 쪽을 세고, 쪽마다 첫 글자 위치를 적어 둔다 — 장(챕터)마다의 쪽 범위는 이것으로 찾는다(아래 쪽 정보 줄의 장 이름과 같은 기준).
//  - 책 CSS 는 화면 쪽과 섞이지 않게 범위 이름을 바꿔(.g-book → .g-mbook) 넣는다. 같은 문서 안이라 그대로 넣으면 장마다 다른 CSS 가 서로를 덮는다
//  - 그림이 다 들어온 뒤에 잰다(화면도 그림이 들어오면 다시 짠다). 전자책처럼 본 PDF 의 그림·표는 화면과 같은 자리 잡기를 따른다
//  - 화면을 막지 않게 장 하나·덩어리 하나마다 쉬어 가며 세고, 다 세면 이 기기에 보관한다(같은 모양이면 다음에 열 때 바로)
//  - 지금 보는 덩어리의 쪽 수가 센 것과 다르면(그림이 늦게 들어온 경우 등) 화면 것으로 고친다
import { h, sleep } from '../util.js';
import { fragmentFrom } from '../parse/common.js';
import { db } from '../db.js';
import { BUILD } from '../main.js';
import { applyWindow, windowsFor } from './window.js';
import { WINDOW_LIMIT, applyGeometry, viewsOf, firstOffsetOnPage, lowerBound } from './paged.js';

const VERSION = 1; // 세는 방법이 바뀌면 올린다(보관한 것을 버린다)
const KEEP = 4; // 문서마다 보관하는 모양 수(휴대폰 가로·세로, 글자 크기 등)
const blank = (w, ht) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${ht}"></svg>`)}`;
const idle = () => new Promise((res) => (globalThis.requestIdleCallback ? requestIdleCallback(() => res(), { timeout: 800 }) : setTimeout(res, 30)));
const scopeCss = (css) => css.replace(/\.g-book(?![\w-])/g, '.g-mbook');
const cacheId = (docId) => `pages:${docId}`;

export class PageCounter {
  constructor(reader, view) {
    this.r = reader;
    this.view = view;
    this.table = null; // { key, secs: [[덩어리별 쪽 수…]…], starts: [쪽마다 첫 글자의 책 전체 위치…], base, total }
    this.pending = ''; // 지금 세는(보관본을 찾는) 모양
    this.failed = ''; // 세다 실패한 모양 — 같은 모양으로는 다시 세지 않는다(화면을 짤 때마다 되풀이하지 않게)
    this.run = 0;
    this.timer = null;
    this.saveTimer = null;
  }

  // 화면을 새로 짰다 — 모양이 바뀌었으면 옛 표는 바로 내려놓고(옛 모양의 표로 번호를 매기거나 화면 것으로 고치면 두 모양이 섞인다 —
  // 2026-12-02 글자 크기를 바꾼 직후 387쪽 표가 438쪽으로 섞였다), 조금 기다렸다가(창 크기를 끄는 동안 여러 번 온다) 보관본을 찾거나 다시 센다
  schedule(delay = 900) {
    if (this.table && this.table.key !== this.layoutKey()) this.table = null;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.start(), delay);
  }

  stop() {
    clearTimeout(this.timer);
    clearTimeout(this.saveTimer);
    this.run++;
    this.pending = '';
    this.box?.remove();
    this.box = null;
  }

  // 쪽 수를 바꾸는 것 전부: 화면 칸 크기·여백·펼침, 읽기 설정, 책 내용(띄어쓰기 고침·글자 인식 포함), 앱 판(CSS)
  layoutKey() {
    const v = this.view;
    const g = v.geo;
    const st = this.r.settings;
    const book = v.book;
    return JSON.stringify([VERSION, BUILD, this.r.doc.fileHash || this.r.doc.id, this.r.fixSigNow || '', book.sections.length, book.chars,
      g.W, g.H, g.spread, g.m, g.mt, g.mb, v.content.clientHeight, globalThis.devicePixelRatio || 1,
      st.fontSize, st.lineHeight, st.margin, st.maxWidth, st.typeface, st.align, st.keepAll, st.hyphens, st.paraGap, st.indent, st.bookStyle]);
  }

  async start() {
    const v = this.view;
    if (!this.r.alive || !v.el?.isConnected || !v.geo || !v.book?.sections?.length) return;
    const key = this.layoutKey();
    if (this.table?.key === key || this.pending === key || this.failed === key) return;
    this.pending = key;
    const run = ++this.run;
    if (this.table) {
      this.table = null;
      this.r.updateFooter();
    }
    const saved = await loadCounts(this.r.doc.id, key);
    if (run !== this.run) return;
    let t = saved;
    if (!t) {
      t = await this.count(run).catch((e) => { console.warn('쪽 세기 실패', e); return null; });
      if (run !== this.run) return;
      if (!t) {
        this.pending = '';
        this.failed = key;
        return;
      }
      t.key = key;
      saveCounts(this.r.doc.id, t);
    }
    this.pending = '';
    buildBase(t);
    this.table = t;
    this.r.updateFooter();
  }

  // 측정 칸: 화면 쪽 보기와 같은 자리·같은 모양(보이지도, 눌리지도 않는다)
  ensureBox(g) {
    if (!this.box?.isConnected) {
      this.box = h('div', { class: 'paged pg-measure', 'aria-hidden': 'true' });
      this.styleEl = h('style');
      this.vp = h('div', { class: 'pg-vp' });
      this.content = h('div', { class: 'pg-content g-mbook g-text' });
      this.vp.append(this.content);
      this.box.append(this.styleEl, this.vp);
      this.view.el.after(this.box);
      this.css = null;
    }
    applyGeometry(this.vp, this.content, g);
  }

  async count(run) {
    const v = this.view;
    const book = v.book;
    const g = { ...v.geo };
    if (document.fonts && document.fonts.status !== 'loaded') await document.fonts.ready;
    const secs = [];
    const starts = [];
    let ref = this.r.bodyRef; // 본문 문단 기준값 — 화면 것을 바꾸지 않게 따로 이어 간다
    for (let s = 0; s < book.sections.length; s++) {
      await idle();
      if (run !== this.run || !this.r.alive) return null;
      this.ensureBox(g);
      const sec = book.sections[s];
      const body = h('div', { class: `g-body ${sec.bodyClass || ''}`.trim(), lang: sec.lang || book.lang || null });
      body.append(fragmentFrom(sec.html));
      body.append(h('span', { class: 'pg-end', 'data-gui': '' }));
      const css = this.r.settings.bookStyle ? scopeCss(this.r.bookCss(sec.styles || [])) : '';
      if (css !== this.css) {
        this.styleEl.textContent = css;
        this.css = css;
      }
      this.content.replaceChildren(body);
      const keep = this.r.bodyRef;
      this.r.bodyRef = ref;
      try {
        this.r.markBodyParas(body);
      } finally {
        ref = this.r.bodyRef;
        this.r.bodyRef = keep;
      }
      await this.loadImages(body);
      if (run !== this.run) return null;
      this.fitTables(body);
      const wins = windowsFor(body, WINDOW_LIMIT);
      const counts = [];
      for (const w of wins) {
        if (wins.length > 1) {
          applyWindow(body, w.from, w.to);
          await idle();
          if (run !== this.run) return null;
        }
        const n = viewsOf(this.content, g);
        const left = this.content.getBoundingClientRect().left;
        const pageOf = (rc) => Math.floor((rc.left - left + 2) / g.W);
        for (let p = 0; p < n; p++) starts.push(sec.start + firstOffsetOnPage(body, w, p, pageOf));
        counts.push(n);
      }
      secs.push(counts);
    }
    this.content.replaceChildren();
    return { secs, starts };
  }

  // 그림 — 화면과 같은 크기가 되게 넣고 다 들어올 때까지 기다린다(reader attachResources 와 같은 갈래)
  async loadImages(body) {
    const r = this.r;
    const pdfFigs = r.figures && !r.isPdf ? r.figures : null;
    const waits = [];
    for (const img of body.querySelectorAll('img[data-g-src]')) {
      const key = img.getAttribute('data-g-src');
      let url;
      if (pdfFigs) {
        if (!pdfFigs.figs?.[key]) { img.classList.add('g-img-missing'); continue; }
        url = pdfFigs.urls.get(key);
        if (!url) {
          url = blank(img.getAttribute('width') || 4, img.getAttribute('height') || 3);
          img.classList.add('g-fig-wait');
        }
      } else {
        url = r.res.urls.get(key);
        if (!url) { img.classList.add('g-img-missing'); continue; }
      }
      img.loading = 'eager'; // 책의 '늦게 불러오기'(loading=lazy)는 보이지 않는 칸에선 영영 안 불러온다
      img.src = url;
      if (!img.complete) {
        waits.push(new Promise((res) => {
          img.addEventListener('load', res, { once: true });
          img.addEventListener('error', res, { once: true });
        }));
      }
    }
    if (waits.length) await Promise.race([Promise.all(waits), sleep(5000)]);
  }

  // 전자책처럼 본 PDF 의 표: 화면 폭에 맞춘다(pdffigs.js fitTable 과 같다 — 그림으로 바꾸는 표는 자리만)
  fitTables(body) {
    const f = this.r.figures;
    if (!f || this.r.isPdf) return;
    for (const wrap of body.querySelectorAll('.g-table[data-fig]:not(.g-table-fixed)')) {
      const table = wrap.querySelector(':scope > table');
      if (!table) continue;
      const avail = wrap.clientWidth;
      if (!avail || table.offsetWidth <= avail + 1) continue;
      let fit = false;
      for (const size of [0.78, 0.7, 0.62, 0.56]) {
        table.style.fontSize = `${size}em`;
        if (table.offsetWidth <= avail + 1) { fit = true; break; }
      }
      if (fit) continue;
      table.style.fontSize = '';
      const fig = f.figs?.[wrap.dataset.fig];
      if (!fig) continue;
      wrap.classList.add('g-table-img');
      const w = Math.round((fig.x1 - fig.x0) * 1.6);
      const ht = Math.round((fig.y1 - fig.y0) * 1.6);
      wrap.prepend(h('img', { 'data-gui': '', alt: '', width: String(w), height: String(ht), src: f.urls.get(wrap.dataset.fig) || blank(w, ht) }));
    }
  }

  // 지금 쪽의 책 전체 쪽 번호와, chapter(장)가 있으면 그 장 안의 쪽 번호 — 다 세기 전이면 null.
  // 장의 쪽 = 첫 글자가 그 장 안에 있는 쪽(아래 정보 줄의 장 이름도 지금 쪽 첫 글자로 정한다)
  info(chapter) {
    const t = this.table;
    const v = this.view;
    if (!t || v.s < 0) return null;
    if (t.key !== this.layoutKey()) return null; // 모양이 바뀌었는데 아직 다시 세기 전 — 옛 표로 번호를 매기거나 고치지 않는다
    const row = t.secs[v.s];
    if (!row || row.length !== v.wins.length || row[v.wi] == null) return null;
    // 그림이 다 들어왔고 그 뒤에 화면을 다시 짰을 때만(들어온 직후엔 화면 쪽 수가 아직 옛것 — 실제 책에서 420쪽을 416쪽으로 잘못 고쳤다)
    if (row[v.wi] !== v.views && imagesReady(v.roots.get(v.s)) && !(v.imgAt > v.layoutAt)) this.patchLive();
    const n = t.secs[v.s][v.wi];
    const gi = t.base[v.s][v.wi] + Math.min(v.page, n - 1);
    const out = { page: gi + 1, pages: t.total };
    if (chapter) {
      const a = lowerBound(t.starts, chapter.start);
      const cpages = Math.max(1, lowerBound(t.starts, chapter.end) - a);
      out.cpages = cpages;
      out.cpage = Math.max(1, Math.min(cpages, gi - a + 1));
    }
    return out;
  }

  // 화면에 그려진 덩어리의 쪽 수가 센 것과 다르다 — 화면이 맞다(사용자가 보는 것). 그 덩어리 몫만 화면 것으로 바꾼다
  patchLive() {
    const t = this.table;
    const v = this.view;
    const body = v.roots.get(v.s);
    const sec = v.book.sections[v.s];
    if (!body || !sec) return;
    const w = v.wins[v.wi];
    const fresh = [];
    for (let p = 0; p < v.views; p++) fresh.push(sec.start + firstOffsetOnPage(body, w, p, (rc) => v.pageOfRect(rc)));
    t.starts.splice(t.base[v.s][v.wi], t.secs[v.s][v.wi], ...fresh);
    t.secs[v.s][v.wi] = v.views;
    buildBase(t);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => saveCounts(this.r.doc.id, t), 2000);
  }
}

function buildBase(t) {
  t.base = [];
  let n = 0;
  for (const row of t.secs) {
    const b = [];
    for (const c of row) { b.push(n); n += c; }
    t.base.push(b);
  }
  t.total = n;
}

function imagesReady(body) {
  if (!body) return false;
  for (const img of body.querySelectorAll('img')) if (!img.complete) return false;
  return true;
}

async function loadCounts(docId, key) {
  try {
    const row = await db.get('cache', cacheId(docId));
    const hit = row?.entries?.find((e) => e.key === key);
    return hit ? { key, secs: hit.secs, starts: hit.starts } : null;
  } catch {
    return null;
  }
}

async function saveCounts(docId, t) {
  try {
    const row = await db.get('cache', cacheId(docId));
    const entries = (row?.entries || []).filter((e) => e.key !== t.key);
    entries.unshift({ key: t.key, secs: t.secs, starts: t.starts, at: Date.now() });
    await db.put('cache', { docId: cacheId(docId), entries: entries.slice(0, KEEP) });
  } catch {
    /* 보관하지 못하면 다음에 열 때 다시 센다 */
  }
}
