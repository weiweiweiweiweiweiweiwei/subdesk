// 共用小工具：時間格式、HTML 跳脫、字元重新對時

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'html') el.innerHTML = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const cps = (s) => [...(s || '')];
export const uid = () => Math.random().toString(36).slice(2, 10);

const pad = (n, w = 2) => String(Math.floor(n)).padStart(w, '0');

/** 1:46.537 */
export function fmtClock(t) {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60), s = t - m * 60;
  const h = Math.floor(m / 60);
  const ss = s.toFixed(3).padStart(6, '0');
  return h ? `${h}:${pad(m % 60)}:${ss}` : `${m}:${ss}`;
}
/** 13:43 */
export function fmtDur(t) {
  t = Math.max(0, Math.round(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}
/** 01:45（清單用） */
export function fmtShort(t) {
  t = Math.max(0, Math.floor(t || 0));
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}
export function fmtSRT(t) {
  t = Math.max(0, t);
  const ms = Math.round(t * 1000);
  return `${pad(ms / 3600000)}:${pad((ms % 3600000) / 60000)}:${pad((ms % 60000) / 1000)},${pad(ms % 1000, 3)}`;
}
export function fmtVTT(t) { return fmtSRT(t).replace(',', '.'); }
export function fmtASS(t) {
  t = Math.max(0, t);
  const cs = Math.round(t * 100);
  return `${Math.floor(cs / 360000)}:${pad((cs % 360000) / 6000)}:${pad((cs % 6000) / 100)}.${pad(cs % 100)}`;
}
/** 解析 1:02:03.45 / 02:03,450 / 63.2 */
export function parseTime(str) {
  str = String(str).trim().replace(',', '.');
  if (!str) return NaN;
  const parts = str.split(':').map(Number);
  if (parts.some((x) => Number.isNaN(x))) return NaN;
  return parts.reduce((acc, x) => acc * 60 + x, 0);
}

export function debounce(fn, ms) {
  let t;
  const f = (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
  f.flush = (...a) => { clearTimeout(t); fn(...a); };
  f.cancel = () => clearTimeout(t);
  return f;
}

/** 兩個字中間要不要補空白（英文單字之間要） */
export function needSpace(a, b) {
  return /[A-Za-z0-9]$/.test(a || '') && /^[A-Za-z0-9]/.test(b || '');
}

/** 均分一段時間給 n 個字 */
export function spread(n, s, e) {
  const d = n ? Math.max(0, e - s) / n : 0;
  return Array.from({ length: n }, (_, i) => [s + d * i, s + d * (i + 1)]);
}

/**
 * 文字改過之後，讓每個字繼續保有自己的時間：
 * 沒變的字沿用原本時間；新打的字用旁邊的時間平均分配。
 */
export function realign(oldText, oldT, newText, s, e) {
  const a = cps(oldText), b = cps(newText);
  const n = a.length, m = b.length;
  if (!m) return [];
  if (!n || !oldT || oldT.length !== n) return spread(m, s, e);
  const W = m + 1;
  const dp = new Uint16Array((n + 1) * W);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * W + j] = a[i] === b[j] ? dp[(i + 1) * W + j + 1] + 1 : Math.max(dp[(i + 1) * W + j], dp[i * W + j + 1]);
    }
  }
  const map = new Int32Array(m).fill(-1);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { map[j] = i; i++; j++; }
    else if (dp[(i + 1) * W + j] >= dp[i * W + j + 1]) i++;
    else j++;
  }
  const t = new Array(m);
  for (let q = 0; q < m; q++) if (map[q] >= 0) t[q] = [oldT[map[q]][0], oldT[map[q]][1]];
  j = 0;
  while (j < m) {
    if (t[j]) { j++; continue; }
    let k = j;
    while (k < m && !t[k]) k++;
    const pa = j > 0 ? map[j - 1] : -1;
    const na = k < m ? map[k] : n;
    let L, R;
    if (na - pa > 1) { L = oldT[pa + 1][0]; R = oldT[na - 1][1]; }
    else { L = j > 0 ? t[j - 1][1] : s; R = k < m ? t[k][0] : e; }
    if (!(R >= L)) R = L;
    const d = (R - L) / (k - j);
    for (let q = j; q < k; q++) t[q] = [L + d * (q - j), L + d * (q - j + 1)];
    j = k;
  }
  return t.map(([x, y]) => [round3(x), round3(y)]);
}

export const round3 = (x) => Math.round(x * 1000) / 1000;

/** 把字的時間夾在句子範圍內 */
export function clampChars(ln) {
  for (const c of ln.t) {
    c[0] = clamp(c[0], ln.s, ln.e);
    c[1] = clamp(c[1], c[0], ln.e);
  }
}

export function download(name, text, type = 'text/plain;charset=utf-8') {
  const blob = text instanceof Blob ? text : new Blob([text], { type });
  const a = h('a', { href: URL.createObjectURL(blob), download: name });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
}

export function isTyping(e) {
  const el = e.target;
  return el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
}

// ── 極簡 IndexedDB：記住影片檔的位置（Chrome/Edge 才支援） ──
let dbp;
function db() {
  dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open('subdesk', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('handles');
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
export async function idbGet(key) {
  try {
    const d = await db();
    return await new Promise((res) => {
      const r = d.transaction('handles').objectStore('handles').get(key);
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(undefined);
    });
  } catch { return undefined; }
}
export async function idbSet(key, val) {
  try {
    const d = await db();
    await new Promise((res) => {
      const tx = d.transaction('handles', 'readwrite');
      tx.objectStore('handles').put(val, key);
      tx.oncomplete = res; tx.onerror = res;
    });
  } catch { /* 不支援就算了 */ }
}
