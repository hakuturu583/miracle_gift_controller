// Bar-by-bar preview for the mixer: splits the song at a given BPM, plays one bar at a time and
// shows what the light does in it.
import { colorAt, lastAt } from './light.js';
import { timeAt } from './midi.js';
import { setText } from './player.js';

const $ = (s) => document.querySelector(s);
const SLIVER = 0.05; // shorter pieces at either end of the song join the neighbouring bar (s)
const MAX_BARS = 5000;

/**
 * Bars as `[{ n, from, to, beats }]`. Bar 1 starts at `offset`; earlier bars count down 0, -1, ...
 * `from..to` is the part inside the song, `beats` the time of every beat (the first may lie before
 * the song). `tempoMap` (see midi.js) replaces `bpm` and `beats` when given.
 *
 * Edges lie on whole samples: starting or looping between samples makes browsers interpolate,
 * which damages tones this close to Nyquist.
 */
export function splitBars({ bpm, beats, offset, tempoMap }, duration, rate) {
  const { tempos, meters } = tempoMap ?? { tempos: [{ q: 0, bpm }], meters: [{ q: 0, num: beats, den: 4 }] };
  const snap = (t) => Math.round(t * rate) / rate, bars = [];
  const push = (n, times, end) => {
    if (end > 0) bars.push({ n, from: snap(Math.max(0, times[0])), to: snap(Math.min(duration, end)), beats: times });
  };
  // Before bar 1 the first tempo and time signature apply.
  const beat = ((60 / tempos[0].bpm) * 4) / meters[0].den, len = beat * meters[0].num;
  for (let k = Math.ceil(offset / len - 1e-9); k > 0; k--) {
    const head = offset - k * len;
    push(1 - k, Array.from({ length: meters[0].num }, (_, i) => head + i * beat), head + len);
  }
  for (let q = 0, n = 1, m = 0; offset + timeAt(tempos, q) < duration && n <= MAX_BARS; n++) {
    while (meters[m + 1]?.q <= q + 1e-9) m++;
    const { num, den } = meters[m], end = Math.min(q + (num * 4) / den, meters[m + 1]?.q ?? Infinity);
    const times = [];
    for (let k = 0; q + (k * 4) / den < end - 1e-9; k++) times.push(offset + timeAt(tempos, q + (k * 4) / den));
    push(n, times, offset + timeAt(tempos, end));
    q = end;
  }
  if (bars.length > 1 && bars[0].to - bars[0].from < SLIVER) { bars.shift(); bars[0].from = 0; }
  if (bars.length > 1 && bars.at(-1).to - bars.at(-1).from < SLIVER) { const { to } = bars.pop(); bars.at(-1).to = to; }
  return bars;
}

function validMap(m) {
  const sorted = (a) => Array.isArray(a) && a[0]?.q === 0 && a.every((x, i) => Number.isFinite(x.q) && (!i || x.q > a[i - 1].q));
  return !!m && sorted(m.tempos) && sorted(m.meters) && m.tempos.every((t) => t.bpm > 0 && Number.isFinite(t.bpm)) && m.meters.every((x) => x.num >= 1 && x.den >= 1);
}

/** `play(rangeAt)` renders and plays the mix, or stops it; `label(code)` names a command. `busy()` is
 *  true while playback is being prepared. */
export function setupBars({ player, play, busy, label, saved, peakBlock }) {
  let song = null;
  let bars = [];
  let states = [];
  let cues = [];
  let shown = -1;
  let conf = []; // { bpm, beats, offset, tempoMap? } for each of song.sources; offsets count from its start
  let shownSource = -1; // the source whose settings the form shows: the one being played
  let els = []; // the button of each bar
  const num = (id) => parseFloat($(id).value);
  const partAt = (t) => Math.max(0, Math.min(song.parts.length - 1, lastAt(song.starts, t + 1e-6, (x) => x)));

  const settings = () => {
    const mode = $('#bar-mode').value;
    if (conf.length > 1) return { mode, sources: conf };
    const { tempoMap, ...c } = conf[0];
    return { ...c, mode, ...(tempoMap ? { tempoMap } : {}) };
  };
  const clean = (s) => ({
    bpm: s?.bpm ?? null, beats: s?.beats ?? 4, offset: s?.offset ?? 0,
    ...(validMap(s?.tempoMap) ? { tempoMap: s.tempoMap } : {}),
  });
  const usable = (s, length) => (s.tempoMap || (s.bpm >= 20 && s.bpm <= 400 && s.beats >= 1 && s.beats <= 16)) && s.offset < length;

  /** Shows the settings of the song at the playhead, except while they are being typed. */
  function form() {
    const part = partAt(player.now()), i = song.sources.indexOf(song.parts[part]);
    if (i === shownSource || (shownSource >= 0 && $('#bar-form').contains(document.activeElement))) return;
    shownSource = i;
    $('#bar-bpm').value = conf[i].bpm ?? '';
    $('#bar-beats').value = conf[i].beats;
    $('#bar-offset').value = conf[i].offset;
    $('#bar-song').hidden = song.parts.length === 1;
    $('#bar-song').textContent = `いまの位置の曲「${song.parts[part].name}」の設定です。曲ごとに指定できます。`;
    notes();
  }
  function notes() {
    const { tempoMap, ...s } = conf[shownSource], part = song.parts.indexOf(song.sources[shownSource]);
    const ok = usable(conf[shownSource], song.starts[part + 1] - song.starts[part]);
    for (const id of ['#bar-bpm', '#bar-beats']) $(id).disabled = !!tempoMap;
    $('#bar-map').hidden = !tempoMap;
    if (tempoMap) {
      const t = tempoMap.tempos.map((x) => Math.round(x.bpm)), lo = Math.min(...t), hi = Math.max(...t);
      $('#bar-map-text').textContent = `MIDI のテンポと拍子を使っています（♩＝${lo === hi ? lo : `${lo}〜${hi}`}）`;
    }
    $('#bar-msg').textContent = ok ? '' : !s.bpm ? 'BPM を入れると、小節ごとに区切って再生できます。' : 'BPM は 20〜400、拍子は 1〜16、1小節目の頭は曲の範囲内で指定してください';
  }
  const indexAt = (t) => Math.max(0, lastAt(bars, t + 1e-6, (b) => b.from));
  const rangeAt = (t) => {
    const mode = $('#bar-mode').value, b = bars[indexAt(t)];
    return mode === 'through' || !b ? null : { from: b.from, to: b.to, loop: mode === 'loop' };
  };

  /** The bars of every song in turn. Next to songs with bars, one without counts as a single piece. */
  function split() {
    const snap = (t) => Math.round(t * song.rate) / song.rate;
    let any = false;
    bars = song.parts.flatMap((p, part) => {
      const at = song.starts[part], length = song.starts[part + 1] - at, s = conf[song.sources.indexOf(p)];
      if (!usable(s, length)) return [{ n: null, part, from: at, to: at + length, beats: [] }];
      any = true;
      return splitBars(s, length, song.rate).map((b) => ({ n: b.n, part, from: snap(at + b.from), to: snap(at + b.to), beats: b.beats.map((x) => at + x) }));
    });
    if (!any) bars = [];
    $('#bar-body').hidden = !any;
    els = [];
    $('#bar-list').replaceChildren(...bars.flatMap((b, i) => {
      const el = document.createElement('button'), name = song.parts[b.part].name;
      el.type = 'button';
      el.setAttribute('aria-label', `${song.parts.length > 1 ? `${name} の` : ''}${b.n === null ? '先頭' : `${b.n}小節目`}へ移動`);
      const n = document.createElement('span'); n.textContent = b.n ?? '全体';
      el.append(document.createElement('i'), n);
      el.addEventListener('click', () => player.seek(b.from));
      els.push(el);
      if (song.parts.length === 1 || bars[i - 1]?.part === b.part) return [el];
      const title = document.createElement('div'); title.textContent = name;
      return [title, el];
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
      els[i].firstChild.style.backgroundImage = `linear-gradient(90deg, ${stops.join(',')})`;
    });
    shown = -1;
    draw();
  }

  /** The light, with or without bars. */
  function drawLight(t, b) {
    const color = colorAt(states, t), light = $('#bar-light');
    light.classList.toggle('on', !!color);
    if (color) light.style.setProperty('--light', color); else light.style.removeProperty('--light');
    const st = states[lastAt(states, t, (x) => x.t)];
    setText($('#bar-now'), `${b && b.n !== null ? `${b.n}小節目　` : ''}${st ? label(st.code) : 'off'}`);
    const beats = b?.beats ?? [], beat = lastAt(beats, t + 1e-6, (x) => x), dots = $('#bar-dots');
    if (dots.children.length !== beats.length) {
      dots.replaceChildren(...beats.map((_, k) => { const d = document.createElement('span'); d.textContent = k + 1; return d; }));
    }
    [...dots.children].forEach((d, k) => d.classList.toggle('on', k === beat));
  }

  function draw() {
    if (!song || $('#mix-body').hidden) return;
    const t = player.now(), i = indexAt(t), b = bars[i];
    form();
    drawLight(t, b);
    if (!b) return;
    setText($('#bar-play'), player.playing || busy() ? '■ 停止' : '▶ この小節を再生');
    $('#bar-prev').disabled = i === 0;
    $('#bar-next').disabled = i === bars.length - 1;
    if (i !== shown) {
      const list = $('#bar-list'), el = els[i];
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
    if (!W) return; // folded away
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
    for (const s of b.beats) if (s >= b.from - 1e-6 && s < b.to) g.fillRect(x(s), 0, 1, H - 22);
    g.fillStyle = '#ff7ab8';
    for (const c of cues) if (c.t >= b.from && c.t < b.to) g.fillRect(x(c.t) - 1, 0, 3, H);
    g.fillStyle = '#000'; g.fillRect(x(t) - 2, 0, 4, H);
    g.fillStyle = '#fff'; g.fillRect(x(t) - 1, 0, 2, H);
  }

  const step = (d) => { const b = bars[indexAt(player.now()) + d]; if (b) player.seek(b.from); };
  $('#bar-prev').addEventListener('click', () => step(-1));
  $('#bar-next').addEventListener('click', () => step(1));
  $('#bar-play').addEventListener('click', () => {
    if (!player.playing && !busy()) player.seek(bars[indexAt(player.now())].from);
    play(rangeAt);
  });
  cv.addEventListener('click', (e) => {
    const r = cv.getBoundingClientRect(), b = bars[indexAt(player.now())];
    player.seek(b.from + ((e.clientX - r.left) / r.width) * (b.to - b.from) * 0.9999);
  });
  const edited = () => {
    if (!song) return;
    player.stop(); // the range being played may no longer be a bar
    const { tempoMap } = conf[shownSource];
    conf[shownSource] = {
      bpm: num('#bar-bpm') || null, beats: Math.round(num('#bar-beats')) || 4, offset: num('#bar-offset') || 0,
      ...(tempoMap ? { tempoMap } : {}),
    };
    notes();
    split();
    saved();
  };
  for (const id of ['#bar-bpm', '#bar-beats', '#bar-offset']) $(id).addEventListener('input', edited);
  $('#bar-mode').addEventListener('change', () => { if (player.playing) player.seek(player.now()); saved(); });
  $('#bar-here').addEventListener('click', () => {
    const t = player.now(), part = partAt(t);
    shownSource = -1; // the form may still show the song before
    form();
    $('#bar-offset').value = (t - song.starts[part]).toFixed(3);
    edited();
  });
  $('#bar-map-clear').addEventListener('click', () => {
    $('#bar-bpm').value = Math.round(conf[shownSource].tempoMap.tempos[0].bpm * 1000) / 1000;
    delete conf[shownSource].tempoMap;
    edited();
  });
  new ResizeObserver(draw).observe(cv);

  return {
    settings,
    draw,
    /** Settings of one source of the song. */
    of: (source) => conf[song.sources.indexOf(source)],
    /** Start times of the bars, for the main timeline. */
    get starts() { return bars.filter((b) => b.beats[0] >= song.starts[b.part]).map((b) => b.beats[0]); },
    load(newSong, s) {
      song = newSong;
      conf = song.sources.map((_, i) => clean(s?.sources ? s.sources[i] : i ? null : s));
      $('#bar-mode').value = ['loop', 'once', 'through'].includes(s?.mode) ? s.mode : 'loop';
      states = []; cues = [];
      shownSource = -1;
      form();
      split();
    },
    update(newStates, newCues) { states = newStates; cues = newCues; paint(); },
  };
}
