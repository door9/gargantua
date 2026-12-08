// 읽기 화면의 목록 창: 목차, 하이라이트·메모, 책갈피, 읽기 설정, 문서 정보, 옆 창, 찾기 결과, 읽어주기
import { h, esc, fmtDateTime, fmtBytes, fmtMinutes, fmtCount, copyText, toast, downloadBlob, snippetAround, clamp, sleep } from '../util.js';
import { ico } from '../icons.js';
import { sheet, menu, infoButton } from '../ui/overlay.js';
import { editBib } from '../ui/bibsheet.js';
import { state, saveAnn, setReader, READER_DEFAULTS, readingSpeed, getFile } from '../store.js';
import { toGlobal, fromGlobal, chapterAt } from './chapters.js';
import { pdfOutline } from '../pdfdoc.js';
import { noteEditor, citeText, noteHtml } from './actions.js';
import { exportNotesMarkdown } from '../views/notes-export.js';
import { readerSettingsBody } from '../ui/readerset.js';
import { sentenceBounds } from '../text.js';

const COLOR_NAMES = ['노랑', '민트', '분홍', '파랑'];

// ── 목차 ──
export async function showToc(r) {
  const body = h('div', { class: 'toc' });
  const s = sheet({ title: '목차', body, tall: true });
  await fillToc(r, body, () => s.close());
}

async function fillToc(r, body, done) {
  body.textContent = '';
  if (r.isPdf) {
    const jump = h('div', { class: 'toc-jump' });
    const input = h('input', { class: 'gfield', type: 'number', min: 1, max: r.pdf.numPages, placeholder: `쪽 (1–${r.pdf.numPages})`, inputmode: 'numeric' });
    const go = () => {
      const n = clamp(parseInt(input.value, 10) || 1, 1, r.pdf.numPages);
      done?.();
      r.goToLoc({ p: n - 1, y: 0 });
    };
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    jump.append(input, h('button', { class: 'gbtn', onclick: go }, '쪽으로 가기'));
    body.append(jump);
    if (!r.pdfToc) r.pdfToc = await pdfOutline(r.pdf);
    if (!r.pdfToc.length) {
      body.append(h('p', { class: 'empty-note' }, '이 PDF에는 목차(책갈피) 정보가 없습니다.'));
      return;
    }
    const cur = r.view.currentLoc()?.p ?? 0;
    let curIdx = -1;
    r.pdfToc.forEach((e, i) => { if (e.page - 1 <= cur) curIdx = i; });
    const list = h('div', { class: 'toc-list' });
    r.pdfToc.forEach((e, i) => {
      list.append(h('button', {
        class: `toc-item lv${Math.min(e.level, 4)}${i === curIdx ? ' current' : ''}`,
        onclick: () => { done?.(); r.goToLoc({ p: e.page - 1, y: 0 }); },
      }, h('span', { class: 'toc-t' }, e.title), h('span', { class: 'toc-p' }, String(e.page))));
    });
    body.append(list);
    setTimeout(() => list.querySelector('.current')?.scrollIntoView({ block: 'center' }), 50);
    return;
  }
  const book = r.book;
  // 위치 이동 막대
  const slider = h('input', { type: 'range', min: 0, max: 1000, value: Math.round((r.progress || 0) * 1000), class: 'toc-range', 'aria-label': '위치로 이동' });
  const label = h('span', { class: 'toc-range-label' }, `${Math.round((r.progress || 0) * 100)}%`);
  slider.addEventListener('input', () => { label.textContent = `${Math.round(slider.value / 10)}%`; });
  slider.addEventListener('change', () => {
    const g = Math.floor((slider.value / 1000) * Math.max(0, book.chars - 1));
    done?.();
    r.goToLoc(fromGlobal(book, g), { divided: false });
  });
  const ticks = h('div', { class: 'toc-ticks', 'aria-hidden': 'true' });
  for (const ann of r.annsOfDoc('hl')) {
    const res = r.resolve(ann);
    if (!res) continue;
    const at = toGlobal(book, res.u, res.start) / Math.max(1, book.chars);
    ticks.append(h('i', { class: `c${ann.color || 0}${ann.note ? ' n' : ''}`, style: { left: `${(at * 100).toFixed(2)}%` } }));
  }
  for (const b of r.annsOfDoc('bm')) {
    const a = r.normalLoc(b.anchor || {}) || {};
    const at = toGlobal(book, a.s || 0, a.o || 0) / Math.max(1, book.chars);
    ticks.append(h('i', { class: 'bm', style: { left: `${(at * 100).toFixed(2)}%` } }));
  }
  body.append(h('div', { class: 'toc-slider' }, h('div', { class: 'toc-track' }, slider, ticks), label));
  const entries = book.toc.length ? book.toc : r.chapters.map((c) => ({ title: c.title, level: 1, ...fromGlobal(book, c.start) }));
  if (!entries.length) {
    body.append(h('p', { class: 'empty-note' }, '이 문서에서 제목이나 목차 정보를 찾지 못했습니다.'));
    return;
  }
  const here = r.lastLoc ? toGlobal(book, r.lastLoc.s, r.lastLoc.o) : 0;
  let curIdx = -1;
  entries.forEach((e, i) => { if (toGlobal(book, e.s, e.o) <= here) curIdx = i; });
  const list = h('div', { class: 'toc-list' });
  const minLevel = Math.min(...entries.map((e) => e.level));
  entries.forEach((e, i) => {
    const g = toGlobal(book, e.s, e.o);
    list.append(h('button', {
      class: `toc-item lv${Math.min(4, e.level - minLevel + 1)}${i === curIdx ? ' current' : ''}`,
      onclick: () => { done?.(); r.goToLoc({ s: e.s, o: e.o }, { divided: true }); },
    }, h('span', { class: 'toc-t' }, e.title), h('span', { class: 'toc-p' }, `${Math.round((g / Math.max(1, book.chars)) * 100)}%`)));
  });
  body.append(list);
  setTimeout(() => list.querySelector('.current')?.scrollIntoView({ block: 'center' }), 50);
}

// ── 하이라이트·메모 ──
function annLocText(r, ann) {
  return r.locLabel(ann) || '';
}

function sortAnns(r, anns) {
  return anns.sort((a, b) => {
    const ra = r.resolve(a);
    const rb = r.resolve(b);
    const ka = ra ? (r.isPdf ? ra.u * 1e7 + ra.start : toGlobal(r.book, ra.u, ra.start)) : Infinity;
    const kb = rb ? (r.isPdf ? rb.u * 1e7 + rb.start : toGlobal(r.book, rb.u, rb.start)) : Infinity;
    return ka - kb || a.createdAt - b.createdAt;
  });
}

export function annList(r, { filter = 'all', onPick } = {}) {
  let anns = r.annsOfDoc('hl');
  if (filter === 'notes') anns = anns.filter((a) => a.note);
  else if (/^c\d$/.test(filter)) anns = anns.filter((a) => (a.color || 0) === Number(filter[1]));
  sortAnns(r, anns);
  const list = h('div', { class: 'ann-list' });
  if (!anns.length) {
    list.append(h('p', { class: 'empty-note' }, filter === 'all' ? '글을 길게 눌러(또는 끌어) 선택한 뒤 하이라이트나 메모를 남겨 보세요.' : '해당하는 항목이 없습니다.'));
    return list;
  }
  for (const ann of anns) {
    const resolved = r.resolve(ann);
    const item = h('div', { class: `ann-item c${ann.color || 0}${resolved ? '' : ' orphan'}` });
    const main = h('button', { class: 'ann-main', onclick: () => { onPick?.(); r.jumpToAnn(ann.id); } },
      h('span', { class: 'ann-quote' }, ann.anchor?.quote || ''),
      ann.note ? h('span', { class: 'ann-note', html: noteHtml(ann.note) }) : null,
      h('span', { class: 'ann-meta' }, resolved ? annLocText(r, ann) : '본문에서 위치를 찾지 못함'));
    const more = h('button', { class: 'gicon', 'aria-label': '더보기', html: ico('more') });
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      menu(more, [
        { label: ann.note ? '메모 수정' : '메모 쓰기', icon: 'note', onClick: async () => {
          const body = await noteEditor({ quote: ann.anchor?.quote || '', value: ann.note || '' });
          if (body == null) return;
          await saveAnn({ id: ann.id, note: body.trim() });
          r.refreshAnns();
        } },
        ...COLOR_NAMES.map((name, i) => ({ label: `${name}으로`, checked: (ann.color || 0) === i, onClick: async () => { await saveAnn({ id: ann.id, color: i }); r.refreshAnns(); } })),
        { divider: true },
        { label: '인용 복사', icon: 'quote', onClick: async () => { if (await copyText(citeText(r.doc, ann, annLocText(r, ann)))) toast('복사했습니다.', { duration: 1000 }); } },
        { label: '삭제', icon: 'trash', danger: true, onClick: () => r.deleteAnn(ann) },
      ]);
    });
    item.append(main, more);
    list.append(item);
  }
  return list;
}

export function showAnnotations(r) {
  let filter = 'all';
  const holder = h('div');
  const chips = h('div', { class: 'chips' });
  let s;
  const render = () => {
    chips.textContent = '';
    const all = r.annsOfDoc('hl');
    const opts = [['all', `전체 ${all.length}`], ['notes', `메모 ${all.filter((a) => a.note).length}`]];
    for (const [key, label] of opts) chips.append(h('button', { class: `gchip${filter === key ? ' on' : ''}`, onclick: () => { filter = key; render(); } }, label));
    COLOR_NAMES.forEach((name, i) => chips.append(h('button', { class: `gchip dot c${i}${filter === `c${i}` ? ' on' : ''}`, 'aria-label': name, onclick: () => { filter = filter === `c${i}` ? 'all' : `c${i}`; render(); } })));
    holder.replaceChildren(annList(r, { filter, onPick: () => s.close() }));
  };
  const exportBtn = h('button', { class: 'gicon', 'aria-label': '내보내기', title: '이 문서 노트 내보내기', html: ico('upload') });
  exportBtn.addEventListener('click', () => exportDocNotes(r, exportBtn));
  r.sheetRefreshers = r.sheetRefreshers || new Set();
  r.sheetRefreshers.add(render);
  s = sheet({ title: '하이라이트 · 메모', body: h('div', null, chips, holder), tall: true, headerExtra: exportBtn, onClose: () => r.sheetRefreshers.delete(render) });
  render();
}

function exportDocNotes(r, anchor) {
  const anns = sortAnns(r, r.annsOfDoc('hl'));
  const md = exportNotesMarkdown([{ doc: r.doc, anns, where: (a) => annLocText(r, a) }]);
  menu(anchor, [
    { label: 'Markdown으로 복사', icon: 'copy', onClick: async () => { if (await copyText(md)) toast('복사했습니다.'); } },
    { label: 'Markdown 파일로 저장', icon: 'download', onClick: () => downloadBlob(new Blob([md], { type: 'text/markdown' }), `${r.doc.title} - 노트.md`) },
  ]);
}

// ── 책갈피 ──
export function bookmarkList(r, { onPick } = {}) {
  const list = h('div', { class: 'bm-list' });
  const bms = r.bookmarks();
  if (!bms.length) {
    list.append(h('p', { class: 'empty-note' }, '저장된 책갈피가 없습니다. 위쪽 책갈피 단추로 지금 위치를 표시하세요.'));
    return list;
  }
  bms.forEach((b, i) => {
    const a = b.anchor || {};
    const where = r.doc.format === 'pdf' ? `${(a.p || 0) + 1}쪽` : `${Math.round((toGlobal(r.book, a.s || 0, a.o || 0) / Math.max(1, r.book.chars)) * 100)}%`;
    list.append(h('div', { class: 'bm-item' },
      h('button', { class: 'bm-main', onclick: () => { onPick?.(); r.jumpToAnn(b.id); } },
        h('span', { class: 'bm-t' }, `책갈피 ${i + 1} · ${where}`),
        b.snippet ? h('span', { class: 'bm-s' }, b.snippet) : null,
        h('span', { class: 'bm-d' }, fmtDateTime(b.createdAt))),
      h('button', { class: 'gicon', 'aria-label': '책갈피 삭제', html: ico('trash'), onclick: () => r.deleteAnn(b) })));
  });
  return list;
}

export function showBookmarks(r) {
  let s;
  const body = h('div');
  const render = () => body.replaceChildren(bookmarkList(r, { onPick: () => s.close() }));
  r.sheetRefreshers = r.sheetRefreshers || new Set();
  r.sheetRefreshers.add(render);
  s = sheet({ title: '책갈피', body, tall: true, onClose: () => r.sheetRefreshers.delete(render) });
  render();
}

// ── 옆 창(PC) ──
export function renderSide(r) {
  const side = r.side;
  const tab = r.sideTab || 'toc';
  side.textContent = '';
  const tabs = h('div', { class: 'side-tabs', role: 'tablist' });
  for (const [key, label] of [['toc', '목차'], ['notes', '노트'], ['bm', '책갈피']]) {
    tabs.append(h('button', { class: `side-tab${tab === key ? ' on' : ''}`, role: 'tab', onclick: () => { r.sideTab = key; renderSide(r); } }, label));
  }
  const content = h('div', { class: 'side-body' });
  side.append(tabs, content);
  // 넓은 화면은 책을 열기 전에 옆 창부터 펼친다 — 그때는 비워 두고 보기를 붙인 뒤(mountView) 다시 그린다
  if (!r.view) return;
  if (tab === 'toc') {
    const box = h('div', { class: 'toc' });
    content.append(box);
    fillToc(r, box, null);
  } else if (tab === 'notes') {
    content.append(annList(r, {}));
  } else {
    content.append(bookmarkList(r, {}));
  }
}

// ── 찾기 결과 목록 ──
export function showFindList(r) {
  const f = r.find;
  if (!f || !f.hits.length) { toast('찾은 결과가 없습니다.'); return; }
  const list = h('div', { class: 'find-list' });
  let s;
  const max = Math.min(f.hits.length, 400);
  for (let i = 0; i < max; i++) {
    const hit = f.hits[i];
    const text = r.unitText(hit.u) || '';
    const sn = snippetAround(text, hit.start, hit.end, 40);
    const where = r.isPdf ? `${hit.u + 1}쪽` : `${Math.round((toGlobal(r.book, hit.u, hit.start) / Math.max(1, r.book.chars)) * 100)}%`;
    list.append(h('button', { class: `find-item${i === f.i ? ' current' : ''}`, onclick: () => { s.close(); r.goToHit(i); } },
      h('span', { class: 'find-where' }, where),
      h('span', { class: 'find-snip', html: `${esc(sn.before)}<mark>${esc(sn.hit)}</mark>${esc(sn.after)}` })));
  }
  if (f.hits.length > max) list.append(h('p', { class: 'empty-note' }, `처음 ${max}개만 보여 줍니다.`));
  s = sheet({ title: `“${f.q}” ${fmtCount(f.hits.length)}곳`, body: list, tall: true });
  setTimeout(() => list.querySelector('.current')?.scrollIntoView({ block: 'center' }), 50);
}

// ── 읽기 설정: 이 문서에만 적용(처음 값은 설정 화면의 읽기 설정) ──
export function showSettings(r) {
  const { body } = readerSettingsBody({
    kind: r.isPdf ? 'pdf' : 'text',
    get: () => r.settings,
    set: (patch) => r.applySettings(patch),
    // 이 문서에서 바꾼 값을 모두 지워 기본값을 따르게
    reset: () => r.applySettings(Object.fromEntries(Object.keys(READER_DEFAULTS).map((k) => [k, state.reader[k]]))),
  });
  sheet({ title: '읽기 설정', body, className: 'rset-sheet', headerExtra: infoButton('여기서 바꾼 값은 <b>이 문서에만</b> 적용됩니다. 처음 값(기본값)은 설정 → 읽기 설정을 따르고, "기본값으로"를 누르면 다시 그 값을 따릅니다.') });
}

// ── 문서 정보 ──
export async function showInfo(r) {
  const d = r.doc;
  const info = state.info.get(d.id) || {};
  let secs = 0;
  for (const dev of Object.values(state.stats)) for (const [k, day] of Object.entries(dev)) if (k !== '_u' && day?.d?.[d.id]) secs += day.d[d.id];
  const anns = r.annsOfDoc('hl');
  const titleEl = h('div', { class: 'info-title' });
  const table = h('div', { class: 'info-table' });
  // 서지정보를 고치면 창을 닫지 않고 제목·표만 새로 그린다
  const paint = () => {
    const doc = r.doc;
    titleEl.textContent = doc.title;
    const rows = [
      ['형식', doc.format.toUpperCase()],
      ['파일', doc.fileName || '-'],
      ['크기', fmtBytes(doc.fileSize)],
      r.isPdf ? ['쪽 수', `${fmtCount(r.pdf.numPages)}쪽`] : ['글자 수', `${fmtCount(r.book.chars)}자`],
      doc.author ? ['저자', doc.author] : null,
      doc.translator ? ['역자', doc.translator] : null,
      doc.publisher ? ['출판사', doc.publisher] : null,
      doc.year ? ['출판 연도', doc.year] : null,
      ['등록', fmtDateTime(doc.addedAt)],
      ['읽은 시간', secs ? fmtMinutes(secs / 60) : '-'],
      !r.isPdf ? ['읽는 속도', `분당 약 ${fmtCount(Math.round(readingSpeed(doc.id)))}자${info.speed && info.speed.s > 300 ? '' : ' (추정)'}`] : null,
      !r.isPdf ? ['남은 시간', fmtMinutes((r.book.chars * (1 - (r.progress || 0))) / readingSpeed(doc.id))] : null,
      ['하이라이트', `${anns.length}개 (메모 ${anns.filter((a) => a.note).length})`],
      ['책갈피', `${r.annsOfDoc('bm').length}개`],
    ].filter(Boolean);
    table.textContent = '';
    for (const [k, v] of rows) table.append(h('div', { class: 'info-k' }, k), h('div', { class: 'info-v' }, v));
  };
  paint();
  const body = h('div', null,
    titleEl,
    table,
    h('div', { class: 'info-actions' },
      h('button', { class: 'gbtn small', onclick: async () => {
        const saved = await editBib(r.doc);
        if (!saved) return;
        r.doc = saved;
        r.root.querySelector('.rd-title-text').textContent = saved.title;
        if (s.isOpen()) paint();
      } }, '서지정보 고치기'),
      h('button', { class: 'gbtn small', onclick: async () => {
        const blob = await getFile(r.doc.fileHash);
        if (blob) downloadBlob(blob, r.doc.fileName || `${r.doc.title}.${r.doc.format}`); else toast('이 기기에 원본이 없습니다.');
      } }, '원본 파일 저장')));
  const s = sheet({ title: '문서 정보', body });
}

// ── 읽어주기 ──
export function toggleSpeech(r) {
  if (r.tts) stopSpeech(r); else startSpeech(r);
}

export function stopSpeech(r) {
  if (!r.tts) return;
  r.tts.stopped = true;
  speechSynthesis.cancel();
  r.painter.remove('tts');
  r.tts.cleanup?.();
  r.tts.bar?.remove();
  r.tts.chip?.remove();
  r.tts = null;
}

function pickVoice(lang) {
  const voices = speechSynthesis.getVoices();
  const want = (lang || 'ko').slice(0, 2);
  return voices.find((v) => v.lang?.toLowerCase().startsWith(want) && /google|natural|online/i.test(v.name))
    || voices.find((v) => v.lang?.toLowerCase().startsWith(want)) || null;
}

function startSpeech(r) {
  const loc = r.view.currentLoc();
  if (!loc) return;
  const rate = state.reader.ttsRate || 1;
  r.tts = { u: loc.s, pos: loc.o, rate, paused: false };
  const playBtn = h('button', { class: 'gicon', 'aria-label': '일시정지', html: ico('pause') });
  const rateOut = h('span', { class: 'tts-rate' }, `${rate.toFixed(1)}×`);
  const setRate = (v) => {
    r.tts.rate = clamp(+(v).toFixed(1), 0.6, 2.4);
    rateOut.textContent = `${r.tts.rate.toFixed(1)}×`;
    setReader({ ttsRate: r.tts.rate }); // 다음에 읽어줄 때도 이 속도로(예전에는 저장되지 않았다)
  };
  const bar = h('div', { class: 'tts-bar' },
    h('span', { class: 'tts-label', html: `${ico('speaker')} 읽어주기` }),
    playBtn,
    h('button', { class: 'gicon small', 'aria-label': '느리게', html: '−', onclick: () => setRate(r.tts.rate - 0.1) }),
    rateOut,
    h('button', { class: 'gicon small', 'aria-label': '빠르게', html: '+', onclick: () => setRate(r.tts.rate + 0.1) }),
    h('button', { class: 'gicon', 'aria-label': '멈춤', html: ico('stop'), onclick: () => stopSpeech(r) }),
    h('button', { class: 'gicon', 'aria-label': '접기', html: ico('down'), onclick: () => collapse() }));
  // 읽는 동안에는 막대를 접어 작은 표시만 남긴다(본문을 가리지 않게 — 2026-11-23 사용자 요청). 표시를 누르면 펼치고,
  // 읽는 중 5초 동안 손대지 않거나 막대 밖을 누르면 다시 접는다. 일시정지 중에는 저절로 접지 않는다(이어 읽기 단추가 보이게)
  const chip = h('button', { class: 'tts-chip', type: 'button', 'aria-label': '읽어주기 조절 펼치기', onclick: () => expand() },
    h('span', { html: ico('speaker') }), h('span', { class: 'tts-wave', 'aria-hidden': 'true' }, h('i'), h('i'), h('i')));
  let timer = 0;
  const arm = () => {
    clearTimeout(timer);
    if (r.tts && !r.tts.paused && !bar.hidden) timer = setTimeout(collapse, 5000);
  };
  function collapse() {
    clearTimeout(timer);
    bar.hidden = true;
    chip.hidden = false;
  }
  function expand() {
    bar.hidden = false;
    chip.hidden = true;
    arm();
  }
  const onDown = (e) => { if (!bar.hidden && !bar.contains(e.target) && !chip.contains(e.target)) collapse(); };
  document.addEventListener('pointerdown', onDown, true);
  bar.addEventListener('pointerdown', arm);
  playBtn.addEventListener('click', () => {
    if (!r.tts) return;
    if (r.tts.paused) {
      r.tts.paused = false;
      playBtn.innerHTML = ico('pause');
      speakNext(r);
    } else {
      r.tts.paused = true;
      // 멈춘 문장은 이을 때 처음부터 다시 — 예전엔 다음 덩어리부터 읽어 멈춘 문장의 남은 부분을 건너뛰었다
      if (Number.isInteger(r.tts.cur)) r.tts.pos = r.tts.cur;
      playBtn.innerHTML = ico('play');
      speechSynthesis.cancel();
    }
    chip.classList.toggle('paused', r.tts.paused);
    arm();
  });
  r.tts.bar = bar;
  r.tts.chip = chip;
  r.tts.cleanup = () => { clearTimeout(timer); document.removeEventListener('pointerdown', onDown, true); };
  collapse();
  r.root.append(bar, chip);
  speakNext(r);
}

async function speakNext(r) {
  const t = r.tts;
  if (!t || t.paused || t.stopped) return;
  const gen = (t.gen = (t.gen || 0) + 1); // 가장 나중에 건 읽기만 이어 간다(멈췄다 곧바로 이으면 옛 끝 알림이 한 번 더 걸었다)
  let text = r.texts[t.u] || '';
  while (t.pos >= text.length || !text.slice(t.pos).trim()) {
    t.u++;
    t.pos = 0;
    if (t.u >= r.texts.length) { stopSpeech(r); toast('끝까지 읽었습니다.'); return; }
    text = r.texts[t.u] || '';
  }
  while (t.pos < text.length && /\s/.test(text[t.pos])) t.pos++;
  let { end } = sentenceBounds(text, t.pos);
  if (end - t.pos > 300) {
    const cut = text.slice(t.pos, t.pos + 300).search(/[,，、]\s|\s(?=\S*$)/);
    end = t.pos + (cut > 60 ? cut + 1 : 300);
  }
  const start = t.pos;
  const chunk = text.slice(start, end).trim();
  t.pos = end;
  t.cur = start;
  if (!chunk) { speakNext(r); return; }
  const loc = { s: t.u, o: start };
  if (!r.view.contains(loc)) await r.goToLoc(loc);
  // 장을 넘기는 사이 멈췄거나 다시 걸렸으면 이 덩어리는 읽지 않는다(멈춘 뒤에 읽거나 같은 곳을 두 번 읽지 않게)
  if (r.tts !== t || t.paused || t.stopped || t.gen !== gen) return;
  const range = r.view.rangeAt(t.u, start, Math.min(end, text.length));
  if (range) {
    r.painter.add('tts', 'g-tts', range);
    r.view.scrollRangeIntoView(range);
  }
  const u = new SpeechSynthesisUtterance(chunk);
  const lang = r.book.sections[t.u]?.lang || r.book.lang || 'ko';
  u.lang = lang.startsWith('en') ? 'en-US' : lang.startsWith('ko') ? 'ko-KR' : lang;
  const v = pickVoice(u.lang);
  if (v) u.voice = v;
  u.rate = t.rate;
  u.onend = () => { if (r.tts === t && !t.paused && t.gen === gen) speakNext(r); };
  u.onerror = (e) => { if (e.error !== 'interrupted' && e.error !== 'canceled' && r.tts === t) { stopSpeech(r); toast('읽어주기를 할 수 없습니다.'); } };
  speechSynthesis.speak(u);
}

export { sleep };
