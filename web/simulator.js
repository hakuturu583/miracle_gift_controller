// Light simulator: reads the control packets out of an audio file with the same decoder as the
// microphone test and shows what a light would do, in sync with playback.
import { StreamDecoder, packet_sec, tone_starts } from './pkg/miragift_wasm.js';
import { clock, createPlayer, decodeAudio } from './player.js';

const $ = (s) => document.querySelector(s);
const OFF = '#424242'; // "black" in the command table
const NEAR_SEC = 5;

/**
 * Decoded packets -> what the light does. The light changes when the last tone has ended and
 * ignores packets that are unreadable, unknown, or meant for another model. Repeating the running
 * command does not restart its pattern.
 * Returns `{ states: [{ t, code, colors, bpm }], packets }`, each packet with a `result`.
 */
export function buildTimeline(packets, commands, model, packetSec) {
  const byCode = new Map(commands.map((k) => [k.code, k]));
  const states = [];
  const out = packets.map((p) => {
    const k = byCode.get(p.code);
    if (!p.valid) return { ...p, result: 'unreadable' };
    if (!k?.colors.length) return { ...p, result: 'unknown' };
    if (k.strawberry && model !== 'strawberry') return { ...p, result: 'other-model' };
    if (states.at(-1)?.code === p.code) return { ...p, result: 'repeat' };
    states.push({ t: p.start + packetSec, code: p.code, colors: k.colors, bpm: k.bpm });
    return { ...p, result: 'change' };
  });
  return { states, packets: out };
}

/** Index of the last item with `key(item) <= t`, or -1. Items are sorted by key. */
export function lastAt(items, t, key) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(items[mid]) <= t) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

/** Colour at time `t`, or null when the light is off. One colour lasts one beat. */
export function colorAt(states, t) {
  const s = states[lastAt(states, t, (x) => x.t)];
  if (!s) return null;
  const c = s.colors.length === 1 ? s.colors[0] : s.colors[Math.floor(((t - s.t) * s.bpm) / 60 + 1e-6) % s.colors.length];
  return c === OFF ? null : c;
}

export function setupSimulator({ table, swatch, beforePlay }) {
  const byCode = new Map(table.all.map((k) => [k.code, k]));
  const names = new Map();
  for (const n of table.named) if (!names.has(n.code)) names.set(n.code, n.name);
  const PACKET = packet_sec(), TONES = [...tone_starts()];
  const label = (code) => names.get(code) ?? `#${byCode.get(code).id}${byCode.get(code).strawberry ? ' 🍓' : ''}`;

  let track = null; // { buf, rate, packets }
  let view = { states: [], packets: [] };
  let token = 0;
  const player = createPlayer(() => {
    $('#sim-play').textContent = player.playing ? '■ 停止' : '▶ 再生';
    draw();
  });

  const chips = ['同期', ...'1234567'].map((x) => { const s = document.createElement('span'); s.textContent = x; return s; });
  $('#sim-tones').append(...chips);

  async function load(bytes, name) {
    const my = ++token;
    player.stop();
    $('#sim-body').hidden = true;
    $('#sim-info').textContent = '読み込み中…';
    try {
      const { buf, rate } = await decodeAudio(bytes);
      const packets = await readPackets(buf, rate, (p) => {
        if (my !== token) return false;
        $('#sim-info').textContent = `信号を読み取り中… ${Math.round(p * 100)}%`;
        return true;
      });
      if (!packets) return; // another file was chosen meanwhile
      track = { buf, rate, packets };
      player.reset(buf.duration);
      $('#sim-seek').max = buf.duration;
      $('#sim-body').hidden = false;
      const ok = packets.filter((p) => p.valid).length;
      $('#sim-info').textContent = `${name}　${clock(buf.duration)}　${ok ? `信号 ${ok} 個を読み取りました` : '制御信号が見つかりません。18 kHz 以上が削られた音源では光りません'}${packets.length > ok ? `（ほかに読めない信号 ${packets.length - ok} 個）` : ''}`;
      rebuild();
    } catch (err) {
      if (my === token) $('#sim-info').textContent = `読み込めませんでした: ${err.message || err}`;
    }
  }

  async function readPackets(buf, rate, progress) {
    const dec = new StreamDecoder(rate);
    const ch = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
    const out = [], step = rate * 10;
    for (let a = 0; a < buf.length; a += step) {
      if (!progress(a / buf.length)) { dec.free(); return null; }
      await new Promise((r) => setTimeout(r));
      const mono = ch[0].slice(a, a + step);
      for (const d of ch.slice(1)) for (let i = 0; i < mono.length; i++) mono[i] += d[a + i];
      if (ch.length > 1) for (let i = 0; i < mono.length; i++) mono[i] /= ch.length;
      out.push(...JSON.parse(dec.push(mono)));
    }
    out.push(...JSON.parse(dec.push(new Float32Array(Math.ceil(rate * (PACKET + 0.2))))));
    dec.free();
    return out;
  }

  function rebuild() {
    view = buildTimeline(track.packets, table.all, $('#sim-model').value, PACKET);
    const text = { unreadable: '読み取れず無視', unknown: '効果不明のため変化なし', 'other-model': 'この機種は反応しない', repeat: '同じ指令（継続）', change: '' };
    $('#sim-log').replaceChildren(...view.packets.map((p) => {
      const tr = document.createElement('tr'), k = byCode.get(p.code);
      const td = (...n) => { const x = document.createElement('td'); x.append(...n); tr.append(x); };
      const go = document.createElement('button');
      go.type = 'button'; go.textContent = clock(Math.min(track.buf.duration, p.start + PACKET)); go.title = 'この1.5秒前へ移動';
      go.addEventListener('click', () => player.seek(p.start + PACKET - 1.5));
      td(go);
      td(p.valid ? swatch(k.colors, k.bpm) : '');
      td(p.valid ? `${label(p.code)} ${p.code}` : '—');
      td(text[p.result]);
      tr.classList.toggle('bad', p.result !== 'change' && p.result !== 'repeat');
      return tr;
    }));
    draw();
  }

  $('#sim-file').addEventListener('change', async (e) => {
    const f = e.target.files[0];
    if (f) load(await f.arrayBuffer(), f.name);
  });
  $('#sim-model').addEventListener('change', rebuild);
  $('#sim-play').addEventListener('click', async () => {
    if (player.playing) { player.stop(); return; }
    beforePlay();
    const t = track;
    await player.unlock(t.rate);
    if (t === track) player.start(t.buf);
  });
  $('#sim-seek').addEventListener('input', (e) => player.seek(parseFloat(e.target.value)));

  function strip(cv, from, to, t) {
    const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight, w = to - from;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    for (let i = 0; i < W; i++) {
      const s = from + ((i + 0.5) / W) * w;
      const c = s >= 0 && s <= track.buf.duration && colorAt(view.states, s);
      if (c) { g.fillStyle = c; g.fillRect(i, 0, 1.5, H - 8); }
    }
    for (const p of view.packets) {
      if (p.start + PACKET < from || p.start > to) continue;
      g.fillStyle = p.valid ? '#fff' : '#777';
      g.fillRect(((p.start - from) / w) * W, H - 5, Math.max(1, (PACKET / w) * W), 4);
    }
    const x = ((t - from) / w) * W;
    g.fillStyle = '#000'; g.fillRect(x - 2, 0, 4, H);
    g.fillStyle = '#fff'; g.fillRect(x - 1, 0, 2, H);
  }
  let shownRow = null;
  function draw() {
    if (!track || $('#sim-body').hidden) return;
    const t = player.now();
    const c = colorAt(view.states, t), light = $('#sim-light');
    light.classList.toggle('on', !!c);
    if (c) light.style.setProperty('--light', c); else light.style.removeProperty('--light');
    const st = view.states[lastAt(view.states, t, (x) => x.t)];
    $('#sim-now').textContent = st ? label(st.code) : 'まだ信号を受けていません';
    const i = lastAt(view.packets, t, (p) => p.start), p = view.packets[i];
    const at = p && t < p.start + PACKET ? t - p.start : -1;
    chips.forEach((x, n) => {
      x.classList.toggle('on', at >= TONES[n]);
      if (n) x.textContent = at >= TONES[n] ? p.code[n - 1] : n;
    });
    const row = $('#sim-log').children[lastAt(view.packets, t - PACKET, (q) => q.start)] ?? null;
    if (row !== shownRow) { shownRow?.classList.remove('cur'); row?.classList.add('cur'); shownRow = row; }
    strip($('#sim-near'), t - NEAR_SEC, t + NEAR_SEC, t);
    strip($('#sim-all'), 0, track.buf.duration, t);
    $('#sim-pos').textContent = `${clock(t)} / ${clock(track.buf.duration)}`;
    if (document.activeElement !== $('#sim-seek') || player.playing) $('#sim-seek').value = t;
  }
  const frac = (e) => { const r = e.currentTarget.getBoundingClientRect(); return (e.clientX - r.left) / r.width; };
  $('#sim-near').addEventListener('click', (e) => player.seek(player.now() + (frac(e) * 2 - 1) * NEAR_SEC));
  $('#sim-all').addEventListener('click', (e) => player.seek(frac(e) * track.buf.duration));
  new ResizeObserver(draw).observe($('#sim-all'));

  return {
    stop: player.stop,
    async load(bytes, name) {
      $('#sim-file').value = '';
      $('#sim').scrollIntoView({ block: 'start' });
      await load(bytes, name);
    },
  };
}
