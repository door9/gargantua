// 자동 동기화·백업: 서재 기록(작은 JSON)은 자주, 원본 파일은 한 번만 올린다. 날마다 기록 사본도 남긴다.
// 병합 규칙: 기록마다 updatedAt이 늦은 쪽이 이긴다(지운 것도 '지움 표시'로 남겨 되살아나지 않게).
import { db, kvGet, kvSet, dropDocCache } from '../db.js';
import { state, liveDocs, putFile, getFile, localFileHashes, noteFileStored, BIB_FIELDS, FILE_FIELDS } from '../store.js';
import { emit, on, debounce, dayKey, sha256Hex, uid, now } from '../util.js';
import * as dbx from './dropbox.js';
import { prepareMissing, ocrRecords, ocrDonePages, putOcrPage } from '../docs.js';

export const REMOTE = '/library.json.gz';
const FILES = '/files';
const BACKUPS = '/backups';
const SCHEMA = 1;
// 2026-10-06까지 쓰던 자리(/web). 옮기면서 '옮김 표시'(movedTo, schema 2)만 남겼다 —
// 옛 판은 이것을 더 새 판의 기록으로 보고 멈추므로 옛 자리에 다시 쓰지 못한다. 2주 지나면 지운다.
const LEGACY_DIR = '/web';
const LEGACY_REMOTE = '/web/library.json.gz';
const LEGACY_KEEP_MS = 14 * 86400000;
let legacyChecked = false;
// 서재·백업 파일의 이름표. 2026-10-06 첫날 'gargantua-web'으로 쓴 것도 읽는다
export const APP_ID = 'gargantua';
export const APP_IDS = [APP_ID, 'gargantua-web'];

const status = { state: 'off', label: 'Dropbox 연결 안 됨', lastSync: 0, error: '' };
const listeners = new Set();
export const syncStatus = () => status;
export function onSyncStatus(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function setStatus(patch) {
  Object.assign(status, patch);
  for (const fn of listeners) { try { fn(status); } catch { /* 무시 */ } }
  emit('sync-status', status);
}

let remoteFiles = null;
let running = null;
let again = false;
let syncedSeq = 0;
let remoteRev = null;
let lastSyncAt = 0;
let blockedByNewer = false;
let connected = false;

// ── 최신 여부 ──
// 켠 때와 30초 넘게 가려졌다 돌아온 때(staleMark)부터, 그 뒤에 시작한 받기를 마치기 전까지는 다른 기기의 변경을 아직 못 받은 상태다.
// 그사이 옛 자리로 문서를 열거나 옛 메모를 고치면 다른 기기에서 더 읽은 자리·고친 메모를 덮는다 —
// 로딩 화면(ui/bootgate.js)이 받기가 끝날 때까지 덮고, 읽기 화면은 받기가 끝날 때까지 읽던 자리 쓰기를 미룬다
let staleMark = Date.now();
let freshFrom = 0; // 마지막으로 마친 받기를 시작한 시각
let pullStartedAt = 0; // 지금 도는 동기화의 받기를 시작한 시각(아직이면 0)
let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : 0;
const freshWaiters = new Set();

export const isStale = () => connected && freshFrom < staleMark;

// since 뒤에 시작한 받기를 마치면 true, 그 받기가 실패하거나(오프라인 포함) 연결이 없으면 false
export function whenFresh(since = staleMark) {
  if (!connected) return Promise.resolve(false);
  if (freshFrom >= since) return Promise.resolve(true);
  return new Promise((resolve) => {
    freshWaiters.add({ since, resolve });
    // 도는 동기화가 아직 받기 전이면 그것을 기다리고, 이미 받기를 지났으면 한 번 더 돌게 한다
    if (!running || (pullStartedAt && pullStartedAt < since)) syncNow({ reason: 'fresh' });
  });
}

function settleFresh(t, ok) {
  if (ok) freshFrom = Math.max(freshFrom, t);
  for (const w of [...freshWaiters]) {
    if (w.since <= t) { freshWaiters.delete(w); w.resolve(ok); }
  }
}

// 받는 단계(로딩 화면의 안내 글귀용)
const stage = (name) => emit('sync-stage', { stage: name });

export async function initSync() {
  syncedSeq = (await kvGet('syncedSeq', 0)) || 0;
  remoteRev = await kvGet('remoteRev', null);
  lastSyncAt = (await kvGet('lastSyncAt', 0)) || 0;
  try {
    if (await dbx.handleRedirect()) emit('dbx-connected');
  } catch (e) {
    setStatus({ state: 'error', label: e.message, error: e.message });
  }
  connected = await dbx.isConnected();
  if (!connected) {
    setStatus({ state: 'off', label: 'Dropbox 연결 안 됨' });
  } else {
    setStatus({ state: 'idle', label: lastSyncAt ? '동기화됨' : '동기화 대기', lastSync: lastSyncAt });
    // 곧바로 받는다 — 켤 때 로딩 화면이 이 받기가 끝나기를 기다린다
    syncNow({ reason: 'start' });
  }
  const soon = debounce(() => syncNow({ reason: 'change' }), 6000);
  // 읽던 위치만 바뀐 것은 3분에 한 번(나갈 때는 바로) — 계속 읽는 중에도 미뤄지기만 하지 않게 첫 변경부터 잰다
  let posTimer = null;
  const posSoon = () => {
    if (posTimer) return;
    posTimer = setTimeout(() => { posTimer = null; syncNow({ reason: 'position' }); }, 180000);
  };
  let firstDirtyAt = 0;
  on('dirty', (d) => {
    if (!state.app.autoSync) return;
    if (d?.kind === 'pos') { posSoon(); return; }
    if (!firstDirtyAt) firstDirtyAt = Date.now();
    // 계속 고치고 있어도 45초 넘게 미루지 않는다
    if (Date.now() - firstDirtyAt > 45000) { firstDirtyAt = 0; soon.flush?.(); syncNow({ reason: 'max-wait' }); } else soon();
  });
  on('sync-done', () => { firstDirtyAt = 0; });
  on('flush-request', () => { if (isDirty()) syncNow({ reason: 'flush' }); });
  on('dbx-connected', () => { connected = true; remoteFiles = null; syncNow({ reason: 'connect', force: true }); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      if (isDirty() || state.statsDirty) syncNow({ reason: 'hide' });
      return;
    }
    const away = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = 0;
    // 30초 넘게 가려져 있었으면 그동안의 다른 기기 변경을 받기 전까지는 최신이 아니다(__gTest: 시험이 짧게 줄인다)
    const staleAway = away > (globalThis.__gTest?.staleMs ?? 30000);
    if (staleAway) staleMark = Date.now();
    if (connected && (staleAway || Date.now() - lastSyncAt > 30000)) syncNow({ reason: 'show' });
    // 받기를 먼저 시작한 뒤에 알린다(로딩 화면이 그 받기를 기다리게 — 따로 한 번 더 돌지 않게)
    emit('app-resume', { away });
  });
  addEventListener('online', () => syncNow({ reason: 'online' }));
  // PC: 다른 창을 눌렀다 이 창으로 돌아오면(가려지지 않아 위의 '돌아옴'이 없다) 30초가 지났으면 받는다 —
  // 그사이 휴대폰에서 더 읽었으면 열린 문서가 그 자리로 따라간다
  addEventListener('focus', () => {
    if (connected && document.visibilityState === 'visible' && Date.now() - lastSyncAt > 30000) syncNow({ reason: 'focus' });
  });
  setInterval(() => { if (document.visibilityState === 'visible' && Date.now() - lastSyncAt > 5 * 60000) syncNow({ reason: 'interval' }); }, 60000);
}

const isDirty = () => state.changeSeq > syncedSeq;

export function syncNow(opts = {}) {
  if (running) { again = true; return running; }
  running = (async () => {
    try {
      do {
        again = false;
        await doSync(opts);
      } while (again);
    } finally {
      running = null;
    }
  })();
  return running;
}

// 기록 파일은 gzip으로 줄여 올린다(대개 5~8배 작아진다)
export async function encodePayload(obj) {
  const raw = new Blob([JSON.stringify(obj)], { type: 'application/json' });
  if (typeof CompressionStream === 'undefined') return raw;
  return new Response(raw.stream().pipeThrough(new CompressionStream('gzip'))).blob();
}

export async function decodePayload(blob) {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  if (head[0] === 0x1f && head[1] === 0x8b) {
    const text = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).text();
    return JSON.parse(text);
  }
  return JSON.parse(await blob.text());
}

function payload() {
  return {
    app: APP_ID,
    schema: SCHEMA,
    savedAt: Date.now(),
    device: state.deviceId,
    docs: [...state.docs.values()],
    pos: [...state.pos.values()],
    anns: [...state.anns.values()],
    rev: [...state.rev.values()],
    stats: state.stats,
  };
}

async function doSync({ reason = '', force = false } = {}) {
  pullStartedAt = 0;
  if (!(await dbx.isConnected())) {
    connected = false;
    setStatus({ state: 'off', label: 'Dropbox 연결 안 됨' });
    settleFresh(Infinity, false);
    return;
  }
  connected = true; // 설정 화면에서 막 연결한 때도
  if (!navigator.onLine) {
    setStatus({ state: 'idle', label: '오프라인 — 연결되면 동기화' });
    settleFresh(Date.now(), false);
    return;
  }
  setStatus({ state: 'busy', label: '동기화 중' });
  let pulled = false;
  let started = Date.now();
  try {
    let uploaded = false;
    for (let attempt = 0; attempt < 4; attempt++) {
      started = Date.now();
      if (!pulled) pullStartedAt = started;
      stage('check');
      let m = await dbx.meta(REMOTE);
      // 아직 옛 자리(/web)에서 옮겨 오지 않은 Dropbox면 먼저 옮긴다(옮긴 기록을 받아야 하므로)
      if (!m && !legacyChecked) {
        try { await checkLegacy(); legacyChecked = true; } catch (e) { console.warn('옛 자리 살피기 실패', e); }
        m = await dbx.meta(REMOTE);
      }
      let needUpload = false;
      if (m && (m.rev !== remoteRev || force)) {
        stage('download');
        const got = await dbx.download(REMOTE, { timeout: 90000 });
        const data = got ? await decodePayload(got.blob) : null;
        if (data) {
          if (!APP_IDS.includes(data.app)) throw new Error('Dropbox의 서재 파일 형식을 알 수 없습니다.');
          if ((data.schema || 1) > SCHEMA) {
            blockedByNewer = true;
            throw new Error('더 새 버전의 Gargantua가 쓴 기록입니다. 앱을 새로 고쳐 주세요.');
          }
          stage('apply');
          const res = await applyRemote(data);
          needUpload = res.needUpload;
        }
        remoteRev = m.rev;
        await kvSet('remoteRev', remoteRev);
        force = false;
      } else if (!m) {
        remoteRev = null;
        needUpload = true;
      }
      // 받은 것이 기기와 화면에 들어갔다 — 로딩 화면은 여기서 걷는다(올리기는 뒤에서)
      if (!pulled) { pulled = true; settleFresh(started, true); }
      if (!needUpload && !isDirty() && !state.statsDirty) break;
      const seq = state.changeSeq;
      const body = await encodePayload(payload());
      try {
        const res = await dbx.upload(REMOTE, body, { mode: m ? { '.tag': 'update', update: m.rev } : 'add', timeout: 90000 });
        remoteRev = res.rev;
        syncedSeq = Math.max(syncedSeq, seq);
        state.statsDirty = false;
        await kvSet('remoteRev', remoteRev);
        await kvSet('syncedSeq', syncedSeq);
        uploaded = true;
        break;
      } catch (e) {
        if (e instanceof dbx.DbxError && e.conflict) { force = false; continue; }
        throw e;
      }
    }
    // 옛 자리(/web) 살피기는 받기·올리기 뒤에(로딩 화면이 기다리지 않게) — 세션마다 한 번.
    // 옛 판이 써 둔 서재를 합쳤으면 곧바로 한 번 더 돌아 올린다
    if (!legacyChecked) {
      try { if (await checkLegacy()) again = true; legacyChecked = true; } catch (e) { console.warn('옛 자리 살피기 실패', e); }
    }
    const fileProblem = await uploadMissingFiles();
    try { await dailySnapshot(); } catch (e) { console.warn('날짜별 사본 실패', e); }
    lastSyncAt = Date.now();
    await kvSet('lastSyncAt', lastSyncAt);
    if (fileProblem) setStatus({ state: 'error', label: `원본 ${fileProblem.failed}개를 올리지 못함`, lastSync: lastSyncAt, error: fileProblem.error });
    else setStatus({ state: 'idle', label: '동기화됨', lastSync: lastSyncAt, error: '' });
    emit('sync-done', { uploaded, reason });
    setTimeout(() => keepLocal().catch(() => {}), 1500);
  } catch (e) {
    console.warn('동기화 실패', e);
    // 받기를 마치지 못했다 — 기다리던 쪽(로딩 화면·읽기 화면)은 이 기기 자료로 이어 간다
    if (!pulled) settleFresh(started, false);
    const msg = e?.message || String(e);
    if (e instanceof dbx.DbxError && e.auth) setStatus({ state: 'error', label: '다시 연결이 필요합니다', error: msg });
    else if (e instanceof dbx.DbxError && e.status === 0) setStatus({ state: 'idle', label: '오프라인 — 연결되면 동기화', error: '' });
    else setStatus({ state: 'error', label: '동기화 실패', error: msg });
  }
}

// 옛 자리(/web) 살피기: 아직 안 옮긴 Dropbox면 새 자리로 옮기고, 옮김 표시는 2주 뒤 지우고,
// 옮긴 뒤 옛 판이 써 둔 서재가 있으면 받아 합친 뒤 통째로 /old에 보관한다
async function checkLegacy() {
  const m = await dbx.meta(LEGACY_REMOTE);
  if (!m) return;
  const got = await dbx.download(LEGACY_REMOTE);
  const data = got ? await decodePayload(got.blob) : null;
  if (data?.movedTo) {
    if (Date.now() - Date.parse(m.server_modified) < LEGACY_KEEP_MS) return;
    await dbx.remove(LEGACY_REMOTE);
    if (!(await dbx.list(LEGACY_DIR)).length) await dbx.remove(LEGACY_DIR);
    return;
  }
  if (!(await dbx.meta(REMOTE))) {
    for (const [from, to] of [[`${LEGACY_DIR}/files`, FILES], [`${LEGACY_DIR}/backups`, BACKUPS], [LEGACY_REMOTE, REMOTE]]) {
      try { await dbx.move(from, to); } catch (e) { if (!(e instanceof dbx.DbxError && e.notFound)) throw e; }
    }
    await dbx.upload(LEGACY_REMOTE, new Blob([JSON.stringify({ app: APP_ID, schema: 2, movedTo: REMOTE })]), { mode: 'add' });
    return;
  }
  let merged = false;
  if (data && APP_IDS.includes(data.app) && (data.schema || 1) <= SCHEMA) {
    await applyRemote(data);
    state.changeSeq += 1;
    await kvSet('changeSeq', state.changeSeq);
    merged = true;
  }
  const t = new Date();
  await dbx.move(LEGACY_DIR, `/old/web-${dayKey(t).replaceAll('-', '')}-${t.toTimeString().slice(0, 8).replaceAll(':', '')}`, { autorename: true });
  return merged;
}

// 다른 기기의 기록 합치기
export async function applyRemote(data, { source = 'sync' } = {}) {
  let changed = false;
  let needUpload = false;
  const putDocs = [];
  const putPos = [];
  const putAnns = [];
  const putRev = [];
  const removedDocs = [];
  const replacedDocs = [];
  const remoteIds = { docs: new Set(), pos: new Set(), anns: new Set(), rev: new Set() };
  const take = (l, r) => !l || (r.updatedAt || 0) > (l.updatedAt || 0);

  for (const r of data.docs || []) {
    if (!r?.id) continue;
    remoteIds.docs.add(r.id);
    const l = state.docs.get(r.id);
    // 카테고리는 문서 기록과 따로 정한 시각(catAt)이 늦은 쪽을 쓴다 — 동기화 전인 기기에서 이름만 바꾼 기록이 이겨도
    // 이쪽에서 정한 카테고리가 되돌아가지 않게(합친 기록은 시각을 올려 다시 올린다). 서지정보(bibAt)·원본 칸(fileAt)도 같다
    const wins = (a, b, k) => a && b && !a.deleted && !b.deleted && (a[k] || 0) > (b[k] || 0);
    // base 기록에 from 쪽이 이긴 칸 묶음을 얹는다 — 얹을 것이 없으면 base 그대로
    const keepWinners = (base, from) => {
      let rec = base;
      if (wins(from, base, 'catAt')) rec = { ...rec, category: from.category, catAt: from.catAt };
      if (wins(from, base, 'bibAt')) {
        rec = { ...rec, bibAt: from.bibAt };
        for (const f of BIB_FIELDS) rec[f] = from[f] || (f === 'title' ? base.title : '');
      }
      if (wins(from, base, 'fileAt') && from.fileHash) {
        rec = { ...rec, fileAt: from.fileAt };
        for (const f of FILE_FIELDS) rec[f] = from[f];
      }
      return rec;
    };
    // 합친 결과가 다른 원본을 가리키면(다른 기기에서 원본 파일을 바꿨다, replace.js) 이쪽의 옛 변환본·옛 원본은 치운다
    const replaced = (rec) => l && !l.deleted && !rec.deleted && l.fileHash && rec.fileHash && l.fileHash !== rec.fileHash;
    if (take(l, r)) {
      const rec = keepWinners(r, l);
      if (rec !== r) { rec.updatedAt = (r.updatedAt || 0) + 1; needUpload = true; }
      state.docs.set(r.id, rec);
      putDocs.push(rec);
      changed = true;
      if (r.deleted && l && !l.deleted) removedDocs.push(l);
      else if (replaced(rec)) replacedDocs.push(l);
    } else {
      if ((l.updatedAt || 0) > (r.updatedAt || 0)) needUpload = true;
      const rec = keepWinners(l, r);
      if (rec !== l) {
        rec.updatedAt = Math.max(l.updatedAt || 0, r.updatedAt || 0) + 1;
        state.docs.set(r.id, rec);
        putDocs.push(rec);
        changed = true;
        needUpload = true;
        if (replaced(rec)) replacedDocs.push(l);
      }
    }
  }
  for (const r of data.pos || []) {
    if (!r?.docId) continue;
    remoteIds.pos.add(r.docId);
    const l = state.pos.get(r.docId);
    if (take(l, r)) { state.pos.set(r.docId, r); putPos.push(r); changed = true; } else if ((l.updatedAt || 0) > (r.updatedAt || 0)) needUpload = true;
  }
  const conflictBase = lastSyncAt;
  for (const r of data.anns || []) {
    if (!r?.id) continue;
    remoteIds.anns.add(r.id);
    const l = state.anns.get(r.id);
    // 양쪽에서 같은 메모를 따로 고쳤으면(지난 동기화 뒤 둘 다 바뀜) 진 쪽 메모도 따로 남긴다
    if (l && !l.deleted && !r.deleted && (l.note || r.note) && l.note !== r.note && conflictBase
      && (l.updatedAt || 0) > conflictBase && (r.updatedAt || 0) > conflictBase && source === 'sync') {
      const loser = take(l, r) ? l : r;
      if (loser.note) {
        const copy = { ...loser, id: uid('h'), note: `${loser.note}\n\n(다른 기기에서 같은 메모를 고쳐 따로 남김)`, createdAt: loser.createdAt || now(), updatedAt: now() };
        state.anns.set(copy.id, copy);
        putAnns.push(copy);
        needUpload = true;
      }
    }
    if (take(l, r)) {
      state.anns.set(r.id, r);
      putAnns.push(r);
      changed = true;
    } else if ((l.updatedAt || 0) > (r.updatedAt || 0)) needUpload = true;
  }
  for (const r of data.rev || []) {
    if (!r?.annId) continue;
    remoteIds.rev.add(r.annId);
    const l = state.rev.get(r.annId);
    if (take(l, r)) { state.rev.set(r.annId, r); putRev.push(r); changed = true; } else if ((l.updatedAt || 0) > (r.updatedAt || 0)) needUpload = true;
  }
  // 이쪽에만 있는 기록 → 올려야 한다
  if ([...state.docs.keys()].some((k) => !remoteIds.docs.has(k)) || [...state.anns.keys()].some((k) => !remoteIds.anns.has(k))
    || [...state.pos.keys()].some((k) => !remoteIds.pos.has(k)) || [...state.rev.keys()].some((k) => !remoteIds.rev.has(k))) needUpload = true;

  // 독서 시간: 기기마다 따로 — 남의 기기 기록은 그쪽 것이 정본
  for (const [dev, rec] of Object.entries(data.stats || {})) {
    if (dev === state.deviceId) continue;
    const mine = state.stats[dev];
    if (!mine || (rec?._u || 0) > (mine._u || 0)) { state.stats[dev] = rec; changed = true; }
  }
  if (data.stats && !data.stats[state.deviceId] && state.stats[state.deviceId]) needUpload = true;
  await kvSet('stats', state.stats);

  // 기다리는 사이 이 기기에서 고친 것이 있으면 그 최신본을 쓴다
  if (putDocs.length) await db.putMany('docs', putDocs.map((r) => state.docs.get(r.id) || r));
  if (putPos.length) await db.putMany('pos', putPos.map((r) => state.pos.get(r.docId) || r));
  if (putAnns.length) {
    await db.putMany('anns', putAnns.map((r) => state.anns.get(r.id) || r));
    for (const a of putAnns) {
      let set = state.annsByDoc.get(a.docId);
      if (!set) state.annsByDoc.set(a.docId, (set = new Set()));
      set.add(a.id);
    }
  }
  if (putRev.length) await db.putMany('rev', putRev.map((r) => state.rev.get(r.annId) || r));
  for (const d of removedDocs) {
    await dropDocCache(d.id);
    await db.del('info', d.id);
    state.info.delete(d.id);
    if (!liveDocs().some((x) => x.fileHash === d.fileHash)) {
      await db.del('files', d.fileHash);
      (await localFileHashes()).delete(d.fileHash);
    }
  }
  for (const d of replacedDocs) {
    await dropDocCache(d.id);
    // 글자 수·장 위치는 새 원본으로 다시 만들게(prepareMissing·처음 열 때) — 읽는 속도 기록과 표지(대개 같은 책)는 남긴다
    const info = state.info.get(d.id);
    if (info) {
      const keep = { docId: d.id, speed: info.speed, cover: info.cover };
      state.info.set(d.id, keep);
      await db.put('info', keep);
    }
    if (!liveDocs().some((x) => x.fileHash === d.fileHash)) {
      await db.del('files', d.fileHash);
      (await localFileHashes()).delete(d.fileHash);
    }
  }
  if (changed) {
    // pos: 다른 기기의 읽던 자리가 들어온 문서 — 열려 있으면 그 자리로 따라간다(reader/index.js)
    emit('remote-applied', { pos: putPos.map((r) => r.docId) });
    emit('docs', {});
    emit('anns', {});
  }
  return { changed, needUpload };
}

function remoteName(doc) {
  return `${FILES}/${doc.fileHash}.${doc.format}`;
}

// Dropbox /files 목록 — 한 번 읽은 것을 쓰되, maxAge(밀리초)보다 오래됐으면 새로 읽는다
let remoteFilesAt = 0;
async function listRemoteFiles({ maxAge = Infinity } = {}) {
  if (remoteFiles && Date.now() - remoteFilesAt <= maxAge) return remoteFiles;
  const entries = await dbx.list(FILES);
  remoteFiles = new Set(entries.filter((e) => e['.tag'] === 'file').map((e) => e.name));
  remoteFilesAt = Date.now();
  return remoteFiles;
}

async function uploadMissingFiles() {
  const local = await localFileHashes();
  const docs = liveDocs().filter((d) => d.fileHash && local.has(d.fileHash));
  if (!docs.length) return;
  const have = await listRemoteFiles();
  const todo = [];
  const seen = new Set();
  for (const d of docs) {
    const name = `${d.fileHash}.${d.format}`;
    if (have.has(name) || seen.has(name)) continue;
    seen.add(name);
    todo.push(d);
  }
  let i = 0;
  let failed = 0;
  let lastError = null;
  for (const d of todo) {
    i++;
    setStatus({ state: 'busy', label: `원본 올리는 중 ${i}/${todo.length}` });
    const blob = await getFile(d.fileHash);
    if (!blob) continue;
    try {
      await dbx.upload(remoteName(d), blob, { mode: 'add' });
      have.add(`${d.fileHash}.${d.format}`);
    } catch (e) {
      if (e instanceof dbx.DbxError && e.conflict) { have.add(`${d.fileHash}.${d.format}`); continue; }
      if (e instanceof dbx.DbxError && (e.auth || e.status === 0)) throw e;
      failed++;
      lastError = e;
    }
  }
  return failed ? { failed, error: /insufficient_space/.test(lastError?.summary || '') ? 'Dropbox 공간이 부족합니다' : (lastError?.message || '') } : null;
}

async function dailySnapshot() {
  const today = dayKey();
  const last = await kvGet('lastSnapshot', '');
  if (last === today || !remoteRev) return;
  await dbx.copy(REMOTE, `${BACKUPS}/library-${today}.json.gz`);
  await kvSet('lastSnapshot', today);
}

// 오프라인에서도 막힘 없게: 이 기기에 없는 원본을 모두 받아 두고(설정에서 끌 수 있음, 데이터 절약 모드면 건너뜀) 미리 펼쳐 둔다
let keeping = false;
async function keepLocal() {
  if (keeping) return;
  keeping = true;
  try {
    if (state.app.keepOffline !== false && navigator.onLine && !navigator.connection?.saveData) {
      const n = await downloadAll((i, total) => setStatus({ state: 'busy', label: `원본 받는 중 ${i}/${total}` }));
      if (n) {
        navigator.storage?.persist?.().catch(() => {});
        if (status.state === 'busy') setStatus({ state: 'idle', label: '동기화됨', lastSync: lastSyncAt, error: '' });
      }
    }
    await prepareMissing({ fetchFile: (d) => fetchRemoteFile(d) });
  } finally {
    keeping = false;
  }
}
export function keepLocalNow() {
  return keepLocal();
}

// 글자 인식 결과는 다른 기기와 나눈다 — 휴대폰에서 읽으면 오래 걸리므로 컴퓨터에서 읽은 것을 그대로 쓰게. 같은 원본이면 같은 파일(원본 해시가 이름)
const OCR_DIR = '/ocr';
const ocrPath = (doc) => `${OCR_DIR}/${doc.fileHash}.json.gz`;
const ocrRevKey = (doc) => `ocrRev:${doc.fileHash}`;
const ocrCountKey = (doc) => `ocrCount:${doc.fileHash}`;

// 다른 기기가 읽은 쪽 받아 합치기 → 새로 받은 쪽 수. wait: Dropbox 에 있는지 묻기를 기다리는 한도(문서를 열 때는 짧게)
export async function pullOcr(doc, { onStatus, wait = 5000 } = {}) {
  return (await pullOcrRemote(doc, { onStatus, wait })).added;
}

// → { added: 새로 받은 쪽 수, known: Dropbox 쪽을 확인했나, rev: Dropbox 사본의 판(없으면 null) }
async function pullOcrRemote(doc, { onStatus, wait = 0 } = {}) {
  if (navigator.onLine === false || !(await dbx.isConnected())) return { added: 0, known: false, rev: null };
  const path = ocrPath(doc);
  const ask = dbx.meta(path);
  // 연결이 나쁠 때 문서 열기를 붙잡지 않게 — 문서를 열 때는 있는지 묻는 것만 짧게 기다린다
  const m = wait ? await Promise.race([ask, new Promise((resolve) => { setTimeout(() => resolve(undefined), wait); })]) : await ask;
  if (m === undefined) { ask.catch(() => {}); return { added: 0, known: false, rev: null }; }
  if (!m) return { added: 0, known: true, rev: null };
  const have = await ocrDonePages(doc);
  // 판(rev)이 그대로여도 이 기기 쪽이 지난번보다 적으면(문서를 지웠다 다시 넣었을 때) 다시 받는다 — 예전엔 받지 않고 넘어가
  // 다른 기기가 읽은 쪽이 돌아오지 않았고, 그 뒤 이 기기에서 읽은 쪽만으로 Dropbox 사본을 덮어써 지웠다
  if (m.rev === await kvGet(ocrRevKey(doc), null) && have.size >= (await kvGet(ocrCountKey(doc), 0))) return { added: 0, known: true, rev: m.rev };
  onStatus?.('다른 기기에서 읽은 글 받는 중');
  const got = await dbx.download(path);
  if (!got) return { added: 0, known: true, rev: null };
  const data = await decodePayload(got.blob);
  let added = 0;
  for (const [p, rec] of Object.entries(data?.pages || {})) {
    if (have.has(Number(p))) continue;
    await putOcrPage(doc, Number(p), rec);
    added++;
  }
  const rev = got.meta?.rev || m.rev;
  await kvSet(ocrRevKey(doc), rev);
  await kvSet(ocrCountKey(doc), have.size + added);
  return { added, known: true, rev };
}

// 이 기기에서 읽은 쪽 올리기 — 다른 기기가 올린 쪽을 먼저 받아 합치고(끝까지 기다린다), 받은 판일 때만 바꿔 쓴다.
// 그 사이 다른 기기가 올렸으면(충돌) 다시 받아 합친 뒤 올린다. 예전엔 문서 열 때처럼 5초만 기다린 확인이 늦으면 받지 않은 채
// 덮어써(overwrite) 다른 기기가 읽은 쪽을 지웠다
export async function pushOcr(doc) {
  if (navigator.onLine === false || !(await dbx.isConnected())) return false;
  for (let tries = 0; tries < 3; tries++) {
    const remote = await pullOcrRemote(doc);
    if (!remote.known) return false;
    const recs = await ocrRecords(doc);
    if (!recs.size) return false;
    const blob = await encodePayload({ app: APP_ID, kind: 'ocr', fileHash: doc.fileHash, savedAt: Date.now(), pages: Object.fromEntries(recs) });
    try {
      const res = await dbx.upload(ocrPath(doc), blob, { mode: remote.rev ? { '.tag': 'update', update: remote.rev } : 'add' });
      await kvSet(ocrRevKey(doc), res.rev);
      await kvSet(ocrCountKey(doc), recs.size);
      return true;
    } catch (e) {
      if (e instanceof dbx.DbxError && e.conflict) continue;
      throw e;
    }
  }
  return false;
}

// 올리지 못한 쪽이 남아 있으면(읽을 때 인터넷이 끊겼으면) 올린다
export async function pushOcrIfBehind(doc, localCount) {
  if ((await kvGet(ocrCountKey(doc), 0)) >= localCount) return false;
  return pushOcr(doc);
}

// 이 기기에 없는 원본을 Dropbox에서 받아 오기
export async function fetchRemoteFile(doc, onStatus) {
  if (!(await dbx.isConnected())) return null;
  onStatus?.('Dropbox에서 원본 받는 중');
  const got = await dbx.download(remoteName(doc), {
    onProgress: (p, n, total) => onStatus?.(`Dropbox에서 원본 받는 중 ${total ? Math.round(p * 100) : Math.round(n / 1024)}${total ? '%' : 'KB'}`),
  });
  if (!got) return null;
  const hash = await sha256Hex(got.blob);
  if (hash !== doc.fileHash) throw new Error('받은 원본이 기록과 다릅니다(파일 손상).');
  await putFile(got.blob, doc.fileName);
  noteFileStored(hash);
  return got.blob;
}

// 받았는데 기기에 넣지 못한 원본(저장 공간 부족·받은 파일이 기록과 다름) — 저절로 받을 때는 6시간 동안 다시 받지 않는다
// (동기화가 끝날 때마다 큰 파일을 휴대폰 데이터로 되풀이해 받지 않게). 설정에서 '모두 받기'를 누르면 바로 다시 해 본다
const fetchFailedAt = new Map();
const FETCH_RETRY_MS = 6 * 3600000;
export async function downloadAll(onProgress, { fresh = false } = {}) {
  const local = await localFileHashes(true);
  const want = liveDocs().filter((d) => d.fileHash && !local.has(d.fileHash));
  if (!want.length) return 0;
  // Dropbox에도 없는 원본(독서 사본만 옮겨 온 문서 등)은 받으러 가지 않는다. 목록은 처음 읽은 것을 쓰므로 그 뒤 다른 기기가 올린 원본이
  // 빠져 있을 수 있다 — 목록에 없는 문서가 있으면 새로 읽는다(저절로 받을 때는 3분에 한 번, 설정에서 누르면 바로)
  const inList = (set, d) => set.has(`${d.fileHash}.${d.format}`);
  let have = await listRemoteFiles().catch(() => null);
  if (have && want.some((d) => !inList(have, d))) have = await listRemoteFiles({ maxAge: fresh ? 0 : 3 * 60000 }).catch(() => have);
  const recentlyFailed = (d) => !fresh && Date.now() - (fetchFailedAt.get(d.fileHash) || 0) < FETCH_RETRY_MS;
  const todo = want.filter((d) => (!have || inList(have, d)) && !recentlyFailed(d));
  let i = 0;
  for (const d of todo) {
    i++;
    onProgress?.(i, todo.length, d.title);
    try {
      await fetchRemoteFile(d);
      fetchFailedAt.delete(d.fileHash);
    } catch (e) {
      console.warn(e);
      // 인터넷이 끊긴 것·다시 연결해야 하는 것은 기억하지 않는다(연결되면 곧바로 다시 받게)
      if (!(e instanceof dbx.DbxError && (e.status === 0 || e.auth))) fetchFailedAt.set(d.fileHash, Date.now());
    }
  }
  return todo.length;
}

export async function connectedAccount() {
  return dbx.accountInfo();
}

export async function disconnectDropbox() {
  await dbx.disconnect();
  connected = false;
  settleFresh(Infinity, false);
  remoteRev = null;
  remoteFiles = null;
  await kvSet('remoteRev', null);
  setStatus({ state: 'off', label: 'Dropbox 연결 안 됨' });
}

export function lastSync() {
  return lastSyncAt;
}

export function isBlockedByNewer() {
  return blockedByNewer;
}
