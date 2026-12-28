// Bar-by-bar preview for the mixer: splits the song at a given BPM, plays one bar at a time and
// shows what the light does in it.
import { colorAt, lastAt } from './simulator.js';

const $ = (s) => document.querySelector(s);
const SLIVER = 0.05; // shorter pieces at either end of the song join the neighbouring bar (s)

/**
 * Bars as `[{ n, head, from, to }]`. Bar 1 starts at `offset`; earlier bars count down 0, -1, ...
 * `head` is where the first beat is, `from..to` the part inside the song. Edges lie on whole
 * samples: starting or looping between samples makes browsers interpolate, which damages tones
 * this close to Nyquist.
 */
export function splitBars({ bpm, beats, offset }, duration, rate) {
  const len = (60 / bpm) * beats, bars = [];
  const snap = (t) => Math.round(t * rate) / rate;
  for (let k = -Math.ceil(offset / len - 1e-9); offset + k * len < duration; k++) {
    const head = offset + k * len;
    bars.push({ n: k + 1, head, from: snap(Math.max(0, head)), to: snap(Math.min(duration, head + len)) });
  }
  if (bars.length > 1 && bars[0].to - bars[0].from < SLIVER) { bars.shift(); bars[0].from = 0; }
  if (bars.length > 1 && bars.at(-1).to - bars.at(-1).from < SLIVER) { const { to } = bars.pop(); bars.at(-1).to = to; }
  return bars;
}

/** `play(rangeAt)` renders and plays the mix; `label(code)` names a command. */
export function setupBars({ player, play, label, saved, peakBlock }) {
  let song = null;
  let bars = [];
  let states = [];
  let cues = [];
  let shown = -1;
  const num = (id) => parseFloat($(id).value);

  const settings = () => ({
    bpm: num('#bar-bpm') || null,
    beats: Math.round(num('#bar-beats')) || 4,
    offset: num('#bar-offset') || 0,
    mode: $('#bar-mode').value,
  });
  const indexAt = (t) => Math.max(0, lastAt(bars, t + 1e-6, (b) => b.from));
  const rangeAt = (t) => {
    const mode = $('#bar-mode').value, b = bars[indexAt(t)];
    return mode === 'through' || !b ? null : { from: b.from, to: b.to, loop: mode === 'loop' };
  };

  function split() {
    const s = settings();
    const ok = s.bpm >= 20 && s.bpm <= 400 && s.beats >= 1 && s.beats <= 16 && s.offset >= 0 && s.offset < song.duration;
    bars = ok ? splitBars(s, song.duration, song.rate) : [];
    $('#bar-body').hidden = !ok;
    $('#bar-msg').textContent = ok || !$('#bar-bpm').value ? '' : 'BPM は 20〜400、拍子は 1〜16、1小節目の頭は曲の範囲内で指定してください';
    $('#bar-dots').replaceChildren(...Array.from({ length: ok ? s.beats : 0 }, (_, i) => {
      const d = document.createElement('span'); d.textContent = i + 1; return d;
    }));
    $('#bar-list').replaceChildren(...bars.map((b, i) => {
      const el = document.createElement('button');
      el.type = 'button';
      el.setAttribute('aria-label', `${b.n}小節目へ移動`);
      const n = document.createElement('span'); n.textContent = b.n;
      el.append(document.createElement('i'), n);
      el.addEventListener('click', () => player.seek(bars[i].from));
      return el;
    }));
    paint();
  }

  /** Colour strip of every bar in the list. */
  function paint() {
    const N = 32;
    bars.forEach((b, i) => {
      const stops = [];
      for (let k = 0; k < N; k++) {
        const c = colorAt(states, b.from + ((k + 0.5) / N) * (b.to - b.from)) ?? 'transparent';
        stops.push(`${c} ${(k / N) * 100}% ${((k + 1) / N) * 100}%`);
      }
      $('#bar-list').children[i].firstChild.style.backgroundImage = `linear-gradient(90deg, ${stops.join(',')})`;
    });
    shown = -1;
    draw();
  }

  const beatLen = () => 60 / settings().bpm;

  function draw() {
    if (!bars.length || $('#mix-body').hidden) return;
    const t = player.now(), i = indexAt(t), b = bars[i];
    $('#bar-play').textContent = player.playing ? '■ 停止' : '▶ この小節を再生';
    $('#bar-prev').disabled = i === 0;
    $('#bar-next').disabled = i === bars.length - 1;
    const color = colorAt(states, t), light = $('#bar-light');
    light.classList.toggle('on', !!color);
    if (color) light.style.setProperty('--light', color); else light.style.removeProperty('--light');
    const st = states[lastAt(states, t, (x) => x.t)];
    $('#bar-now').textContent = `${b.n}小節目　${st ? label(st.code) : '指令なし'}`;
    const beat = Math.floor((t - b.head) / beatLen() + 1e-6);
    [...$('#bar-dots').children].forEach((d, k) => d.classList.toggle('on', k === beat));
    if (i !== shown) {
      const list = $('#bar-list'), el = list.children[i];
      list.querySelector('.cur')?.classList.remove('cur');
      el.classList.add('cur');
      // Scroll the list only, never the page.
      if (el.offsetTop < list.scrollTop || el.offsetTop + el.offsetHeight > list.scrollTop + list.clientHeight) {
        list.scrollTop = el.offsetTop - list.clientHeight / 2;
      }
      shown = i;
    }
    drawBar(b, t);
  }

  const cv = $('#bar-wave');
  function drawBar(b, t) {
    const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight, w = b.to - b.from;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext('2d'), x = (s) => ((s - b.from) / w) * W;
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const mid = 40;
    for (let i = 0; i < W; i++) {
      const s = b.from + ((i + 0.5) / W) * w;
      g.fillStyle = '#fff6';
      const h = Math.max(0.5, Math.min(1, song.peaks[Math.floor((s * song.rate) / peakBlock)] || 0) * 32);
      g.fillRect(i, mid - h, 1, 2 * h);
      const c = colorAt(states, s);
      if (c) { g.fillStyle = c; g.fillRect(i, H - 22, 1.5, 22); }
    }
    g.fillStyle = '#fff5';
    for (let k = 0, s = b.head; s < b.to - 1e-6; s = b.head + ++k * beatLen()) if (s >= b.from - 1e-6) g.fillRect(x(s), 0, 1, H - 22);
    g.fillStyle = '#ff7ab8';
    for (const c of cues) if (c.t >= b.from && c.t < b.to) g.fillRect(x(c.t) - 1, 0, 3, H);
    g.fillStyle = '#000'; g.fillRect(x(t) - 2, 0, 4, H);
    g.fillStyle = '#fff'; g.fillRect(x(t) - 1, 0, 2, H);
  }

  const step = (d) => { const b = bars[indexAt(player.now()) + d]; if (b) player.seek(b.from); };
  $('#bar-prev').addEventListener('click', () => step(-1));
  $('#bar-next').addEventListener('click', () => step(1));
  $('#bar-play').addEventListener('click', () => {
    if (!player.playing) player.seek(bars[indexAt(player.now())].from);
    play(rangeAt);
  });
  cv.addEventListener('click', (e) => {
    const r = cv.getBoundingClientRect(), b = bars[indexAt(player.now())];
    player.seek(b.from + ((e.clientX - r.left) / r.width) * (b.to - b.from) * 0.9999);
  });
  const edited = () => {
    if (!song) return;
    player.stop(); // the range being played may no longer be a bar
    split();
    saved();
  };
  for (const id of ['#bar-bpm', '#bar-beats', '#bar-offset']) $(id).addEventListener('input', edited);
  $('#bar-mode').addEventListener('change', () => { if (player.playing) player.seek(player.now()); saved(); });
  $('#bar-here').addEventListener('click', () => {
    $('#bar-offset').value = player.now().toFixed(3);
    edited();
  });
  new ResizeObserver(draw).observe(cv);

  return {
    settings,
    draw,
    /** Start times of the bars, for the main timeline. */
    get starts() { return bars.map((b) => b.head).filter((t) => t >= 0); },
    load(newSong, s) {
      song = newSong;
      $('#bar-bpm').value = s?.bpm ?? '';
      $('#bar-beats').value = s?.beats ?? 4;
      $('#bar-offset').value = s?.offset ?? 0;
      $('#bar-mode').value = ['loop', 'once', 'through'].includes(s?.mode) ? s.mode : 'loop';
      states = []; cues = [];
      split();
    },
    update(newStates, newCues) { states = newStates; cues = newCues; paint(); },
  };
}
