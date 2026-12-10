// 上方的整條波形：時間尺、聲波、每句字幕的區塊（可拖拉調整起訖）
import { clamp, fmtDur } from './util.js';

const RULER = 22;   // 時間尺高度
const STRIP = 24;   // 下方字幕區塊高度
const HANDLE = 6;   // 邊緣可拖拉的寬度

export class Waveform {
  constructor(canvas, scrollEl, thumbEl, cb) {
    this.cv = canvas;
    this.ctx = canvas.getContext('2d');
    this.scrollEl = scrollEl;
    this.thumb = thumbEl;
    this.cb = cb; // { lines(), cur(), time(), seek(t), select(i), beginEdit(), changeLine(i, s, e), endEdit(), snap() }
    this.peaks = [];
    this.rate = 100;
    this.dur = 0;
    this.zoom = 0;       // 0..1
    this.start = 0;      // 畫面最左邊的秒數
    this.ref = 1;
    this.drag = null;
    this.hover = null;
    this.dirty = true;
    new ResizeObserver(() => this.resize()).observe(canvas);
    this.bind();
    this.resize();
  }

  setData(peaks, rate, dur) {
    this.peaks = peaks || [];
    this.rate = rate || 100;
    this.dur = Math.max(dur || 0, this.peaks.length / this.rate, 0.1);
    const sorted = [...this.peaks].sort((a, b) => a - b);
    this.ref = Math.max(30, sorted[Math.floor(sorted.length * 0.985)] || 1);
    this.start = 0;
    this.dirty = true;
  }

  resize() {
    const r = this.cv.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    this.w = Math.max(10, r.width);
    this.h = Math.max(40, r.height);
    this.cv.width = Math.round(this.w * dpr);
    this.cv.height = Math.round(this.h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.dirty = true;
    this.draw(this.cb.time(), true);
  }

  get fitPps() { return this.w / (this.dur || 1); }
  get pps() {
    const max = 400;
    const fit = this.fitPps;
    return fit >= max ? fit : fit * Math.pow(max / fit, this.zoom);
  }
  get visible() { return this.w / this.pps; }
  x2t(x) { return this.start + x / this.pps; }
  t2x(t) { return (t - this.start) * this.pps; }

  setZoom(z, anchorT) {
    const anchorX = anchorT != null ? this.t2x(anchorT) : this.w / 2;
    const t = anchorT != null ? anchorT : this.x2t(this.w / 2);
    this.zoom = clamp(z, 0, 1);
    this.start = t - anchorX / this.pps;
    this.clampStart();
    this.dirty = true;
  }
  clampStart() { this.start = clamp(this.start, 0, Math.max(0, this.dur - this.visible)); }

  /** 播放時讓播放頭保持在畫面中 */
  follow(t) {
    const x = this.t2x(t);
    if (x > this.w * 0.92 || x < 0) {
      this.start = t - this.visible * 0.08;
      this.clampStart();
      this.dirty = true;
    }
  }
  reveal(s, e) {
    if (this.t2x(s) < 0 || this.t2x(e) > this.w) {
      this.start = s - this.visible * 0.25;
      this.clampStart();
      this.dirty = true;
    }
  }

  peakAt(t0, t1) {
    const a = Math.max(0, Math.floor(t0 * this.rate)), b = Math.min(this.peaks.length, Math.ceil(t1 * this.rate));
    let m = 0;
    for (let i = a; i < b; i++) if (this.peaks[i] > m) m = this.peaks[i];
    if (b <= a && a < this.peaks.length) m = this.peaks[a];
    return m;
  }

  /** 切點偵測：找附近最安靜的位置 */
  quietNear(t, radius = 0.15) {
    if (!this.peaks.length) return t;
    const a = Math.max(0, Math.floor((t - radius) * this.rate)), b = Math.min(this.peaks.length - 1, Math.ceil((t + radius) * this.rate));
    let best = Math.round(t * this.rate), bv = Infinity;
    for (let i = a; i <= b; i++) {
      const v = this.peaks[i] + Math.abs(i / this.rate - t) * 40; // 偏好離滑鼠近的
      if (v < bv) { bv = v; best = i; }
    }
    return best / this.rate;
  }

  draw(t, force = false) {
    if (!force && !this.dirty && t === this.lastT) return;
    this.lastT = t;
    this.dirty = false;
    const { ctx, w, h } = this;
    const lines = this.cb.lines();
    const cur = this.cb.cur();
    ctx.clearRect(0, 0, w, h);
    const waveTop = RULER + 4, waveBot = h - STRIP - 4;
    const mid = (waveTop + waveBot) / 2, half = (waveBot - waveTop) / 2;
    const pps = this.pps;

    // 目前這句的底色
    if (cur >= 0 && lines[cur]) {
      const ln = lines[cur];
      const x0 = this.t2x(ln.s), x1 = this.t2x(ln.e);
      ctx.fillStyle = 'rgba(70, 220, 70, 0.10)';
      ctx.fillRect(x0, RULER, x1 - x0, h - RULER);
    }

    // 時間尺
    ctx.fillStyle = '#7d7d82';
    ctx.font = '10px "IBM Plex Mono", Consolas, monospace';
    ctx.textBaseline = 'top';
    const steps = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1200];
    const step = steps.find((s) => s * pps >= 80) || 1800;
    const first = Math.floor(this.start / step) * step;
    ctx.strokeStyle = '#3a3a3e';
    ctx.lineWidth = 1;
    ctx.beginPath();
    for (let tt = first; tt <= this.start + this.visible + step; tt += step) {
      const x = Math.round(this.t2x(tt)) + 0.5;
      if (x < -50 || x > w + 50) continue;
      ctx.moveTo(x, 4); ctx.lineTo(x, RULER - 2);
      const label = step < 1 ? `${fmtDur(Math.floor(tt))}.${Math.round((tt % 1) * 10)}` : fmtDur(tt);
      ctx.fillText(label, x + 4, 5);
      for (let k = 1; k < 5; k++) {
        const xx = Math.round(this.t2x(tt + (step * k) / 5)) + 0.5;
        ctx.moveTo(xx, RULER - 7); ctx.lineTo(xx, RULER - 2);
      }
    }
    ctx.stroke();
    ctx.fillStyle = '#26262a';
    ctx.fillRect(0, RULER - 1, w, 1);

    // 聲波（播過的綠色、還沒播的灰色）
    const bw = 2, gap = 1;
    const px = this.t2x(t);
    for (let x = 0; x < w; x += bw + gap) {
      const t0 = this.x2t(x), t1 = this.x2t(x + bw + gap);
      if (t0 > this.dur) break;
      const v = Math.min(1, this.peakAt(t0, t1) / this.ref);
      const bh = Math.max(1, Math.pow(v, 0.75) * half);
      ctx.fillStyle = x + bw <= px ? '#3fd63a' : '#9d9da3';
      ctx.fillRect(x, mid - bh, bw, bh * 2);
    }

    // 字幕區塊
    const sy = h - STRIP;
    ctx.fillStyle = '#121214';
    ctx.fillRect(0, sy, w, STRIP);
    ctx.font = '11px "Noto Sans TC", "Microsoft JhengHei", sans-serif';
    ctx.textBaseline = 'middle';
    for (let i = 0; i < lines.length; i++) {
      const ln = lines[i];
      if (ln.e < this.start) continue;
      if (ln.s > this.start + this.visible) break;
      const x0 = this.t2x(ln.s), x1 = this.t2x(ln.e);
      const on = i === cur;
      const hov = this.hover && this.hover.i === i;
      ctx.fillStyle = on ? 'rgba(63, 214, 58, 0.30)' : hov ? 'rgba(255,255,255,0.16)' : 'rgba(255,255,255,0.09)';
      ctx.fillRect(x0 + 0.5, sy + 3, Math.max(1, x1 - x0 - 1), STRIP - 6);
      if (on) {
        ctx.strokeStyle = '#3fd63a';
        ctx.lineWidth = 1;
        ctx.strokeRect(x0 + 0.5, sy + 3.5, Math.max(1, x1 - x0 - 1), STRIP - 7);
        ctx.fillStyle = '#3fd63a';
        ctx.fillRect(x0, sy + 3, 2, STRIP - 6);
        ctx.fillRect(x1 - 2, sy + 3, 2, STRIP - 6);
      }
      if (x1 - x0 > 18) {
        ctx.save();
        ctx.beginPath();
        ctx.rect(x0 + 4, sy, x1 - x0 - 8, STRIP);
        ctx.clip();
        ctx.fillStyle = on ? '#e9ffe7' : '#b9b9be';
        ctx.fillText(ln.text, x0 + 5, sy + STRIP / 2 + 1);
        ctx.restore();
      }
    }

    // 播放頭
    if (px >= -2 && px <= w + 2) {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(Math.round(px) - 0.5, 0, 1.5, h);
      ctx.beginPath();
      ctx.moveTo(px - 5, 0); ctx.lineTo(px + 5, 0); ctx.lineTo(px, 7); ctx.closePath();
      ctx.fill();
    }
    this.updateScroll();
  }

  updateScroll() {
    const total = this.dur * this.pps;
    const frac = Math.min(1, this.w / total);
    const sw = this.scrollEl.clientWidth;
    this.thumb.style.width = Math.max(30, frac * sw) + 'px';
    this.thumb.style.left = (total > this.w ? (this.start * this.pps) / (total - this.w) : 0) * (sw - Math.max(30, frac * sw)) + 'px';
    this.scrollEl.classList.toggle('full', frac >= 1);
  }

  hit(x, y) {
    const lines = this.cb.lines();
    const t = this.x2t(x);
    const inStrip = y >= this.h - STRIP;
    const cur = this.cb.cur();
    // 先檢查邊緣（目前這句優先，其次是條帶上的任一句）
    const cand = [];
    if (cur >= 0 && lines[cur]) cand.push(cur);
    if (inStrip) {
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].e < t - 1 || lines[i].s > t + 1) continue;
        if (i !== cur) cand.push(i);
      }
    }
    for (const i of cand) {
      const ln = lines[i];
      const x0 = this.t2x(ln.s), x1 = this.t2x(ln.e);
      if (Math.abs(x - x0) <= HANDLE && (inStrip || i === cur)) return { kind: 'start', i };
      if (Math.abs(x - x1) <= HANDLE && (inStrip || i === cur)) return { kind: 'end', i };
    }
    if (inStrip) {
      for (let i = 0; i < lines.length; i++) if (t >= lines[i].s && t <= lines[i].e) return { kind: 'body', i };
    }
    return { kind: 'seek' };
  }

  bind() {
    const cv = this.cv;
    const pos = (e) => { const r = cv.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };

    cv.addEventListener('mousemove', (e) => {
      if (this.drag) return;
      const [x, y] = pos(e);
      const hit = this.hit(x, y);
      cv.style.cursor = hit.kind === 'start' || hit.kind === 'end' ? 'ew-resize' : hit.kind === 'body' ? 'grab' : 'text';
      const hov = hit.kind === 'body' ? hit : null;
      if ((hov && hov.i) !== (this.hover && this.hover.i)) { this.hover = hov; this.dirty = true; this.draw(this.cb.time()); }
    });
    cv.addEventListener('mouseleave', () => { if (this.hover) { this.hover = null; this.dirty = true; this.draw(this.cb.time()); } });

    cv.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const [x, y] = pos(e);
      const hit = this.hit(x, y);
      const lines = this.cb.lines();
      if (hit.kind === 'seek') {
        this.cb.seek(clamp(this.x2t(x), 0, this.dur));
        this.drag = { kind: 'seek' };
      } else {
        const ln = lines[hit.i];
        this.cb.select(hit.i, hit.kind === 'body');
        this.drag = { ...hit, x0: x, s0: ln.s, e0: ln.e, moved: false };
      }
      const move = (ev) => {
        const [mx] = pos(ev);
        const d = this.drag;
        if (!d) return;
        if (d.kind === 'seek') { this.cb.seek(clamp(this.x2t(mx), 0, this.dur)); return; }
        if (!d.moved) {
          if (Math.abs(mx - d.x0) < 3) return;
          d.moved = true;
          this.cb.beginEdit();
        }
        const L = this.cb.lines();
        const prev = L[d.i - 1], next = L[d.i + 1];
        const lo = prev ? prev.e : 0, hi = next ? next.s : this.dur;
        let t = this.x2t(mx);
        if (d.kind !== 'body' && this.cb.snap()) t = this.quietNear(t);
        let s = d.s0, en = d.e0;
        if (d.kind === 'start') s = clamp(t, lo, d.e0 - 0.1);
        else if (d.kind === 'end') en = clamp(t, d.s0 + 0.1, hi);
        else {
          const dt = clamp((mx - d.x0) / this.pps, lo - d.s0, hi - d.e0);
          s = d.s0 + dt; en = d.e0 + dt;
        }
        this.cb.changeLine(d.i, s, en, d.kind);
        this.dirty = true;
      };
      const up = () => {
        window.removeEventListener('mousemove', move);
        window.removeEventListener('mouseup', up);
        if (this.drag && this.drag.moved) this.cb.endEdit();
        this.drag = null;
      };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });

    cv.addEventListener('wheel', (e) => {
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) {
        const [x] = pos(e);
        const t = this.x2t(x);
        this.setZoom(this.zoom - e.deltaY * 0.0015, t);
        this.cb.zoomChanged?.(this.zoom);
      } else {
        const d = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        this.start += d / this.pps;
        this.clampStart();
        this.dirty = true;
        this.cb.userScrolled?.();
      }
      this.draw(this.cb.time());
    }, { passive: false });

    // 下方捲軸
    this.thumb.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const sx = e.clientX, s0 = this.start;
      const sw = this.scrollEl.clientWidth - this.thumb.offsetWidth;
      const total = this.dur * this.pps - this.w;
      const move = (ev) => {
        if (sw <= 0) return;
        this.start = s0 + ((ev.clientX - sx) / sw) * total / this.pps;
        this.clampStart();
        this.dirty = true;
        this.cb.userScrolled?.();
        this.draw(this.cb.time());
      };
      const up = () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
      window.addEventListener('mousemove', move);
      window.addEventListener('mouseup', up);
    });
    this.scrollEl.addEventListener('mousedown', (e) => {
      if (e.target !== this.scrollEl) return;
      const r = this.scrollEl.getBoundingClientRect();
      const frac = (e.clientX - r.left) / r.width;
      this.start = frac * this.dur - this.visible / 2;
      this.clampStart();
      this.dirty = true;
      this.cb.userScrolled?.();
      this.draw(this.cb.time());
    });
  }
}
