// 서지정보(제목·저자·역자·출판사·출판 연도) 고치기 창 — 서재의 문서 메뉴와 책 읽기 화면의 '문서 정보'에서 함께 쓴다.
// 앱 안의 기록만 고친다(원본 파일은 그대로). 고친 값은 동기화로 다른 기기에도 간다(store.js saveBib)
import { h, toast, baseName } from '../util.js';
import { sheet, infoButton } from './overlay.js';
import { state, saveBib, BIB_FIELDS, BIB_MAX, cleanBib } from '../store.js';

export const BIB_LABELS = { title: '제목', author: '저자', translator: '역자', publisher: '출판사', year: '출판 연도' };

const YEAR = /^(1[5-9]\d\d|20\d\d)$/;
// 내려받은 곳 표시('(z-library.sk, 1lib.sk)' 같은 것)는 서지정보가 아니다
const SITE = /(?:^|[\s,(])(?:[\w-]+\.)+(?:sk|org|com|net|io|is|se|ru|me|li|gs|rs|lib)(?:[\s,)]|$)|z-?lib|libgen|anna.?s archive/i;
// 사람 이름이 아닌 괄호(권·판·사본 표시 등)
const NOT_NAME = /^[\d\s.\-]+$|^(?:상|중|하|완|\d+\s*(?:판|권|부|쇄|편|장))$|개정|증보|사본|최종|수정본|요약|원본|copy|final|draft/i;

// 파일 이름 끝 괄호에서 서지정보를 짐작한다 — '제목 (저자).epub', '제목 (저자 저 역자 역).pdf', '제목 (2020, 저자).pdf' 같은 꼴.
// 짐작이 없으면 null. 반환 { title(괄호를 뗀 제목), author?, translator?, year? }
export function nameGuess(fileName) {
  let base = baseName(fileName).replace(/\s+/g, ' ').trim();
  for (let i = 0; i < 3; i++) {
    const tail = /\s*[(（]([^()（）]*)[)）]$/.exec(base);
    if (!tail || !SITE.test(tail[1])) break;
    base = base.slice(0, tail.index).trim();
  }
  const m = /^(.+?)\s*[(（]([^()（）]+)[)）]$/.exec(base);
  if (!m) return null;
  const inner = m[2].trim().replace(/^(?:지은이|저자|글쓴이)\s*[:：]?\s*/, '');
  if (!inner || inner.length > 80 || SITE.test(inner)) return null;
  const out = { title: m[1].trim() };
  let r;
  if ((r = /^(.+?)\s+(?:저|지음|著)(?:\s*[,·/]\s*|\s+)(.+?)\s+(?:역|옮김|번역|譯)$/.exec(inner))) {
    out.author = r[1];
    out.translator = r[2];
  } else if ((r = /^(.+?)\s+(?:역|옮김|번역|譯)$/.exec(inner))) {
    out.translator = r[1];
  } else {
    const parts = inner.replace(/\s+(?:저|지음|著)$/, '').split(/\s*,\s*/).filter(Boolean);
    const year = parts.find((p) => YEAR.test(p));
    const names = parts.filter((p) => !YEAR.test(p));
    if (year) out.year = year;
    if (names.length) out.author = names.join(', ');
  }
  for (const k of ['author', 'translator']) if (out[k] && NOT_NAME.test(out[k])) delete out[k];
  return out.author || out.translator || out.year ? out : null;
}

// 서지정보 고치기 창 → 저장했으면 새 문서 기록, 아니면 null
export function editBib(doc) {
  return new Promise((resolve) => {
    const d = state.docs.get(doc.id) || doc;
    let saved = null;
    let busy = false;
    const inputs = {};
    const form = h('div', { class: 'bib-form' });
    for (const f of BIB_FIELDS) {
      const input = h('input', {
        class: 'gfield', type: 'text', name: `bib-${f}`, maxlength: BIB_MAX[f], autocomplete: 'off', spellcheck: 'false',
        inputmode: f === 'year' ? 'numeric' : null, enterkeyhint: f === 'year' ? 'done' : 'next',
      });
      input.value = d[f] || '';
      inputs[f] = input;
      form.append(h('label', { class: 'bib-row' }, h('span', { class: 'bib-label' }, BIB_LABELS[f]), input));
    }

    // 파일에 서지정보가 없을 때: 파일 이름 끝 괄호에서 짐작한 값을 단추 하나로 넣는다(빈 칸만 채운다)
    const guess = nameGuess(d.fileName);
    const fill = guess ? ['author', 'translator', 'year'].filter((f) => guess[f] && !cleanBib(d[f])) : [];
    if (fill.length) {
      const chip = h('button', { class: 'gchip bib-guess', type: 'button' },
        h('span', { class: 'bib-guess-k' }, '파일 이름에서 넣기'),
        h('span', { class: 'bib-guess-v' }, fill.map((f) => `${BIB_LABELS[f]} ${guess[f]}`).join(' · ')));
      chip.addEventListener('click', () => {
        for (const f of fill) if (!cleanBib(inputs[f].value)) inputs[f].value = guess[f];
        // 제목이 아직 파일 이름 그대로면 괄호 부분을 뗀다
        if (cleanBib(inputs.title.value) === cleanBib(baseName(d.fileName))) inputs.title.value = guess.title;
        chip.remove();
      });
      form.prepend(chip);
    }

    const values = () => Object.fromEntries(BIB_FIELDS.map((f) => [f, cleanBib(inputs[f].value, BIB_MAX[f])]));
    // 저장 → 창을 닫아도 되면 true
    const commit = async () => {
      if (busy) return false;
      const v = values();
      if (!v.title) {
        toast('제목은 비워 둘 수 없습니다.');
        inputs.title.focus();
        return false;
      }
      const cur = state.docs.get(d.id);
      if (!cur || cur.deleted) { toast('지워진 문서입니다.'); return true; }
      if (BIB_FIELDS.every((f) => v[f] === cleanBib(cur[f], BIB_MAX[f]))) return true; // 바뀐 것 없음
      busy = true;
      try {
        saved = await saveBib(d.id, v);
        toast('서지정보를 저장했습니다.', { duration: 1400 });
      } finally {
        busy = false;
      }
      return true;
    };

    const s = sheet({
      title: '서지정보 고치기',
      body: form,
      className: 'gdialog bib-sheet',
      headerExtra: infoButton('이 앱에 보이는 제목·저자 같은 정보만 고칩니다. 원본 파일은 그대로입니다. 고친 내용은 Dropbox로 다른 기기에도 함께 바뀝니다.'),
      actions: [
        { label: '취소' },
        { label: '저장', primary: true, onClick: async () => ((await commit()) ? undefined : true) },
      ],
      onClose: () => resolve(saved),
    });

    // Enter: 다음 칸으로, 마지막 칸에서는 저장(한글 조합 중 Enter 는 건너뛴다)
    const order = BIB_FIELDS.map((f) => inputs[f]);
    order.forEach((input, i) => input.addEventListener('keydown', async (e) => {
      if (e.key !== 'Enter' || e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      if (i < order.length - 1) {
        order[i + 1].focus();
        order[i + 1].select();
      } else if (await commit()) s.close();
    }));
    // 휴대폰에서는 자판이 창을 가리지 않게 처음부터 칸을 누르지 않는다
    if (matchMedia('(pointer: fine)').matches) setTimeout(() => { inputs.title.focus(); inputs.title.select(); }, 80);
  });
}
