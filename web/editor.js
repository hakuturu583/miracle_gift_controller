// Timeline editor: load a video / audio file, place light cues on a timeline, preview them in sync
// with playback, and export the file with the control signal mixed into its soundtrack.
//
// Time model: a cue's `t` is when the light should change. Its packets start at t - advance
// (advance defaults to one packet length, 0.89 s). Overlap handling (whole packets dropped, the
// later cue wins) lives in Rust (`miragift_core::synth::track_plan`) and is shared by preview,
// export and the CLI, so what you hear in preview is exactly what gets exported.
import init, { synthesize, render_track, track_plan_json, packet_sec, commands_json, StreamDecoder } from './pkg/miragift_wasm.js';

// ffmpeg core (~31 MB) and Transformers.js are only fetched when used. Overridable for offline
// testing: editor.html?ffmpeg=/local/dir&tf=/local/transformers.min.js&ortwasm=/local/ort/
const params = new URLSearchParams(location.search);
const FFMPEG_CORE = params.get('ffmpeg') || 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm';
const TF_URL = params.get('tf') || 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';
const ORT_WASM = params.get('ortwasm') || '';

const $ = (s) => document.querySelector(s);
await init();
const PACKET = packet_sec();
const table = JSON.parse(commands_json());

// ---- command catalogue ------------------------------------------------------------------------
const GROUP_LABEL = { off: '消灯', on: '点灯', blink50: '点滅 (遅)', blink60: '点滅 (速)', mgp: 'ミラクルギフトパレード' };
const info = new Map(); // code -> {code, name, colors, id, strawberry}
for (const k of table.all) info.set(k.code, { code: k.code, name: `#${k.id}${k.strawberry ? ' 🍓' : ''}`, colors: k.colors, id: k.id, bpm: k.bpm });
for (const n of table.named) {
  const k = info.get(n.code);
  if (k && !k.named) { k.name = n.name; k.named = true; k.group = n.group; }
}
const cmdInfo = (code) => info.get(code) || { code, name: code, colors: [] };

{
  const sel = $('#cmd');
  for (const [g, label] of Object.entries(GROUP_LABEL)) {
    const og = document.createElement('optgroup'); og.label = label;
    for (const n of table.named.filter((x) => x.group === g)) og.append(new Option(`${n.name}  (${n.code})`, n.code));
    sel.append(og);
  }
  const og = document.createElement('optgroup'); og.label = '全 128 コード';
  for (const k of [...table.all].sort((a, b) => a.id - b.id)) og.append(new Option(`#${k.id}${k.strawberry ? ' 🍓' : ''}  (${k.code})${info.get(k.code).named ? ' ' + info.get(k.code).name : ''}`, k.code));
  sel.append(og);
  sel.value = table.named.find((n) => n.name === 'red')?.code ?? table.named[0].code;
}

function swatchInto(el, colors) {
  el.replaceChildren(...colors.map((c) => { const s = document.createElement('span'); s.style.background = c; return s; }));
  el.classList.toggle('unknown', !colors.length);
  return el;
}
const newSwatch = (colors) => { const s = document.createElement('span'); s.className = 'swatch'; return swatchInto(s, colors); };

// ---- state ------------------------------------------------------------------------------------
let uid = 1;
const st = {
  file: null, key: null, duration: 0, buf: null, peaks: null, hasVideo: false,
  cues: [],   // {id, t, code}
  lyrics: [], // {id, start, end, text}
  sel: null,  // {kind: 'cue'|'lyric', id}
  recent: [],
  plan: new Map(), // cue id -> [packet start times]
};
const settings = () => ({
  amp: +$('#amp').value,
  repeat: Math.max(1, Math.min(5, parseInt($('#repeat').value, 10) || 1)),
  gap: Math.max(0.05, +$('#gap').value || 0.3),
  advance: Math.max(0, +$('#advance').value || 0),
  musicGain: +$('#music-gain').value,
  autoHeadroom: $('#auto-headroom').checked,
  lowpass: $('#lowpass').checked,
  previewOfs: (+$('#preview-ofs').value || 0) / 1000,
  ramp: 0.006,
});
const SETTING_IDS = ['amp', 'repeat', 'gap', 'advance', 'music-gain', 'auto-headroom', 'lowpass', 'preview-ofs'];
const sortedCues = () => [...st.cues].sort((a, b) => a.t - b.t);
const msg = (t, cls = '') => { const m = $('#msg'); m.textContent = t; m.className = cls; };

function fmt(t, digits = 2) {
  if (!isFinite(t)) return '—';
  const sign = t < 0 ? '-' : ''; t = Math.abs(t);
  const m = Math.floor(t / 60); const s = t - m * 60;
  return `${sign}${m}:${s.toFixed(digits).padStart(digits ? digits + 3 : 2, '0')}`;
}
function parseTime(s) {
  s = String(s).trim(); if (!s) return NaN;
  let v = 0;
  for (const p of s.split(':')) { const x = parseFloat(p); if (!isFinite(x)) return NaN; v = v * 60 + x; }
  return v;
}

// ---- persistence ------------------------------------------------------------------------------
const LS = 'miragift-editor:';
function save() {
  if (!st.key) return;
  try {
    localStorage.setItem(LS + st.key, JSON.stringify(project()));
    localStorage.setItem(LS + 'settings', JSON.stringify(Object.fromEntries(SETTING_IDS.map((id) => [id, valOf(id)]))));
  } catch (_) {}
}
const valOf = (id) => { const e = document.getElementById(id); return e.type === 'checkbox' ? e.checked : e.value; };
const setVal = (id, v) => { const e = document.getElementById(id); if (!e || v == null) return; if (e.type === 'checkbox') e.checked = !!v; else e.value = v; };
function project() {
  return {
    format: 'miragift-timeline', version: 1, media: st.file ? { name: st.file.name, size: st.file.size, duration: st.duration } : null,
    settings: Object.fromEntries(SETTING_IDS.map((id) => [id, valOf(id)])),
    cues: sortedCues().map(({ t, code }) => ({ t: +t.toFixed(3), code })),
    lyrics: [...st.lyrics].sort((a, b) => a.start - b.start).map(({ start, end, text }) => ({ start: +start.toFixed(3), end: +end.toFixed(3), text })),
    recent: st.recent,
  };
}
function loadProject(p, withSettings = true) {
  if (withSettings && p.settings) for (const [k, v] of Object.entries(p.settings)) setVal(k, v);
  st.cues = (p.cues || []).filter((c) => info.has(c.code) && isFinite(c.t)).map((c) => ({ id: uid++, t: +c.t, code: c.code }));
  st.lyrics = (p.lyrics || []).map((l) => ({ id: uid++, start: +l.start, end: +l.end, text: String(l.text ?? '') }));
  st.recent = (p.recent || []).filter((c) => info.has(c)).slice(0, 9);
  st.sel = null;
  changed();
}
try { const s = JSON.parse(localStorage.getItem(LS + 'settings')); if (s) for (const [k, v] of Object.entries(s)) setVal(k, v); } catch (_) {}

// ---- audio graph ------------------------------------------------------------------------------
const media = $('#media');
let ctx = null; let musicGain = null; let lp = []; let sigGain = null;
function audio() {
  if (ctx) return ctx;
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
  const AC = window.AudioContext || window.webkitAudioContext;
  ctx = new AC({ latencyHint: 'playback' });
  const src = ctx.createMediaElementSource(media);
  lp = [0, 1].map(() => new BiquadFilterNode(ctx, { type: 'lowpass', Q: Math.SQRT1_2 }));
  musicGain = new GainNode(ctx);
  src.connect(lp[0]).connect(lp[1]).connect(musicGain).connect(ctx.destination);
  sigGain = new GainNode(ctx);
  sigGain.connect(ctx.destination);
  applyMix();
  return ctx;
}
function applyMix() {
  if (!ctx) return;
  const s = settings();
  const f = s.lowpass ? 17000 : ctx.sampleRate / 2 * 0.98;
  for (const b of lp) b.frequency.value = f;
  musicGain.gain.value = +$('#music-vol').value;
}

// ---- file loading -----------------------------------------------------------------------------
$('#file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  await openFile(f);
});

async function openFile(f) {
  stopSignal();
  media.pause();
  msg(`読み込み中: ${f.name} …`);
  st.file = f;
  st.key = `${f.name}:${f.size}`;
  if (media.src) URL.revokeObjectURL(media.src);
  media.src = URL.createObjectURL(f);
  const c = audio();
  let buf;
  try {
    buf = await c.decodeAudioData(await f.arrayBuffer());
  } catch (err) {
    msg(`音声をデコードできませんでした（${err.message || err}）。このブラウザが対応していない形式かもしれません。`, 'err');
    return;
  }
  st.buf = buf;
  st.duration = buf.duration;
  st.peaks = computePeaks(buf);
  await new Promise((r) => (media.readyState >= 1 ? r() : media.addEventListener('loadedmetadata', r, { once: true })));
  st.hasVideo = media.videoWidth > 0;
  $('.stage').classList.toggle('audio-only', !st.hasVideo);
  $('#file-info').textContent = `${f.name} · ${fmt(buf.duration)} · ${buf.sampleRate} Hz ${buf.numberOfChannels}ch${st.hasVideo ? ` · 映像 ${media.videoWidth}×${media.videoHeight}` : ' · 音声のみ'}`;
  for (const id of ['#player', '#cues-panel', '#lyrics-panel', '#settings-panel', '#export-panel']) $(id).hidden = false;
  let restored = false;
  try { const p = JSON.parse(localStorage.getItem(LS + st.key)); if (p) { loadProject(p, false); restored = true; } } catch (_) {}
  if (!restored) loadProject({});
  msg(restored ? `読み込みました。前回の編集内容（キュー ${st.cues.length} 件、歌詞 ${st.lyrics.length} 行）を復元しました。` : '読み込みました。');
  resizeCanvas();
}

const PEAK_RATE = 200; // buckets per second
function computePeaks(buf) {
  const n = Math.ceil(buf.duration * PEAK_RATE);
  const per = buf.sampleRate / PEAK_RATE;
  const mn = new Float32Array(n); const mx = new Float32Array(n);
  const chs = [...Array(buf.numberOfChannels)].map((_, i) => buf.getChannelData(i));
  for (let b = 0; b < n; b++) {
    let lo = 0; let hi = 0;
    const a = Math.floor(b * per); const z = Math.min(chs[0].length, Math.floor((b + 1) * per));
    for (let i = a; i < z; i++) {
      let v = 0; for (const ch of chs) v += ch[i]; v /= chs.length;
      if (v < lo) lo = v; if (v > hi) hi = v;
    }
    mn[b] = lo; mx[b] = hi;
  }
  return { mn, mx };
}

// ---- plan (which packets are actually sent) ----------------------------------------------------
function recomputePlan() {
  const s = settings();
  st.plan = new Map();
  if (!st.cues.length) return;
  const times = new Float64Array(st.cues.map((c) => c.t - s.advance));
  const plan = JSON.parse(track_plan_json(times, st.cues.map((c) => c.code).join(','), st.duration || 1e9, s.repeat, s.gap));
  st.cues.forEach((c, i) => st.plan.set(c.id, plan[i]));
}
function changed() {
  recomputePlan();
  stopSignal();
  renderCueList();
  renderLyricList();
  renderRecent();
  draw();
  save();
}

// ---- preview: schedule packets against media.currentTime --------------------------------------
const packetCache = new Map();
function packetBuffer(code) {
  const s = settings();
  const key = `${code}:${s.amp}:${ctx.sampleRate}`;
  let b = packetCache.get(key);
  if (!b) {
    const pcm = synthesize(code, ctx.sampleRate, s.amp, 1, 0, 0.3, s.ramp);
    b = ctx.createBuffer(1, pcm.length, ctx.sampleRate);
    b.copyToChannel(pcm, 0);
    if (packetCache.size > 300) packetCache.clear();
    packetCache.set(key, b);
  }
  return b;
}
const scheduled = new Map(); // "cueId:start" -> AudioBufferSourceNode
function stopSignal() {
  for (const n of scheduled.values()) { try { n.stop(); } catch (_) {} n.disconnect(); }
  scheduled.clear();
}
const LOOKAHEAD = 0.6;
function tick() {
  if (!ctx || media.paused || media.seeking || !$('#preview-sig').checked || media.playbackRate !== 1) return;
  const s = settings();
  // Re-anchor every tick: (ctx time, media time) sampled together, so drift between the two
  // clocks never accumulates beyond one lookahead window.
  const now = ctx.currentTime; const t = media.currentTime + s.previewOfs;
  for (const c of st.cues) {
    for (const p of st.plan.get(c.id) || []) {
      const key = `${c.id}:${p}`;
      if (scheduled.has(key) || p + PACKET <= t || p > t + LOOKAHEAD) continue;
      const late = t - p;
      if (late > 0.03) { scheduled.set(key, { stop() {}, disconnect() {} }); continue; } // never start mid-packet
      const src = new AudioBufferSourceNode(ctx, { buffer: packetBuffer(c.code) });
      src.connect(sigGain);
      src.start(now + Math.max(0, -late), Math.max(0, late));
      scheduled.set(key, src);
    }
  }
}
setInterval(tick, 100);
media.addEventListener('play', () => { audio(); ctx.resume(); updatePlayBtn(); tick(); });
media.addEventListener('pause', () => { stopSignal(); updatePlayBtn(); });
media.addEventListener('seeking', stopSignal);
media.addEventListener('seeked', tick);
media.addEventListener('ended', () => { stopSignal(); updatePlayBtn(); });
$('#preview-sig').addEventListener('change', () => { stopSignal(); tick(); });
$('#music-vol').addEventListener('input', applyMix);

async function togglePlay() {
  if (!st.file) return;
  audio();
  await ctx.resume();
  if (media.paused) await media.play(); else media.pause();
}
function updatePlayBtn() { $('#play').textContent = media.paused ? '▶' : '❚❚'; }
function seek(t) { media.currentTime = Math.max(0, Math.min(st.duration, t)); draw(); }
$('#play').addEventListener('click', togglePlay);
media.addEventListener('click', togglePlay);
$('#back5').addEventListener('click', () => seek(media.currentTime - 5));
$('#fwd5').addEventListener('click', () => seek(media.currentTime + 5));

let auditionSrc = null;
function audition(code) {
  audio(); ctx.resume();
  const s = settings();
  try { auditionSrc?.stop(); } catch (_) {}
  const pcm = synthesize(code, ctx.sampleRate, s.amp, s.repeat, 0.15, s.gap, s.ramp);
  const b = ctx.createBuffer(1, pcm.length, ctx.sampleRate); b.copyToChannel(pcm, 0);
  auditionSrc = new AudioBufferSourceNode(ctx, { buffer: b });
  auditionSrc.connect(sigGain); auditionSrc.start();
}

// ---- cues -------------------------------------------------------------------------------------
function addCue(code, t = media.currentTime) {
  const c = { id: uid++, t: Math.max(0, +t.toFixed(3)), code };
  st.cues.push(c);
  st.sel = { kind: 'cue', id: c.id };
  st.recent = [code, ...st.recent.filter((x) => x !== code)].slice(0, 9);
  changed();
}
const selCue = () => (st.sel?.kind === 'cue' ? st.cues.find((c) => c.id === st.sel.id) : null);
const selLyric = () => (st.sel?.kind === 'lyric' ? st.lyrics.find((l) => l.id === st.sel.id) : null);
function deleteSel() {
  if (st.sel?.kind === 'cue') st.cues = st.cues.filter((c) => c.id !== st.sel.id);
  else if (st.sel?.kind === 'lyric') st.lyrics = st.lyrics.filter((l) => l.id !== st.sel.id);
  st.sel = null; changed();
}
$('#add').addEventListener('click', () => addCue($('#cmd').value));
$('#replace').addEventListener('click', () => { const c = selCue(); if (c) { c.code = $('#cmd').value; changed(); } });
$('#del').addEventListener('click', deleteSel);
$('#audition').addEventListener('click', () => audition($('#cmd').value));
const updCmdSw = () => swatchInto($('#cmd-sw'), cmdInfo($('#cmd').value).colors);
$('#cmd').addEventListener('change', updCmdSw); updCmdSw();

function renderRecent() {
  const r = $('#recent');
  r.replaceChildren(...st.recent.map((code, i) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'chip';
    b.title = `${i + 1} キーで再生位置に追加`;
    const k = document.createElement('kbd'); k.textContent = i + 1;
    const nm = document.createElement('span'); nm.textContent = cmdInfo(code).name;
    b.append(k, newSwatch(cmdInfo(code).colors), nm);
    b.addEventListener('click', () => addCue(code));
    return b;
  }));
}

function renderCueList() {
  const tb = $('#cue-list');
  const cues = sortedCues();
  const dropped = cues.filter((c) => !(st.plan.get(c.id) || []).length).length;
  const s = settings();
  const partial = cues.filter((c) => { const n = (st.plan.get(c.id) || []).length; return n > 0 && n < s.repeat; }).length;
  $('#cue-count').textContent = `${cues.length} 件` + (dropped ? ` · 送れないキュー ${dropped} 件` : '') + (partial ? ` · 送信回数が減ったキュー ${partial} 件` : '');
  tb.replaceChildren(...cues.map((c) => {
    const tr = document.createElement('tr');
    if (st.sel?.kind === 'cue' && st.sel.id === c.id) tr.className = 'sel';
    const n = (st.plan.get(c.id) || []).length;
    const ti = document.createElement('input'); ti.value = fmt(c.t, 3); ti.className = 'mono t';
    ti.addEventListener('change', () => { const v = parseTime(ti.value); if (isFinite(v)) { c.t = Math.max(0, v); changed(); } else ti.value = fmt(c.t, 3); });
    ti.addEventListener('focus', () => { st.sel = { kind: 'cue', id: c.id }; draw(); });
    const sel = document.createElement('select');
    for (const o of $('#cmd').querySelectorAll('option')) sel.append(new Option(o.textContent, o.value));
    sel.value = c.code;
    sel.addEventListener('change', () => { c.code = sel.value; changed(); });
    const tx = document.createElement('span');
    tx.textContent = n === 0 ? '送れない（前後のキーと近すぎる / 範囲外）' : `${n} / ${s.repeat} 回 · ${fmt(c.t - s.advance)} から`;
    if (n < s.repeat) tx.className = n === 0 ? 'err' : 'warn';
    const ops = document.createElement('span'); ops.className = 'ops';
    const go = document.createElement('button'); go.type = 'button'; go.textContent = '⏵'; go.title = 'この少し前から再生';
    go.addEventListener('click', async () => { st.sel = { kind: 'cue', id: c.id }; seek(c.t - s.advance - 1.5); if (media.paused) await togglePlay(); });
    const del = document.createElement('button'); del.type = 'button'; del.textContent = '×'; del.title = '削除';
    del.addEventListener('click', () => { st.cues = st.cues.filter((x) => x !== c); changed(); });
    ops.append(go, del);
    const cells = [ti, sel, newSwatch(cmdInfo(c.code).colors), tx, ops];
    for (const el of cells) { const td = document.createElement('td'); td.append(el); tr.append(td); }
    return tr;
  }));
}

// ---- lyrics -----------------------------------------------------------------------------------
function renderLyricList() {
  const tb = $('#lyr-list');
  const ls = [...st.lyrics].sort((a, b) => a.start - b.start);
  tb.replaceChildren(...ls.map((l) => {
    const tr = document.createElement('tr');
    if (st.sel?.kind === 'lyric' && st.sel.id === l.id) tr.className = 'sel';
    const mk = (key) => {
      const i = document.createElement('input'); i.value = fmt(l[key], 2); i.className = 'mono t';
      i.addEventListener('change', () => { const v = parseTime(i.value); if (isFinite(v)) { l[key] = Math.max(0, v); if (l.end < l.start) l.end = l.start; changed(); } else i.value = fmt(l[key], 2); });
      return i;
    };
    const tx = document.createElement('input'); tx.value = l.text; tx.className = 'lyr';
    tx.addEventListener('change', () => { l.text = tx.value; changed(); });
    const ops = document.createElement('span'); ops.className = 'ops';
    const go = document.createElement('button'); go.type = 'button'; go.textContent = '⏵'; go.title = 'ここから再生';
    go.addEventListener('click', async () => { seek(l.start); if (media.paused) await togglePlay(); });
    const del = document.createElement('button'); del.type = 'button'; del.textContent = '×';
    del.addEventListener('click', () => { st.lyrics = st.lyrics.filter((x) => x !== l); changed(); });
    ops.append(go, del);
    for (const el of [mk('start'), mk('end'), tx, ops]) { const td = document.createElement('td'); td.append(el); tr.append(td); }
    return tr;
  }));
}
$('#lyr-add').addEventListener('click', () => {
  const t = media.currentTime;
  const next = st.lyrics.map((l) => l.start).filter((s) => s > t).sort((a, b) => a - b)[0];
  const l = { id: uid++, start: t, end: Math.min(next ?? t + 3, t + 3), text: '' };
  st.lyrics.push(l); st.sel = { kind: 'lyric', id: l.id }; changed();
});
$('#lyr-clear').addEventListener('click', () => { if (st.lyrics.length && confirm('歌詞をすべて消しますか？')) { st.lyrics = []; changed(); } });

function parseLyricsFile(text) {
  const out = [];
  if (/-->/.test(text)) { // SRT / VTT
    for (const block of text.replace(/\r/g, '').split(/\n\s*\n/)) {
      const lines = block.split('\n');
      const i = lines.findIndex((x) => x.includes('-->'));
      if (i < 0) continue;
      const [a, b] = lines[i].split('-->').map((x) => parseTime(x.trim().split(/\s+/)[0].replace(',', '.')));
      const body = lines.slice(i + 1).join(' ').replace(/<[^>]+>/g, '').trim();
      if (isFinite(a) && isFinite(b) && body) out.push({ start: a, end: b, text: body });
    }
  } else { // LRC: [mm:ss.xx]text, several tags per line allowed
    for (const line of text.replace(/\r/g, '').split('\n')) {
      const tags = [...line.matchAll(/\[(\d+:\d+(?:[.:]\d+)?)\]/g)];
      if (!tags.length) continue;
      const body = line.replace(/\[[^\]]*\]/g, '').replace(/<\d+:\d+(?:\.\d+)?>/g, '').trim();
      for (const m of tags) {
        const t = parseTime(m[1].replace(/^(\d+:\d+):(\d+)$/, '$1.$2'));
        if (isFinite(t)) out.push({ start: t, end: NaN, text: body });
      }
    }
    out.sort((a, b) => a.start - b.start);
    out.forEach((l, i) => { l.end = out[i + 1] ? Math.min(out[i + 1].start, l.start + 8) : l.start + 4; });
  }
  return out.filter((l) => l.text);
}
$('#lyr-file').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  const ls = parseLyricsFile(await f.text());
  if (!ls.length) { $('#asr-status').textContent = '歌詞が見つかりませんでした'; return; }
  if (st.lyrics.length && !confirm(`今の歌詞 ${st.lyrics.length} 行を ${f.name} の ${ls.length} 行で置き換えますか？`)) return;
  st.lyrics = ls.map((l) => ({ id: uid++, ...l }));
  changed();
  e.target.value = '';
});
$('#lyr-lrc').addEventListener('click', () => {
  const ls = [...st.lyrics].sort((a, b) => a.start - b.start);
  const tag = (t) => { const m = Math.floor(t / 60); return `[${String(m).padStart(2, '0')}:${(t - m * 60).toFixed(2).padStart(5, '0')}]`; };
  download(ls.map((l) => tag(l.start) + l.text).join('\n') + '\n', `${baseName()}.lrc`, 'text/plain');
});

// ---- transcription (Whisper in a worker) -------------------------------------------------------
let asrWorker = null;
$('#asr-run').addEventListener('click', async () => {
  if (!st.buf) return;
  if (asrWorker) { asrWorker.terminate(); asrWorker = null; $('#asr-run').textContent = '文字起こし'; $('#asr-status').textContent = '中止しました'; return; }
  if (st.lyrics.length && !confirm(`今の歌詞 ${st.lyrics.length} 行を文字起こしの結果で置き換えますか？`)) return;
  const status = $('#asr-status');
  status.textContent = '音声を 16 kHz に変換中…';
  // Mono 16 kHz for Whisper. Vocals live mostly in 100 Hz–8 kHz; band-limiting removes some of the
  // bass/cymbal energy that otherwise dominates the log-mel input.
  const oc = new OfflineAudioContext(1, Math.ceil(st.duration * 16000), 16000);
  const src = new AudioBufferSourceNode(oc, { buffer: st.buf });
  const hp = new BiquadFilterNode(oc, { type: 'highpass', frequency: 120 });
  src.connect(hp).connect(oc.destination); src.start();
  const pcm = (await oc.startRendering()).getChannelData(0);
  const model = $('#asr-model').value;
  const device = navigator.gpu && (await navigator.gpu.requestAdapter().catch(() => null)) ? 'webgpu' : 'wasm';
  asrWorker = new Worker(new URL('./whisper-worker.js', import.meta.url), { type: 'module' });
  $('#asr-run').textContent = '中止';
  const t0 = performance.now();
  const files = new Map();
  let timer = null;
  asrWorker.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      const p = data.p;
      if (p.status === 'progress' && p.total) {
        files.set(p.file, [p.loaded, p.total]);
        let a = 0; let b = 0; for (const [x, y] of files.values()) { a += x; b += y; }
        status.textContent = `モデル取得中 ${(a / 1e6).toFixed(0)} / ${(b / 1e6).toFixed(0)} MB`;
      } else if (p.status === 'ready') {
        status.textContent = `文字起こし中（${device === 'webgpu' ? 'WebGPU' : 'CPU'}）…`;
        timer = setInterval(() => { status.textContent = `文字起こし中（${device === 'webgpu' ? 'WebGPU' : 'CPU'}）… ${((performance.now() - t0) / 1000).toFixed(0)} 秒経過`; }, 1000);
      }
    } else if (data.type === 'done') {
      clearInterval(timer);
      asrWorker.terminate(); asrWorker = null; $('#asr-run').textContent = '文字起こし';
      const ls = chunksToLyrics(data.chunks || []);
      st.lyrics = ls.map((l) => ({ id: uid++, ...l }));
      changed();
      status.textContent = `${ls.length} 行（${((performance.now() - t0) / 1000).toFixed(0)} 秒）`;
    } else if (data.type === 'error') {
      clearInterval(timer);
      asrWorker.terminate(); asrWorker = null; $('#asr-run').textContent = '文字起こし';
      status.textContent = `エラー: ${data.message}`;
    }
  };
  asrWorker.onerror = (e) => { clearInterval(timer); status.textContent = `エラー: ${e.message}`; asrWorker?.terminate(); asrWorker = null; $('#asr-run').textContent = '文字起こし'; };
  status.textContent = 'モデルを準備中…';
  asrWorker.postMessage({ audio: pcm, model, device, language: $('#asr-lang').value || null, tfUrl: new URL(TF_URL, location.href).href, ortWasm: ORT_WASM ? new URL(ORT_WASM, location.href).href : '' }, [pcm.buffer]);
});
function chunksToLyrics(chunks) {
  const out = [];
  let prev = '';
  for (const c of chunks) {
    let [a, b] = c.timestamp || [];
    const text = (c.text || '').trim();
    if (!text || !isFinite(a)) continue;
    if (!isFinite(b) || b <= a) b = a + 3;
    if (text === prev && out.length && a - out.at(-1).end < 1) { out.at(-1).end = b; continue; } // Whisper loops on music
    prev = text;
    out.push({ start: Math.min(a, st.duration), end: Math.min(b, st.duration), text });
  }
  return out;
}

// ---- timeline canvas --------------------------------------------------------------------------
const tl = $('#timeline'); const canvas = $('#tl-canvas'); const spacer = $('#tl-spacer');
const g = canvas.getContext('2d');
const RULER = 18; const LYR = 30; const CUE = 46; const WAVE = 70;
const H = RULER + LYR + CUE + WAVE;
const Y_LYR = RULER; const Y_CUE = RULER + LYR; const Y_WAVE = RULER + LYR + CUE;
let pps = +$('#zoom').value; // pixels per second
const x2t = (x) => (x + tl.scrollLeft) / pps;
const t2x = (t) => t * pps - tl.scrollLeft;

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  const w = tl.clientWidth;
  canvas.width = Math.round(w * dpr); canvas.height = Math.round(H * dpr);
  canvas.style.width = `${w}px`; canvas.style.height = `${H}px`;
  spacer.style.width = `${Math.max(w, st.duration * pps)}px`;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  draw();
}
new ResizeObserver(resizeCanvas).observe(tl);
tl.addEventListener('scroll', () => draw());
function setZoom(v, anchorX = tl.clientWidth / 2) {
  const t = x2t(anchorX);
  pps = Math.max(10, Math.min(400, v));
  $('#zoom').value = pps;
  spacer.style.width = `${Math.max(tl.clientWidth, st.duration * pps)}px`;
  tl.scrollLeft = t * pps - anchorX;
  draw();
}
$('#zoom').addEventListener('input', () => setZoom(+$('#zoom').value));
tl.addEventListener('wheel', (e) => {
  if (!e.ctrlKey && !e.metaKey) return;
  e.preventDefault();
  setZoom(pps * Math.exp(-e.deltaY * 0.002), e.clientX - tl.getBoundingClientRect().left);
}, { passive: false });

const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
function draw() {
  if (!st.peaks) return;
  const w = tl.clientWidth;
  const fg = css('--fg') || '#222'; const muted = css('--muted') || '#888'; const accent = css('--accent') || '#d63384';
  g.clearRect(0, 0, w, H);
  const t0 = x2t(0); const t1 = x2t(w);
  const s = settings();

  // ruler
  g.fillStyle = muted; g.font = '10px system-ui, sans-serif'; g.textBaseline = 'top';
  const step = [0.5, 1, 2, 5, 10, 15, 30, 60].find((x) => x * pps >= 60) || 120;
  for (let t = Math.floor(t0 / step) * step; t <= t1; t += step) {
    const x = Math.round(t2x(t)) + 0.5;
    g.fillRect(x, 0, 1, 6);
    g.fillText(fmt(t, step < 1 ? 1 : 0), x + 3, 2);
  }
  // lane backgrounds
  g.fillStyle = '#8881'; g.fillRect(0, Y_LYR, w, LYR - 2); g.fillRect(0, Y_CUE, w, CUE - 2);

  // waveform
  const mid = Y_WAVE + WAVE / 2; const amp = WAVE / 2 - 2;
  g.fillStyle = muted;
  const { mn, mx } = st.peaks;
  for (let x = 0; x < w; x++) {
    const a = Math.max(0, Math.floor(x2t(x) * PEAK_RATE)); const b = Math.min(mn.length, Math.max(a + 1, Math.floor(x2t(x + 1) * PEAK_RATE)));
    if (a >= mn.length) break;
    let lo = 0; let hi = 0;
    for (let i = a; i < b; i++) { if (mn[i] < lo) lo = mn[i]; if (mx[i] > hi) hi = mx[i]; }
    g.fillRect(x, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
  }

  // lyrics
  g.textBaseline = 'middle'; g.font = '12px system-ui, sans-serif';
  for (const l of st.lyrics) {
    if (l.end < t0 || l.start > t1) continue;
    const x = t2x(l.start); const xe = Math.max(x + 4, t2x(l.end));
    const sel = st.sel?.kind === 'lyric' && st.sel.id === l.id;
    g.fillStyle = sel ? accent : '#8884';
    g.fillRect(x, Y_LYR + 3, xe - x - 1, LYR - 8);
    g.save(); g.beginPath(); g.rect(x, Y_LYR, xe - x - 2, LYR); g.clip();
    g.fillStyle = sel ? '#fff' : fg; g.fillText(l.text, x + 4, Y_LYR + LYR / 2 - 1);
    g.restore();
  }

  // cues: effect band from t to next cue, packets above it
  const cues = sortedCues();
  cues.forEach((c, i) => {
    const next = cues[i + 1]?.t ?? st.duration;
    const plan = st.plan.get(c.id) || [];
    const x = t2x(c.t); const xe = t2x(next);
    const sel = st.sel?.kind === 'cue' && st.sel.id === c.id;
    if (xe >= 0 && x <= w) {
      const cols = cmdInfo(c.code).colors;
      const bandY = Y_CUE + 16; const bandH = CUE - 22;
      if (plan.length) {
        const n = Math.max(1, cols.length); const hh = bandH / n;
        cols.forEach((col, k) => { g.fillStyle = col; g.globalAlpha = 0.85; g.fillRect(x, bandY + k * hh, xe - x, hh); });
        if (!cols.length) { g.fillStyle = '#8886'; g.fillRect(x, bandY, xe - x, bandH); }
        g.globalAlpha = 1;
      }
      g.save(); g.beginPath(); g.rect(x, Y_CUE, Math.max(0, xe - x - 2), CUE); g.clip();
      g.font = '11px system-ui, sans-serif'; g.textBaseline = 'middle';
      const label = cmdInfo(c.code).name;
      const tw = g.measureText(label).width;
      g.fillStyle = '#000a'; g.fillRect(x + 3, bandY + bandH / 2 - 7, tw + 6, 14);
      g.fillStyle = '#fff'; g.fillText(label, x + 6, bandY + bandH / 2);
      g.restore();
    }
    // packets (signal on air)
    const want = s.repeat;
    for (let r = 0; r < want; r++) {
      const p = c.t - s.advance + (PACKET + s.gap) * r;
      const px = t2x(p); const pw = PACKET * pps;
      if (px + pw < 0 || px > w) continue;
      const ok = plan.some((q) => Math.abs(q - p) < 1e-3);
      g.fillStyle = ok ? (sel ? accent : fg) : 'transparent';
      g.strokeStyle = ok ? 'transparent' : '#e33';
      if (ok) g.fillRect(px, Y_CUE + 4, pw, 6); else g.strokeRect(px + 0.5, Y_CUE + 4.5, pw - 1, 5);
    }
    // cue marker
    if (x >= -10 && x <= w + 10) {
      g.fillStyle = sel ? accent : fg;
      g.fillRect(Math.round(x) - (sel ? 1 : 0), Y_CUE + 2, sel ? 3 : 2, CUE - 4);
      g.beginPath(); g.moveTo(x - 5, Y_CUE + 1); g.lineTo(x + 5, Y_CUE + 1); g.lineTo(x, Y_CUE + 7); g.fill();
    }
  });

  // playhead
  const px = Math.round(t2x(media.currentTime)) + 0.5;
  g.fillStyle = accent; g.fillRect(px - 1, 0, 2, H);
}

// pointer interaction
let drag = null;
function hitCue(x, y) {
  if (y < Y_CUE || y > Y_CUE + CUE) return null;
  let best = null; let bd = 8;
  for (const c of st.cues) { const d = Math.abs(t2x(c.t) - x); if (d < bd) { bd = d; best = c; } }
  return best;
}
function hitLyric(x, y) {
  if (y < Y_LYR || y > Y_LYR + LYR) return null;
  const t = x2t(x);
  return st.lyrics.filter((l) => l.start <= t && t <= Math.max(l.end, l.start + 4 / pps)).sort((a, b) => b.start - a.start)[0] || null;
}
canvas.addEventListener('pointerdown', (e) => {
  const r = canvas.getBoundingClientRect(); const x = e.clientX - r.left; const y = e.clientY - r.top;
  const c = hitCue(x, y);
  if (c) {
    st.sel = { kind: 'cue', id: c.id };
    $('#cmd').value = c.code; updCmdSw();
    drag = { kind: 'cue', c, dx: x - t2x(c.t), moved: false };
    canvas.setPointerCapture(e.pointerId);
    renderCueList(); draw();
    return;
  }
  const l = hitLyric(x, y);
  if (l) { st.sel = { kind: 'lyric', id: l.id }; seek(l.start); renderLyricList(); return; }
  st.sel = null;
  drag = { kind: 'seek' };
  canvas.setPointerCapture(e.pointerId);
  seek(x2t(x));
  renderCueList();
});
canvas.addEventListener('pointermove', (e) => {
  const r = canvas.getBoundingClientRect(); const x = e.clientX - r.left; const y = e.clientY - r.top;
  if (!drag) { canvas.style.cursor = hitCue(x, y) ? 'ew-resize' : 'default'; return; }
  if (drag.kind === 'cue') {
    drag.c.t = Math.max(0, Math.min(st.duration, x2t(x - drag.dx)));
    drag.moved = true;
    recomputePlan(); draw();
  } else seek(x2t(x));
});
canvas.addEventListener('pointerup', () => { if (drag?.kind === 'cue' && drag.moved) { drag.c.t = +drag.c.t.toFixed(3); changed(); } drag = null; });
canvas.addEventListener('dblclick', (e) => {
  const r = canvas.getBoundingClientRect(); const l = hitLyric(e.clientX - r.left, e.clientY - r.top);
  if (!l) return;
  const v = prompt('歌詞', l.text);
  if (v != null) { l.text = v; changed(); }
});

// animation: playhead, follow, current light
function frame() {
  if (st.peaks) {
    const t = media.currentTime;
    if ($('#follow').checked && !media.paused && !drag) {
      const x = t2x(t); const w = tl.clientWidth;
      if (x > w * 0.8 || x < 0) tl.scrollLeft = t * pps - w * 0.2;
    }
    draw();
    $('#time').textContent = `${fmt(t)} / ${fmt(st.duration)}`;
    updateLight(t);
  }
  requestAnimationFrame(frame);
}
let lastLight = '';
function updateLight(t) {
  const s = settings();
  let cur = null; let tx = null;
  for (const c of sortedCues()) {
    const plan = st.plan.get(c.id) || [];
    if (!plan.length) continue;
    if (plan[0] + PACKET <= t + 1e-6) cur = c; // light switches when the first packet has been received
    for (const p of plan) if (p <= t && t < p + PACKET) tx = c;
  }
  const lyric = st.lyrics.find((l) => l.start <= t && t < l.end);
  const key = `${cur?.id}:${cur?.code}:${tx?.id}:${lyric?.id}:${lyric?.text}`;
  if (key === lastLight) return;
  lastLight = key;
  const ci = cur ? cmdInfo(cur.code) : null;
  swatchInto($('#light-sw'), ci ? ci.colors : []);
  $('#light-sw').classList.toggle('none', !ci);
  $('#light-name').textContent = ci ? ci.name : '—';
  $('#light-tx').textContent = tx ? `📡 ${cmdInfo(tx.code).name} を送信中` : '';
  $('#light-lyric').textContent = lyric?.text || '';
  void s;
}
requestAnimationFrame(frame);

// keyboard
document.addEventListener('keydown', (e) => {
  if (!st.file || e.target.closest('input, select, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
  const c = selCue();
  if (e.code === 'Space') { e.preventDefault(); togglePlay(); }
  else if (e.key === 'c' || e.key === 'C' || e.key === 'Enter') { e.preventDefault(); addCue($('#cmd').value); }
  else if (/^[1-9]$/.test(e.key) && st.recent[+e.key - 1]) { e.preventDefault(); addCue(st.recent[+e.key - 1]); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); deleteSel(); }
  else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    const d = (e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 0.5 : 0.05);
    if (c) { c.t = Math.max(0, +(c.t + d).toFixed(3)); changed(); } else seek(media.currentTime + (e.shiftKey ? d * 10 : d * 20));
  } else if (e.key === 'Escape') { st.sel = null; renderCueList(); draw(); }
});

// settings
for (const id of SETTING_IDS) document.getElementById(id).addEventListener('change', () => { packetCache.clear(); applyMix(); changed(); });
const outs = () => {
  $('#amp-o').textContent = `${(20 * Math.log10(+$('#amp').value)).toFixed(1)} dBFS`;
  $('#music-gain-o').textContent = `${(20 * Math.log10(+$('#music-gain').value)).toFixed(1)} dB`;
};
$('#amp').addEventListener('input', outs); $('#music-gain').addEventListener('input', outs); outs();

// ---- export -----------------------------------------------------------------------------------
const baseName = () => (st.file?.name || 'miragift').replace(/\.[^.]+$/, '');
function download(data, name, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(data instanceof Blob ? data : new Blob([data], { type }));
  a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
const exMsg = (t, cls = '') => { $('#ex-msg').textContent = t; $('#ex-msg').className = 'note ' + cls; };
const prog = (v) => { const p = $('#ex-prog'); if (v == null) { p.hidden = true; return; } p.hidden = false; if (v < 0) p.removeAttribute('value'); else p.value = v; };

function signalTrack(sr) {
  const s = settings();
  const times = new Float64Array(st.cues.map((c) => c.t - s.advance));
  return render_track(times, st.cues.map((c) => c.code).join(','), st.duration, sr, s.amp, s.repeat, s.gap, s.ramp);
}

// Music (optionally low-passed) * g + signal, with g chosen so the sum never clips.
async function renderMix(sr = 48000) {
  const s = settings();
  const len = Math.ceil(st.duration * sr);
  const oc = new OfflineAudioContext(2, len, sr);
  const src = new AudioBufferSourceNode(oc, { buffer: st.buf });
  let node = src;
  if (s.lowpass) for (let i = 0; i < 2; i++) node = node.connect(new BiquadFilterNode(oc, { type: 'lowpass', frequency: 17000, Q: Math.SQRT1_2 }));
  node.connect(oc.destination); src.start();
  const music = await oc.startRendering();
  const L = music.getChannelData(0); const R = music.getChannelData(1);
  let peak = 0; for (let i = 0; i < len; i++) { const a = Math.abs(L[i]); const b = Math.abs(R[i]); if (a > peak) peak = a; if (b > peak) peak = b; }
  const sig = signalTrack(sr);
  let gain = s.musicGain;
  const room = 0.98 - s.amp;
  if (s.autoHeadroom && peak * gain > room) gain = Math.max(0, room / peak);
  let clipped = 0;
  for (let i = 0; i < len; i++) {
    const v = sig[i] || 0;
    let a = L[i] * gain + v; let b = R[i] * gain + v;
    if (a > 1 || a < -1) { clipped++; a = Math.max(-1, Math.min(1, a)); }
    if (b > 1 || b < -1) { clipped++; b = Math.max(-1, Math.min(1, b)); }
    L[i] = a; R[i] = b;
  }
  return { L, R, sr, gain, peak, clipped };
}

function wav16(chs, sr) {
  const n = chs[0].length; const nc = chs.length;
  const buf = new ArrayBuffer(44 + n * nc * 2); const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + n * nc * 2, true); str(8, 'WAVEfmt '); v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); v.setUint16(22, nc, true); v.setUint32(24, sr, true); v.setUint32(28, sr * nc * 2, true);
  v.setUint16(32, nc * 2, true); v.setUint16(34, 16, true); str(36, 'data'); v.setUint32(40, n * nc * 2, true);
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < nc; c++) { v.setInt16(o, Math.max(-32768, Math.min(32767, Math.round(chs[c][i] * 32767))), true); o += 2; }
  return new Uint8Array(buf);
}

// Decode the signal back out of a rendered/encoded track and compare with the plan.
function verify(mono, sr) {
  const dec = new StreamDecoder(sr);
  const got = [];
  const CH = 1 << 16;
  for (let i = 0; i < mono.length; i += CH) got.push(...JSON.parse(dec.push(mono.subarray(i, i + CH))));
  got.push(...JSON.parse(dec.push(new Float32Array(sr))));
  const expected = [];
  for (const c of st.cues) for (const p of st.plan.get(c.id) || []) expected.push({ t: p, code: c.code });
  let ok = 0; const bad = [];
  for (const e of expected) {
    const hit = got.find((p) => p.valid && p.code === e.code && Math.abs(p.start - e.t) < 0.1);
    if (hit) ok++; else bad.push(e);
  }
  const wrong = got.filter((p) => p.valid && !expected.some((e) => e.code === p.code && Math.abs(p.start - e.t) < 0.1)).length;
  const margins = got.filter((p) => p.valid).map((p) => p.margin_db);
  return { ok, total: expected.length, bad, wrong, minMargin: margins.length ? Math.min(...margins) : NaN };
}
const verifyText = (v) => `${v.ok} / ${v.total} パケットを復号${v.wrong ? `、想定外のパケット ${v.wrong} 個` : ''}${isFinite(v.minMargin) ? `（最小余裕 ${v.minMargin.toFixed(1)} dB）` : ''}`
  + (v.bad.length ? ` · 失敗: ${v.bad.slice(0, 5).map((b) => `${fmt(b.t)} ${cmdInfo(b.code).name}`).join(', ')}${v.bad.length > 5 ? ' …' : ''}` : '');

let busy = false;
async function guarded(fn) {
  if (busy || !st.buf) return;
  busy = true;
  document.querySelectorAll('#export-panel button').forEach((b) => (b.disabled = true));
  try { await fn(); } catch (err) { console.error(err); exMsg(`失敗しました: ${err.message || err}`, 'err'); } finally {
    busy = false; prog(null);
    document.querySelectorAll('#export-panel button').forEach((b) => (b.disabled = false));
  }
}
const mixNote = (m) => `音源 ${(20 * Math.log10(Math.max(1e-6, m.gain))).toFixed(1)} dB（ピーク ${(20 * Math.log10(Math.max(1e-6, m.peak))).toFixed(1)} dBFS）＋ 信号 ${(20 * Math.log10(settings().amp)).toFixed(1)} dBFS${m.clipped ? ` · ⚠ ${m.clipped} サンプルがクリップ` : ''}`;

$('#ex-wav').addEventListener('click', () => guarded(async () => {
  exMsg('ミックス中…'); prog(-1);
  const m = await renderMix();
  const mono = new Float32Array(m.L.length); for (let i = 0; i < mono.length; i++) mono[i] = (m.L[i] + m.R[i]) / 2;
  const v = verify(mono, m.sr);
  download(new Blob([wav16([m.L, m.R], m.sr)], { type: 'audio/wav' }), `${baseName()}-miragift.wav`);
  exMsg(`書き出しました。${mixNote(m)} · ${verifyText(v)}`);
}));
$('#ex-sig').addEventListener('click', () => guarded(async () => {
  const sig = signalTrack(48000);
  download(new Blob([wav16([sig], 48000)], { type: 'audio/wav' }), `${baseName()}-signal.wav`);
  exMsg('信号だけのトラックを書き出しました（音源と同じ長さ、48 kHz モノラル）。');
}));
$('#ex-cues').addEventListener('click', () => {
  const s = settings();
  const lines = [`# miragift cue sheet for ${st.file?.name ?? ''} (duration ${st.duration.toFixed(3)} s)`,
    `# times are packet start = light time - advance (${s.advance} s)`,
    `# miragift track cues.txt --duration ${st.duration.toFixed(3)} --amp ${s.amp} --repeat ${s.repeat} --gap ${s.gap}`];
  for (const c of sortedCues()) lines.push(`${(c.t - s.advance).toFixed(3)} ${c.code}  # ${fmt(c.t, 3)} ${cmdInfo(c.code).name}`);
  download(lines.join('\n') + '\n', `${baseName()}-cues.txt`, 'text/plain');
});
$('#ex-proj').addEventListener('click', () => download(JSON.stringify(project(), null, 1), `${baseName()}-miragift.json`, 'application/json'));
$('#im-proj').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  try {
    const p = JSON.parse(await f.text());
    if (p.format !== 'miragift-timeline') throw new Error('形式が違います');
    if (p.media && st.file && (p.media.name !== st.file.name) && !confirm(`このプロジェクトは ${p.media.name} 用です。今の ${st.file.name} に読み込みますか？`)) return;
    loadProject(p, true); exMsg(`プロジェクトを読み込みました（キュー ${st.cues.length} 件、歌詞 ${st.lyrics.length} 行）`);
  } catch (err) { exMsg(`読み込めませんでした: ${err.message}`, 'err'); }
  e.target.value = '';
});

// mp4 via ffmpeg.wasm: copy the video stream, replace audio with the mix (AAC 256k, cutoff 20 kHz)
let ffmpeg = null;
async function fetchBlobURL(url, type, label) {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const total = +r.headers.get('content-length') || 0;
  const reader = r.body.getReader(); const parts = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read(); if (done) break;
    parts.push(value); got += value.length;
    exMsg(`${label} ${(got / 1e6).toFixed(1)}${total ? ` / ${(total / 1e6).toFixed(1)}` : ''} MB`);
    if (total) prog(got / total);
  }
  return URL.createObjectURL(new Blob(parts, { type }));
}
async function getFFmpeg() {
  if (ffmpeg) return ffmpeg;
  const { FFmpeg } = await import('./vendor/ffmpeg/index.js');
  const ff = new FFmpeg();
  const base = new URL(FFMPEG_CORE + '/', location.href).href;
  const coreURL = await fetchBlobURL(base + 'ffmpeg-core.js', 'text/javascript', 'ffmpeg 読み込み中');
  const wasmURL = await fetchBlobURL(base + 'ffmpeg-core.wasm', 'application/wasm', 'ffmpeg 読み込み中');
  await ff.load({ coreURL, wasmURL });
  ffmpeg = ff;
  return ff;
}
$('#ex-mp4').addEventListener('click', () => guarded(async () => {
  prog(-1); exMsg('ミックス中…');
  const m = await renderMix();
  const mono = new Float32Array(m.L.length); for (let i = 0; i < mono.length; i++) mono[i] = (m.L[i] + m.R[i]) / 2;
  const pre = verify(mono, m.sr);
  const ff = await getFFmpeg();
  const log = [];
  const onLog = ({ message }) => { log.push(message); if (log.length > 60) log.shift(); };
  const onProg = ({ progress }) => { if (progress >= 0 && progress <= 1) { prog(progress); exMsg(`エンコード中 ${(progress * 100).toFixed(0)}%`); } };
  ff.on('log', onLog); ff.on('progress', onProg);
  const ext = (st.file.name.match(/\.[^.]+$/) || ['.mp4'])[0].toLowerCase();
  let inPath = `/input${ext}`; let mounted = false;
  try {
    try {
      await ff.createDir('/in');
      await ff.mount('WORKERFS', { files: [st.file] }, '/in');
      inPath = `/in/${st.file.name}`; mounted = true;
    } catch (_) {
      exMsg('入力ファイルを ffmpeg に渡しています…');
      await ff.writeFile(inPath, new Uint8Array(await st.file.arrayBuffer()));
    }
    await ff.writeFile('/mix.wav', wav16([m.L, m.R], m.sr));
    exMsg('エンコード中…');
    const code = await ff.exec(['-hide_banner', '-i', inPath, '-i', '/mix.wav', '-map', '0:V?', '-map', '1:a', '-map_metadata', '0',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '256k', '-cutoff', '20000', '-ar', String(m.sr), '-movflags', '+faststart', '/out.mp4']);
    if (code !== 0) throw new Error(`ffmpeg が失敗しました (code ${code})\n${log.slice(-8).join('\n')}`);
    const out = await ff.readFile('/out.mp4');
    const name = `${baseName()}-miragift.mp4`;
    download(new Blob([out], { type: 'video/mp4' }), name);
    exMsg('書き出したファイルを検証中…'); prog(-1);
    let post = null;
    try {
      const vc = new OfflineAudioContext(1, 1, m.sr);
      const ab = await vc.decodeAudioData(out.slice().buffer);
      const d = ab.numberOfChannels > 1 ? (() => { const a = ab.getChannelData(0); const b = ab.getChannelData(1); const x = new Float32Array(a.length); for (let i = 0; i < x.length; i++) x[i] = (a[i] + b[i]) / 2; return x; })() : ab.getChannelData(0);
      post = verify(d, ab.sampleRate);
    } catch (_) {}
    exMsg(`${name} を書き出しました（${(out.length / 1e6).toFixed(1)} MB）。${mixNote(m)}\nミックス: ${verifyText(pre)}${post ? `\nmp4 (AAC): ${verifyText(post)}` : ''}`, post && post.ok < post.total ? 'warn' : '');
  } finally {
    ff.off('log', onLog); ff.off('progress', onProg);
    for (const p of ['/mix.wav', '/out.mp4', mounted ? null : inPath]) if (p) await ff.deleteFile(p).catch(() => {});
    if (mounted) { await ff.unmount('/in').catch(() => {}); await ff.deleteDir('/in').catch(() => {}); }
  }
}));

// for tests / debugging
window.miragiftEditor = { st, openFile, addCue, renderMix, verify, settings, seek };
