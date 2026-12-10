// 斷句：把「每個字都有時間」的辨識結果切成一行一行的字幕
import { uid, cps, realign, round3, needSpace } from './util.js';

const BREAK_PUNCT = new Set([...'，。！？；：、,.!?;:…']);
const SENT_END = new Set([...'。！？!?…']);
const OTHER_PUNCT = new Set([...'—～~「」『』（）()"“”‘’《》〈〉【】·']);
export const isPunct = (c) => BREAK_PUNCT.has(c) || OTHER_PUNCT.has(c);

export const DEFAULT_SEG = {
  maxChars: 16,   // 每行最多幾個字（橫式 16、直式 10 左右）
  pause: 0.45,    // 停頓超過幾秒就換行
  tail: 0.15,     // 每句結尾多留幾秒
  minDur: 0.5,    // 每句最短顯示秒數
  keepPunct: false,
};

const visLen = (arr) => arr.reduce((n, t) => n + (t.c === ' ' ? 0 : 1), 0);

/**
 * tokens: [{c, s, e, w, spk}]，w 是原本的詞編號（同一個詞不切開）
 * 回傳 lines: [{id, s, e, text, t: [[s,e]...], tr, p, spk}]
 */
export function segmentTokens(tokens, opt = {}, duration = Infinity) {
  opt = { ...DEFAULT_SEG, ...opt };
  const lines = [];
  let cur = [];

  const trimSpaces = (arr) => {
    let a = 0, b = arr.length;
    while (a < b && arr[a].c === ' ') a++;
    while (b > a && arr[b - 1].c === ' ') b--;
    return arr.slice(a, b);
  };
  const emit = (arr, p = '') => {
    arr = trimSpaces(arr);
    if (!visLen(arr)) return;
    lines.push({
      id: uid(), s: arr[0].s, e: arr[arr.length - 1].e,
      text: arr.map((x) => x.c).join(''), t: arr.map((x) => [x.s, x.e]),
      tr: '', p, spk: arr.find((x) => x.spk)?.spk || null,
    });
  };
  const flush = (p = '') => { emit(cur, p); cur = []; };

  const splitLong = () => {
    const target = Math.round(opt.maxChars * 0.7);
    const minLeft = Math.max(1, Math.ceil(opt.maxChars * 0.35));
    let best = -1, bestScore = -Infinity, left = 0;
    for (let k = 1; k < cur.length; k++) {
      if (cur[k - 1].c !== ' ') left++;
      if (left < minLeft || left > opt.maxChars) continue;
      const a = cur[k - 1], b = cur[k];
      const boundary = b.c === ' ' || a.c === ' ' || (b.w !== a.w) || b.w == null;
      if (!boundary) continue;
      if (/[A-Za-z0-9']/.test(a.c) && /[A-Za-z0-9']/.test(b.c)) continue; // 不切英文單字
      const gap = Math.max(0, b.s - a.e);
      const score = gap * 10 - Math.abs(left - target) * 0.05;
      if (score > bestScore) { bestScore = score; best = k; }
    }
    if (best < 0) {
      // 找不到好的位置：至少不要切在英文單字中間
      best = cur.length - 1;
      while (best > 1 && /[A-Za-z0-9']/.test(cur[best].c) && /[A-Za-z0-9']/.test(cur[best - 1].c)) best--;
    }
    emit(cur.slice(0, best));
    cur = trimSpaces(cur.slice(best));
  };

  for (const tok of tokens) {
    const c = tok.c;
    if (isPunct(c)) {
      if (opt.keepPunct && cur.length) cur.push({ ...tok, w: -1 });
      if (BREAK_PUNCT.has(c) && visLen(cur)) flush(opt.keepPunct ? '' : c);
      continue;
    }
    if (c === ' ' || c === '　') {
      if (cur.length) cur.push({ ...tok, c: ' ' });
      continue;
    }
    const last = [...cur].reverse().find((x) => x.c !== ' ');
    if (last) {
      const gap = tok.s - last.e;
      if (gap >= opt.pause || (tok.spk && last.spk && tok.spk !== last.spk)) flush('');
    }
    cur.push(tok);
    while (visLen(cur) > opt.maxChars) splitLong();
  }
  flush('');
  fixTiming(lines, opt, duration);
  return lines;
}

/** 句尾多留一點時間、最短顯示時間、不重疊 */
export function fixTiming(lines, opt = {}, duration = Infinity) {
  opt = { ...DEFAULT_SEG, ...opt };
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i], nx = lines[i + 1];
    const limit = nx ? nx.s : duration;
    let e = Math.max(ln.e, ln.t.length ? ln.t[ln.t.length - 1][1] : ln.e) + opt.tail;
    if (e - ln.s < opt.minDur) e = ln.s + opt.minDur;
    ln.e = round3(Math.max(ln.s + 0.05, Math.min(e, limit)));
    ln.s = round3(ln.s);
  }
  return lines;
}

/** 用目前的字幕（含使用者修改）反推回 tokens，好重新斷句 */
export function tokensFromLines(lines) {
  const out = [];
  let w = 0;
  for (const ln of lines) {
    const chars = cps(ln.text);
    let prevLatin = false;
    chars.forEach((c, i) => {
      const latin = /[A-Za-z0-9']/.test(c);
      if (!(latin && prevLatin)) w++;
      prevLatin = latin;
      const t = ln.t[i] || [ln.s, ln.e];
      out.push({ c, s: t[0], e: t[1], w: c === ' ' ? -1 : w, spk: ln.spk || null });
    });
    const last = ln.t[ln.t.length - 1] || [ln.e, ln.e];
    if (ln.p) out.push({ c: ln.p, s: last[1], e: last[1], w: -1 });
    else out.push({ c: ' ', s: last[1], e: last[1], w: -1 });
    w++;
  }
  return out;
}

/** 詞庫自動替換（錯字 → 正確），回傳替換次數 */
export function applyReplacements(lines, reps) {
  let count = 0;
  for (const ln of lines) {
    let text = ln.text;
    for (const [a, b] of reps || []) {
      if (!a || !text.includes(a)) continue;
      count += text.split(a).length - 1;
      text = text.split(a).join(b);
    }
    if (text !== ln.text) {
      ln.t = realign(ln.text, ln.t, text, ln.s, ln.e);
      ln.text = text;
    }
  }
  return count;
}

// ── 語助詞 ──
const HARD_FILLER = /[嗯呃欸誒額恩唔]+/gu;
const SOFT_LINE = /^[\s啊喔哦噢呀唉嗯呃欸誒額恩唔哈]+$/u;

export function findFillers(lines) {
  const items = [];
  lines.forEach((ln, i) => {
    if (SOFT_LINE.test(ln.text)) { items.push({ id: ln.id, i, start: 0, len: cps(ln.text).length, text: ln.text, whole: true }); return; }
    for (const m of ln.text.matchAll(HARD_FILLER)) {
      const start = cps(ln.text.slice(0, m.index)).length;
      items.push({ id: ln.id, i, start, len: cps(m[0]).length, text: m[0], whole: false });
    }
  });
  return items;
}

/** 刪掉一個語助詞；回傳 true 代表整句被刪掉 */
export function removeFiller(lines, item) {
  const idx = lines.findIndex((l) => l.id === item.id);
  if (idx < 0) return false;
  const ln = lines[idx];
  if (item.whole) { lines.splice(idx, 1); return true; }
  const chars = cps(ln.text);
  chars.splice(item.start, item.len);
  ln.t.splice(item.start, item.len);
  // 清掉多出來的空白
  let text = chars.join('');
  const trimmed = text.replace(/^\s+|\s+$/g, '');
  if (!trimmed) { lines.splice(idx, 1); return true; }
  if (trimmed !== text) {
    const lead = cps(text).length - cps(text.replace(/^\s+/, '')).length;
    ln.t = ln.t.slice(lead, lead + cps(trimmed).length);
    text = trimmed;
  }
  ln.text = text;
  if (item.start === 0 && ln.t.length) ln.s = round3(Math.max(ln.s, ln.t[0][0] - 0.05));
  return false;
}

export function joinText(a, b) {
  return a + (needSpace(a, b) ? ' ' : '') + b;
}
