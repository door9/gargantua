// 전자책 보기 — 쪽 단위로 넘겨 읽기. 책의 원래 CSS를 살리고, 넓은 화면에서는 두 쪽 펼침.
import { h, debounce, sleep } from '../util.js';
import { rangeFromOffsets, textIndex, visibleRangeAt } from '../text.js';
import { fragmentFrom } from '../parse/common.js';
import { applyWindow, windowsFor } from './window.js';

export const WINDOW_LIMIT = 70000;

export class PagedView {
  constructor(reader) {
    this.r = reader;
    this.book = reader.book;
    this.kind = 'paged';
    this.roots = new Map();
    this.s = -1;
    this.page = 0;
    this.views = 1;
    this.wins = [{ from: 0, to: 0 }];
    this.wi = 0;
    this.W = 0;
    this.lastLoc = null;
    this.swipedAt = 0;
  }

  mount(host) {
    this.el = h('div', { class: 'paged' });
    this.styleEl = h('style');
    this.vp = h('div', { class: 'pg-vp' });
    this.content = h('div', { class: 'pg-content g-book g-text' });
    this.vp.append(this.content);
    this.el.append(this.styleEl, this.vp);
    host.append(this.el);
    this.bindGestures();
    this.ro = new ResizeObserver(debounce(() => this.relayout(), 120));
    this.ro.observe(this.el);
    this.onImg = debounce(() => this.relayout(), 160);
  }

  destroy() {
    this.dead = true;
    this.counter?.stop();
    this.ro?.disconnect();
    this.r.unitsCleared();
    this.el?.remove();
  }

  bindGestures() {
    let ptr = null;
    this.el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      ptr = { id: e.pointerId, x: e.clientX, y: e.clientY, t: Date.now() };
    });
    this.el.addEventListener('pointerup', (e) => {
      const p = ptr;
      ptr = null;
      if (!p || p.id !== e.pointerId) return;
      const dx = e.clientX - p.x;
      const dy = e.clientY - p.y;
      const sel = getSelection();
      if (sel && !sel.isCollapsed && sel.toString().trim()) return;
      // 손가락으로 고르는 중·고른 글이 있을 때 끈 것은 쪽 넘기기가 아니다(touchsel.js)
      if (this.r.tsel?.engaged()) return;
      if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.3 && Date.now() - p.t < 900) {
        this.swipedAt = Date.now();
        if (dx < 0) this.next(); else this.prev();
      }
    });
    this.el.addEventListener('pointercancel', () => { ptr = null; });
    let wheelAt = 0;
    this.el.addEventListener('wheel', (e) => {
      if (e.ctrlKey) return;
      e.preventDefault();
      const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
      if (Math.abs(d) < 4 || Date.now() - wheelAt < 320) return;
      wheelAt = Date.now();
      if (d > 0) this.next(); else this.prev();
    }, { passive: false });
  }

  // 화면 좌우를 누르면 넘기기, 가운데는 메뉴
  onTap(e) {
    if (Date.now() - this.swipedAt < 400) return true;
    const rect = this.el.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    if (x < 0.28) { this.prev(); return true; }
    if (x > 0.72) { this.next(); return true; }
    return false;
  }

  geometry() {
    const st = this.r.settings;
    const W = this.el.clientWidth;
    const H = this.el.clientHeight;
    const spread = st.spread === 'off' ? false : st.spread === 'on' ? W >= 640 : (W >= 900 && W > H * 1.05);
    const m = Math.round(Math.max(14, Math.min(st.margin, W * 0.08)) + (spread ? 18 : 0));
    // 위아래 여백은 조금만 — 위는 메뉴 띠가, 아래는 화면 끝(휴대폰)·아래 띠(넓은 화면)가 이미 글과 떼어 준다.
    // 예전엔 화면 높이의 4.5%(18~44px)를 위아래로 똑같이 비워 휴대폰에서 한 쪽에 한두 줄이 덜 들어갔다(2026-10-30 사용자 지적).
    // 휴대폰은 본문이 화면 끝까지라 아래에 제스처 막대 자리(--pg-safe-b)가 더해진다. 쪽 번호는 휴대폰에선 위쪽 접힌 띠에 둔다(reader.css)
    const wide = innerWidth >= 900;
    const mt = wide ? 14 : 4;
    const mb = wide ? 12 : 6;
    return { W, H, spread, m, mt, mb };
  }

  async showSection(s, { o = null, atEnd = false, keepWindow = false } = {}) {
    s = Math.max(0, Math.min(this.book.sections.length - 1, s));
    const sec = this.book.sections[s];
    this.r.unitsCleared();
    this.roots.clear();
    const body = h('div', { class: `g-body ${sec.bodyClass || ''}`.trim(), lang: sec.lang || this.book.lang || null });
    body.append(fragmentFrom(sec.html));
    body.append(h('span', { class: 'pg-end', 'data-gui': '' }));
    this.content.replaceChildren(body);
    this.styleEl.textContent = this.r.settings.bookStyle ? this.r.bookCss(sec.styles || []) : '';
    this.s = s;
    this.roots.set(s, body);
    this.r.attachResources(body, () => { this.imgAt = performance.now(); this.onImg(); });
    // 아주 긴 장은 몇 덩어리로 나눠 넘긴다
    this.wins = windowsFor(body, WINDOW_LIMIT);
    if (!keepWindow) {
      if (o != null) {
        const wi = this.wins.findIndex((w) => o >= w.from && o < w.to);
        this.wi = wi < 0 ? this.wins.length - 1 : wi;
      } else this.wi = atEnd ? this.wins.length - 1 : 0;
    }
    this.applyWin();
    this.r.unitsRendered([s]);
    this.layout();
    if (o != null) this.page = this.pageOfOffset(o);
    else this.page = atEnd ? this.views - 1 : 0;
    this.setPage(this.page, { instant: true });
    this.anchorLoc = o != null ? { s, o } : null; // 쪽을 맞춘 뒤에(setPage 가 넘길 때 기준점을 비운다)
    this.anchorShift = 0;
    // 글꼴·그림이 늦게 오면 다시 잰다
    if (document.fonts?.status !== 'loaded') document.fonts.ready.then(() => this.relayout());
    this.counter?.schedule();
  }

  applyWin() {
    const body = this.roots.get(this.s);
    if (!body) return;
    const w = this.wins[this.wi] || this.wins[0];
    if (this.wins.length > 1) applyWindow(body, w.from, w.to);
  }

  layout() {
    this.layoutAt = performance.now(); // 그림이 들어온 뒤 다시 짰는지(imgAt 보다 뒤인지) — 책 전체 쪽 세기가 화면 쪽 수를 믿어도 되는지 본다
    const g = this.geometry();
    this.W = g.W;
    this.geo = g;
    this.el.classList.toggle('spread', g.spread);
    applyGeometry(this.vp, this.content, g);
    const cs = this.content.style;
    cs.transition = 'none';
    cs.transform = 'translateX(0)';
    this.views = viewsOf(this.content, g);
    if (this.page >= this.views) this.page = this.views - 1;
  }

  // loc: 바뀌기 전 위치(없으면 마지막으로 읽던 자리). 배치가 바뀐 뒤에 재면 엉뚱한 자리가 나온다
  relayout(loc = null) {
    if (this.s < 0) return;
    const target = loc || this.anchorLoc || this.currentLoc();
    // 글자 없는 쪽(그림만 있는 쪽)의 기준 글자는 다음 쪽 첫 글자다 — 몇 쪽 앞이었는지(shift)를 함께 써서, 다시 짠 뒤에도
    // 그 사이가 여전히 글자 없는 쪽이면 그 쪽에 머문다. 안 그러면 장 첫 그림 쪽에서 그림이 들어오자마자(0.16초 뒤) 다음 쪽으로
    // 저절로 넘어갔다(2026-12-02 그림 많은 실제 EPUB, 책 전체 쪽 번호가 2씩 뛰어 보임)
    const shift = target === this.anchorLoc ? this.anchorShift || 0 : loc ? 0 : this.shiftOf(target);
    let kept = 0;
    this.layout();
    if (target && target.s === this.s) {
      const w = this.wins[this.wi];
      if (w && this.wins.length > 1 && (target.o < w.from || target.o >= w.to)) {
        const wi = this.wins.findIndex((x) => target.o >= x.from && target.o < x.to);
        if (wi >= 0) { this.wi = wi; this.applyWin(); this.layout(); }
      }
      this.page = this.pageOfOffset(target.o);
      if (shift && this.page >= shift && this.firstOffsetOn(this.page - shift) === target.o) {
        this.page -= shift;
        kept = shift;
      }
    }
    this.setPage(this.page, { instant: true, silent: true });
    if (target) {
      this.anchorLoc = target;
      this.anchorShift = kept;
    }
    this.counter?.schedule(); // 모양이 바뀌었으면 옛 표를 먼저 내려놓는다(아래 쪽 번호가 옛 표로 매겨지지 않게)
    this.r.updateFooter?.(); // 다시 짜서 쪽이 바뀌었으면 쪽 번호도(조용히 넘기므로 onLocate 가 안 불린다)
  }

  // loc 의 글자가 지금 쪽보다 몇 쪽 뒤에 있는지(지금 쪽이 글자 없는 쪽이면 1 이상)
  shiftOf(loc) {
    return loc && loc.s === this.s ? Math.max(0, this.pageOfOffset(loc.o) - this.page) : 0;
  }

  firstOffsetOn(page) {
    const body = this.roots.get(this.s);
    return body ? firstOffsetOnPage(body, this.wins[this.wi], page, (r) => this.pageOfRect(r)) : null;
  }

  setPage(p, { instant = false, silent = false } = {}) {
    this.page = Math.max(0, Math.min(this.views - 1, p));
    const cs = this.content.style;
    cs.transition = !instant && this.r.settings.pageAnim ? 'transform .22s ease' : 'none';
    cs.transform = `translateX(${-this.page * this.W}px)`;
    if (!silent) {
      // 넘기는 동안엔 옛 쪽 자리를 기준으로 삼지 않는다 — 넘긴 직후(애니메이션 0.24초 안) 그림이 들어와 다시 짜면(relayout)
      // 옛 쪽 자리로 되돌아가 넘김이 취소됐다(2026-12-02 책 전체 쪽 번호 시험에서 발견). 비워 두면 다시 짤 때 지금 쪽에서 잰다
      this.anchorLoc = null;
      const after = () => {
        if (this.dead) return; // 넘기는 사이 보기를 바꿨다
        const loc = this.currentLoc();
        if (loc) {
          // 쪽을 맞춘 쪽(showSection)이 정확한 기준점을 이미 정했으면 그대로 둔다 — 쪽 첫 글자로 바꾸면 글꼴이 늦게 와 다시 짤 때 한 쪽 앞이 보였다
          if (!this.anchorLoc) {
            this.anchorLoc = loc;
            this.anchorShift = this.shiftOf(loc);
          }
          this.r.onLocate(loc, { atEnd: this.isLastPage() });
        }
      };
      if (!instant && this.r.settings.pageAnim) setTimeout(after, 240); else setTimeout(after, 0);
    }
  }

  isLastPage() {
    return this.s === this.book.sections.length - 1 && this.page >= this.views - 1 && this.wi >= this.wins.length - 1;
  }

  next() {
    if (this.page < this.views - 1) { this.setPage(this.page + 1); return true; }
    if (this.wi < this.wins.length - 1) {
      this.wi++;
      this.applyWin();
      this.layout();
      this.setPage(0, { instant: true });
      return true;
    }
    if (this.s < this.book.sections.length - 1) {
      this.showSection(this.s + 1).then(() => this.r.onLocate(this.currentLoc(), {}));
      return true;
    }
    this.r.onReachEnd?.();
    return false;
  }

  prev() {
    if (this.page > 0) { this.setPage(this.page - 1); return true; }
    if (this.wi > 0) {
      this.wi--;
      this.applyWin();
      this.layout();
      this.setPage(this.views - 1, { instant: true });
      return true;
    }
    if (this.s > 0) {
      this.showSection(this.s - 1, { atEnd: true }).then(() => this.r.onLocate(this.currentLoc(), {}));
      return true;
    }
    return false;
  }

  // 글자 상자가 몇 번째 쪽에 있는지(본문 상자의 왼쪽 끝은 넘긴 만큼 이미 옮겨져 있다)
  pageOfRect(rect) {
    const base = this.content.getBoundingClientRect().left;
    return Math.floor((rect.left - base + 2) / this.W);
  }

  pageOfOffset(o) {
    const body = this.roots.get(this.s);
    if (!body) return 0;
    const idx = textIndex(body);
    if (!idx.length) return 0;
    const w = this.wins[this.wi];
    const at = Math.max(w ? w.from : 0, Math.min(o, idx.length - 1));
    const range = visibleRangeAt(body, at);
    const rect = range && firstRect(range);
    if (!rect) return 0;
    return Math.max(0, Math.min(this.views - 1, this.pageOfRect(rect)));
  }

  // 지금 쪽의 첫 글자 위치
  currentLoc() {
    const body = this.roots.get(this.s);
    if (!body) return this.lastLoc;
    const o = firstOffsetOnPage(body, this.wins[this.wi], this.page, (r) => this.pageOfRect(r));
    return (this.lastLoc = { s: this.s, o });
  }

  rangeAt(s, start, end) {
    const body = this.roots.get(s);
    if (!body) return null;
    return rangeFromOffsets(body, start, end);
  }

  // 기록된 자리(s, o)가 지금 보이는 쪽(넓은 화면은 펼침) 안에 있나 — 읽던 자리를 다시 쓸지(reader savePosition)·
  // 책갈피 단추를 켤지(bookmarkHere) 볼 때. 그림만 있는 쪽의 자리는 다음 쪽 첫 글자로 적히므로 '지금 쪽 자리'와 같아도 보인다고 본다
  shows(loc) {
    if (!loc || loc.s !== this.s || !Number.isInteger(loc.o) || !this.roots.get(this.s) || !this.contains(loc)) return false;
    if (this.pageOfOffset(loc.o) === this.page) return true;
    const cur = this.currentLoc();
    return !!cur && cur.s === loc.s && cur.o === loc.o;
  }

  contains(loc) {
    if (loc.s !== this.s) return false;
    const w = this.wins[this.wi];
    return !w || (loc.o >= w.from && loc.o < Math.max(w.to, w.from + 1)) || this.wins.length === 1;
  }

  async goTo(loc) {
    if (loc.s !== this.s || !this.contains(loc)) {
      await this.showSection(loc.s, { o: loc.o });
    } else {
      this.page = this.pageOfOffset(loc.o);
      this.setPage(this.page, { instant: true, silent: true });
    }
    await sleep(0);
    this.lastLoc = { s: loc.s, o: loc.o };
    this.anchorLoc = { s: loc.s, o: loc.o };
    this.anchorShift = 0;
    return true;
  }

  scrollRangeIntoView(range) {
    const rect = firstRect(range);
    if (!rect) return;
    const p = this.pageOfRect(rect);
    if (p !== this.page) this.setPage(p, { instant: true });
  }

  scrollByPage(dir) {
    if (dir > 0) this.next(); else this.prev();
  }

  pageInfo() {
    return { page: this.page + 1, pages: this.views, win: this.wi + 1, wins: this.wins.length };
  }
}

// 쪽 모양 맞추기·쪽 수 세기·쪽 첫 글자 찾기 — 화면과 책 전체 쪽 세기(pagecount.js 측정 칸)가 같이 쓴다
export function applyGeometry(vp, content, g) {
  const cs = content.style;
  vp.style.padding = `${g.mt}px ${g.m}px calc(${g.mb}px + var(--pg-safe-b, 0px)) ${g.m}px`;
  const ch = `max(120px, calc(${g.H - g.mt - g.mb}px - var(--pg-safe-b, 0px)))`;
  cs.height = ch;
  cs.columnCount = g.spread ? '2' : '1';
  cs.columnGap = `${g.m * 2}px`;
  cs.setProperty('--pg-h', ch);
}

// 본문 상자가 몇 쪽인지(넘기지 않은 상태 — 상자를 옮기지 않았을 때 잰다)
export function viewsOf(content, g) {
  const end = content.querySelector('.pg-end');
  const base = content.getBoundingClientRect().left;
  let extent = content.scrollWidth + g.m * 2;
  if (end) {
    const r = end.getBoundingClientRect();
    extent = Math.max(extent, r.right - base + g.m * 2 - 1);
  }
  return Math.max(1, Math.ceil((extent - 2) / g.W));
}

// page 쪽의 첫 글자 위치(그 쪽에서 시작하는 글이 없으면 다음 글의 위치). w: 보이는 덩어리 {from, to}, pageOfRect: 글자 상자 → 쪽 번호
export function firstOffsetOnPage(body, w, page, pageOfRect) {
  const idx = textIndex(body);
  if (!idx.length) return 0;
  w = w || { from: 0, to: idx.length };
  // 창 안 글자 칸 범위
  let lo = lowerBound(idx.starts, w.from);
  if (lo > 0 && idx.starts[lo] > w.from) lo--;
  let hi = lowerBound(idx.starts, w.to);
  if (hi <= lo) hi = Math.min(idx.nodes.length, lo + 1);
  const pageOfNode = (i) => {
    for (let k = i; k < Math.min(hi, i + 40); k++) {
      const r = firstRect(rangeOfNode(idx.nodes[k]));
      if (r) return { page: pageOfRect(r), k };
    }
    return { page: Infinity, k: i };
  };
  let a = lo;
  let b = hi;
  while (a < b) {
    const mid = (a + b) >> 1;
    const { page: p } = pageOfNode(mid);
    if (p < page) a = mid + 1; else b = mid;
  }
  // a: 이 쪽(또는 뒤)에서 시작하는 첫 칸. 바로 앞 칸이 이 쪽까지 이어질 수 있다
  // 화면에 안 그려지는 칸(문단 사이 줄바꿈)은 건너뛴다 — 뒤로는 이 쪽 첫 글 칸까지, 앞으로는 이 쪽까지 이어질 수 있는 앞 글 칸까지
  // (앞쪽을 줄바꿈 칸에서 멈추면 앞 문단이 이 쪽으로 이어진 줄을 놓쳐 '이 쪽 첫 글자'가 다음 문단 첫 글자로 잡혔다 — 2026-11-22)
  const invisible = (k) => !firstRect(rangeOfNode(idx.nodes[k]));
  while (a < hi - 1 && invisible(a)) a++;
  let o;
  let prevIdx = a - 1;
  while (prevIdx > lo && prevIdx > 0 && invisible(prevIdx)) prevIdx--;
  if (prevIdx >= lo && prevIdx >= 0) {
    const node = idx.nodes[prevIdx];
    const ch = firstCharOnPage(node, page, pageOfRect);
    if (ch != null) o = idx.starts[prevIdx] + ch;
  }
  if (o == null) o = a < idx.nodes.length ? idx.starts[a] : idx.length;
  return Math.max(w.from, Math.min(o, w.to));
}

export function lowerBound(arr, v) {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1; else hi = mid;
  }
  return lo;
}

function rangeOfNode(node) {
  const r = document.createRange();
  r.setStart(node, 0);
  r.setEnd(node, Math.min(node.data.length, 1));
  return r;
}

function firstRect(range) {
  const rects = range.getClientRects();
  for (const r of rects) if (r.width || r.height) return r;
  const b = range.getBoundingClientRect();
  return b.width || b.height ? b : null;
}

// 글자 칸이 쪽을 넘어갈 때, 이 쪽에 처음 나오는 글자
function firstCharOnPage(node, page, pageOf) {
  const len = node.data.length;
  if (!len) return null;
  const r = document.createRange();
  const pageAt = (i) => {
    r.setStart(node, i);
    r.setEnd(node, Math.min(len, i + 1));
    const rect = firstRect(r);
    return rect ? pageOf(rect) : null;
  };
  const last = pageAt(len - 1);
  if (last == null || last < page) return null;
  let lo = 0;
  let hi = len - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    const p = pageAt(mid);
    if (p == null || p < page) lo = mid + 1; else hi = mid;
  }
  return pageAt(lo) === page ? lo : null;
}
