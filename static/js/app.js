// SubDesk 字幕工作台：主程式
import {
  $, $$, h, esc, clamp, cps, uid, fmtClock, fmtDur, fmtShort, parseTime, debounce, needSpace,
  realign, round3, clampChars, download, isTyping, idbGet, idbSet,
} from './util.js';
import {
  segmentTokens, fixTiming, tokensFromLines, applyReplacements, findFillers, removeFiller, DEFAULT_SEG, joinText,
} from './segment.js';
import { toSRT, toVTT, toASS, toTranscript, parseCues, looksLikeCues } from './exporters.js';
import { Waveform } from './waveform.js';

// ───────────────────────── 預設值 ─────────────────────────
const DEFAULT_STYLE = {
  font: 'Microsoft JhengHei', weight: 900, size: 84, color: '#ffffff', stroke: 9, strokeColor: '#000000',
  shadow: 0, shadowColor: '#000000', shadowOpacity: 0.6, box: false, boxColor: '#000000', boxOpacity: 0.55, boxPad: 14,
  bottom: 70, offsetX: 0, align: 'center', letter: 0, italic: false, underline: false,
  trFont: '', trWeight: 0, trSize: 50, trColor: '#ffffff', trStroke: 6, trGap: 8, karaoke: false, hlColor: '#ffe14d',
};
const BUILTIN_FONTS = [
  ['Microsoft JhengHei', '微軟正黑體'], ['PMingLiU', '新細明體'],
  ['DFKai-SB', '標楷體'], ['Arial Black', 'Arial Black'], ['Segoe UI', 'Segoe UI'],
];
const TR_LANGS = [['en', 'English 英文'], ['ja', '日本語 日文'], ['ko', '한국어 韓文'], ['zh-TW', '繁體中文'], ['zh-CN', '简体中文'],
  ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['th', 'ไทย 泰文'], ['vi', 'Tiếng Việt 越南文'], ['id', 'Bahasa Indonesia']];
const SPEEDS = [1, 1.25, 1.5, 2, 0.75];
const TIPS = [
  '點兩下字幕就能改字，改完每個字的時間會自動對回去',
  '播放到要斷開的地方按 B，就會在那個字前面剪開',
  '按 [ 或 ] 把這句的開始／結束設在播放位置',
  '拖拉波形下方的字幕區塊邊緣可以微調起訖，開著「切點偵測」會吸到沒聲音的地方',
  '打開「字幕樣式」後，直接在影片上拖曳字幕可以移動位置，拖右下角綠點可以改字級',
  '翻譯完成後，在翻譯選單切到「原文＋翻譯」就會顯示兩種語言',
  '改字時按 Enter 會在游標處剪開；句首按 Backspace 併到上一句，句尾按 Delete 併下一句',
  '「我的詞庫」的專有名詞會一起送去辨識，人名、品牌名更準',
  '「自動替換」可以把常見錯字一次改掉，新專案也會自動套用',
];

// ───────────────────────── 狀態 ─────────────────────────
const S = {
  p: null, lines: [], cur: -1,
  dur: 0, fps: 30,
  undo: [], redo: [],
  trMode: 'orig', style: { ...DEFAULT_STYLE }, seg: { ...DEFAULT_SEG },
  snap: true, follow: true,
  fileByProject: new Map(), localFile: null, fileURL: null,
  editing: null, rows: [], rowK: -1, ovKey: null, ovK: -1, ovScale: 1,
  search: '', fillers: [], fonts: [], dict: { keyterms: [], replacements: [] },
  dirty: false, lastT: -1, listScrolledAt: 0, waveScrolledAt: 0, lastShift: null, dragOrig: null,
  pendingSeg: null, health: {},
};
const video = $('#video');
const list = $('#list');

// ───────────────────────── API ─────────────────────────
async function api(method, url, body) {
  const opt = { method, headers: {} };
  if (body !== undefined) { opt.headers['Content-Type'] = 'application/json'; opt.body = JSON.stringify(body); }
  const r = await fetch(url, opt);
  if (!r.ok) {
    let msg = '';
    try { msg = (await r.json()).detail; } catch { /* ignore */ }
    throw new Error(typeof msg === 'string' && msg ? msg : `HTTP ${r.status}`);
  }
  return r.json();
}

function uploadRaw(url, file, onProgress) {
  return new Promise((res, rej) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () => {
      if (x.status >= 200 && x.status < 300) res(JSON.parse(x.responseText));
      else { let m; try { m = JSON.parse(x.responseText).detail; } catch { /* */ } rej(new Error(m || `HTTP ${x.status}`)); }
    };
    x.onerror = () => rej(new Error('上傳失敗，伺服器是不是關掉了？'));
    x.send(file);
  });
}

async function pollJob(id, onUpdate) {
  for (;;) {
    const j = await api('GET', `/api/jobs/${id}`);
    onUpdate?.(j);
    if (j.status === 'done') return j;
    if (j.status === 'error') throw new Error(j.error || '處理失敗');
    await new Promise((r) => setTimeout(r, 900));
  }
}

// ───────────────────────── 小元件：提示、對話框、選單 ─────────────────────────
let toastTimer;
function toast(msg, type = '') {
  const t = $('#toast');
  t.textContent = msg;
  t.className = 'toast show ' + type;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.className = 'toast'; }, type === 'error' ? 5000 : 2200);
}

function modal({ title, body, actions = [], wide = false, side = false, closable = true, onClose }) {
  const back = h('div', { class: 'modal-back' + (side ? ' side' : '') });
  const box = h('div', { class: 'modal' + (wide ? ' wide' : '') });
  const bodyEl = h('div', { class: 'modal-body' });
  if (body) bodyEl.append(body);
  const foot = h('div', { class: 'modal-foot' });
  const m = {
    el: box, body: bodyEl, foot,
    close() { back.remove(); document.removeEventListener('keydown', onKey, true); onClose?.(); },
    setActions(acts) {
      foot.replaceChildren(...acts.map((a) => {
        const b = h('button', { class: 'pill' + (a.primary ? ' green' : '') + (a.danger ? ' danger' : ''), disabled: a.disabled },
          a.label);
        b.onclick = async () => {
          if (a.onClick) {
            const r = await a.onClick(m, b);
            if (r === false) return;
          }
          m.close();
        };
        return b;
      }));
    },
    setClosable(v) { closable = v; closeBtn.classList.toggle('hidden', !v); },
  };
  const closeBtn = h('button', { class: 'icon-btn', title: '關閉', onclick: () => closable && m.close() },
    svgIcon('M6 6l12 12M18 6 6 18'));
  box.append(h('div', { class: 'modal-head' }, title, h('div', { class: 'spacer' }), closeBtn), bodyEl, foot);
  back.append(box);
  back.addEventListener('mousedown', (e) => { if (e.target === back && closable) m.close(); });
  const onKey = (e) => { if (e.key === 'Escape' && closable && !isTyping(e)) { e.stopPropagation(); m.close(); } };
  document.addEventListener('keydown', onKey, true);
  m.setActions(actions);
  m.setClosable(closable);
  $('#modalRoot').append(back);
  return m;
}

function svgIcon(d) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('viewBox', '0 0 24 24');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', d);
  s.append(p);
  return s;
}

function showMenu(anchor, items) {
  $$('.menu').forEach((m) => m.remove());
  const menu = h('div', { class: 'menu' });
  for (const it of items) {
    if (it === '-') { menu.append(h('hr')); continue; }
    const b = h('button', { class: it.on ? 'on' : '', disabled: it.disabled }, it.label);
    if (it.disabled) b.style.opacity = '.4';
    b.onclick = () => { menu.remove(); it.onClick?.(); };
    menu.append(b);
  }
  document.body.append(menu);
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  menu.style.left = clamp(r.left, 8, innerWidth - mw - 8) + 'px';
  menu.style.top = (r.bottom + 6 + mh > innerHeight ? r.top - mh - 6 : r.bottom + 6) + 'px';
  setTimeout(() => {
    const off = (e) => { if (!menu.contains(e.target)) { menu.remove(); document.removeEventListener('mousedown', off); } };
    document.addEventListener('mousedown', off);
  });
}

function field(label, control, hint) {
  return h('div', { class: 'field' }, h('label', {}, label), control, hint ? h('div', { class: 'hint' }, hint) : null);
}
function segControl(options, value, onChange) {
  const wrap = h('div', { class: 'seg' });
  const set = (v) => { value = v; $$('button', wrap).forEach((b) => b.classList.toggle('on', b.dataset.v === String(v))); };
  for (const [v, label] of options) {
    wrap.append(h('button', { 'data-v': String(v), onclick: (e) => { e.preventDefault(); set(v); onChange?.(v); } }, label));
  }
  set(value);
  wrap.value = () => value;
  return wrap;
}
function selectEl(options, value) {
  const s = h('select', { class: 'inp' });
  for (const [v, label] of options) s.append(h('option', { value: v, selected: v === value }, label));
  return s;
}

// ───────────────────────── 首頁 ─────────────────────────
const LANG_LABEL = { zh: '中文', yue: '粵語', en: '英文', ja: '日文', ko: '韓文' };
function ago(sec) {
  const d = Date.now() / 1000 - sec;
  if (d < 60) return '剛剛';
  if (d < 3600) return `${Math.floor(d / 60)} 分鐘前`;
  if (d < 86400) return `${Math.floor(d / 3600)} 小時前`;
  if (d < 86400 * 30) return `${Math.floor(d / 86400)} 天前`;
  return new Date(sec * 1000).toLocaleDateString();
}

async function showHome() {
  await closeProject();
  document.body.classList.add('no-project');
  $('#projName').textContent = '—';
  $('#lineCount').textContent = '';
  const box = $('#projectList');
  box.className = 'project-grid' + (localStorage.homeView === 'list' ? ' list' : '');
  $$('#viewToggle button').forEach((b) => b.classList.toggle('on', b.dataset.v === (localStorage.homeView || 'grid')));
  try {
    S.health = await api('GET', '/api/health');
  } catch { S.health = {}; }
  const warn = $('#homeWarn');
  const msgs = [];
  if (S.health.elevenlabs === false) msgs.push('還沒設定 ElevenLabs API Key：辨識前先到右上角「設定」填入。');
  if (S.health.ffmpeg === false) msgs.push('找不到 ffmpeg，無法抽取聲音。');
  warn.textContent = msgs.join(' ');
  warn.classList.toggle('hidden', !msgs.length);
  let projects = [];
  try { projects = await api('GET', '/api/projects'); } catch (e) { box.innerHTML = `<div class="err">${esc(e.message)}</div>`; return; }
  box.replaceChildren();
  $('#drop').classList.toggle('big', !projects.length);
  for (const p of projects) {
    const del = h('button', { class: 'del', title: '刪除專案' }, svgIcon('M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13'));
    del.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`確定刪除「${p.name}」？字幕和設定都會刪掉（你的原始影片不受影響）。`)) return;
      await api('DELETE', `/api/projects/${p.id}`);
      showHome();
    };
    const thumb = h('div', { class: 'thumb' }, p.thumb ? null : svgIcon('M4 6h16v12H4zM10 9.5v5l4-2.5z'), h('span', { class: 'dur' }, fmtDur(p.duration)));
    if (p.thumb) thumb.style.backgroundImage = `url(/api/projects/${p.id}/thumb?t=${Math.round(p.updatedAt)})`;
    if (p.status === 'processing' && !p.lines) thumb.append(h('span', { class: 'badge' }, '未完成'));
    const lang = (LANG_LABEL[p.lang] || '自動') + ((p.lang === 'zh' || !p.lang) && p.script === 'tw' ? '（繁體）' : '');
    const meta = p.lines ? `${lang} · ${p.chars.toLocaleString()} 字 · ${p.lines} 句 · ${p.cpm} 字/分` : lang;
    box.append(h('div', { class: 'pcard', onclick: () => { location.hash = `#/p/${p.id}`; } },
      thumb, del,
      h('div', { class: 'info' }, h('div', { class: 'name' }, p.name), h('div', { class: 'meta' }, meta),
        h('div', { class: 'when' }, `更新於 ${ago(p.updatedAt)}`))));
  }
}

function setupHome() {
  const drop = $('#drop');
  const cover = $('#dropCover');
  const pickNew = () => pickMedia().then((r) => r && newProjectDialog(r.file, r.handle));
  $('#btnPick').onclick = pickNew;
  $('#btnNew').onclick = pickNew;
  $$('#viewToggle button').forEach((b) => { b.onclick = () => { localStorage.homeView = b.dataset.v; showHome(); }; });
  // 整個首頁都可以拖檔案進來
  let depth = 0;
  const onHome = () => document.body.classList.contains('no-project');
  const isFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
  window.addEventListener('dragenter', (e) => { if (!onHome() || !isFiles(e)) return; depth++; cover.classList.remove('hidden'); drop.classList.add('over'); });
  window.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; cover.classList.add('hidden'); drop.classList.remove('over'); } });
  window.addEventListener('dragover', (e) => { if (isFiles(e)) e.preventDefault(); });
  window.addEventListener('drop', async (e) => {
    if (!isFiles(e)) return;
    e.preventDefault();
    depth = 0; cover.classList.add('hidden'); drop.classList.remove('over');
    if (!onHome()) return;
    const item = e.dataTransfer.items?.[0];
    let handle = null;
    try { handle = item?.getAsFileSystemHandle ? await item.getAsFileSystemHandle() : null; } catch { handle = null; }
    const file = e.dataTransfer.files[0];
    if (file) newProjectDialog(file, handle);
  });
  $('#btnDemo').onclick = async () => {
    toast('正在產生示範專案…');
    try {
      const r = await api('POST', '/api/projects/demo');
      location.hash = `#/p/${r.project}`;
    } catch (e) { toast(e.message, 'error'); }
  };
}

/** 選影片檔；Chrome/Edge 會順便記住檔案位置，下次不用重選 */
async function pickMedia() {
  if (window.showOpenFilePicker) {
    try {
      const [handle] = await window.showOpenFilePicker({
        types: [{ description: '影片或音檔', accept: { 'video/*': ['.mp4', '.mov', '.mkv', '.webm', '.avi', '.m4v'], 'audio/*': ['.mp3', '.m4a', '.wav', '.aac', '.flac', '.ogg'] } }],
      });
      return { file: await handle.getFile(), handle };
    } catch (e) {
      if (e.name === 'AbortError') return null;
    }
  }
  return new Promise((res) => {
    const inp = $('#filePick');
    inp.value = '';
    inp.onchange = () => res(inp.files[0] ? { file: inp.files[0], handle: null } : null);
    inp.click();
  });
}

function newProjectDialog(file, handle) {
  if (S.health.elevenlabs === false) {
    toast('先在「設定」貼上 ElevenLabs API Key，才能辨識', 'error');
    settingsDialog();
    return;
  }
  const isVertical = { v: false };
  const lang = selectEl([['', '自動偵測'], ['zh', '中文（國語）'], ['yue', '粵語'], ['en', '英文'], ['ja', '日文'], ['ko', '韓文']], 'zh');
  const script = segControl([['tw', '轉成繁體（台灣）'], ['keep', '保持辨識原樣']], 'tw');
  const layout = segControl([[16, '橫式影片（每行 16 字）'], [10, '直式影片（每行 10 字）']], 16);
  const diarize = h('input', { type: 'checkbox' });
  const useTerms = h('input', { type: 'checkbox', checked: true });
  // 偵測直式
  if (file.type.startsWith('video/')) {
    const v = document.createElement('video');
    v.preload = 'metadata';
    v.src = URL.createObjectURL(file);
    v.onloadedmetadata = () => {
      if (v.videoHeight > v.videoWidth) { isVertical.v = true; $$('button', layout).find((b) => b.dataset.v === '10')?.click(); }
      URL.revokeObjectURL(v.src);
    };
  }
  const body = h('div', {},
    h('div', { class: 'note' }, h('b', {}, file.name), `　${(file.size / 1024 / 1024).toFixed(1)} MB`),
    h('div', { class: 'row2' }, field('說話語言', lang), field('文字', script)),
    field('版面', layout),
    h('div', { class: 'field' },
      h('label', { class: 'check' }, useTerms, '使用「我的詞庫」的專有名詞（ElevenLabs 會多收約 20%）'),
      h('label', { class: 'check' }, diarize, '分辨不同說話者（訪談、對談適用）')),
  );
  modal({
    title: '新專案', body, actions: [
      { label: '取消' },
      {
        label: '開始辨識', primary: true, onClick: () => {
          startUpload(file, handle, {
            lang: lang.value, script: script.value(), maxChars: Number(layout.value()),
            diarize: diarize.checked, keyterms: useTerms.checked,
          });
        },
      },
    ],
  });
}

async function startUpload(file, handle, opt) {
  const bar = h('div', {}), prog = h('div', { class: 'progress' }, bar);
  const stage = h('span', {}, '上傳中'), pct = h('span', { class: 'mono muted' }, '');
  const note = h('div', { class: 'hint', style: { marginTop: '8px', fontSize: '12.5px', color: '#8d8d93' } }, '');
  const m = modal({ title: '處理中', body: h('div', {}, h('div', { class: 'stage-text' }, stage, pct), prog, note), closable: false, actions: [] });
  const setP = (p) => { prog.classList.remove('indet'); bar.style.width = Math.round(p * 100) + '%'; pct.textContent = Math.round(p * 100) + '%'; };
  try {
    const q = new URLSearchParams({ name: file.name, lang: opt.lang, script: opt.script, diarize: opt.diarize ? 1 : 0, keyterms: opt.keyterms ? 1 : 0, size: file.size });
    const r = await uploadRaw(`/api/projects/upload?${q}`, file, (p) => setP(p * 0.15));
    S.fileByProject.set(r.project, file);
    if (handle) idbSet('h:' + r.project, handle);
    S.pendingSeg = { pid: r.project, seg: { maxChars: opt.maxChars } };
    await pollJob(r.job, (j) => {
      stage.textContent = j.stage || '處理中';
      if (j.stage === 'AI 語音辨識中') {
        prog.classList.add('indet');
        pct.textContent = `${Math.round(j.elapsed)} 秒`;
        note.textContent = '雲端辨識通常是影片長度的 5–10%，13 分鐘的影片大約 1 分鐘。';
      } else setP(0.15 + j.progress * 0.85);
    });
    m.close();
    location.hash = `#/p/${r.project}`;
  } catch (e) {
    prog.classList.remove('indet');
    stage.textContent = '失敗了';
    note.replaceChildren(h('div', { class: 'err' }, e.message));
    m.setClosable(true);
    m.setActions([{ label: '關閉', onClick: () => { showHome(); } }]);
  }
}

// ───────────────────────── 開啟專案 ─────────────────────────
async function closeProject() {
  if (S.p) { commitEdit(); await saveNow(); }
  video.pause();
  S.p = null; S.lines = []; S.cur = -1; S.undo = []; S.redo = [];
  video.removeAttribute('src'); video.load();
  if (S.fileURL) { URL.revokeObjectURL(S.fileURL); S.fileURL = null; }
  S.localFile = null;
  document.title = 'SubDesk 字幕工作台';
}

async function openProject(id) {
  if (S.p?.id === id) return;
  await closeProject();
  let p;
  try { p = await api('GET', `/api/projects/${id}`); } catch (e) { toast(e.message, 'error'); location.hash = '#/'; return; }
  if (!p.tokens?.length && !p.lines?.length) { unfinishedDialog(p); return; }
  try { S.dict = await api('GET', '/api/dict'); } catch { /* */ }
  S.p = p;
  S.style = { ...DEFAULT_STYLE, ...(S.defaultStyle || {}), ...(p.style || {}) };
  S.seg = { ...DEFAULT_SEG, ...(p.settings?.seg || {}) };
  S.trMode = p.settings?.trMode || 'orig';
  const media = p.media || {};
  S.dur = media.duration || (p.tokens?.length ? p.tokens[p.tokens.length - 1].e + 1 : 0);
  S.fps = media.fps || 30;
  if (!p.lines?.length) {
    if (S.pendingSeg?.pid === id) S.seg = { ...S.seg, ...S.pendingSeg.seg };
    else if (media.height > media.width) S.seg.maxChars = 10;
    p.lines = segmentTokens(p.tokens, S.seg, S.dur);
    const n = applyReplacements(p.lines, S.dict.replacements);
    if (n) toast(`詞庫自動替換了 ${n} 處`);
    S.dirty = true;
  }
  S.pendingSeg = null;
  S.lines = p.lines;
  document.body.classList.remove('no-project');
  $('#projName').textContent = p.name;
  document.title = `${p.name} · SubDesk`;
  S.cur = -1;
  let peaks = { peaks: [], rate: 100 };
  try { peaks = await api('GET', `/api/projects/${id}/peaks`); } catch { /* */ }
  wave.setData(peaks.peaks, peaks.rate, S.dur);
  $('#durTime').textContent = fmtDur(S.dur);
  $('#zoom').value = 0; $('#zoomPct').textContent = '0%';
  await setupMedia(p);
  renderList();
  if (S.lines.length) setCur(0);
  updateFillers(); updateTrButton(); applyStyle(); updateInfo(); updateStats(); updateUndoBtns();
  requestAnimationFrame(() => { wave.resize(); layoutOverlay(); });
  if (S.dirty) scheduleSave();
}

function unfinishedDialog(p) {
  modal({
    title: '這個專案還沒辨識完成',
    body: h('div', { class: 'note' }, '可能是辨識途中失敗（例如還沒設定 API Key），或伺服器中途重開了。可以用已經抽出的聲音重新辨識，或刪掉專案重新上傳。'),
    actions: [
      { label: '刪除專案', danger: true, onClick: async () => { await api('DELETE', `/api/projects/${p.id}`); location.hash = '#/'; showHome(); } },
      {
        label: '重新辨識', primary: true, onClick: async () => {
          try {
            const r = await api('POST', `/api/projects/${p.id}/retranscribe`);
            const m = modal({ title: '重新辨識中', body: h('div', { class: 'progress indet' }, h('div')), closable: false });
            try { await pollJob(r.job); m.close(); S.p = null; openProject(p.id); } catch (e) { m.close(); toast(e.message, 'error'); location.hash = '#/'; }
          } catch (e) { toast(e.message, 'error'); location.hash = '#/'; }
        },
      },
    ],
    onClose: () => { if (!S.p) location.hash = '#/'; },
  });
}

async function setupMedia(p) {
  const file = S.fileByProject.get(p.id);
  $('#noVideo').classList.add('hidden');
  if (file) { useFile(file); return; }
  if (p.media?.served) { video.src = `/api/projects/${p.id}/media`; return; }
  video.src = `/api/projects/${p.id}/audio`;
  if (p.media?.hasVideo === false) return; // 純音檔
  $('#nvName').textContent = p.media?.fileName || '';
  $('#noVideo').classList.remove('hidden');
  const handle = await idbGet('h:' + p.id);
  const quick = $('#btnRelinkQuick');
  quick.classList.toggle('hidden', !handle);
  quick.onclick = async () => {
    try {
      if ((await handle.queryPermission?.({ mode: 'read' })) !== 'granted') await handle.requestPermission?.({ mode: 'read' });
      useFile(await handle.getFile());
    } catch (e) { toast('讀不到上次的檔案（可能被移動了），請重新選擇。', 'error'); }
  };
}

function useFile(file) {
  const t = video.currentTime || 0;
  if (S.fileURL) URL.revokeObjectURL(S.fileURL);
  S.localFile = file;
  S.fileURL = URL.createObjectURL(file);
  video.src = S.fileURL;
  video.currentTime = t;
  if (S.p) S.fileByProject.set(S.p.id, file);
  $('#noVideo').classList.add('hidden');
}

async function relink() {
  const r = await pickMedia();
  if (!r) return false;
  const m = S.p.media || {};
  if (m.fileName && r.file.name !== m.fileName && !confirm(`檔名不一樣（專案是「${m.fileName}」），確定用「${r.file.name}」？`)) return false;
  if (r.handle) idbSet('h:' + S.p.id, r.handle);
  useFile(r.file);
  return true;
}

// ───────────────────────── 字幕清單 ─────────────────────────
const visibleCount = (text) => cps(text).filter((c) => !/\s/.test(c)).length;

function lineAt(t) {
  const L = S.lines;
  let lo = 0, hi = L.length - 1, ans = -1;
  while (lo <= hi) {
    const m = (lo + hi) >> 1;
    if (L[m].s <= t) { ans = m; lo = m + 1; } else hi = m - 1;
  }
  return ans >= 0 && t < L[ans].e ? ans : -1;
}
function charIndexAt(ln, t) {
  let k = -1;
  for (let i = 0; i < ln.t.length; i++) { if (ln.t[i][0] <= t + 0.001) k = i; else break; }
  return k;
}

function matchSearch(ln) {
  const q = S.search;
  return !q || ln.text.toLowerCase().includes(q.toLowerCase()) || (ln.tr || '').toLowerCase().includes(q.toLowerCase());
}
function hl(text) {
  const q = S.search;
  if (!q) return esc(text);
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  if (i < 0) return esc(text);
  return esc(text.slice(0, i)) + '<mark>' + esc(text.slice(i, i + q.length)) + '</mark>' + hl(text.slice(i + q.length));
}

function renderList() {
  if (S.editing) S.editing = null;
  const keepScroll = list.scrollTop;
  list.replaceChildren();
  S.rows = [];
  const frag = document.createDocumentFragment();
  S.lines.forEach((ln, i) => {
    if (!matchSearch(ln)) return;
    const r = buildRow(ln, i);
    S.rows[i] = r;
    frag.append(r);
  });
  list.append(frag);
  if (!S.lines.length) list.append(h('div', { class: 'empty-note' }, '沒有字幕。播放到有人說話的地方按 N 新增一句。'));
  else if (S.search && !frag.childElementCount && !list.childElementCount) list.append(h('div', { class: 'empty-note' }, '找不到符合的字幕'));
  list.scrollTop = keepScroll;
  S.rowK = -1;
  $('#lineCount').textContent = `${S.lines.length} 句`;
}

function buildRow(ln, i) {
  const r = h('div', { class: 'row' + (i === S.cur ? ' cur' : ''), 'data-i': i });
  const prev = S.lines[i - 1];
  if (prev && ln.s - prev.e > 2.5) r.classList.add('gap-before');
  r.append(h('div', { class: 'tm' }, fmtShort(ln.s)));
  const body = h('div', { class: 'body' }, h('div', { class: 'txt' }));
  if (S.trMode !== 'orig') body.append(h('div', { class: 'trl' + (ln.tr ? '' : ' empty') }));
  r.append(body);
  const n = visibleCount(ln.text);
  const cps_ = n / Math.max(0.1, ln.e - ln.s);
  r.append(h('div', { class: 'cnt' + (cps_ > 7.5 ? ' fast' : ''), title: `${cps_.toFixed(1)} 字/秒` }, n));
  r.append(h('div', { class: 'acts' },
    h('button', { 'data-act': 'merge', title: '跟下一句合併（M）' }, svgIcon('M12 4v12M7 11l5 5 5-5M5 20h14')),
    h('button', { 'data-act': 'del', title: '刪除這句（Delete）' }, svgIcon('M6 6l12 12M18 6 6 18'))));
  S.rows[i] = r;
  fillRow(i, r);
  return r;
}

function fillRow(i, r = S.rows[i]) {
  if (!r) return;
  const ln = S.lines[i];
  if (S.editing && S.editing.id === ln.id) return;
  const txt = $('.txt', r);
  if (i === S.cur && !S.search) {
    txt.innerHTML = cps(ln.text).map((c, k) => `<span class="ch" data-k="${k}">${esc(c)}</span>`).join('');
  } else txt.innerHTML = hl(ln.text);
  const trl = $('.trl', r);
  if (trl) { trl.innerHTML = ln.tr ? hl(ln.tr) : '雙擊輸入翻譯'; trl.classList.toggle('empty', !ln.tr); }
  $('.tm', r).textContent = fmtShort(ln.s);
  const n = visibleCount(ln.text);
  const cnt = $('.cnt', r);
  const v = n / Math.max(0.1, ln.e - ln.s);
  cnt.textContent = n;
  cnt.classList.toggle('fast', v > 7.5);
}

function setCur(i, { scroll = false } = {}) {
  if (i === S.cur || i < 0 || i >= S.lines.length) return;
  S.cur = i;
  for (const el of list.querySelectorAll('.row.cur')) { el.classList.remove('cur'); fillRow(Number(el.dataset.i)); }
  const r = S.rows[i];
  if (r) {
    r.classList.add('cur');
    fillRow(i);
    if (scroll && Date.now() - S.listScrolledAt > 2500) scrollRowIntoView(r);
  }
  S.rowK = -1;
  wave.dirty = true;
  updateInfo();
  updateStats();
}

function scrollRowIntoView(r, center = true) {
  const lr = list.getBoundingClientRect(), rr = r.getBoundingClientRect();
  if (rr.top >= lr.top + 30 && rr.bottom <= lr.bottom - 30) return;
  const top = list.scrollTop + (rr.top - lr.top) - (center ? lr.height / 2 - rr.height / 2 : 30);
  list.scrollTo({ top, behavior: Math.abs(rr.top - lr.top) > lr.height * 2 ? 'auto' : 'smooth' });
}

function select(i, seek = true) {
  if (i < 0 || i >= S.lines.length) return;
  setCur(i);
  const ln = S.lines[i];
  if (S.rows[i]) scrollRowIntoView(S.rows[i], false);
  if (seek) { video.currentTime = ln.s + 0.0005; }
  wave.reveal(ln.s, ln.e);
}

function updateRowChar(t) {
  if (S.cur < 0 || !S.rows[S.cur] || S.editing) return;
  const ln = S.lines[S.cur];
  const k = t >= ln.s - 0.001 && t <= ln.e + 0.05 ? charIndexAt(ln, t) : -1;
  if (k === S.rowK) return;
  const txt = $('.txt', S.rows[S.cur]);
  txt.querySelector('.ch.on')?.classList.remove('on');
  if (k >= 0) txt.querySelector(`.ch[data-k="${k}"]`)?.classList.add('on');
  S.rowK = k;
}

function updateInfo() {
  const ln = S.lines[S.cur];
  $('#infoStart').textContent = ln ? fmtClock(ln.s) : '—';
  $('#infoEnd').textContent = ln ? fmtClock(ln.e) : '—';
  $('#infoDur').textContent = ln ? (ln.e - ln.s).toFixed(3) : '—';
}

function updateStats() {
  const ln = S.lines[S.cur];
  const el = $('#stats');
  if (!ln) { el.innerHTML = ''; return; }
  const d = ln.e - ln.s, n = visibleCount(ln.text), v = n / Math.max(0.01, d);
  const prev = S.lines[S.cur - 1];
  el.innerHTML = `<span><b>${d.toFixed(2)}</b> 秒</span><span><b>${n}</b> 字</span>`
    + `<span class="${v > 7.5 ? 'warn' : ''}"><b>${v.toFixed(1)}</b> 字/秒</span>`
    + `<span>前隔 <b>${prev ? Math.max(0, ln.s - prev.e).toFixed(2) : ln.s.toFixed(2)}</b> 秒</span>`
    + `<span class="muted">第 ${S.cur + 1} / ${S.lines.length} 句</span>`;
}

function setupList() {
  list.addEventListener('click', (e) => {
    const r = e.target.closest('.row');
    if (!r || e.target.closest('input')) return;
    const i = Number(r.dataset.i);
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'merge') { mergeNext(i); return; }
    if (act === 'del') { deleteLine(i); return; }
    if (S.editing) commitEdit();
    select(i, true);
  });
  list.addEventListener('dblclick', (e) => {
    const r = e.target.closest('.row');
    if (!r || e.target.closest('input') || e.target.closest('[data-act]')) return;
    const i = Number(r.dataset.i);
    const k = e.target.closest('.ch')?.dataset.k;
    startEdit(i, e.target.closest('.trl') ? 'tr' : 'text', k != null ? Number(k) + 1 : null);
  });
  list.addEventListener('wheel', () => { S.listScrolledAt = Date.now(); }, { passive: true });
  list.addEventListener('mousedown', (e) => { if (e.target === list) S.listScrolledAt = Date.now(); });
}

// ───────────────────────── 修改：復原、剪開、合併… ─────────────────────────
const snapshot = () => JSON.stringify(S.lines);
function pushUndo() {
  S.undo.push(snapshot());
  if (S.undo.length > 300) S.undo.shift();
  S.redo = [];
  S.lastShift = null;
  updateUndoBtns();
}
function changed() {
  if (!S.p) return;
  S.p.lines = S.lines;
  if (S.cur >= S.lines.length) S.cur = S.lines.length - 1;
  renderList();
  if (S.cur >= 0 && S.rows[S.cur]) S.rows[S.cur].classList.add('cur');
  updateFillers();
  wave.dirty = true;
  S.ovKey = null;
  updateInfo(); updateStats(); updateUndoBtns();
  markDirty();
}
function mutate(fn) { pushUndo(); const r = fn(); changed(); return r; }
function restoreFrom(stackFrom, stackTo, msg) {
  if (!stackFrom.length) return;
  commitEdit();
  const id = S.lines[S.cur]?.id;
  stackTo.push(snapshot());
  S.lines = JSON.parse(stackFrom.pop());
  let i = S.lines.findIndex((l) => l.id === id);
  if (i < 0) i = lineAt(video.currentTime || 0);
  S.cur = -1;
  changed();
  setCur(i >= 0 ? i : Math.min(S.lines.length - 1, 0));
  toast(msg);
}
function undo() { restoreFrom(S.undo, S.redo, '已復原'); }
function redo() { restoreFrom(S.redo, S.undo, '已重做'); }
function updateUndoBtns() {
  $('#btnUndo').disabled = !S.undo.length;
  $('#btnRedo').disabled = !S.redo.length;
}

function trimLine(chars, t) {
  while (chars.length && /\s/.test(chars[chars.length - 1])) { chars.pop(); t.pop(); }
  while (chars.length && /\s/.test(chars[0])) { chars.shift(); t.shift(); }
}

function splitLine(i, k, at = null) {
  const ln = S.lines[i];
  const chars = cps(ln.text);
  if (k <= 0 || k >= chars.length) { toast('這裡剪不開：要剪在一句話中間'); return false; }
  const aC = chars.slice(0, k), bC = chars.slice(k);
  const aT = ln.t.slice(0, k).map((x) => [...x]), bT = ln.t.slice(k).map((x) => [...x]);
  trimLine(aC, aT); trimLine(bC, bT);
  if (!aC.length || !bC.length) { toast('這裡剪不開'); return false; }
  let mid = at ?? bT[0][0];
  mid = clamp(mid, ln.s + 0.05, ln.e - 0.05);
  mutate(() => {
    const a = { ...ln, text: aC.join(''), t: aT, e: round3(mid), p: '' };
    const b = { id: uid(), s: round3(mid), e: ln.e, text: bC.join(''), t: bT, tr: '', p: ln.p || '', spk: ln.spk };
    clampChars(a); clampChars(b);
    S.lines.splice(i, 1, a, b);
  });
  return true;
}

function splitAtPlayhead() {
  const t = video.currentTime;
  let i = lineAt(t);
  if (i < 0) { toast('播放位置不在任何一句裡'); return; }
  const ln = S.lines[i];
  let k = ln.t.findIndex((x) => x[0] >= t - 0.02);
  if (k < 0) k = ln.t.length;
  if (splitLine(i, k, t)) { setCur(i + 1); toast('已剪開'); }
}

function mergeNext(i = S.cur) {
  const a = S.lines[i], b = S.lines[i + 1];
  if (!a || !b) { toast('後面沒有下一句了'); return; }
  mutate(() => {
    const sp = needSpace(a.text, b.text);
    const lastEnd = a.t.length ? a.t[a.t.length - 1][1] : a.e;
    a.t = [...a.t, ...(sp ? [[lastEnd, b.t[0]?.[0] ?? b.s]] : []), ...b.t];
    a.text = joinText(a.text, b.text);
    a.e = b.e;
    a.tr = [a.tr, b.tr].filter(Boolean).join(' ');
    a.p = b.p || '';
    S.lines.splice(i + 1, 1);
  });
  S.cur = -1; setCur(i);
}

function deleteLine(i = S.cur) {
  if (!S.lines[i]) return;
  mutate(() => S.lines.splice(i, 1));
  S.cur = -1;
  setCur(Math.min(i, S.lines.length - 1));
  toast('已刪除（Ctrl+Z 可復原）');
}

function insertAtPlayhead() {
  const t = video.currentTime;
  let i = lineAt(t);
  let s, at;
  if (i >= 0) { s = S.lines[i].e; at = i + 1; } else { s = t; at = S.lines.findIndex((l) => l.s > t); if (at < 0) at = S.lines.length; }
  const next = S.lines[at];
  const e = Math.min(s + 1.5, next ? next.s : S.dur);
  if (e - s < 0.2) { toast('這裡沒有空間放新的一句'); return; }
  const ln = { id: uid(), s: round3(s), e: round3(e), text: '', t: [], tr: '', p: '' };
  mutate(() => S.lines.splice(at, 0, ln));
  S.cur = -1; setCur(at, { scroll: true });
  startEdit(at, 'text');
}

function shiftLine(dt, i = S.cur) {
  const ln = S.lines[i];
  if (!ln) return;
  const prev = S.lines[i - 1], next = S.lines[i + 1];
  dt = clamp(dt, (prev ? prev.e : 0) - ln.s, (next ? next.s : S.dur) - ln.e);
  if (Math.abs(dt) < 0.0005) { toast('碰到旁邊的字幕了'); return; }
  const now = Date.now();
  if (!(S.lastShift && S.lastShift.id === ln.id && now - S.lastShift.at < 1500)) { pushUndo(); }
  S.lastShift = { id: ln.id, at: now };
  ln.s = round3(ln.s + dt); ln.e = round3(ln.e + dt);
  ln.t = ln.t.map(([a, b]) => [round3(a + dt), round3(b + dt)]);
  fillRow(i); wave.dirty = true; S.ovKey = null; updateInfo(); updateStats(); markDirty();
  video.currentTime = ln.s + 0.0005;
}

function setEdge(which) {
  const i = S.cur, ln = S.lines[i];
  if (!ln) return;
  const t = video.currentTime;
  const prev = S.lines[i - 1], next = S.lines[i + 1];
  mutate(() => {
    if (which === 'start') ln.s = round3(clamp(t, prev ? prev.e : 0, ln.e - 0.05));
    else ln.e = round3(clamp(t, ln.s + 0.05, next ? next.s : S.dur));
    clampChars(ln);
  });
  toast(which === 'start' ? '開始時間已設在播放位置' : '結束時間已設在播放位置');
}

// 文字編輯
function startEdit(i, field = 'text', caret = null) {
  if (S.editing) commitEdit();
  const ln = S.lines[i];
  let r = S.rows[i];
  if (!ln) return;
  if (!r) { S.search = ''; $('#search').value = ''; renderList(); r = S.rows[i]; }
  if (field === 'tr' && !$('.trl', r)) { S.trMode = 'both'; updateTrButton(); renderList(); r = S.rows[i]; }
  setCur(i);
  const host = field === 'text' ? $('.txt', r) : $('.trl', r);
  const inp = h('input', { class: 'edit' + (field === 'tr' ? ' tr-edit' : ''), spellcheck: 'false' });
  inp.value = ln[field] || '';
  host.replaceChildren(inp);
  S.editing = { id: ln.id, field, inp };
  inp.focus();
  if (caret != null) { const pos = cps(inp.value).slice(0, caret).join('').length; inp.setSelectionRange(pos, pos); }
  inp.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.isComposing || e.keyCode === 229) return; // 注音／拼音選字中，Enter 是選字，不是剪開
    const noSel = inp.selectionStart === inp.selectionEnd;
    const caret = cps(inp.value.slice(0, inp.selectionStart)).length;
    const len = cps(inp.value).length;
    const idxNow = () => S.lines.findIndex((l) => l.id === ln.id);
    // Enter：在游標位置把這句剪成兩句（每個字的時間會自動分好）
    if (e.key === 'Enter' && !e.shiftKey && field === 'text' && !(e.ctrlKey || e.metaKey) && noSel && caret > 0 && caret < len) {
      e.preventDefault();
      commitEdit();
      const idx = idxNow();
      if (idx >= 0 && splitLine(idx, caret)) { S.cur = -1; setCur(idx + 1); startEdit(idx + 1, 'text', 0); }
      return;
    }
    // 句首 Backspace：跟上一句合併
    if (e.key === 'Backspace' && field === 'text' && noSel && caret === 0) {
      const idx = idxNow();
      if (idx <= 0) return;
      e.preventDefault();
      commitEdit();
      const cur = idxNow();
      if (cur < 0) { // 這句已經被刪光了：直接接著改上一句的句尾
        const p = Math.min(idx - 1, S.lines.length - 1);
        if (p >= 0) { select(p, false); startEdit(p, 'text', cps(S.lines[p].text).length); }
        return;
      }
      const pt = S.lines[cur - 1].text, nt = S.lines[cur].text;
      mergeNext(cur - 1);
      startEdit(cur - 1, 'text', cps(joinText(pt, nt)).length - cps(nt).length);
      return;
    }
    // 句尾 Delete：跟下一句合併
    if (e.key === 'Delete' && field === 'text' && noSel && caret === len) {
      const idx = idxNow();
      if (idx < 0 || idx >= S.lines.length - 1) return;
      e.preventDefault();
      commitEdit();
      const i2 = idxNow();
      if (i2 < 0) { startEdit(Math.min(idx, S.lines.length - 1), 'text', 0); return; }
      const pt = S.lines[i2].text, nt = S.lines[i2 + 1].text;
      mergeNext(i2);
      startEdit(i2, 'text', cps(joinText(pt, nt)).length - cps(nt).length);
      return;
    }
    if (e.key === 'Enter') {
      e.preventDefault();
      commitEdit();
      // 游標在句尾按 Enter：接著改下一句
      if (field === 'text' && caret >= len && !(e.ctrlKey || e.metaKey)) {
        const j = idxNow() + 1;
        if (S.lines[j]) { select(j, true); startEdit(j, 'text', 0); return; }
      }
      list.focus();
      return;
    }
    if (e.key === 'Escape') { e.preventDefault(); commitEdit(); list.focus(); return; }
    if (e.key === 'Tab') {
      e.preventDefault();
      commitEdit();
      const idx = S.lines.findIndex((l) => l.id === ln.id);
      const j = idx + (e.shiftKey ? -1 : 1);
      if (S.lines[j]) { select(j, true); startEdit(j, field); }
    }
  });
  inp.addEventListener('blur', () => setTimeout(() => { if (S.editing && S.editing.inp === inp) commitEdit(); }, 0));
}

function cancelEdit() {
  const ed = S.editing;
  if (!ed) return;
  S.editing = null;
  const i = S.lines.findIndex((l) => l.id === ed.id);
  if (i >= 0) fillRow(i);
}

function commitEdit() {
  const ed = S.editing;
  if (!ed) return;
  S.editing = null;
  const i = S.lines.findIndex((l) => l.id === ed.id);
  if (i < 0) return;
  const ln = S.lines[i];
  const v = ed.inp.value.replace(/\s+/g, ' ').trim();
  if (ed.field === 'text') {
    if (v === ln.text) { fillRow(i); return; }
    if (!v) { mutate(() => S.lines.splice(i, 1)); return; }
    mutate(() => { ln.t = realign(ln.text, ln.t, v, ln.s, ln.e); ln.text = v; });
  } else {
    if (v === (ln.tr || '')) { fillRow(i); return; }
    mutate(() => { ln.tr = v; });
  }
}

// ───────────────────────── 搜尋、取代、語助詞 ─────────────────────────
function setupSearch() {
  const inp = $('#search');
  inp.addEventListener('input', debounce(() => { S.search = inp.value.trim(); renderList(); }, 120));
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!S.search) return;
      const n = S.lines.length;
      for (let d = 1; d <= n; d++) {
        const j = (Math.max(S.cur, -1) + d) % n;
        if (matchSearch(S.lines[j])) { select(j, true); break; }
      }
    }
    if (e.key === 'Escape') { inp.value = ''; S.search = ''; renderList(); inp.blur(); }
  });
  $('#btnReplaceToggle').onclick = (e) => {
    e.preventDefault();
    $('#replaceRow').classList.toggle('hidden');
    $('#btnReplaceToggle').classList.toggle('on');
    if (!$('#replaceRow').classList.contains('hidden')) $('#replaceInput').focus();
  };
  $('#btnReplaceAll').onclick = () => {
    const q = $('#search').value;
    const rep = $('#replaceInput').value;
    if (!q) { toast('先在搜尋框輸入要找的字'); return; }
    let n = 0;
    mutate(() => {
      for (const ln of S.lines) {
        if (!ln.text.includes(q)) continue;
        n += ln.text.split(q).length - 1;
        const nt = ln.text.split(q).join(rep).replace(/\s+/g, ' ').trim();
        ln.t = realign(ln.text, ln.t, nt, ln.s, ln.e);
        ln.text = nt;
      }
      for (let i = S.lines.length - 1; i >= 0; i--) if (!S.lines[i].text) S.lines.splice(i, 1);
    });
    toast(n ? `取代了 ${n} 處` : '沒有找到');
  };
}

function updateFillers() {
  S.fillers = findFillers(S.lines);
  $('#fillerCount').textContent = S.fillers.length;
}

function fillersDialog() {
  const wrap = h('div', {});
  const m = modal({ title: '語助詞', body: wrap, actions: [] });
  const render = () => {
    updateFillers();
    wrap.replaceChildren();
    if (!S.fillers.length) { wrap.append(h('div', { class: 'empty-note' }, '沒有找到「嗯、呃、欸」之類的語助詞 👍')); m.setActions([{ label: '關閉' }]); return; }
    wrap.append(h('div', { class: 'note', style: { marginBottom: '10px' } }, '找到下面這些語助詞。整句只有語助詞的會整句刪掉，其他只刪掉那幾個字，每個字的時間不受影響。'));
    const listEl = h('div', { class: 'filler-list' });
    for (const it of S.fillers) {
      const ln = S.lines[it.i];
      const chars = cps(ln.text);
      const ctx = esc(chars.slice(0, it.start).join('')) + '<b>' + esc(chars.slice(it.start, it.start + it.len).join('')) + '</b>' + esc(chars.slice(it.start + it.len).join(''));
      listEl.append(h('div', { class: 'filler-item' },
        h('span', { class: 'fi-t' }, fmtShort(ln.s)),
        h('span', { class: 'fi-x', html: ctx }),
        h('button', { class: 'mini', onclick: () => select(it.i, true) }, '跳到'),
        h('button', { class: 'mini', onclick: () => { mutate(() => removeFiller(S.lines, it)); render(); } }, '刪除')));
    }
    wrap.append(listEl);
    m.setActions([{ label: '關閉' }, {
      label: `全部刪除（${S.fillers.length}）`, primary: true, onClick: () => {
        mutate(() => { for (const it of [...S.fillers].reverse()) removeFiller(S.lines, it); });
        toast('語助詞都刪掉了');
      },
    }]);
  };
  render();
}

// ───────────────────────── 播放、預覽字幕 ─────────────────────────
function togglePlay() {
  if (!video.src) return;
  if (video.paused) video.play().catch(() => {}); else video.pause();
}
function stepFrames(n) {
  video.pause();
  video.currentTime = clamp(video.currentTime + n / (S.fps || 30), 0, S.dur || video.duration || 0);
}

function layoutOverlay() {
  const st = $('#stage').getBoundingClientRect();
  const m = S.p?.media || {};
  let vw = video.videoWidth || m.width || 1920, vh = video.videoHeight || m.height || 1080;
  if (!video.videoWidth && m.hasVideo === false) { vw = 1920; vh = 1080; }
  const sc = Math.min(st.width / vw, st.height / vh);
  const w = vw * sc, hh = vh * sc;
  const ov = $('#overlay');
  Object.assign(ov.style, { left: (st.width - w) / 2 + 'px', top: (st.height - hh) / 2 + 'px', width: w + 'px', height: hh + 'px' });
  S.ovScale = hh / 1080;
  applyStyle();
}

function hexA(hex, a) {
  const v = parseInt((hex || '#000000').slice(1), 16);
  return `rgba(${(v >> 16) & 255},${(v >> 8) & 255},${v & 255},${a})`;
}

const SAMPLE_LINE = { id: '__sample', text: '字幕樣式預覽 Abc', tr: 'Subtitle style preview', t: [], s: 0, e: 0 };

function applyStyle() {
  const st = S.style, k = S.ovScale || 1;
  const box = $('.sub-box'), main = $('.sub-main'), tr = $('.sub-tr');
  const al = st.align || 'center';
  Object.assign(box.style, {
    bottom: st.bottom * k + 'px', left: Math.max(0, 60 + (st.offsetX || 0)) * k + 'px', right: Math.max(0, 60 - (st.offsetX || 0)) * k + 'px',
    transform: '',
    alignItems: al === 'left' ? 'flex-start' : al === 'right' ? 'flex-end' : 'center', textAlign: al,
  });
  box.classList.toggle('boxed', !!st.box);
  const fam = (f) => `"${f}", "Microsoft JhengHei", "Noto Sans TC", sans-serif`;
  const sh = st.shadow ? `${st.shadow * k}px ${st.shadow * k}px 0 ${hexA(st.shadowColor || '#000000', st.shadowOpacity ?? 0.6)}` : 'none';
  const pad = st.box ? `${(st.boxPad ?? 12) * k * 0.6}px ${(st.boxPad ?? 12) * k}px` : '0';
  Object.assign(main.style, {
    fontFamily: fam(st.font), fontWeight: st.weight, fontSize: st.size * k + 'px', color: st.color,
    fontStyle: st.italic ? 'italic' : 'normal', textDecoration: st.underline ? 'underline' : 'none',
    letterSpacing: (st.letter || 0) * k + 'px',
    webkitTextStroke: st.box || !st.stroke ? '0' : `${st.stroke * 2 * k}px ${st.strokeColor}`,
    textShadow: sh, padding: pad,
    background: st.box ? hexA(st.boxColor, st.boxOpacity) : 'none',
  });
  Object.assign(tr.style, {
    fontFamily: fam(st.trFont || st.font), fontWeight: st.trWeight || st.weight, fontSize: st.trSize * k + 'px', color: st.trColor,
    fontStyle: st.italic ? 'italic' : 'normal',
    webkitTextStroke: st.box || !st.trStroke ? '0' : `${st.trStroke * 2 * k}px ${st.strokeColor}`,
    textShadow: sh, marginTop: (st.trGap || 0) * k + 'px', padding: pad,
    background: st.box ? hexA(st.boxColor, st.boxOpacity) : 'none',
  });
  const qs = $('#qbSize');
  if (qs) qs.textContent = (st.size / 10.8).toFixed(1) + '%';
  S.ovKey = null;
}

function updateOverlay(t) {
  const i = lineAt(t);
  let ln = S.lines[i];
  // 調樣式的時候，就算播放位置沒有字幕也顯示一句來預覽
  if (!ln && S.styling) ln = S.lines[S.cur] || SAMPLE_LINE;
  const mode = S.trMode;
  const key = ln ? `${ln.id}|${mode}|${ln.text}|${ln.tr}|${S.style.karaoke}|${S.styling}` : 'none';
  const main = $('.sub-main'), tr = $('.sub-tr'), box = $('.sub-box');
  if (key !== S.ovKey) {
    S.ovKey = key;
    S.ovK = -2;
    if (!ln) { main.textContent = ''; tr.textContent = ''; box.classList.add('empty'); main.style.display = tr.style.display = 'none'; return; }
    box.classList.remove('empty');
    const hasTr = !!(ln.tr || '').trim();
    const showTr = mode === 'both' || (S.styling && S.stylePage === 'tr');
    if (mode === 'tr' && hasTr) {
      main.textContent = ln.tr; tr.textContent = '';
    } else {
      if (S.style.karaoke) main.innerHTML = cps(ln.text).map((c, k) => `<span class="k" data-k="${k}">${esc(c)}</span>`).join('');
      else main.textContent = ln.text;
      tr.textContent = showTr ? (hasTr ? ln.tr : (S.styling ? SAMPLE_LINE.tr : '')) : '';
    }
    main.style.display = main.textContent ? '' : 'none';
    tr.style.display = tr.textContent ? '' : 'none';
  }
  if (ln && S.style.karaoke && !(mode === 'tr' && ln.tr)) {
    const k = ln.t.length ? charIndexAt(ln, t) : Math.floor(((t * 4) % (cps(ln.text).length + 4)));
    if (k !== S.ovK) {
      S.ovK = k;
      $$('.k', main).forEach((el, idx) => { el.style.color = idx <= k ? S.style.hlColor : ''; });
    }
  }
}
function tick() {
  const t = video.currentTime || 0;
  if (t !== S.lastT) {
    S.lastT = t;
    $('#curTime').textContent = fmtClock(t);
    if (!video.paused && S.follow && !wave.drag && Date.now() - S.waveScrolledAt > 1500) wave.follow(t);
    const i = lineAt(t);
    if (i >= 0 && i !== S.cur && !S.editing) setCur(i, { scroll: !video.paused });
    updateRowChar(t);
  }
  if (S.p) { updateOverlay(t); wave.draw(t); }
  requestAnimationFrame(tick);
}

function setupPlayer() {
  $('#btnPlay').onclick = togglePlay;
  video.addEventListener('play', () => document.body.classList.add('playing'));
  video.addEventListener('pause', () => document.body.classList.remove('playing'));
  video.addEventListener('loadedmetadata', () => {
    if (S.p && video.duration && Number.isFinite(video.duration) && (!S.dur || Math.abs(video.duration - S.dur) > 1.5) && S.p.media?.hasVideo !== false) {
      // 以實際檔案長度為準
    }
    layoutOverlay();
  });
  video.addEventListener('error', () => { if (S.p && video.src) toast('這個影片格式瀏覽器播不了，可以先轉成 MP4（H.264）再連結。', 'error'); });
  $('#btnSpeed').onclick = () => {
    const i = (SPEEDS.indexOf(video.playbackRate) + 1) % SPEEDS.length;
    video.playbackRate = SPEEDS[i];
    $('#btnSpeed').textContent = SPEEDS[i] + '×';
  };
  new ResizeObserver(() => layoutOverlay()).observe($('#stage'));
  $('#stage').addEventListener('click', (e) => { if (e.target === video) togglePlay(); });
  $('#btnRelink').onclick = relink;

  // 在畫面上拖曳字幕：上下調高度、左右調位置（靠近正中間會吸附）
  const box = $('.sub-box');
  box.addEventListener('mousedown', (e) => {
    if (e.target.closest('.quick-bar') || e.target.closest('.size-handle')) return;
    e.preventDefault();
    const x0 = e.clientX, y0 = e.clientY, b0 = S.style.bottom, o0 = S.style.offsetX || 0;
    let moved = false;
    const move = (ev) => {
      const dx = ev.clientX - x0, dy = ev.clientY - y0;
      if (Math.abs(dy) > 3 || Math.abs(dx) > 3) moved = true;
      if (!moved) return;
      box.classList.add('dragging');
      const k = S.ovScale || 1;
      S.style.bottom = Math.round(clamp(b0 - dy / k, 0, 1000));
      let ox = Math.round(o0 + dx / k);
      if (Math.abs(ox) < 12) ox = 0;
      S.style.offsetX = clamp(ox, -800, 800);
      applyStyle();
      refreshStylePage();
    };
    const up = () => {
      window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up);
      box.classList.remove('dragging');
      if (moved) markDirty(); else if (!S.styling) togglePlay();
    };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  });
  // 右下角把手：拖曳改字級
  $('.size-handle').addEventListener('mousedown', (e) => {
    e.preventDefault(); e.stopPropagation();
    const x0 = e.clientX, y0 = e.clientY, s0 = S.style.size, t0 = S.style.trSize;
    const h0 = $('.sub-main').getBoundingClientRect().height || 40;
    const move = (ev) => {
      const d = ((ev.clientX - x0) + (ev.clientY - y0)) / 2;
      const f = clamp((h0 + d) / h0, 0.2, 5);
      S.style.size = Math.round(clamp(s0 * f, 16, 260));
      S.style.trSize = Math.round(clamp(t0 * f, 12, 200));
      applyStyle();
      refreshStylePage();
    };
    const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); markDirty(); };
    window.addEventListener('mousemove', move); window.addEventListener('mouseup', up);
  });
}

// ───────────────────────── 波形 ─────────────────────────
const wave = new Waveform($('#wave'), $('#waveScroll'), $('#waveThumb'), {
  lines: () => S.lines,
  cur: () => S.cur,
  time: () => video.currentTime || 0,
  seek: (t) => { video.currentTime = t; },
  select: (i, seek) => { setCur(i); if (S.rows[i]) scrollRowIntoView(S.rows[i], false); if (seek) video.currentTime = S.lines[i].s + 0.0005; },
  beginEdit: () => { pushUndo(); S.dragOrig = null; },
  changeLine: (i, s, e, kind) => {
    const ln = S.lines[i];
    if (!S.dragOrig || S.dragOrig.id !== ln.id) S.dragOrig = JSON.parse(JSON.stringify(ln));
    const o = S.dragOrig;
    ln.s = round3(s); ln.e = round3(e);
    if (kind === 'body') { const dt = ln.s - o.s; ln.t = o.t.map(([a, b]) => [round3(a + dt), round3(b + dt)]); }
    else { ln.t = o.t.map((x) => [...x]); clampChars(ln); }
    fillRow(i); updateInfo(); updateStats(); S.ovKey = null;
  },
  endEdit: () => { S.dragOrig = null; markDirty(); },
  snap: () => S.snap,
  zoomChanged: (z) => { $('#zoom').value = Math.round(z * 100); $('#zoomPct').textContent = Math.round(z * 100) + '%'; },
  userScrolled: () => { S.waveScrolledAt = Date.now(); },
});

function setupWaveControls() {
  $('#zoom').addEventListener('input', (e) => {
    const z = Number(e.target.value) / 100;
    const t = video.currentTime || 0;
    const anchor = wave.t2x(t) >= 0 && wave.t2x(t) <= wave.w ? t : null;
    wave.setZoom(z, anchor);
    $('#zoomPct').textContent = Math.round(z * 100) + '%';
    wave.draw(t, true);
  });
  $('#btnFit').onclick = () => { wave.setZoom(0); $('#zoom').value = 0; $('#zoomPct').textContent = '0%'; wave.draw(video.currentTime, true); };
  $('#btnSnap').onclick = (e) => { S.snap = !S.snap; e.currentTarget.classList.toggle('on', S.snap); toast(S.snap ? '切點偵測：開（拖拉邊界會吸到安靜處）' : '切點偵測：關'); };
  $('#btnFollow').onclick = (e) => { S.follow = !S.follow; e.currentTarget.classList.toggle('on', S.follow); };
}

// ───────────────────────── 存檔 ─────────────────────────
function setSaveState(kind, text) {
  const el = $('#saveState');
  el.className = 'save-state ' + (kind === 'ok' ? '' : kind);
  $('#saveText').textContent = text;
}
async function saveNow() {
  if (!S.p || !S.dirty) return;
  S.dirty = false;
  setSaveState('saving', '儲存中…');
  try {
    await api('PUT', `/api/projects/${S.p.id}`, {
      name: S.p.name, lines: S.lines, style: S.style, settings: { seg: S.seg, trMode: S.trMode },
      chapters: S.p.chapters || '', trLang: S.p.trLang || '', media: S.p.media,
    });
    if (!S.dirty) setSaveState('ok', '已存檔');
  } catch (e) {
    S.dirty = true;
    setSaveState('error', '儲存失敗：' + e.message);
  }
}
const scheduleSave = debounce(saveNow, 1000);
function markDirty() { if (!S.p) return; S.dirty = true; setSaveState('saving', '未儲存…'); scheduleSave(); }

/// ───────────────────────── 字型 ─────────────────────────
const loadedFontFiles = new Set();
async function loadFonts() {
  try { S.fonts = await api('GET', '/api/fonts'); } catch { S.fonts = []; }
  try { S.freeFonts = await api('GET', '/api/fonts/free'); } catch { S.freeFonts = []; }
  for (const f of S.fonts) {
    if (loadedFontFiles.has(f.file)) continue;
    loadedFontFiles.add(f.file);
    try {
      const ff = new FontFace(f.family, `url(/fonts/${encodeURIComponent(f.file)})`, { weight: String(f.weight || 400) });
      document.fonts.add(ff);
      ff.load().catch(() => {});
    } catch { /* */ }
  }
}

/** 免費字型還沒下載前，先用 Google Fonts 在網頁上預覽 */
let previewCssAdded = false;
function addFreeFontPreviewCss() {
  if (previewCssAdded || !S.freeFonts?.length) return;
  previewCssAdded = true;
  // 有些字型沒有 900，整批要求會被拒絕，所以一個一個加
  for (const f of S.freeFonts) {
    const ws = f.family.match(/WenKai|Sung/) ? '400;700' : f.family.match(/Cactus|Huninn|Iansui/) ? '400' : '400;700;900';
    document.head.append(h('link', { rel: 'stylesheet', href: `https://fonts.googleapis.com/css2?family=${f.family.replace(/ /g, '+')}:wght@${ws}&display=swap` }));
  }
}

const installing = new Map();
async function installFreeFont(key, onProgress) {
  if (installing.has(key)) return installing.get(key);
  const p = (async () => {
    const { job } = await api('POST', `/api/fonts/free/${key}`);
    await pollJob(job, (j) => onProgress?.(j));
    await loadFonts();
  })();
  installing.set(key, p);
  try { await p; } finally { installing.delete(key); }
}

function fontChoices() {
  const fam = new Map();
  for (const f of S.fonts || []) {
    if (!fam.has(f.family)) fam.set(f.family, { family: f.family, label: f.family, kind: f.free ? 'free' : 'mine' });
  }
  for (const f of S.freeFonts || []) if (fam.has(f.family)) fam.get(f.family).label = `${f.name}（${f.family}）`;
  const out = [...fam.values()];
  for (const [v, label] of BUILTIN_FONTS) if (!fam.has(v)) out.push({ family: v, label, kind: 'system' });
  if (!out.some((x) => x.family === S.style.font)) out.push({ family: S.style.font, label: S.style.font, kind: 'system' });
  return out;
}

// ───────────────────────── 字幕樣式面板（蓋住右側字幕欄，左邊一排分頁按鈕） ─────────────────────────
const PRESETS = [
  { name: '經典白字', s: { font: 'Microsoft JhengHei', weight: 900, color: '#ffffff', stroke: 9, strokeColor: '#000000', box: false, shadow: 0, karaoke: false, italic: false } },
  { name: '綜藝黃字', s: { font: 'Microsoft JhengHei', weight: 900, color: '#ffe14d', stroke: 11, strokeColor: '#1a1a1a', box: false, shadow: 5, shadowColor: '#000000', shadowOpacity: 0.7, karaoke: false } },
  { name: '半透明黑底', s: { font: 'Noto Sans TC', weight: 700, color: '#ffffff', box: true, boxColor: '#000000', boxOpacity: 0.6, boxPad: 12, shadow: 0, karaoke: false } },
  { name: '暖橘底框', s: { font: 'Noto Serif TC', weight: 700, color: '#251f19', box: true, boxColor: '#e8a33d', boxOpacity: 1, boxPad: 10, shadow: 0, karaoke: false } },
  { name: '極簡細字', s: { font: 'Noto Sans TC', weight: 400, color: '#ffffff', stroke: 0, box: false, shadow: 3, shadowColor: '#000000', shadowOpacity: 0.8, karaoke: false } },
  { name: '電影明體', s: { font: 'Noto Serif TC', weight: 400, size: 64, color: '#f4efe6', stroke: 0, box: false, shadow: 2, shadowOpacity: 0.8, letter: 2, karaoke: false } },
  { name: '文楷手寫', s: { font: 'LXGW WenKai TC', weight: 700, color: '#ffffff', stroke: 8, strokeColor: '#2b2b2b', box: false, shadow: 0, karaoke: false } },
  { name: '粉圓可愛', s: { font: 'Huninn', weight: 400, color: '#ffffff', stroke: 10, strokeColor: '#ff6fa5', box: false, shadow: 0, karaoke: false } },
  { name: '逐字高亮', s: { font: 'Microsoft JhengHei', weight: 900, color: '#ffffff', stroke: 9, strokeColor: '#000000', box: false, karaoke: true, hlColor: '#3fd63a' } },
];

const STYLE_TABS = [
  ['preset', '樣式庫', 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z'],
  ['font', '字型', 'M4 20 9.5 5h1L16 20M6.2 14.5h7.6M17 12.5c.6-1 1.6-1.5 2.6-1.5 1.5 0 2.4 1 2.4 2.5V20M22 16c-3 0-5 .6-5 2.2 0 1 .8 1.8 2 1.8 1.6 0 3-1.2 3-3'],
  ['color', '字色與描邊', 'M12 3s6 6.4 6 11a6 6 0 0 1-12 0c0-4.6 6-11 6-11z'],
  ['box', '底框', 'M3 7h18v10H3zM7 12h10'],
  ['shadow', '陰影', 'M5 5h11v11H5zM8 19h11V8'],
  ['pos', '位置與對齊', 'M12 3v18M3 12h18M12 3l-3 3M12 3l3 3M12 21l-3-3M12 21l3-3M3 12l3-3M3 12l3 3M21 12l-3-3M21 12l-3 3'],
  ['tr', '翻譯字幕', 'M4 5h8M8 3v2M5.5 5c.5 3 2.5 5.5 5.5 7M10.5 5c-.6 3.4-3 6-6.5 7.5M13 21l4-10 4 10M14.4 18h5.2'],
  ['anim', '逐字高亮', 'M12 3l2.3 5.3L20 9l-4.4 3.8L17 19l-5-3-5 3 1.4-6.2L4 9l5.7-.7z'],
];

let stylePanelBuilt = false;
function buildStylePanel() {
  if (stylePanelBuilt) return;
  stylePanelBuilt = true;
  const panel = $('#stylePanel');
  const tabs = h('div', { class: 'sp-tabs' });
  for (const [k, label, d] of STYLE_TABS) {
    tabs.append(h('button', { class: 'sp-tab', 'data-k': k, title: label, onclick: () => showStylePage(k) }, svgIcon(d), h('span', { class: 'sp-tip' }, label)));
  }
  const reset = h('button', { class: 'icon-btn', title: '恢復預設樣式' }, svgIcon('M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5'));
  reset.onclick = () => {
    if (!confirm('把字幕樣式恢復成預設值？')) return;
    Object.assign(S.style, DEFAULT_STYLE, S.defaultStyle || {});
    styleChanged(true);
  };
  const close = h('button', { class: 'icon-btn', title: '關閉（Esc）', onclick: () => toggleStylePanel(false) }, svgIcon('M6 6l12 12M18 6 6 18'));
  panel.append(
    h('div', { class: 'sp-head' }, h('b', { id: 'spTitle' }, '字幕樣式'), h('div', { class: 'spacer' }), reset, close),
    h('div', { class: 'sp-body' }, tabs, h('div', { id: 'spPage', class: 'sp-page' })),
  );
}

function toggleStylePanel(on = !S.styling) {
  S.styling = on;
  if (on) { buildStylePanel(); addFreeFontPreviewCss(); showStylePage(S.stylePage || 'preset'); }
  $('#stylePanel').classList.toggle('hidden', !on);
  $('#side').classList.toggle('hidden', on);
  $('#btnStyle').classList.toggle('on', on);
  document.body.classList.toggle('styling', on);
  if (on) refreshQuickBar();
  S.ovKey = null;
}

function showStylePage(k) {
  S.stylePage = k;
  const tabK = k === 'getfonts' ? 'font' : k;
  $$('.sp-tab').forEach((b) => b.classList.toggle('on', b.dataset.k === tabK));
  $('#spTitle').textContent = '字幕樣式 · ' + (k === 'getfonts' ? '免費字型' : STYLE_TABS.find((x) => x[0] === k)[1]);
  const page = $('#spPage');
  const keep = page.scrollTop;
  page.replaceChildren(STYLE_PAGES[k]());
  page.scrollTop = keep;
  S.ovKey = null;
}

/** 從外部（拖曳字幕、套用樣式）改了數值之後，重畫目前這頁的控制項 */
const refreshStylePage = debounce(() => {
  if (!S.styling || document.activeElement?.closest?.('#spPage')) return;
  showStylePage(S.stylePage);
}, 120);

function styleChanged(rebuild = false) {
  applyStyle();
  S.ovKey = null;
  markDirty();
  refreshQuickBar();
  if (rebuild && S.styling) showStylePage(S.stylePage);
}

// 控制項
const sRange = (label, key, min, max, step = 1, unit = '') => {
  const st = S.style;
  const val = h('input', { class: 'num', type: 'number', min, max, step, value: st[key] ?? 0 });
  const r = h('input', { type: 'range', min, max, step, value: st[key] ?? 0 });
  const set = (v, from) => {
    v = clamp(Number(v), Number(min), Number(max));
    if (Number.isNaN(v)) return;
    st[key] = v;
    if (from !== r) r.value = v;
    if (from !== val) val.value = v;
    styleChanged();
  };
  r.oninput = () => set(r.value, r);
  val.onchange = () => set(val.value, val);
  r.ondblclick = () => set(DEFAULT_STYLE[key] ?? 0);
  return h('div', { class: 'sp-row' }, h('div', { class: 'sp-label' }, label, unit ? h('span', { class: 'muted' }, ' ' + unit) : null),
    h('div', { class: 'sp-ctl' }, r, val));
};
const sColor = (label, key) => {
  const i = h('input', { type: 'color', value: S.style[key] || '#000000' });
  const hex = h('input', { class: 'hex mono', value: (S.style[key] || '').toUpperCase(), maxlength: 7 });
  i.oninput = () => { S.style[key] = i.value; hex.value = i.value.toUpperCase(); styleChanged(); };
  hex.onchange = () => { if (/^#[0-9a-f]{6}$/i.test(hex.value)) { S.style[key] = hex.value.toLowerCase(); i.value = S.style[key]; styleChanged(); } };
  const swatches = h('div', { class: 'swatches' }, ...['#ffffff', '#000000', '#ffe14d', '#3fd63a', '#ff5d5d', '#4da3ff', '#e8a33d', '#251f19'].map((c) =>
    h('button', { style: { background: c }, title: c, onclick: () => { S.style[key] = c; i.value = c; hex.value = c.toUpperCase(); styleChanged(); } })));
  return h('div', { class: 'sp-row' }, h('div', { class: 'sp-label' }, label), h('div', { class: 'sp-ctl' }, h('label', { class: 'color-chip' }, i), hex), swatches);
};
const sToggle = (label, key, onChange) => {
  const c = h('input', { type: 'checkbox', checked: !!S.style[key] });
  c.onchange = () => { S.style[key] = c.checked; styleChanged(); onChange?.(); };
  return h('label', { class: 'sp-row sp-switch' }, h('span', { class: 'sp-label' }, label), h('span', { class: 'switch' }, c, h('i')));
};
const sSeg = (label, key, options) => h('div', { class: 'sp-row' }, h('div', { class: 'sp-label' }, label),
  segControl(options, S.style[key], (v) => { S.style[key] = v; styleChanged(); }));
const sNote = (txt) => h('div', { class: 'sp-note' }, txt);
const sSection = (title, ...kids) => h('div', { class: 'sp-section' }, h('div', { class: 'sp-sec-title' }, title), ...kids);

function fontPreviewRow(f, selected, onPick, extra) {
  return h('div', { class: 'font-item' + (selected ? ' on' : ''), onclick: onPick },
    h('div', { class: 'fi-sample', style: { fontFamily: `"${f.family}"`, fontWeight: S.style.weight } }, '字幕預覽 永'),
    h('div', { class: 'fi-name' }, f.label || f.family),
    extra || null);
}

const STYLE_PAGES = {
  preset() {
    const wrap = h('div', {});
    const tile = (name, s, opts = {}) => {
      const st = { ...DEFAULT_STYLE, ...s };
      const sample = h('div', {
        class: 'pt-text', style: {
          fontFamily: `"${st.font}", "Microsoft JhengHei", sans-serif`, fontWeight: st.weight, color: st.color,
          webkitTextStroke: st.box || !st.stroke ? '0' : `${Math.max(1, st.stroke / 4)}px ${st.strokeColor}`,
          background: st.box ? hexA(st.boxColor, st.boxOpacity) : 'none', padding: st.box ? '1px 7px' : '0',
          textShadow: st.shadow ? `2px 2px 0 ${hexA(st.shadowColor || '#000', st.shadowOpacity ?? 0.6)}` : 'none',
          letterSpacing: (st.letter || 0) / 3 + 'px', fontStyle: st.italic ? 'italic' : 'normal',
        },
      }, st.karaoke ? h('span', { style: { color: st.hlColor } }, '字幕') : '字幕', '預覽');
      const t = h('div', { class: 'preset-tile', title: '點一下套用' }, h('div', { class: 'pt-stage' }, sample), h('div', { class: 'pt-name' }, name, opts.badge || null));
      t.onclick = () => applyPreset(s, name);
      if (opts.del) t.append(opts.del);
      return t;
    };
    wrap.append(sSection('內建樣式', h('div', { class: 'preset-grid' }, ...PRESETS.map((p) => tile(p.name, p.s)))));
    const mine = h('div', { class: 'preset-grid' });
    (S.myStyles || []).forEach((m, i) => {
      const del = h('button', { class: 'pt-del', title: '刪除' }, svgIcon('M6 6l12 12M18 6 6 18'));
      del.onclick = async (e) => {
        e.stopPropagation();
        if (!confirm(`刪除樣式「${m.name}」？`)) return;
        S.myStyles.splice(i, 1);
        await api('POST', '/api/styles', { styles: S.myStyles });
        showStylePage('preset');
      };
      const isDef = S.defaultStyleName === m.name;
      mine.append(tile(m.name, m.style, { del, badge: isDef ? h('span', { class: 'pt-badge' }, '預設') : null }));
    });
    if (!S.myStyles?.length) mine.append(h('div', { class: 'sp-note' }, '還沒有存過樣式。調好之後按下面的「存成樣式」。'));
    const save = h('button', { class: 'pill sm' }, '存成樣式');
    save.onclick = async () => {
      const name = prompt('樣式名稱', `我的樣式 ${(S.myStyles?.length || 0) + 1}`);
      if (!name) return;
      S.myStyles = [...(S.myStyles || []).filter((x) => x.name !== name), { name, style: { ...S.style } }];
      await api('POST', '/api/styles', { styles: S.myStyles });
      toast('已存成樣式');
      showStylePage('preset');
    };
    const setDef = h('button', { class: 'pill sm' }, '設為新專案預設');
    setDef.onclick = async () => {
      S.defaultStyle = { ...S.style };
      S.defaultStyleName = '';
      await api('POST', '/api/styles', { default: { name: '', style: S.defaultStyle } });
      toast('之後的新專案都會用目前這個樣式');
    };
    wrap.append(sSection('我的樣式', mine, h('div', { class: 'sp-actions' }, save, setDef)));
    return wrap;
  },

  font() {
    const wrap = h('div', {});
    const list = h('div', { class: 'font-list' });
    for (const f of fontChoices()) {
      list.append(fontPreviewRow(f, f.family === S.style.font, () => { S.style.font = f.family; styleChanged(true); },
        h('span', { class: 'fi-kind' }, { free: '免費可商用', mine: '我的字型', system: '系統' }[f.kind])));
    }
    wrap.append(
      h('button', { class: 'get-fonts', onclick: () => showStylePage('getfonts') }, svgIcon('M12 4v11M7 10l5 5 5-5M5 20h14'),
        h('span', {}, h('b', {}, '免費可商用字型'), h('small', {}, '思源黑體、仙人掌明體、霞鶩文楷、粉圓…一鍵下載')), svgIcon('M9 6l6 6-6 6')),
      sSection('字型', list),
      sSection('大小與字距',
        sSeg('粗細', 'weight', [[300, '細'], [400, '一般'], [700, '粗'], [900, '特粗']]),
        sRange('字級', 'size', 20, 220, 1, 'px（1080p）'),
        sRange('字距', 'letter', -5, 40, 1),
        sToggle('斜體', 'italic'),
        sToggle('底線', 'underline')),
      sNote('也可以在影片上拖曳字幕框右下角的把手直接改字級。'),
    );
    return wrap;
  },

  getfonts() {
    const wrap = h('div', {});
    wrap.append(sNote('這些字型都是 SIL Open Font License，可以免費用在商業影片（YouTube、業配、客戶案子都可以）。下載後存在這台電腦，預覽和燒錄都會用到。'));
    const list = h('div', { class: 'font-list' });
    for (const f of S.freeFonts || []) {
      const status = h('span', { class: 'fi-kind' });
      const btn = h('button', { class: 'pill sm' + (f.installed ? '' : ' green') }, f.installed ? '使用' : '下載');
      const prog = h('div', { class: 'progress hidden' }, h('div'));
      btn.onclick = async (e) => {
        e.stopPropagation();
        if (f.installed) { S.style.font = f.family; styleChanged(); showStylePage('font'); return; }
        btn.disabled = true; btn.textContent = '下載中…'; prog.classList.remove('hidden');
        try {
          await installFreeFont(f.key, (j) => { $('div', prog).style.width = (j.progress || 0) * 100 + '%'; status.textContent = j.stage || ''; });
          toast(`${f.name} 已安裝`);
          S.style.font = f.family; styleChanged();
          showStylePage('getfonts');
        } catch (err) { toast(err.message, 'error'); btn.disabled = false; btn.textContent = '下載'; }
      };
      const row = fontPreviewRow({ family: f.family, label: f.name }, S.style.font === f.family, () => btn.click(),
        h('div', { class: 'fi-right' }, status, btn));
      row.append(h('div', { class: 'fi-desc' }, f.desc), prog);
      list.append(row);
    }
    wrap.append(sSection('免費可商用中文字型', list),
      h('div', { class: 'sp-actions' }, h('button', { class: 'pill sm', onclick: () => showStylePage('font') }, '← 回到字型')));
    return wrap;
  },

  color() {
    return h('div', {},
      sSection('文字', sColor('字色', 'color')),
      sSection('描邊', sRange('描邊粗細', 'stroke', 0, 30, 1), sColor('描邊顏色', 'strokeColor'),
        S.style.box ? sNote('目前開著「底框」，底框模式不會顯示描邊。') : null));
  },

  box() {
    return h('div', {},
      sSection('底框', sToggle('顯示底框', 'box', () => showStylePage('box')),
        sColor('底框顏色', 'boxColor'), sRange('不透明度', 'boxOpacity', 0, 1, 0.05), sRange('內距', 'boxPad', 0, 40, 1)),
      sNote('底框會取代描邊。燒錄影片時底框是直角。'));
  },

  shadow() {
    return h('div', {},
      sSection('陰影', sRange('距離', 'shadow', 0, 20, 1), sColor('陰影顏色', 'shadowColor'), sRange('不透明度', 'shadowOpacity', 0, 1, 0.05)),
      sNote('距離設 0 就是沒有陰影。'));
  },

  pos() {
    return h('div', {},
      sSection('對齊', sSeg('文字對齊', 'align', [['left', '靠左'], ['center', '置中'], ['right', '靠右']])),
      sSection('位置', sRange('距離底部', 'bottom', 0, 900, 1, 'px'), sRange('左右偏移', 'offsetX', -800, 800, 1, 'px'),
        h('div', { class: 'sp-actions' }, h('button', { class: 'pill sm', onclick: () => { S.style.offsetX = 0; S.style.bottom = DEFAULT_STYLE.bottom; styleChanged(true); } }, '回到正下方'))),
      sNote('也可以直接在影片上拖曳字幕移動位置，靠近正中間會自動對齊。打開播放列的「字幕安全區」可以確認不會被平台介面擋住。'));
  },

  tr() {
    const fonts = fontChoices();
    const sel = selectEl([['', '跟原文一樣'], ...fonts.map((f) => [f.family, f.label])], S.style.trFont || '');
    sel.onchange = () => { S.style.trFont = sel.value; styleChanged(); };
    return h('div', {},
      sNote('翻譯字幕顯示在原文下方（「翻譯」選單切到「原文＋翻譯」時）。調這頁時影片上會顯示範例翻譯。'),
      sSection('翻譯字幕', h('div', { class: 'sp-row' }, h('div', { class: 'sp-label' }, '字型'), sel),
        sSeg('粗細', 'trWeight', [[0, '同原文'], [400, '一般'], [700, '粗'], [900, '特粗']]),
        sRange('字級', 'trSize', 16, 160, 1, 'px'), sColor('字色', 'trColor'), sRange('描邊', 'trStroke', 0, 20, 1),
        sRange('與原文的間距', 'trGap', 0, 80, 1, 'px')));
  },

  anim() {
    return h('div', {},
      sSection('逐字高亮', sToggle('說到哪個字，哪個字變色', 'karaoke'), sColor('高亮顏色', 'hlColor')),
      sNote('適合短影音。匯出 ASS 或燒錄 MP4 時也會保留逐字變色（SRT 不支援）。'));
  },
};

async function applyPreset(s, name) {
  Object.assign(S.style, s);
  styleChanged(true);
  toast(`已套用「${name}」`);
  const free = (S.freeFonts || []).find((f) => f.family === S.style.font && !f.installed);
  if (free) {
    toast(`正在下載這個樣式用到的字型「${free.name}」…`);
    try { await installFreeFont(free.key); toast(`「${free.name}」已下載，燒錄影片也能用了`); if (S.styling) showStylePage(S.stylePage); } catch (e) { toast(e.message, 'error'); }
  }
}

// 影片上的小工具列：字型＋字級
function refreshQuickBar() {
  const sel = $('#qbFont');
  if (!sel) return;
  const fonts = fontChoices();
  sel.replaceChildren(...fonts.map((f) => h('option', { value: f.family, selected: f.family === S.style.font }, f.label)));
  $('#qbSize').textContent = (S.style.size / 10.8).toFixed(1) + '%';
}

async function loadStyles() {
  try {
    const r = await api('GET', '/api/styles');
    S.myStyles = r.styles || [];
    S.defaultStyle = r.default?.style || null;
  } catch { S.myStyles = []; }
}

// ───────────────────────── 對話框：匯出 ─────────────────────────
function exportDialog() {
  if (!S.lines.length) { toast('沒有字幕可以匯出'); return; }
  const hasTr = S.lines.some((l) => l.tr);
  let fmt = 'srt';
  const fmtSeg = segControl([['srt', 'SRT'], ['vtt', 'VTT'], ['ass', 'ASS（含樣式）'], ['txt', '逐字稿 TXT'], ['mp4', '燒錄進影片 MP4']], fmt, (v) => { fmt = v; refresh(); });
  const contentSeg = segControl([['orig', '原文'], ['both', '原文＋翻譯'], ['tr', '只有翻譯']], hasTr && S.trMode !== 'orig' ? S.trMode : 'orig');
  if (!hasTr) $$('button', contentSeg).slice(1).forEach((b) => { b.disabled = true; b.style.opacity = '.35'; b.title = '還沒有翻譯'; });
  const tsChk = h('input', { type: 'checkbox' });
  const quality = segControl([['fast', '快速'], ['high', '高品質（較慢）']], 'fast');
  const txtOpts = h('div', { class: 'field' }, h('label', { class: 'check' }, tsChk, '每段前面加時間戳'));
  const mp4Opts = h('div', {}, field('畫質', quality), h('div', { class: 'note' }, '會用你電腦上的原始影片 + 目前的字幕樣式重新輸出一支 MP4（在本機處理，不會上傳到網路）。13 分鐘 1080p 影片大約需要 3–10 分鐘。'));
  const status = h('div', {});
  const refresh = () => {
    txtOpts.classList.toggle('hidden', fmt !== 'txt');
    mp4Opts.classList.toggle('hidden', fmt !== 'mp4');
  };
  refresh();
  const body = h('div', {}, field('格式', fmtSeg), field('內容', contentSeg), txtOpts, mp4Opts, status);
  const name = S.p.name || 'subtitles';
  modal({
    title: '匯出', body, actions: [
      { label: '取消' },
      {
        label: '匯出', primary: true, onClick: async (m, btn) => {
          const mode = contentSeg.value();
          if (fmt === 'srt') download(`${name}.srt`, toSRT(S.lines, mode));
          else if (fmt === 'vtt') download(`${name}.vtt`, toVTT(S.lines, mode));
          else if (fmt === 'ass') download(`${name}.ass`, '﻿' + toASS(S.lines, S.style, mediaDims(), mode));
          else if (fmt === 'txt') download(`${name}.txt`, toTranscript(S.lines, { timestamps: tsChk.checked, mode }));
          else { await burnVideo(m, btn, status, mode, quality.value()); return false; }
          toast('已匯出');
        },
      },
    ],
  });
}

function mediaDims() {
  const m = S.p.media || {};
  return { width: video.videoWidth || m.width || 1920, height: video.videoHeight || m.height || 1080 };
}

async function burnVideo(m, btn, status, mode, quality) {
  if (!S.localFile) {
    if (S.p.media?.served) {
      const blob = await fetch(`/api/projects/${S.p.id}/media`).then((r) => r.blob());
      S.localFile = new File([blob], 'demo.mp4', { type: 'video/mp4' });
    } else {
      toast('先選擇原始影片檔');
      if (!(await relink())) return;
    }
  }
  btn.disabled = true;
  m.setClosable(false);
  const bar = h('div', {}), prog = h('div', { class: 'progress' }, bar);
  const stage = h('span', {}, '準備中'), pct = h('span', { class: 'mono muted' });
  status.replaceChildren(h('div', { class: 'stage-text' }, stage, pct), prog);
  try {
    const ass = toASS(S.lines, S.style, mediaDims(), mode);
    const { job } = await api('POST', '/api/burn/prepare', { ass, quality, name: S.p.name });
    const ext = (S.localFile.name.match(/\.[a-z0-9]+$/i) || ['.mp4'])[0];
    stage.textContent = '傳送影片給本機轉檔程式';
    await uploadRaw(`/api/burn/${job}/upload?ext=${encodeURIComponent(ext)}`, S.localFile, (p) => { bar.style.width = p * 100 + '%'; pct.textContent = Math.round(p * 100) + '%'; });
    await pollJob(job, (j) => { stage.textContent = j.stage || '燒錄中'; bar.style.width = j.progress * 100 + '%'; pct.textContent = Math.round(j.progress * 100) + '%'; });
    stage.textContent = '完成！';
    const a = h('a', { class: 'pill green', href: `/api/burn/${job}/download`, download: '' }, '下載影片');
    status.append(h('div', { style: { marginTop: '10px' } }, a));
    a.click();
  } catch (e) {
    status.append(h('div', { class: 'err' }, e.message));
  }
  btn.disabled = false;
  m.setClosable(true);
}

// ───────────────────────── 對話框：匯入修正字幕 ─────────────────────────
function importDialog() {
  const ta = h('textarea', { class: 'inp', placeholder: '貼上修正好的文字（一行一句），或 SRT / VTT 字幕內容…', style: { minHeight: '240px' } });
  const fileBtn = h('button', { class: 'pill sm' }, '開啟檔案…');
  const fi = h('input', { type: 'file', accept: '.srt,.vtt,.txt', hidden: true });
  fileBtn.onclick = () => fi.click();
  fi.onchange = async () => { if (fi.files[0]) ta.value = await fi.files[0].text(); };
  const resegChk = h('input', { type: 'checkbox' });
  const body = h('div', {},
    h('div', { class: 'note' }, '把改好的字幕貼進來，程式會把每個字對回原本辨識到的時間點，所以時間軸不會亂掉。SRT 會照你的分句；純文字預設一行一句，也可以讓它自動重新斷句（適合貼整篇逐字稿）。'),
    h('div', { style: { display: 'flex', gap: '8px', margin: '10px 0 6px' } }, fileBtn, fi),
    ta,
    h('div', { class: 'field' }, h('label', { class: 'check' }, resegChk, '純文字時自動重新斷句（不照我的換行）')),
  );
  modal({
    title: '匯入修正字幕', body, wide: true, actions: [
      { label: '取消' },
      {
        label: '套用', primary: true, onClick: async (m, btn) => {
          if (!ta.value.trim()) { toast('沒有內容'); return false; }
          btn.disabled = true; btn.textContent = '對齊中…';
          try { await doImport(ta.value, resegChk.checked); } catch (e) { toast(e.message, 'error'); btn.disabled = false; btn.textContent = '套用'; return false; }
        },
      },
    ],
  });
}

const isCJK = (s) => /[㐀-鿿]/.test(s);

async function doImport(text, reseg) {
  const cues = looksLikeCues(text) ? parseCues(text) : null;
  let items;
  if (cues) {
    items = cues.map((c) => {
      let main = c.lines[0], tr = '';
      if (c.lines.length > 1) {
        const rest = c.lines.slice(1).join(' ');
        if (isCJK(main) && !isCJK(rest)) tr = rest; else main = c.lines.join(' ');
      }
      return { text: main.replace(/\s+/g, ' ').trim(), tr, s: c.s, e: c.e };
    }).filter((x) => x.text);
  } else {
    items = text.split(/\r?\n/).map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean).map((x) => ({ text: x }));
  }
  if (!items.length) throw new Error('看不懂這段內容');
  const oldChars = [], oldTimes = [];
  for (const ln of S.lines) cps(ln.text).forEach((c, k) => { oldChars.push(c); oldTimes.push(ln.t[k] || [ln.s, ln.e]); });
  if (!oldChars.length && S.p.tokens?.length) for (const t of S.p.tokens) { oldChars.push(t.c); oldTimes.push([t.s, t.e]); }
  const joined = items.map((x) => x.text).join('');
  const { times } = await api('POST', '/api/align', { chars: oldChars, times: oldTimes, text: joined });
  let pos = 0;
  let lines = items.map((it) => {
    const n = cps(it.text).length;
    const t = times.slice(pos, pos + n);
    pos += n;
    const s = it.s ?? t[0]?.[0] ?? 0, e = it.e ?? t[n - 1]?.[1] ?? s + 1;
    return { id: uid(), s: round3(s), e: round3(e), text: it.text, t, tr: it.tr || '', p: '' };
  });
  if (!cues && reseg) {
    const toks = [];
    lines.forEach((ln) => cps(ln.text).forEach((c, k) => toks.push({ c, s: ln.t[k][0], e: ln.t[k][1], w: toks.length })));
    lines = segmentTokens(toks, S.seg, S.dur);
  } else {
    lines.sort((a, b) => a.s - b.s);
    for (let i = 0; i < lines.length - 1; i++) if (lines[i].e > lines[i + 1].s) lines[i].e = Math.max(lines[i].s + 0.05, lines[i + 1].s);
    if (!cues) fixTiming(lines, { ...S.seg, tail: S.seg.tail }, S.dur);
    lines.forEach(clampChars);
  }
  mutate(() => { S.lines = lines; });
  S.cur = -1; setCur(0);
  if (lines.some((l) => l.tr) && S.trMode === 'orig') setTrMode('both');
  toast(`已匯入 ${lines.length} 句`);
}

// ───────────────────────── 翻譯 ─────────────────────────
function trCode() { return (S.p?.trLang || 'en').split('-')[0].toUpperCase(); }
function updateTrButton() {
  const b = $('#btnTr');
  const code = trCode();
  b.textContent = S.trMode === 'both' ? `翻譯 · 原+${code}` : S.trMode === 'tr' ? `翻譯 · ${code}` : '翻譯 · 原文';
  b.classList.toggle('on', S.trMode !== 'orig');
}
function setTrMode(m) { S.trMode = m; updateTrButton(); renderList(); S.ovKey = null; markDirty(); }

function trMenu() {
  const hasTr = S.lines.some((l) => l.tr);
  const code = trCode();
  showMenu($('#btnTr'), [
    { label: '只顯示原文', on: S.trMode === 'orig', onClick: () => setTrMode('orig') },
    { label: `原文＋翻譯（${code}）`, on: S.trMode === 'both', disabled: !hasTr, onClick: () => setTrMode('both') },
    { label: `只顯示翻譯（${code}）`, on: S.trMode === 'tr', disabled: !hasTr, onClick: () => setTrMode('tr') },
    '-',
    { label: hasTr ? 'AI 重新翻譯…' : 'AI 翻譯字幕…', onClick: translateDialog },
    { label: '清除所有翻譯', disabled: !hasTr, onClick: () => { if (confirm('清除所有翻譯？')) { mutate(() => S.lines.forEach((l) => { l.tr = ''; })); setTrMode('orig'); } } },
  ]);
}

function translateDialog() {
  const target = selectEl(TR_LANGS, S.p.trLang || 'en');
  const onlyEmpty = h('input', { type: 'checkbox' });
  const hasTr = S.lines.some((l) => l.tr);
  const status = h('div', {});
  const body = h('div', {},
    field('翻譯成', target),
    hasTr ? h('div', { class: 'field' }, h('label', { class: 'check' }, onlyEmpty, '只翻譯還沒有翻譯的句子')) : null,
    h('div', { class: 'note' }, `會把字幕分批送給 ${S.health?.aiProvider === 'claude' ? 'Claude' : 'Gemini'} 翻譯（${S.lines.length} 句），整段一起看上下文，所以斷成很短的句子也能翻得通順。「我的詞庫」的專有名詞會一起帶上。用哪個 AI 和 Key 都在「設定」裡改。`),
    status,
  );
  modal({
    title: 'AI 翻譯字幕', body, actions: [
      { label: '取消' },
      {
        label: '開始翻譯', primary: true, onClick: async (m, btn) => {
          const lines = S.lines.filter((l) => l.text.trim() && (!onlyEmpty.checked || !l.tr)).map((l) => ({ id: l.id, text: l.text }));
          if (!lines.length) { toast('沒有需要翻譯的句子'); return; }
          btn.disabled = true; m.setClosable(false);
          const bar = h('div', {}), prog = h('div', { class: 'progress indet' }, bar);
          const stage = h('span', {}, '翻譯中…'), pct = h('span', { class: 'mono muted' });
          status.replaceChildren(h('div', { class: 'stage-text', style: { marginTop: '12px' } }, stage, pct), prog);
          try {
            const { job } = await api('POST', '/api/translate', { lines, target: target.value, glossary: S.dict.keyterms || [] });
            const j = await pollJob(job, (x) => {
              if (x.progress > 0) { prog.classList.remove('indet'); bar.style.width = x.progress * 100 + '%'; }
              pct.textContent = `${Math.round(x.elapsed)} 秒`;
            });
            const tr = j.result.translations;
            mutate(() => S.lines.forEach((l) => { if (tr[l.id] != null) l.tr = tr[l.id]; }));
            S.p.trLang = target.value;
            setTrMode('both');
            m.close();
            toast(`翻譯完成：${Object.keys(tr).length} 句`);
          } catch (e) {
            prog.classList.remove('indet');
            stage.textContent = '翻譯失敗';
            status.append(h('div', { class: 'err', style: { marginTop: '8px' } }, e.message));
            btn.disabled = false; m.setClosable(true);
          }
          return false;
        },
      },
    ],
  });
}

// ───────────────────────── 時間戳（YouTube 章節） ─────────────────────────
function chaptersDialog() {
  const ta = h('textarea', { class: 'inp mono', style: { minHeight: '260px', fontFamily: 'var(--mono)' }, placeholder: '00:00 開場\n01:30 第一個主題\n…' });
  ta.value = S.p.chapters || '';
  const status = h('div', {});
  const gen = h('button', { class: 'pill sm' }, '✨ AI 產生章節');
  const copy = h('button', { class: 'pill sm' }, '複製');
  const insertCur = h('button', { class: 'pill sm' }, '插入目前時間');
  copy.onclick = async () => { await navigator.clipboard.writeText(ta.value); toast('已複製，可以貼到 YouTube 說明欄'); };
  insertCur.onclick = () => {
    const ln = S.lines[S.cur];
    const t = ln ? ln.s : video.currentTime;
    ta.value = (ta.value.trim() ? ta.value.trim() + '\n' : '') + `${fmtShort(t)} ${ln ? ln.text : ''}`;
  };
  gen.onclick = async () => {
    gen.disabled = true;
    status.replaceChildren(h('div', { class: 'progress indet', style: { marginTop: '10px' } }, h('div')));
    try {
      const lang = isCJK(S.lines.map((l) => l.text).join('').slice(0, 200)) ? 'zh-TW' : 'en';
      const { job } = await api('POST', '/api/chapters', { lines: S.lines.map((l) => ({ s: l.s, text: l.text })), lang });
      const j = await pollJob(job);
      ta.value = j.result.chapters.map((c) => `${fmtShort(c.t)} ${c.title}`).join('\n');
      status.replaceChildren();
    } catch (e) { status.replaceChildren(h('div', { class: 'err' }, e.message)); }
    gen.disabled = false;
  };
  const body = h('div', {},
    h('div', { class: 'note' }, 'YouTube 章節時間戳：第一行要是 00:00，每行「時間 標題」。可以讓 AI 依內容自動分段，再自己修改。'),
    h('div', { style: { display: 'flex', gap: '8px', margin: '10px 0' } }, gen, insertCur, copy),
    ta, status);
  modal({
    title: '時間戳', body, wide: true, actions: [
      { label: '關閉', onClick: () => { if (ta.value !== (S.p.chapters || '')) { S.p.chapters = ta.value; markDirty(); } } },
    ],
    onClose: () => { if (ta.value !== (S.p.chapters || '')) { S.p.chapters = ta.value; markDirty(); } },
  });
  // 點時間戳跳過去
  ta.addEventListener('dblclick', () => {
    const lineText = ta.value.slice(0, ta.selectionStart).split('\n').pop() + ta.value.slice(ta.selectionStart).split('\n')[0];
    const t = parseTime(lineText.split(/\s/)[0]);
    if (!Number.isNaN(t)) video.currentTime = t;
  });
}

// ───────────────────────── 重新斷句 ─────────────────────────
function resegDialog() {
  const seg = { ...S.seg };
  const num = (key, min, max, step) => {
    const out = h('span', {}, seg[key]);
    const i = h('input', { type: 'range', min, max, step, value: seg[key] });
    i.oninput = () => { seg[key] = Number(i.value); out.textContent = i.value; };
    return h('div', { class: 'range-in' }, i, out);
  };
  const preset = segControl([[16, '橫式 16'], [12, '12'], [10, '直式 10'], [8, '短影音 8']], seg.maxChars, (v) => {
    seg.maxChars = v; mc.querySelector('input').value = v; mc.querySelector('span').textContent = v;
  });
  const mc = num('maxChars', 4, 40, 1);
  const punct = h('input', { type: 'checkbox', checked: seg.keepPunct });
  const src = segControl([['cur', '目前的字幕（保留你改過的字）'], ['raw', 'AI 原始辨識結果']], 'cur');
  const hasTr = S.lines.some((l) => l.tr);
  const body = h('div', {},
    field('每行最多幾個字', h('div', {}, preset, h('div', { style: { marginTop: '8px' } }, mc))),
    field('停頓超過幾秒就換行', num('pause', 0.15, 1.5, 0.05), '越小切得越碎，越大一行越長'),
    field('每句結尾多留幾秒', num('tail', 0, 0.6, 0.05)),
    h('div', { class: 'field' }, h('label', { class: 'check' }, punct, '保留標點符號')),
    field('從哪裡重新斷句', src),
    hasTr ? h('div', { class: 'note' }, '⚠ 重新斷句後翻譯會清掉，需要再翻譯一次。') : null,
  );
  modal({
    title: '重新斷句', body, actions: [
      { label: '取消' },
      {
        label: '重新斷句', primary: true, onClick: () => {
          const raw = src.value() === 'raw';
          if (raw && !S.p.tokens?.length) { toast('這個專案沒有原始辨識資料'); return false; }
          seg.keepPunct = punct.checked;
          S.seg = seg;
          mutate(() => {
            const toks = raw ? S.p.tokens : tokensFromLines(S.lines);
            S.lines = segmentTokens(toks, seg, S.dur);
            if (raw) applyReplacements(S.lines, S.dict.replacements);
          });
          S.cur = -1; setCur(Math.max(0, lineAt(video.currentTime || 0)));
          if (S.trMode !== 'orig' && !S.lines.some((l) => l.tr)) setTrMode('orig');
          toast(`重新斷句完成：${S.lines.length} 句`);
        },
      },
    ],
  });
}

// ───────────────────────── 我的詞庫與字型 ─────────────────────────
async function dictDialog() {
  let d;
  try { d = await api('GET', '/api/dict'); } catch (e) { toast(e.message, 'error'); return; }
  await loadFonts();
  const terms = h('textarea', { class: 'inp', placeholder: '一行一個，例如：\nClaude\n台積電\n王小明' });
  terms.value = d.keyterms.join('\n');
  const reps = h('textarea', { class: 'inp', placeholder: '一行一組「錯字 => 正確」，例如：\n克勞德 => Claude\n在嗎 => 再嗎' });
  reps.value = d.replacements.map(([a, b]) => `${a} => ${b}`).join('\n');
  const parseReps = () => reps.value.split('\n').map((x) => x.split(/\s*(?:=>|→|=|\t)\s*/)).filter((x) => x.length >= 2 && x[0]).map(([a, ...b]) => [a.trim(), b.join('').trim()]);
  const applyBtn = h('button', { class: 'pill sm' }, '套用到目前專案');
  applyBtn.onclick = () => {
    if (!S.p) { toast('先打開一個專案'); return; }
    let n = 0;
    mutate(() => { n = applyReplacements(S.lines, parseReps()); });
    toast(n ? `替換了 ${n} 處` : '目前專案沒有要替換的字');
  };
  const fontList = h('div', {});
  const renderFonts = () => {
    fontList.replaceChildren();
    if (!S.fonts.length) fontList.append(h('div', { class: 'empty-note' }, '還沒有上傳字型。'));
    for (const f of S.fonts) {
      const del = h('button', { class: 'icon-btn', title: '刪除' }, svgIcon('M6 6l12 12M18 6 6 18'));
      del.onclick = async () => { if (!confirm(`刪除字型「${f.family}」？`)) return; S.fonts = await api('DELETE', `/api/fonts/${encodeURIComponent(f.file)}`); renderFonts(); };
      fontList.append(h('div', { class: 'font-row' }, h('div', { class: 'fr-name', style: { fontFamily: `"${f.family}"` } }, `${f.family}　字幕預覽 Abc`), h('span', { class: 'muted mono', style: { fontSize: '11px' } }, f.file), del));
    }
  };
  renderFonts();
  const fi = h('input', { type: 'file', accept: '.ttf,.otf,.ttc,.woff,.woff2', hidden: true, multiple: true });
  const up = h('button', { class: 'pill sm' }, '上傳字型檔…');
  up.onclick = () => fi.click();
  fi.onchange = async () => {
    for (const f of fi.files) {
      try { await uploadRaw(`/api/fonts?name=${encodeURIComponent(f.name)}`, f); } catch (e) { toast(e.message, 'error'); }
    }
    await loadFonts(); renderFonts(); toast('字型已加入，可以在「字幕樣式」選擇');
  };
  const panes = {
    terms: h('div', {}, h('div', { class: 'note' }, '人名、品牌、專有名詞放這裡。上傳新影片時會一起交給 AI，辨識會更準（ElevenLabs 對這個功能多收約 20%）。翻譯時也會參考。'), h('div', { class: 'field' }, terms)),
    reps: h('div', {}, h('div', { class: 'note' }, 'AI 常聽錯的字，辨識完會自動換掉；也可以按下面的按鈕套用到目前專案。'), h('div', { class: 'field' }, reps), applyBtn),
    fonts: h('div', {}, h('div', { class: 'note' }, '上傳自己的字型後，在「字幕樣式」就能選，燒錄影片也會用這個字型。'), h('div', { style: { margin: '10px 0' } }, up, fi), fontList),
  };
  const tabs = h('div', { class: 'tabs' });
  const holder = h('div', {});
  const show = (k) => { $$('button', tabs).forEach((b) => b.classList.toggle('on', b.dataset.k === k)); holder.replaceChildren(panes[k]); };
  for (const [k, label] of [['terms', '專有詞庫'], ['reps', '自動替換'], ['fonts', '字型']]) tabs.append(h('button', { 'data-k': k, onclick: () => show(k) }, label));
  show('terms');
  modal({
    title: '我的詞庫與字型', body: h('div', {}, tabs, holder), wide: true, actions: [
      { label: '取消' },
      {
        label: '儲存', primary: true, onClick: async () => {
          S.dict = await api('POST', '/api/dict', { keyterms: terms.value.split('\n').map((x) => x.trim()).filter(Boolean), replacements: parseReps() });
          toast('已儲存');
        },
      },
    ],
  });
}

// ───────────────────────── 設定 ─────────────────────────
async function settingsDialog() {
  let s;
  try { s = await api('GET', '/api/settings'); } catch (e) { toast(e.message, 'error'); return; }
  const el = h('input', { class: 'inp', type: 'password', placeholder: s.elevenlabs_api_key ? `目前：${s.elevenlabs_api_key}（留空不變）` : '貼上 ElevenLabs API Key', autocomplete: 'off' });
  const an = h('input', { class: 'inp', type: 'password', placeholder: s.anthropic_api_key ? `目前：${s.anthropic_api_key}（留空不變）` : '選填：Anthropic API Key', autocomplete: 'off' });
  const stt = selectEl([['scribe_v3', 'Scribe v3（建議）'], ['scribe_v2', 'Scribe v2']], s.stt_model);
  const cm = selectEl([['claude-opus-5-5', 'Claude Opus 5.5（品質最好）'], ['claude-sonnet-5-5', 'Claude Sonnet 5.5'], ['claude-haiku-5-5', 'Claude Haiku 5.5（最便宜）']], s.claude_model);
  const gk = h('input', { class: 'inp', type: 'password', placeholder: s.gemini_api_key ? `目前：${s.gemini_api_key}（留空不變）` : '貼上 Gemini API Key', autocomplete: 'off' });
  const gm = h('input', { class: 'inp mono', value: s.gemini_model, list: 'gmList', placeholder: 'gemini-flash-latest' });
  const gmList = h('datalist', { id: 'gmList' }, ...['gemini-flash-latest', 'gemini-pro-latest', 'gemini-flash-lite-latest'].map((v) => h('option', { value: v })));
  const loadModels = h('button', { class: 'pill sm', type: 'button' }, '讀取可用模型');
  loadModels.onclick = async () => {
    loadModels.disabled = true;
    try {
      const { models } = await api('GET', '/api/gemini/models');
      if (!models.length) toast('讀不到模型：請先儲存正確的 Gemini API Key', 'error');
      for (const m of models) if (!$(`option[value="${m}"]`, gmList)) gmList.append(h('option', { value: m }));
      if (models.length) toast(`找到 ${models.length} 個模型，點模型欄位就能選`);
    } catch (e) { toast(e.message, 'error'); }
    loadModels.disabled = false;
  };
  let prov = s.ai_provider;
  const gBox = h('div', {}, field('Gemini API Key', gk, h('span', {}, '到 aistudio.google.com → Get API key 免費建立。免費額度通常就夠用。')),
    field('Gemini 模型', h('div', { class: 'row-inline' }, gm, loadModels, gmList), '預設 gemini-flash-latest 會自動用最新的 Flash：快又便宜。想要品質更好可改 gemini-pro-latest。'));
  const cBox = h('div', {}, field('Anthropic API Key', an, h('span', {}, '也可以不填：在終端機執行 ', h('code', {}, 'ant auth login'), ' 登入 Claude Console 帳號後就能用。')),
    field('Claude 模型', cm));
  const showProv = () => { gBox.classList.toggle('hidden', prov !== 'gemini'); cBox.classList.toggle('hidden', prov !== 'claude'); };
  const provSeg = segControl([['gemini', 'Google Gemini'], ['claude', 'Claude']], prov, (v) => { prov = v; showProv(); });
  showProv();
  const body = h('div', {},
    field('ElevenLabs API Key（語音辨識）', el, h('span', {}, '到 elevenlabs.io → Developers → API Keys 建立，需要開啟 Speech to Text 權限。')),
    field('辨識模型', stt),
    field('翻譯、時間戳用哪個 AI', provSeg),
    gBox, cBox,
    h('div', { class: 'note' }, 'Key 只存在這台電腦的 data/config.json，不會出現在網頁裡。'),
    h('div', { class: 'sp-actions' }, h('button', {
      class: 'pill sm danger', type: 'button', onclick: async () => {
        if (!confirm('關閉 SubDesk？之後從桌面捷徑再打開就好。')) return;
        if (S.p && S.dirty) await saveNow();
        try { await api('POST', '/api/shutdown'); } catch { /* */ }
        document.body.innerHTML = '<div style="display:grid;place-items:center;height:100vh;color:#aaa;font-size:15px">SubDesk 已關閉，可以關掉這個分頁了。</div>';
      },
    }, '關閉 SubDesk（停止背景程式）')),
  );
  modal({
    title: '設定', body, actions: [
      { label: '取消' },
      {
        label: '儲存', primary: true, onClick: async () => {
          try {
            S.health = { ...(S.health || {}), aiProvider: prov };
            await api('POST', '/api/settings', {
              elevenlabs_api_key: el.value.trim(), anthropic_api_key: an.value.trim(), stt_model: stt.value, claude_model: cm.value,
              gemini_api_key: gk.value.trim(), gemini_model: gm.value.trim() || 'gemini-flash-latest', ai_provider: prov,
            });
          } catch (e) { toast(e.message, 'error'); return false; }
          toast('設定已儲存');
          if (!S.p) showHome();
        },
      },
    ],
  });
}

// ───────────────────────── 說明 / 快捷鍵 ─────────────────────────
function keysDialog() {
  const rows = [
    ['空白鍵', '播放 / 暫停'], ['B', '在播放位置剪開這句'], ['M', '跟下一句合併'], ['N', '在播放位置新增一句'],
    ['Enter', '修改這句的文字（也可以直接點右側字幕）'], ['Delete', '刪除這句'],
    ['編輯中 Enter', '在游標處剪開成兩句，時間依逐字時間自動算'], ['句首 Backspace', '跟上一句合併'], ['句尾 Delete', '跟下一句合併'],
    ['Esc', '結束編輯 / 關閉字幕樣式'],
    ['← / →', '前後一格畫面（Shift：一秒）'], ['↑ / ↓', '上一句 / 下一句'],
    [', / .', '整句往前 / 往後挪一格畫面（< / > 一次挪 10 格）'], ['[ / ]', '把開始 / 結束設在播放位置'],
    ['Ctrl+Z / Ctrl+Shift+Z', '復原 / 重做'], ['Ctrl+F', '搜尋字幕'], ['Ctrl+滾輪', '在波形上縮放'],
  ];
  const tbl = h('table', { class: 'keys-table' });
  for (const [k, d] of rows) tbl.append(h('tr', {}, h('td', {}, ...k.split(' / ').flatMap((x, i) => [i ? ' / ' : '', h('kbd', {}, x)])), h('td', {}, d)));
  modal({ title: '快捷鍵', body: tbl, actions: [{ label: '知道了', primary: true }] });
}

function helpDialog() {
  const body = h('div', { class: 'note', style: { fontSize: '13.5px', lineHeight: '1.8' } },
    h('b', {}, '流程'), h('br'),
    '1. 把影片拖進首頁 → 聲音送去 ElevenLabs Scribe 辨識，回來的是「每一個字」的開始和結束時間。', h('br'),
    '2. 程式依照停頓、標點和每行字數自動斷句（可以在「重新斷句」調整）。', h('br'),
    '3. 點兩下字幕改錯字；B 剪開、M 合併、拖拉波形下方的區塊調時間。', h('br'),
    '4. 需要的話用「翻譯」讓 AI（Gemini 或 Claude）翻成英文等語言，「時間戳」產生 YouTube 章節。', h('br'),
    '5. 「匯出」SRT / VTT / ASS / 逐字稿，或直接燒錄成 MP4。', h('br'), h('br'),
    h('b', {}, '影片在哪裡？'), h('br'),
    '影片一直留在你的電腦，播放是直接讀原檔。伺服器只保留抽出來的聲音（data/projects 資料夾）。');
  modal({ title: '說明', body, wide: true, actions: [{ label: '快捷鍵', onClick: () => { keysDialog(); } }, { label: '關閉', primary: true }] });
}

// ───────────────────────── 鍵盤 ─────────────────────────
function setupKeys() {
  document.addEventListener('keydown', (e) => {
    if (!S.p || document.querySelector('.modal-back:not(.side)')) return;
    if (e.key === 'Escape' && S.styling && !isTyping(e)) { toggleStylePanel(false); return; }
    if (isTyping(e)) return;
    const k = e.key, ctrl = e.ctrlKey || e.metaKey;
    const lk = k.length === 1 ? k.toLowerCase() : k;
    if (ctrl) {
      if (lk === 'z') { e.preventDefault(); e.shiftKey ? redo() : undo(); }
      else if (lk === 'y') { e.preventDefault(); redo(); }
      else if (lk === 'f') { e.preventDefault(); $('#search').focus(); $('#search').select(); }
      else if (lk === 's') { e.preventDefault(); scheduleSave.flush(); toast('已儲存'); }
      return;
    }
    if (e.altKey) return;
    const frame = 1 / (S.fps || 30);
    switch (lk) {
      case ' ': togglePlay(); break;
      case 'b': splitAtPlayhead(); break;
      case 'm': mergeNext(); break;
      case 'n': insertAtPlayhead(); break;
      case 'Delete': case 'Backspace': deleteLine(); break;
      case 'Enter': if (S.cur >= 0) startEdit(S.cur, 'text'); break;
      case 'ArrowLeft': e.shiftKey ? (video.currentTime = Math.max(0, video.currentTime - 1)) : stepFrames(-1); break;
      case 'ArrowRight': e.shiftKey ? (video.currentTime = video.currentTime + 1) : stepFrames(1); break;
      case 'ArrowUp': select(Math.max(0, S.cur - 1)); break;
      case 'ArrowDown': select(Math.min(S.lines.length - 1, S.cur + 1)); break;
      case ',': shiftLine(-frame); break;
      case '.': shiftLine(frame); break;
      case '<': shiftLine(-frame * 10); break;
      case '>': shiftLine(frame * 10); break;
      case '[': setEdge('start'); break;
      case ']': setEdge('end'); break;
      case 'Home': video.currentTime = 0; break;
      case 'End': video.currentTime = Math.max(0, (S.dur || video.duration || 0) - 0.05); break;
      default: return;
    }
    e.preventDefault();
  });
}

// ───────────────────────── 啟動 ─────────────────────────
// ───────────────────────── 版面：分隔線、安全區、縮圖 ─────────────────────────
function setupLayout() {
  const main = $('.main');
  const sp = $('#splitter');
  const setW = (w) => {
    const r = main.getBoundingClientRect();
    w = clamp(w, 300, Math.max(300, r.width - 340));
    main.style.setProperty('--side-w', w + 'px');
    return w;
  };
  if (localStorage.sideW) requestAnimationFrame(() => setW(Number(localStorage.sideW)));
  sp.addEventListener('mousedown', (e) => {
    e.preventDefault();
    sp.classList.add('drag');
    document.body.classList.add('resizing');
    const move = (ev) => {
      const r = main.getBoundingClientRect();
      localStorage.sideW = setW(r.right - ev.clientX - 6);
    };
    const up = () => {
      sp.classList.remove('drag');
      document.body.classList.remove('resizing');
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
  });
  sp.addEventListener('dblclick', () => { main.style.removeProperty('--side-w'); delete localStorage.sideW; });

  const safeBtn = $('#btnSafe');
  const setSafe = (on) => {
    $('#safeArea').classList.toggle('hidden', !on);
    safeBtn.classList.toggle('on', on);
    localStorage.safeArea = on ? '1' : '';
  };
  setSafe(localStorage.safeArea === '1');
  safeBtn.onclick = () => setSafe($('#safeArea').classList.contains('hidden'));

  // 舊專案沒有縮圖：連結影片、播放一下之後，從畫面截一張
  video.addEventListener('timeupdate', () => {
    const p = S.p;
    if (!p || p._thumbChecked || !S.localFile || video.currentTime < 0.8 || !video.videoWidth) return;
    p._thumbChecked = true;
    fetch(`/api/projects/${p.id}/thumb`).then((r) => {
      if (r.ok) return;
      const c = document.createElement('canvas');
      c.width = 480;
      c.height = Math.round(480 * video.videoHeight / video.videoWidth);
      c.getContext('2d').drawImage(video, 0, 0, c.width, c.height);
      c.toBlob((b) => b && fetch(`/api/projects/${p.id}/thumb`, { method: 'POST', body: b }), 'image/jpeg', 0.8);
    }).catch(() => {});
  });
}

function setupTopbar() {
  const name = $('#projName');
  name.addEventListener('dblclick', () => {
    if (!S.p) return;
    name.contentEditable = 'true';
    name.focus();
    document.getSelection().selectAllChildren(name);
  });
  const done = () => {
    if (name.contentEditable !== 'true') return;
    name.contentEditable = 'false';
    const v = name.textContent.trim();
    if (S.p && v && v !== S.p.name) { S.p.name = v; document.title = `${v} · SubDesk`; markDirty(); }
    name.textContent = S.p?.name || '—';
  };
  name.addEventListener('blur', done);
  name.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') { e.preventDefault(); name.blur(); } if (e.key === 'Escape') { name.textContent = S.p?.name || ''; name.blur(); } });
  $('#btnProjects').onclick = async () => {
    let ps = [];
    try { ps = await api('GET', '/api/projects'); } catch { /* */ }
    showMenu($('#btnProjects'), [
      { label: '＋ 新專案 / 所有專案', onClick: () => { location.hash = '#/'; } },
      '-',
      ...ps.slice(0, 12).map((p) => ({ label: p.name, on: S.p?.id === p.id, onClick: () => { location.hash = `#/p/${p.id}`; } })),
    ]);
  };
  $('#btnExport').onclick = () => (S.p ? exportDialog() : toast('先打開一個專案'));
  $('#btnDict').onclick = dictDialog;
  $('#btnSettings').onclick = settingsDialog;
  $('#btnHelp').onclick = helpDialog;
  $('#btnKeys').onclick = keysDialog;
  $('#btnUndo').onclick = undo;
  $('#btnRedo').onclick = redo;
  $('#btnSplit').onclick = splitAtPlayhead;
  $('#btnMerge').onclick = () => mergeNext();
  $('#btnInsert').onclick = insertAtPlayhead;
  $('#btnStyle').onclick = () => toggleStylePanel();
  $('#qbFont').onchange = (e) => { S.style.font = e.target.value; styleChanged(true); };
  $('#btnImport').onclick = importDialog;
  $('#btnTr').onclick = trMenu;
  $('#btnChapters').onclick = chaptersDialog;
  $('#btnReseg').onclick = resegDialog;
  $('#btnFillers').onclick = fillersDialog;
  let ti = Math.floor(Math.random() * TIPS.length);
  const tip = () => { $('#tipText').textContent = TIPS[ti++ % TIPS.length]; };
  tip();
  setInterval(tip, 15000);
  // 工具列按鈕按完不要留著焦點，免得空白鍵 / Enter 又按到它
  document.addEventListener('click', (e) => {
    const b = e.target.closest('button');
    if (b && !b.closest('.modal')) b.blur();
  });
  window.addEventListener('beforeunload', (e) => { if (S.dirty) { saveNow(); e.preventDefault(); e.returnValue = ''; } });
}

function route() {
  const m = location.hash.match(/^#\/p\/([\w-]+)/);
  if (m) openProject(m[1]);
  else showHome();
}

setupHome();
setupTopbar();
setupList();
setupSearch();
setupPlayer();
setupWaveControls();
setupLayout();
setupKeys();
loadFonts();
loadStyles();
window.addEventListener('hashchange', route);
route();
requestAnimationFrame(tick);
