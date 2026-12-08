// 줄글 보기 — 위아래로 이어 읽기(안드로이드 앱과 같은 방식). 전체·장별·무작위 모두 여기서 그린다.
import { h, throttle, sleep } from '../util.js';
import { rangeFromOffsets, offsetOfBoundary, caretFromPoint, textIndex, visibleRangeAt } from '../text.js';
import { fragmentFrom } from '../parse/common.js';
import { fromGlobal } from './chapters.js';
import { applyWindow } from './window.js';

export class FlowView {
  constructor(reader) {
    this.r = reader;
    this.book = reader.book;
    this.kind = 'flow';
    this.roots = new Map();
    this.win = null;
    this.lastLoc = null;
    this.lastTop = 0;
  }

  mount(host) {
    this.el = h('div', { class: 'flow-scroll', tabindex: '-1' });
    this.article = h('article', { class: 'flow g-text' });
    this.el.append(this.article);
    host.append(this.el);
    this.onScroll = throttle(() => this.handleScroll(), 140);
    this.el.addEventListener('scroll', this.onScroll, { passive: true });
  }

  destroy() {
    this.dead = true; // 늦게 오는 스크롤 처리(throttle 의 뒤늦은 한 번)가 없어진 보기로 자리를 알리지 않게
    this.el?.removeEventListener('scroll', this.onScroll);
    this.r.unitsCleared();
    this.el?.remove();
  }

  // win: {from, to, end: 'chapter'|'doc', next: bool} 또는 null(전체)
  render(win = null) {
    this.r.unitsCleared();
    this.win = win;
    this.roots.clear();
    this.article.textContent = '';
    const book = this.book;
    const from = win ? win.from : 0;
    const to = win ? win.to : book.chars;
    let sFrom = 0;
    let sTo = book.sections.length - 1;
    if (win) {
      sFrom = firstSectionAt(book, from);
      sTo = fromGlobal(book, Math.max(from, to - 1)).s;
      if (to >= book.chars) sTo = book.sections.length - 1;
    }
    const pending = [];
    const frag = document.createDocumentFragment();
    const est = this.estimator();
    for (let s = sFrom; s <= sTo; s++) {
      const sec = book.sections[s];
      const wrap = h('section', { class: 'g-sec', 'data-s': String(s) });
      const body = h('div', { class: 'g-body', lang: sec.lang || book.lang || null });
      body.append(fragmentFrom(sec.html));
      wrap.append(body);
      if (sec.chars > 2000) wrap.style.containIntrinsicSize = `auto ${Math.round(est(sec.chars))}px`;
      frag.append(wrap);
      this.roots.set(s, body);
      if (win) {
        const a = Math.max(0, from - sec.start);
        const b = Math.min(sec.chars, to - sec.start);
        if (a > 0 || b < sec.chars) pending.push([body, a, b]);
      }
    }
    this.article.append(frag);
    for (const [body, a, b] of pending) applyWindow(body, a, b);
    this.r.attachResources(this.article);
    this.article.append(this.r.endMarker(win));
    this.r.unitsRendered([...this.roots.keys()]);
  }

  estimator() {
    const st = this.r.settings;
    const width = Math.min(st.maxWidth, Math.max(240, (this.el.clientWidth || innerWidth) - st.margin * 2));
    const fs = st.fontSize;
    const cjk = !(this.book.lang || 'ko').startsWith('en');
    const cpl = Math.max(10, width / (fs * (cjk ? 1.0 : 0.52)));
    const lineH = fs * st.lineHeight;
    return (chars) => (chars / cpl) * lineH * 1.12;
  }

  handleScroll() {
    // 보기를 바꾼 직후 뒤늦게 온 한 번 — 떼어 낸 상자는 높이가 0이라 '맨 끝'으로 읽혀, 90% 넘게 읽은 책이 '다 읽음'으로 찍혔다
    if (this.dead) return;
    // 자리로 가는 중(goTo가 글이 다 그려질 때까지 세 번 맞춘다)의 스크롤은 읽은 것이 아니다 —
    // 덜 그려진 순간의 엉뚱한 자리가 '읽던 자리'로 저장됐다
    if (this.settling) { this.lastTop = this.el.scrollTop; return; }
    const top = this.el.scrollTop;
    const dir = top > this.lastTop + 3 ? 'down' : top < this.lastTop - 3 ? 'up' : null;
    this.lastTop = top;
    const loc = this.currentLoc();
    if (loc) this.r.onLocate(loc, { dir, atEnd: top + this.el.clientHeight >= this.el.scrollHeight - 4 });
  }

  // 화면 맨 위 글자의 위치
  currentLoc() {
    const box = this.el.getBoundingClientRect();
    if (!box.height || !this.roots.size) return this.lastLoc;
    if (this.el.scrollTop <= 2 && this.win) {
      const s = firstSectionAt(this.book, this.win.from);
      return (this.lastLoc = { s, o: Math.max(0, this.win.from - this.book.sections[s].start) });
    }
    if (this.el.scrollTop <= 2 && !this.win) return (this.lastLoc = { s: 0, o: 0 });
    const art = this.article.getBoundingClientRect();
    const xs = [art.left + art.width * 0.5, art.left + Math.min(60, art.width / 4), art.left + art.width * 0.8];
    const ys = [box.top + 8, box.top + 30, box.top + 64, box.top + 120];
    for (const y of ys) {
      for (const x of xs) {
        const c = caretFromPoint(x, y);
        if (!c) continue;
        const el = c.node.nodeType === 1 ? c.node : c.node.parentElement;
        const body = el?.closest?.('.g-body');
        if (!body || !this.article.contains(body)) continue;
        const s = Number(body.parentElement.dataset.s);
        const o = offsetOfBoundary(body, c.node, c.offset);
        return (this.lastLoc = { s, o });
      }
    }
    return (this.lastLoc = this.scanLoc(box.top + 8) || this.lastLoc);
  }

  scanLoc(y) {
    for (const [s, body] of this.roots) {
      const r = body.getBoundingClientRect();
      if (r.bottom < y) continue;
      const idx = textIndex(body);
      let lo = 0;
      let hi = idx.nodes.length - 1;
      if (hi < 0) return { s, o: 0 };
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const rr = nodeRect(idx.nodes[mid]);
        if (!rr || rr.bottom < y) lo = mid + 1; else hi = mid;
      }
      return { s, o: idx.starts[lo] };
    }
    return null;
  }

  rangeAt(s, start, end) {
    const body = this.roots.get(s);
    if (!body) return null;
    return rangeFromOffsets(body, start, end);
  }

  // 기록된 자리(s, o)의 글자가 지금 화면 안에 보이나 — 책갈피 단추가 '이 화면에 책갈피 있음'으로 켜질지 볼 때
  shows(loc) {
    if (!loc || !Number.isInteger(loc.s) || !Number.isInteger(loc.o) || !this.contains(loc)) return false;
    const body = this.roots.get(loc.s);
    const range = visibleRangeAt(body, loc.o);
    let rect = range?.getBoundingClientRect();
    if (!rect || !(rect.width || rect.height)) {
      if (loc.o) return false;
      const b = body.getBoundingClientRect(); // 글자 없는 장(그림만)의 첫머리
      rect = { top: b.top, bottom: b.top + 1 };
    }
    const box = this.el.getBoundingClientRect();
    return rect.bottom > box.top + 2 && rect.top < box.bottom - 2;
  }

  contains(loc) {
    if (!this.roots.has(loc.s)) return false;
    if (!this.win) return true;
    const g = this.book.sections[loc.s].start + loc.o;
    return g >= this.win.from && (g < this.win.to || (g === this.win.to && this.win.to >= this.book.chars));
  }

  // reveal: 목차·찾기 등으로 옮겨 갈 때 펼친 메뉴 밑에 가리지 않게 그만큼 아래에 둔다(읽던 자리를 되살릴 때는 쓰지 않음 —
  // 메뉴를 편 채 글자 크기를 바꿀 때마다 자리가 밀리게 된다)
  async goTo(loc, { align = 'top', smooth = false, reveal = false } = {}) {
    const body = this.roots.get(loc.s);
    if (!body) return false;
    const idx = textIndex(body);
    const o = Math.max(0, Math.min(loc.o, idx.length));
    const range = idx.length ? visibleRangeAt(body, o >= idx.length ? Math.max(0, o - 1) : o) : null;
    const place = (behavior) => {
      let rect = range ? range.getBoundingClientRect() : null;
      if (!rect || (!rect.width && !rect.height)) rect = body.parentElement.getBoundingClientRect();
      const box = this.el.getBoundingClientRect();
      const ins = reveal ? this.r.overlayInsets() : { top: 0, bottom: 0 };
      const offset = align === 'center' ? (box.height - ins.top - ins.bottom) * 0.33 : 14;
      const target = this.el.scrollTop + rect.top - box.top - ins.top - offset;
      this.el.scrollTo({ top: Math.max(0, target), behavior });
    };
    this.settling = true;
    try {
      place(smooth ? 'smooth' : 'instant');
      if (!smooth) {
        await sleep(40);
        place('instant');
        await sleep(140);
        place('instant');
      } else {
        await sleep(450);
      }
      // 마지막으로 맞춘 스크롤 소식까지 흘려보낸다(화면이 가려져 있어도 멈추지 않게 그림 차례 대신 시간으로)
      await sleep(30);
    } finally {
      this.settling = false;
    }
    this.lastTop = this.el.scrollTop;
    this.lastLoc = { s: loc.s, o };
    return true;
  }

  scrollByPage(dir) {
    const ins = this.r.overlayInsets();
    this.el.scrollBy({ top: dir * (this.el.clientHeight - ins.top - ins.bottom - 60), behavior: 'smooth' });
  }

  // 읽어주기: 지금 읽는 문장이 보이게(펼친 메뉴가 덮은 곳은 뺀다)
  scrollRangeIntoView(range) {
    const rect = range.getBoundingClientRect();
    const box = this.el.getBoundingClientRect();
    const ins = this.r.overlayInsets();
    const top = box.top + ins.top;
    const bottom = box.bottom - ins.bottom;
    if (rect.top >= top + 40 && rect.bottom <= bottom - 40) return;
    this.el.scrollTo({ top: this.el.scrollTop + rect.top - top - (bottom - top) * 0.3, behavior: 'smooth' });
  }

  relayout(given = null) {
    const loc = given || this.currentLoc();
    const est = this.estimator();
    for (const [s, body] of this.roots) {
      const sec = this.book.sections[s];
      if (sec.chars > 2000) body.parentElement.style.containIntrinsicSize = `auto ${Math.round(est(sec.chars))}px`;
    }
    if (loc) setTimeout(() => this.goTo(loc), 30);
  }

  pageInfo() {
    return null;
  }
}

function nodeRect(node) {
  const r = document.createRange();
  r.selectNodeContents(node);
  const rect = r.getBoundingClientRect();
  return rect.width || rect.height ? rect : null;
}

// 위치 g에서 시작하는 구획(글자가 없는 그림 장이 앞에 있으면 그 장부터)
function firstSectionAt(book, g) {
  let s = fromGlobal(book, g).s;
  while (s > 0 && book.sections[s - 1].start === g && book.sections[s - 1].chars === 0 && g > 0) s--;
  if (g === 0) s = 0;
  return s;
}
