// 匯出 / 匯入字幕格式：SRT、VTT、ASS、逐字稿
import { fmtSRT, fmtVTT, fmtASS, fmtShort, parseTime, cps } from './util.js';

const pick = (ln, mode) => {
  const o = ln.text.trim(), t = (ln.tr || '').trim();
  if (mode === 'tr') return t || o;
  if (mode === 'both') return t ? `${o}\n${t}` : o;
  return o;
};

export function toSRT(lines, mode = 'orig') {
  return lines.map((ln, i) => `${i + 1}\n${fmtSRT(ln.s)} --> ${fmtSRT(ln.e)}\n${pick(ln, mode)}\n`).join('\n');
}

export function toVTT(lines, mode = 'orig') {
  return 'WEBVTT\n\n' + lines.map((ln) => `${fmtVTT(ln.s)} --> ${fmtVTT(ln.e)}\n${pick(ln, mode)}\n`).join('\n');
}

/** 帶標點的逐字稿：停頓長就分段 */
export function toTranscript(lines, { timestamps = false, mode = 'orig' } = {}) {
  const paras = [];
  let cur = null;
  lines.forEach((ln, i) => {
    const prev = lines[i - 1];
    if (!cur || (prev && ln.s - prev.e > 2.0 && /[。！？!?.]$/.test(cur.text))) {
      cur = { s: ln.s, text: '' };
      paras.push(cur);
    }
    const body = mode === 'tr' ? (ln.tr || ln.text) : ln.text;
    const nx = lines[i + 1];
    let p = ln.p;
    if (!p) {
      const latin = /[A-Za-z]$/.test(body);
      if (!nx) p = latin ? '.' : '。';
      else p = (nx.s - ln.e > 1.2) ? (latin ? '.' : '。') : (latin ? ',' : '，');
    }
    if (/[A-Za-z0-9]/.test(p) || mode === 'tr') p = ['，', '、'].includes(p) ? ', ' : (['。', '！', '？'].includes(p) ? '. ' : p + ' ');
    cur.text += body.trim() + p;
  });
  return paras.map((x) => (timestamps ? `[${fmtShort(x.s)}] ` : '') + x.text.trim()).join('\n\n') + '\n';
}

// ── ASS（燒錄用，樣式跟預覽一致） ──
const assColor = (hex, alpha = 0) => {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || '#ffffff');
  const v = m ? m[1] : 'ffffff';
  const a = Math.round(clampA(alpha) * 255).toString(16).padStart(2, '0');
  return `&H${a}${v.slice(4, 6)}${v.slice(2, 4)}${v.slice(0, 2)}`.toUpperCase();
};
const clampA = (x) => Math.max(0, Math.min(1, x));
const assEsc = (s) => String(s).replace(/\\/g, '＼').replace(/\{/g, '｛').replace(/\}/g, '｝').replace(/\n/g, '\\N');

export function toASS(lines, style, media, mode = 'orig') {
  const W = media.width || 1920, H = media.height || 1080;
  const k = H / 1080;
  const r = (x) => Math.round(x * k);
  // libass 把大於 1 的 Bold 值當成字重（400 / 700 / 900）
  const bold = style.weight || 700;
  const ital = style.italic ? -1 : 0;
  const und = style.underline ? -1 : 0;
  const an = { left: 1, center: 2, right: 3 }[style.align || 'center'];
  const dx = style.offsetX || 0;
  const mL = r(Math.max(0, 60 + dx)), mR = r(Math.max(0, 60 - dx));
  const shadowCol = assColor(style.shadowColor || '#000000', 1 - (style.shadowOpacity ?? 0.6));
  const box = !!style.box;
  const primary = style.karaoke ? style.hlColor : style.color;
  const secondary = style.color;
  const outline = box ? assColor(style.boxColor, 1 - style.boxOpacity) : assColor(style.strokeColor);
  const borderStyle = box ? 3 : 1;
  const outW = box ? r(style.boxPad || 12) : r(style.stroke);
  const head = `[Script Info]
; 由字幕工作台產生
ScriptType: v4.00+
PlayResX: ${W}
PlayResY: ${H}
WrapStyle: 2
ScaledBorderAndShadow: yes
YCbCr Matrix: TV.709

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Main,${style.font},${r(style.size)},${assColor(primary)},${assColor(secondary)},${outline},${shadowCol},${bold},${ital},${und},0,100,100,${r(style.letter || 0)},0,${borderStyle},${outW},${r(style.shadow || 0)},${an},${mL},${mR},${r(style.bottom)},1
Style: Tr,${style.trFont || style.font},${r(style.trSize)},${assColor(style.trColor)},${assColor(style.trColor)},${box ? outline : assColor(style.strokeColor)},${shadowCol},${style.trWeight || bold},${ital},0,0,100,100,0,0,${borderStyle},${box ? outW : r(style.trStroke)},${r(style.shadow || 0)},${an},${mL},${mR},${r(style.bottom)},1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
`;
  const ev = [];
  const trGap = r(style.trGap ?? 10);
  for (const ln of lines) {
    const hasTr = mode !== 'orig' && (ln.tr || '').trim();
    const showMain = mode !== 'tr' || !hasTr;
    let mainText = assEsc(ln.text.trim());
    if (style.karaoke && showMain) mainText = karaoke(ln);
    const s = fmtASS(ln.s), e = fmtASS(ln.e);
    if (mode === 'tr' && hasTr) {
      ev.push(`Dialogue: 0,${s},${e},Main,,0,0,0,,${assEsc(ln.tr.trim())}`);
      continue;
    }
    if (hasTr) {
      // 翻譯在下、原文在上：原文的下邊界往上推一行翻譯的高度
      const up = r(style.bottom) + r(style.trSize) * 1.25 + trGap;
      ev.push(`Dialogue: 0,${s},${e},Tr,,0,0,0,,${assEsc(ln.tr.trim())}`);
      ev.push(`Dialogue: 1,${s},${e},Main,,0,0,${Math.round(up)},,${mainText}`);
    } else {
      ev.push(`Dialogue: 0,${s},${e},Main,,0,0,0,,${mainText}`);
    }
  }
  return head + ev.join('\n') + '\n';
}

function karaoke(ln) {
  const chars = cps(ln.text);
  let cursor = ln.s;
  let out = '';
  chars.forEach((c, i) => {
    const st = Math.max(cursor, ln.t[i]?.[0] ?? cursor);
    const pre = Math.round((st - cursor) * 100);
    if (pre > 0) out += `{\\k${pre}}`;
    const next = i + 1 < chars.length ? Math.max(st, ln.t[i + 1]?.[0] ?? st) : Math.max(st, ln.t[i]?.[1] ?? st);
    out += `{\\k${Math.max(1, Math.round((next - st) * 100))}}${assEsc(c)}`;
    cursor = next;
  });
  return out;
}

// ── 匯入 ──
/** 解析 SRT / VTT，回傳 [{s, e, lines: [...]}] */
export function parseCues(text) {
  const blocks = text.replace(/\r/g, '').replace(/^﻿/, '').split(/\n\s*\n/);
  const cues = [];
  for (const b of blocks) {
    const rows = b.split('\n').map((x) => x.trim()).filter(Boolean);
    const ti = rows.findIndex((x) => x.includes('-->'));
    if (ti < 0) continue;
    const [a, z] = rows[ti].split('-->').map((x) => x.trim().split(/\s+/)[0]);
    const s = parseTime(a), e = parseTime(z);
    if (Number.isNaN(s) || Number.isNaN(e)) continue;
    const body = rows.slice(ti + 1).map((x) => x.replace(/<[^>]+>/g, '').replace(/\{\\[^}]*\}/g, ''));
    if (body.length) cues.push({ s, e, lines: body });
  }
  return cues;
}

export const looksLikeCues = (text) => /-->/.test(text);
