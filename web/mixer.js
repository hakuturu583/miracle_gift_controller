// Embed control packets into a music file and save it as WAV.
//
// The browser only decodes the file; levels, band clearing, mixing, read-back check and WAV
// encoding are done in Rust (crates/miragift-core/src/mix.rs). The file is decoded at its own
// sample rate so nothing is resampled on the way to the WAV.
import { MusicMixer, normalize, packet_sec, plan_json } from './pkg/miragift_wasm.js';
import { setupBars } from './bars.js';
import { lightStates } from './light.js';
import { setupMerge } from './merge.js';
import { isMidi, parseMidi } from './midi.js';
import { clock, createPlayer, decodeAudio, setText } from './player.js';
import { isProject, packProject, unpackProject } from './project.js';

const $ = (s) => document.querySelector(s);
const PEAK_BLOCK = 256;
const MAX_REPEAT = 3;
const MIN_PERIOD = 1.08; // MIN_PERIOD_SEC in mix.rs
const MIN_SILENCE = 5, DEFAULT_SILENCE = 180, MAX_SILENCE = 1800; // s

/**
 * Turn packets read from a file back into cues. The same command following within 1.25 s is a
 * repeat (sent every 1.143 s), not a new cue. Returns `{ cues, repeat }`.
 */
export function cuesFromPackets(packets, packetSec) {
  const cues = [];
  let run = 0, repeat = 1, last = null;
  for (const p of packets) {
    const again = last && p.code === last.code && p.start - last.start < 1.25 && run < MAX_REPEAT;
    run = again ? run + 1 : 1;
    if (!again) cues.push({ t: Math.round((p.start + packetSec) * 100) / 100, code: p.code });
    repeat = Math.max(repeat, run);
    last = p;
  }
  return { cues, repeat };
}

function swatch(colors) {
  const sw = document.createElement('div');
  sw.className = colors.length ? 'swatch' : 'swatch unknown';
  sw.append(...colors.map((c) => { const s = document.createElement('span'); s.style.background = c; return s; }));
  return sw;
}

export function setupMixer(table) {
  const byCode = new Map(table.all.map((k) => [k.code, k]));
  const nameOf = new Map();
  for (const n of table.named) if (!nameOf.has(n.code)) nameOf.set(n.code, n.name);
  const OFF_CODE = table.named.find((n) => n.group === 'off').code;

  let song = null; // { name, source (null = no audio), info, key, rate, duration, channels, peaks, mixer, found }
  let cues = []; // { t, code }, sorted by t
  let plan = { dropped: [], late: [], packets: [] };
  let report = null; // result of the latest render; null when cues or settings changed since
  let merged = null; // the commands as the last merge left them (JSON)
  let span = 0; // visible seconds; 0 = whole song
  let loadToken = 0;
  let preparing = null; // set while playback is being prepared; see `play`
  const refresh = () => {
    setText($('#mix-play'), player.playing ? '■ 停止' : preparing ? '準備中…（押すと中止）' : '▶ 再生');
    draw();
  };
  const player = createPlayer(refresh);
  const label = (code) => { const k = byCode.get(code); return `${nameOf.get(code) ?? `#${k.id}`}${k.strawberry ? ' 🍓' : ''}`; };
  const bars = setupBars({ player, play: (rangeAt) => play(rangeAt), busy: () => !!preparing, label, saved: () => { store(); draw(); }, peakBlock: PEAK_BLOCK });

  const opts = () => ({
    offset: parseFloat($('#mix-offset').value) || 0,
    repeat: Math.max(1, Math.min(MAX_REPEAT, parseInt($('#mix-repeat').value, 10) || 1)),
    latency: Math.max(0, Math.min(1000, parseFloat($('#mix-latency').value) || 0)) / 1000,
  });
  const line = (text, cls) => { const d = document.createElement('div'); d.textContent = text; if (cls) d.className = cls; return d; };
  const say = (...lines) => $('#mix-report').replaceChildren(...lines);
  const paint = () => new Promise((r) => setTimeout(r, 30)); // let the message show before blocking

  // ---- loading -------------------------------------------------------------------------------
  /** Decodes audio and takes out the signals it carries. */
  async function readAudio(name, source) {
    const { buf, own, rate } = await decodeAudio(await source.arrayBuffer());
    const mixer = new MusicMixer(rate);
    const channels = Math.min(2, buf.numberOfChannels);
    const peaks = new Float32Array(Math.ceil(buf.length / PEAK_BLOCK));
    for (let c = 0; c < channels; c++) {
      const d = buf.getChannelData(c);
      for (let i = 0; i < d.length; i++) {
        const a = Math.abs(d[i]), b = (i / PEAK_BLOCK) | 0;
        if (a > peaks[b]) peaks[b] = a;
      }
      mixer.add_channel(d);
    }
    $('#mix-info').textContent = '音源に入っている信号を調べています…';
    await paint();
    const found = JSON.parse(mixer.lift_signals());
    // Edits of a file that carries signals belong to exactly those signals: exporting a song
    // again under the same name must not bring back older edits.
    const id = found.packets.reduce((h, p) => [...`${p.start}${p.code}`].reduce((q, c) => (Math.imul(q, 31) + c.charCodeAt(0)) >>> 0, h), 0);
    const key = `miragift-mix-v1:${name}:${buf.duration.toFixed(1)}${found.packets.length ? `:${id.toString(36)}` : ''}`;
    const note = own === rate ? '元のレートのまま' : own ? `元は ${own} Hz。信号を入れるため変換` : '元のレートを判別できないため 48000 Hz で処理';
    const info = `${name}　${clock(buf.duration)}　${rate} Hz（${note}）　${channels === 1 ? 'モノラル' : 'ステレオ'}${buf.numberOfChannels > 2 ? '（先頭2chのみ使用）' : ''}`;
    return { name, source, key, rate, duration: buf.duration, channels, peaks, mixer, found, info };
  }

  /** A song without audio, for making signals first and adding the music later. */
  function silence(name, seconds) {
    const rate = 48000, duration = Math.max(MIN_SILENCE, Math.min(MAX_SILENCE, Math.ceil(seconds) || 0)), length = duration * rate;
    const mixer = new MusicMixer(rate);
    mixer.add_channel(new Float32Array(length));
    return {
      name, source: null, key: `miragift-mix-v1:signals:${name}`, rate, duration, channels: 1, mixer,
      peaks: new Float32Array(Math.ceil(length / PEAK_BLOCK)), found: { packets: [], unreadable: 0, tone_offset_db: 0 },
      info: `${name}　${clock(duration)}　音源なし（信号だけ）`,
    };
  }

  function use(next) {
    song?.mixer.free();
    song = next;
    $('#mix-info').textContent = song.info;
    span = 0;
    player.reset(song.duration);
    $('#mix-seek').max = song.duration;
  }

  /**
   * Replaces the song. `make` returns the new one; `edit` (as in a project file) goes with it.
   * Returns where the edits came from, or null when loading failed or was overtaken.
   */
  async function open(make, edit) {
    const my = ++loadToken, before = $('#mix-info').textContent;
    preparing = null;
    player.stop();
    $('#mix-body').hidden = true;
    $('#mix-info').textContent = '読み込み中…';
    let next;
    try {
      next = await make();
    } catch (err) {
      if (my !== loadToken) return null;
      $('#mix-info').textContent = song ? before : '';
      $('#mix-body').hidden = !song;
      $('#load-msg').textContent = `読み込めませんでした: ${err.message || err}`;
      draw();
      return null;
    }
    if (my !== loadToken) { next.mixer.free(); return null; }
    use(next);
    $('#load-msg').textContent = '';
    $('#audio-label').textContent = song.source ? '音源を差し替える（指令はそのまま）' : '音源を入れる（指令はそのまま）';
    $('#mix-reimport').hidden = !song.found.packets.length;
    merge.reset();
    merged = null;
    const from = restore(edit);
    $('#mix-body').hidden = false;
    changed(false);
    if (from !== 'browser') store();
    const n = song.found.packets.length, lines = [];
    if (from === 'browser') lines.push(line('このブラウザに残っていた編集内容を開きました'));
    if (n) {
      lines.push(line(from === 'signals'
        ? `音源に入っていた信号 ${n} 個を、${cues.length} 件の指令として読み込みました`
        : `音源に信号が ${n} 個入っていましたが、指令には使っていません`),
      line('元の信号は、その前後だけ 18.25〜19.75 kHz を取り除いて消しました。書き出すときに新しい信号を入れ直します'));
    }
    if (song.found.unreadable) lines.push(line(`読み取れない信号が ${song.found.unreadable} 個ありました（消しましたが、指令にはなっていません）`, 'warn'));
    say(...lines);
    return from;
  }

  const picked = (id, f) => {
    $(id).addEventListener('click', (e) => { e.target.value = ''; }); // the same file can be chosen again
    $(id).addEventListener('change', async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      try { await f(file); } catch (err) { $('#load-msg').textContent = `読み込めませんでした: ${err.message || err}`; }
    });
  };

  picked('#mix-file', async (file) => {
    if (await isProject(file)) {
      const p = await unpackProject(file);
      await open(async () => (p.audio ? readAudio(p.name, p.audio) : silence(p.name, p.edit.duration ?? DEFAULT_SILENCE)), p.edit);
    } else if (isMidi(await file.slice(0, 32).arrayBuffer())) {
      const { duration } = parseMidi(await file.arrayBuffer());
      const from = await open(async () => silence(stem(file.name), duration + 2));
      if (!from || !(await merge.open(file))) return;
      // Edits kept from last time are not overwritten without being asked.
      const text = from === 'browser' ? 'このブラウザに残っていた編集内容を開きました。MIDI から入れ直すには、下の「この内容を入れる」を押してください'
        : `MIDI を読み込みました：${merge.merge()}。光らせるトラックは下で選べます`;
      $('#mix-info').textContent = `${song.info}　${text}`;
    } else await open(() => readAudio(file.name, file));
  });

  picked('#audio-file', async (file) => {
    if ((await isProject(file)) || isMidi(await file.slice(0, 32).arrayBuffer())) throw new Error('ここでは MP3 や WAV などの音源を選んでください');
    if (await open(() => readAudio(file.name, file), toProject(state())) === 'project') {
      const out = cues.filter((c) => c.t > song.duration).length;
      say(line('いまの指令に音源を合わせました。位置がずれるときは「細かい設定」の「指令を全部ずらす」で合わせてください'),
        ...(out ? [line(`${out} 件の指令は、曲の長さを超えています（一覧の赤い行）`, 'warn')] : []));
    }
  });

  $('#new-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const seconds = parseFloat($('#new-length').value) || DEFAULT_SILENCE;
    // Without audio, a new length keeps the work.
    const keep = song && !song.source;
    open(async () => silence(keep ? song.name : '信号', seconds), keep ? toProject(state()) : undefined);
  });

  // ---- merging signal data -------------------------------------------------------------------
  const merge = setupMerge({
    table, offCode: OFF_CODE, beforeListen: () => { preparing = null; player.stop(); refresh(); },
    untouched: () => merged !== null && merged === JSON.stringify(cues),
    async read(file) {
      if (await isProject(file)) {
        const { edit } = await unpackProject(file), s = fromProject(edit);
        return { cues: usable(s.cues), bars: s.bars?.bpm || s.bars?.tempoMap ? s.bars : null, mix: s };
      }
      const info = $('#mix-info').textContent;
      try {
        const { mixer, found } = await readAudio(file.name, file);
        mixer.free();
        if (!found.packets.length) throw new Error('この音源には信号が入っていません');
        const { cues: c, repeat } = cuesFromPackets(found.packets, packet_sec());
        return { cues: c, bars: null, mix: { repeat, latency: 0, offset: Math.round(found.tone_offset_db) } };
      } finally { $('#mix-info').textContent = info; }
    },
    apply(d, { shift, replace, tempo }) {
      player.stop();
      const moved = d.cues.map((c) => ({ t: Math.round((c.t + shift) * 1000) / 1000, code: c.code }));
      const end = Math.max(0, ...moved.map((c) => c.t));
      if (!song.source && end > song.duration) use(silence(song.name, end + 2)); // nothing fixes the length yet
      const fits = moved.filter((c) => c.t >= 0 && c.t <= song.duration);
      const known = new Set(replace ? [] : cues.map((c) => `${c.t}:${c.code}`));
      const fresh = fits.filter((c) => { const k = `${c.t}:${c.code}`; return !known.has(k) && known.add(k); });
      const s = state();
      apply({
        ...s,
        ...(replace && d.mix ? { offset: d.mix.offset, repeat: d.mix.repeat, latency: d.mix.latency } : {}),
        cues: replace ? (d.midi ? startOff(fresh) : fresh) : [...cues, ...fresh],
        bars: tempo && d.bars ? { ...d.bars, offset: Math.round(((d.bars.offset ?? 0) + shift) * 1000) / 1000, mode: s.bars.mode } : s.bars,
      });
      changed();
      merged = JSON.stringify(cues);
      const out = moved.length - fits.length;
      return `${fresh.length} 件の指令を${replace ? '入れました（元の指令は置き換え）' : '追加しました'}`
        + (out ? `。曲の範囲外の ${out} 件は入れていません` : '')
        + (plan.dropped.length ? `。間隔が近すぎるなどで送れない指令が ${plan.dropped.length} 件あります（一覧の赤い行）` : '');
    },
  });

  // ---- saving edits --------------------------------------------------------------------------
  // In the browser: { cues: [{ t, code }], offset, repeat, latency (s), bits, bars }.
  // In a project file: see PROJECT_FORMAT.md.
  const state = () => ({ cues, ...opts(), bits: parseInt($('#mix-bits').value, 10), bars: bars.settings() });
  function store() {
    if (!song) return;
    try { localStorage.setItem(song.key, JSON.stringify(state())); } catch (_) {}
  }

  const toProject = (s) => ({
    cues: s.cues.map((c) => ({ time: c.t, code: c.code })),
    mix: { toneOffsetDb: s.offset, repeat: s.repeat, latencySec: s.latency, wavBits: s.bits },
    bars: s.bars,
    ...(song.source ? {} : { duration: song.duration }),
  });
  const fromProject = (p) => ({
    cues: (p.cues ?? []).map((c) => ({ t: c.time, code: c.code })),
    offset: p.mix?.toneOffsetDb, repeat: p.mix?.repeat, latency: p.mix?.latencySec, bits: p.mix?.wavBits, bars: p.bars,
  });

  const usable = (list) => (list ?? []).filter((c) => Number.isFinite(c.t) && byCode.has(c.code)).map((c) => ({ t: c.t, code: c.code }));
  // The light is off until the first command. New songs say so with a command at the start, which
  // gives way (in `changed`) to any command too close to send both.
  const START = Math.ceil(packet_sec() * 100) / 100;
  const startOff = (list) => [{ t: START, code: OFF_CODE }, ...list];
  const isStartOff = (c) => c?.t === START && c.code === OFF_CODE;

  function apply(s) {
    cues = usable(s.cues);
    $('#mix-offset').value = s.offset ?? 0;
    $('#mix-repeat').value = s.repeat ?? 2;
    $('#mix-latency').value = Math.round((s.latency ?? 0) * 1e6) / 1000;
    $('#mix-bits').value = s.bits === 16 ? '16' : '24';
    bars.load(song, s.bars);
  }
  function applyFound() {
    const { cues: c, repeat } = cuesFromPackets(song.found.packets, packet_sec());
    apply({ ...state(), cues: c, repeat, latency: 0, offset: Math.round(song.found.tone_offset_db) });
  }

  /** Fills in the edits for a newly loaded song; returns where they came from. */
  function restore(edit) {
    let kept = null;
    try { kept = JSON.parse(localStorage.getItem(song.key)); } catch (_) {}
    if (edit) {
      const wanted = fromProject(edit);
      const same = !kept?.cues?.length || JSON.stringify(kept.cues) === JSON.stringify(wanted.cues);
      if (same || confirm('この曲には、このブラウザに残っている別の編集内容があります。いま開こうとしている指令で置き換えますか？')) {
        apply(wanted);
        return 'project';
      }
    }
    if (kept) { apply(kept); return 'browser'; }
    bars.load(song, null);
    cues = startOff([]);
    if (!song.found.packets.length) return 'none';
    applyFound();
    return 'signals';
  }

  $('#mix-reimport').addEventListener('click', () => {
    if (!song || !confirm('いまの指令を消して、読み込んだ音源に入っていた指令に戻しますか？')) return;
    applyFound();
    changed();
  });

  const palette = [...new Set(table.named.map((n) => n.code))];
  function colorButton(code, onClick) {
    const b = document.createElement('button'), name = document.createElement('span');
    b.type = 'button'; b.className = 'cmd';
    name.className = 'name'; name.textContent = label(code);
    b.append(swatch(byCode.get(code).colors), name);
    b.addEventListener('click', onClick);
    return b;
  }

  // ---- cues ----------------------------------------------------------------------------------
  function changed(save = true) {
    cues.sort((a, b) => a.t - b.t);
    const start = cues.findIndex(isStartOff);
    if (start >= 0 && cues.some((c, i) => i !== start && c.t - START < MIN_PERIOD)) cues.splice(start, 1);
    report = null;
    const o = opts();
    plan = JSON.parse(plan_json(Float64Array.from(cues, (c) => c.t), song.duration, o.repeat, o.latency));
    if (save) {
      store();
      say();
    }
    $('#mix-offset-o').textContent = o.offset === 0 ? '実測どおり' : `実測 ${o.offset > 0 ? '+' : '−'}${Math.abs(o.offset)} dB`;
    renderCues();
    preview();
    draw();
  }

  /** Tell the bar preview what the light does: as planned, or once rendered, as read back. */
  function preview() {
    const packets = plan.packets.map((p, i) => ({ start: p.start, code: cues[p.cue].code, valid: report?.packets[i]?.verified ?? true }));
    bars.update(lightStates(packets, table.all, $('#bar-model').value, packet_sec() + opts().latency), cues);
  }
  $('#bar-model').addEventListener('change', () => song && preview());

  function add(code) {
    if (!song) return;
    cues.push({ t: Math.round(player.now() * 100) / 100, code });
    changed();
  }

  // ---- changing colours, keeping the times ---------------------------------------------------
  let picking = null; // the cue whose colour is being chosen
  let scope = 'one';
  let undo = null; // { before, after }: the last colour change (JSON of the commands)

  function recolor(cue, code) {
    const from = cue.code, before = JSON.stringify(cues), names = `${label(from)} → ${label(code)}`;
    let n = 0;
    for (const c of cues) {
      if (scope === 'one' ? c === cue : c.code === from) { c.code = code; n++; }
      else if (scope === 'swap' && c.code === code) { c.code = from; n++; }
    }
    picking = null;
    changed();
    undo = { before, after: JSON.stringify(cues) };
    showUndo(`${scope === 'swap' ? names.replace('→', '⇄') : names}（${n} 件）${player.playing ? '。音に反映されるのは次の再生からです' : ''}`);
  }
  function showUndo(text) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = '元に戻す';
    b.addEventListener('click', () => { cues = JSON.parse(undo.before); undo = null; changed(); });
    $('#cue-msg').replaceChildren(`${text} `, b);
  }

  /** The row below a cue in which its new colour is chosen. */
  function picker(cue) {
    const tr = document.createElement('tr'), td = document.createElement('td'), same = cues.filter((c) => c.code === cue.code).length;
    tr.className = 'picker'; td.colSpan = 4;
    const how = document.createElement('div');
    how.className = 'ctl';
    for (const [value, text] of [['one', 'この1件だけ'], ['all', `同じ色を全部（${same} 件）`], ['swap', '選ぶ色と全部入れ替える']]) {
      const l = document.createElement('label'), r = document.createElement('input');
      r.type = 'radio'; r.name = 'recolor'; r.value = value; r.checked = scope === value;
      r.addEventListener('change', () => { scope = value; });
      l.append(r, ` ${text}`);
      how.append(l);
    }
    const grid = document.createElement('div');
    grid.className = 'grid small';
    const used = [...new Set(cues.map((c) => c.code))].filter((c) => !palette.includes(c));
    grid.append(...[...palette, ...used].filter((c) => c !== cue.code).map((c) => colorButton(c, () => recolor(cue, c))));
    td.append(how, grid);
    tr.append(td);
    return tr;
  }

  function renderCues() {
    if (!cues.includes(picking)) picking = null;
    if (undo?.after !== JSON.stringify(cues)) { undo = null; $('#cue-msg').replaceChildren(); }
    const problem = (i) => {
      if (plan.dropped.includes(i)) return '送れません：前の指令から1.08秒以上あけるか、曲の範囲内に置いてください';
      if (plan.late.includes(i) && !isStartOff(cues[i])) return '曲の先頭に近いため、指定より遅れて光ります';
      return '';
    };
    $('#mix-cues').replaceChildren(...cues.flatMap((c, i) => {
      const tr = document.createElement('tr');
      const td = (...n) => { const x = document.createElement('td'); x.append(...n); tr.append(x); };
      const k = byCode.get(c.code);
      const time = document.createElement('input');
      time.type = 'number'; time.step = '0.01'; time.min = '0'; time.max = song.duration.toFixed(2);
      time.value = c.t.toFixed(2); time.setAttribute('aria-label', '光る時刻（秒）');
      time.addEventListener('change', () => {
        const t = parseFloat(time.value);
        if (Number.isFinite(t)) c.t = Math.max(0, Math.min(song.duration, t));
        changed();
      });
      const btn = (text, title, f) => { const b = document.createElement('button'); b.type = 'button'; b.textContent = text; b.title = title; b.setAttribute('aria-label', title); b.addEventListener('click', f); return b; };
      td(time, ' 秒');
      const color = btn('', `${label(c.code)} の色を変える`, () => { picking = picking === c ? null : c; renderCues(); });
      color.className = 'recolor';
      color.append(swatch(k.colors), '▾');
      color.setAttribute('aria-expanded', String(picking === c));
      td(color);
      const msg = problem(i);
      td(`${label(c.code)} ${c.code}${msg ? `　${msg}` : ''}`);
      td(btn('移動', 'この1.5秒前へ移動', () => player.seek(c.t - 1.5)), btn('×', 'この指令を消す', () => { cues.splice(cues.indexOf(c), 1); changed(); }));
      tr.classList.toggle('bad', !!msg);
      return picking === c ? [tr, picker(c)] : [tr];
    }));
  }

  $('#mix-palette').append(...palette.map((code) => colorButton(code, () => add(code))));
  $('#mix-code-form').addEventListener('submit', (e) => {
    e.preventDefault();
    try { add(normalize($('#mix-code').value)); } catch (err) { say(line(String(err.message || err), 'warn')); }
  });
  for (const id of ['#mix-offset', '#mix-repeat', '#mix-latency']) $(id).addEventListener('input', () => song && changed());
  $('#mix-clear').addEventListener('click', () => {
    if (cues.length && confirm('この曲の指令をすべて消しますか？')) { cues = []; changed(); }
  });

  $('#move-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const by = parseFloat($('#move-by').value) || 0;
    if (!song || !by || !cues.length) return;
    if (cues.some((c) => c.t + by < 0)) { say(line('曲の先頭より前に出る指令があるため、ずらせません', 'warn')); return; }
    player.stop();
    const s = state(), at = (t) => Math.round((t + by) * 1000) / 1000;
    apply({ ...s, cues: cues.map((c) => ({ ...c, t: at(c.t) })), bars: { ...s.bars, offset: at(s.bars.offset) } });
    changed();
    say(line(`指令と小節の位置を ${by} 秒ずらしました`));
  });

  // ---- rendering -----------------------------------------------------------------------------
  async function ensureRendered() {
    if (report) return report;
    say(line('信号を合成しています…'));
    await paint();
    const o = opts();
    report = JSON.parse(song.mixer.render(Float64Array.from(cues, (c) => c.t), cues.map((c) => c.code).join(','), o.offset, o.repeat, o.latency));
    preview();
    const r = report, bad = r.packets.filter((p) => !p.verified), cleared = r.packets.filter((p) => p.band_removed).length;
    const out = [];
    if (!r.packets.length) out.push(line('送る信号がありません。波形の位置を選んで色を追加してください。', 'warn'));
    else {
      out.push(line(`信号 ${r.packets.length} 個（すべて先頭に 18.5 kHz の同期音つき）。合成後の音を読み直し、${r.packets.length - bad.length} 個を正しく確認`));
      out.push(line(song.source ? `音楽 ${r.music_db} dBFS、信号 ${r.tone_db} dBFS（どちらも RMS）` : `信号 ${r.tone_db} dBFS（RMS）。音源がないので、信号だけの音になります`));
      if (song.source) out.push(line(cleared ? `${cleared} 個の前後だけ、音楽の 18.25〜19.75 kHz を取り除きました（信号と重なるため）` : '音楽の高音域は削っていません'));
      if (bad.length) out.push(line(`読み取れなかった信号: ${bad.map((p) => clock(p.start)).join('、')}。「信号の強さ」を上げてください`, 'warn'));
    }
    if (song.source) out.push(line(r.gain_db < 0 ? `音割れを防ぐため、曲全体を一律 ${r.gain_db} dB 下げました（圧縮はしていません）` : '音量は変えていません'));
    if (r.dropped.length) out.push(line(`${r.dropped.length} 個の指令は送れません（一覧の赤い行）`, 'warn'));
    say(...out);
    return report;
  }
  const guarded = (button, f) => async () => {
    if (!song || button.disabled) return;
    button.disabled = true;
    try { await f(); } catch (err) { report = null; say(line(`処理できませんでした: ${err.message || err}`, 'warn')); }
    button.disabled = false;
  };

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const stem = (name) => name.replace(/\.[^.]+$/, '').replace(/-miragift$/, '');

  $('#mix-bits').addEventListener('change', store);
  $('#mix-project').addEventListener('click', guarded($('#mix-project'), async () => {
    const s = song;
    download(await packProject(s.name, s.source, toProject(state())), `${stem(s.name)}.miragift`);
  }));
  $('#mix-signals').addEventListener('click', guarded($('#mix-signals'), async () => {
    const s = song;
    download(await packProject(stem(s.name), null, { ...toProject(state()), duration: s.duration }), `${stem(s.name)}${s.source ? '-信号' : ''}.miragift`);
  }));
  $('#mix-save').addEventListener('click', guarded($('#mix-save'), async () => {
    const s = song;
    await ensureRendered();
    download(new Blob([s.mixer.wav(parseInt($('#mix-bits').value, 10))], { type: 'audio/wav' }), `${stem(s.name)}-miragift.wav`);
  }));

  // ---- playback ------------------------------------------------------------------------------
  /** Starts, or stops whatever is playing. A press while the mix is being prepared cancels that. */
  async function play(rangeAt) {
    if (!song) return;
    if (player.playing) { player.stop(); return; }
    if (preparing) { preparing = null; refresh(); return; }
    const me = {}, s = song;
    preparing = me;
    refresh();
    merge.stopListening();
    try {
      await player.unlock(s.rate);
      if (preparing !== me || s !== song) return;
      await ensureRendered();
      await paint(); // presses made while rendering blocked the page arrive here
      if (preparing !== me || s !== song || !report) return;
      const buffer = new AudioBuffer({ numberOfChannels: s.channels, length: Math.round(s.duration * s.rate), sampleRate: s.rate });
      for (let c = 0; c < s.channels; c++) buffer.copyToChannel(s.mixer.channel(c), c);
      preparing = null;
      player.start(buffer, rangeAt);
    } catch (err) {
      report = null;
      say(line(`再生できませんでした: ${err.message || err}`, 'warn'));
    } finally {
      if (preparing === me) preparing = null;
      refresh();
    }
  }
  $('#mix-play').addEventListener('click', () => play());
  $('#mix-seek').addEventListener('input', (e) => player.seek(parseFloat(e.target.value)));

  // ---- timeline ------------------------------------------------------------------------------
  const cv = $('#mix-wave');
  function view() {
    const w = span || song.duration;
    return { w, a: Math.max(0, Math.min(song.duration - w, player.now() - w / 2)) };
  }
  function draw() {
    if (!song || $('#mix-body').hidden) return;
    bars.draw();
    const t = player.now();
    setText($('#mix-pos'), `${clock(t)} / ${clock(song.duration)}`);
    if (document.activeElement !== $('#mix-seek') || player.playing) $('#mix-seek').value = t;
    const dpr = devicePixelRatio || 1, W = cv.clientWidth, H = cv.clientHeight;
    if (cv.width !== Math.round(W * dpr)) { cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr); }
    const g = cv.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    const css = getComputedStyle(document.documentElement), { w, a } = view(), x = (s) => ((s - a) / w) * W;
    const mid = 66, perPx = (w * song.rate) / PEAK_BLOCK / W, first = (a * song.rate) / PEAK_BLOCK;
    g.fillStyle = css.getPropertyValue('--muted');
    for (let i = 0; i < W; i++) {
      let m = 0;
      for (let k = Math.floor(first + i * perPx), e = Math.max(k + 1, first + (i + 1) * perPx); k < e; k++) m = Math.max(m, song.peaks[k] || 0);
      const h = Math.max(0.5, Math.min(1, m) * 38);
      g.fillRect(i, mid - h, 1, 2 * h);
    }
    // Bar lines, unless they would be too dense to tell apart.
    const heads = bars.starts;
    if (heads.length > 1 && ((heads[1] - heads[0]) / w) * W >= 6) {
      g.globalAlpha = 0.35;
      g.fillStyle = css.getPropertyValue('--fg');
      for (const s of heads) if (s >= a && s <= a + w) g.fillRect(x(s), 26, 1, H - 42);
      g.globalAlpha = 1;
    }
    // Packets on the air (bottom), colour changes (top).
    g.fillStyle = css.getPropertyValue('--accent');
    for (const p of plan.packets) { g.globalAlpha = p.repeat ? 0.45 : 1; g.fillRect(x(p.start), H - 14, Math.max(1.5, (packet_sec() / w) * W), 8); }
    g.globalAlpha = 1;
    cues.forEach((c, i) => {
      const cols = byCode.get(c.code).colors, px = x(c.t);
      if (px < -10 || px > W + 10) return;
      g.globalAlpha = plan.dropped.includes(i) ? 0.3 : 1;
      g.fillStyle = css.getPropertyValue('--fg');
      g.fillRect(px - 0.5, 4, 1, H - 20);
      g.fillRect(px - 5, 3, 10, 20);
      (cols.length ? cols : ['#888']).forEach((col, k, all) => { g.fillStyle = col; g.fillRect(px - 4, 4 + (18 * k) / all.length, 8, 18 / all.length); });
    });
    g.globalAlpha = 1;
    g.fillStyle = css.getPropertyValue('--accent');
    g.fillRect(x(t) - 1, 0, 2, H);
  }
  cv.addEventListener('click', (e) => {
    const r = cv.getBoundingClientRect(), { w, a } = view();
    player.seek(a + ((e.clientX - r.left) / r.width) * w);
  });
  const zoom = (f) => {
    const w = Math.max(4, (span || song.duration) * f);
    span = w >= song.duration ? 0 : w;
    draw();
  };
  $('#mix-in').addEventListener('click', () => zoom(0.5));
  $('#mix-out').addEventListener('click', () => zoom(2));
  new ResizeObserver(draw).observe(cv);
}
