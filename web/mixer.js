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
import { clock, createPlayer, decodeAudio, headerRate, setText, workRate } from './player.js';
import { isProject, packProject, unpackProject } from './project.js';

const $ = (s) => document.querySelector(s);
const PEAK_BLOCK = 256;
const MAX_REPEAT = 3;
const MIN_PERIOD = 1.08; // MIN_PERIOD_SEC in mix.rs
const MIN_SILENCE = 5, DEFAULT_SILENCE = 180, MAX_SILENCE = 1800; // s
const MAX_JOINED = 1800; // longest joined song (s): all of it is held in memory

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

  // { name, base (file name without extension), parts, sources, starts, hasAudio, info, key, rate, duration, channels, peaks, mixer, found }
  // `parts` are the pieces in order (see project.js), `sources` the different ones among them, and
  // `starts` where each part begins, followed by the end of the song (s).
  let song = null;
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
  const stem = (name) => name.replace(/\.[^.]+$/, '').replace(/-miragift$/, '');
  /** A piece without audio, for making signals first and adding the music later. */
  const blank = (name, seconds) => ({ name, source: null, duration: Math.max(MIN_SILENCE, Math.min(MAX_SILENCE, Math.ceil(seconds) || 0)) });
  const audioKey = (name, seconds) => `miragift-mix-v1:${name}:${seconds.toFixed(1)}`;
  const tooLong = () => new Error(`つなげた長さが ${MAX_JOINED / 60} 分を超えるため、できません`);

  function joinedName(parts) {
    const songs = parts.filter((p) => !p.gap), names = [...new Set(songs)].map((p) => stem(p.name));
    const name = names.length === 1 ? `${names[0]}×${songs.length}` : names.join('＋');
    return name.length > 60 ? `${names[0].slice(0, 40)} ほか` : name || '無音';
  }

  /** Makes a song of its parts: decodes them, lines them up and takes out the signals they carry. */
  async function build(parts) {
    const sources = [...new Set(parts)], decoded = new Map(), own = new Map();
    for (const s of sources) if (s.source) own.set(s, headerRate(await s.source.arrayBuffer()));
    // Joined files share one rate, the highest, so that none loses treble.
    const rate = own.size ? Math.max(...[...own.values()].map(workRate)) : 48000;
    let channels = 1;
    for (const s of own.keys()) {
      const buf = await decodeAudio(await s.source.arrayBuffer(), rate);
      decoded.set(s, buf);
      channels = Math.max(channels, Math.min(2, buf.numberOfChannels));
    }
    const at = [0];
    for (const p of parts) at.push(at.at(-1) + (decoded.get(p)?.length ?? Math.round(p.duration * rate)));
    const length = at.at(-1), duration = length / rate, joined = parts.length > 1;
    if (joined && duration > MAX_JOINED) throw tooLong();
    const mixer = new MusicMixer(rate), peaks = new Float32Array(Math.ceil(length / PEAK_BLOCK));
    for (let c = 0; c < channels; c++) {
      const of = (buf) => buf.getChannelData(Math.min(c, buf.numberOfChannels - 1)); // mono: same on both sides
      let d;
      if (!joined && own.size) d = of(decoded.get(parts[0]));
      else {
        d = new Float32Array(length);
        parts.forEach((p, i) => { if (p.source) d.set(of(decoded.get(p)), at[i]); });
      }
      for (let i = 0; i < d.length; i++) {
        const a = Math.abs(d[i]), b = (i / PEAK_BLOCK) | 0;
        if (a > peaks[b]) peaks[b] = a;
      }
      mixer.add_channel(d);
    }
    let found = { packets: [], unreadable: 0, tone_offset_db: 0 };
    if (own.size) {
      $('#mix-info').textContent = '音源に入っている信号を調べています…';
      await paint();
      found = JSON.parse(mixer.lift_signals());
    }
    // Edits of a file that carries signals belong to exactly those signals: exporting a song
    // again under the same name must not bring back older edits.
    const id = found.packets.reduce((h, p) => [...`${p.start}${p.code}`].reduce((q, c) => (Math.imul(q, 31) + c.charCodeAt(0)) >>> 0, h), 0);
    const signals = found.packets.length ? `:${id.toString(36)}` : '';
    const name = joined ? joinedName(parts) : parts[0].name;
    const first = own.get(parts[0]), sound = channels === 1 ? 'モノラル' : 'ステレオ';
    let key, info;
    if (joined) {
      key = `miragift-mix-v1:joined:${parts.map((p, i) => `${p.name}:${((at[i + 1] - at[i]) / rate).toFixed(1)}`).join('|')}${signals}`;
      const converted = [...own.values()].filter((r) => r !== rate).length;
      info = own.size ? `${rate} Hz${converted ? `（${converted} 曲はレートをそろえるため変換）` : '（元のレートのまま）'}　${sound}` : '音源なし（信号だけ）';
    } else if (own.size) {
      key = audioKey(name, duration) + signals;
      const note = first === rate ? '元のレートのまま' : first ? `元は ${first} Hz。信号を入れるため変換` : '元のレートを判別できないため 48000 Hz で処理';
      info = `${rate} Hz（${note}）　${sound}${decoded.get(parts[0]).numberOfChannels > 2 ? '（先頭2chのみ使用）' : ''}`;
    } else {
      key = `miragift-mix-v1:signals:${name}`;
      info = '音源なし（信号だけ）';
    }
    return {
      name, base: joined ? name : stem(name), parts, sources, starts: at.map((n) => n / rate), hasAudio: own.size > 0,
      key, rate, duration, channels, peaks, mixer, found, info: `${name}　${clock(duration)}　${info}`,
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
   * Replaces the song. `make` returns the new one; `edit` (as in a project file) goes with it, or is
   * a function returning the `state` to use as it is.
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
    $('#audio-label').textContent = `${song.parts.length > 1 ? '全体を1つの音源に差し替える' : song.hasAudio ? '音源を差し替える' : '音源を入れる'}（指令はそのまま）`;
    $('#mix-reimport').hidden = !song.found.packets.length;
    merge.reset();
    merged = null;
    let from = 'edit';
    if (typeof edit === 'function') apply(edit()); else from = restore(edit);
    $('#mix-body').hidden = false;
    changed(false);
    if (from !== 'browser') store();
    const n = song.found.packets.length, lines = [];
    if (from === 'browser') lines.push(line('このブラウザに残っていた編集内容を開きました'));
    if (n && from !== 'edit') {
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

  const projectParts = ({ parts }) => (parts.length === 1 && !parts[0].source ? [blank(parts[0].name, parts[0].duration ?? DEFAULT_SILENCE)] : parts);

  picked('#mix-file', async (file) => {
    if (await isProject(file)) {
      const p = await unpackProject(file);
      await open(() => build(projectParts(p)), p.edit);
    } else if (isMidi(await file.slice(0, 32).arrayBuffer())) {
      const { duration } = parseMidi(await file.arrayBuffer());
      const from = await open(() => build([blank(stem(file.name), duration + 2)]));
      if (!from || !(await merge.open(file))) return;
      // Edits kept from last time are not overwritten without being asked.
      const text = from === 'browser' ? 'このブラウザに残っていた編集内容を開きました。MIDI から入れ直すには、下の「この内容を入れる」を押してください'
        : `MIDI を読み込みました：${await merge.merge()}。光らせるトラックは下で選べます`;
      $('#mix-info').textContent = `${song.info}　${text}`;
    } else await open(() => build([{ name: file.name, source: file }]));
  });

  picked('#audio-file', async (file) => {
    if ((await isProject(file)) || isMidi(await file.slice(0, 32).arrayBuffer())) throw new Error('ここでは MP3 や WAV などの音源を選んでください');
    if (await open(() => build([{ name: file.name, source: file }]), whole()) === 'project') {
      const out = cues.filter((c) => c.t > song.duration).length;
      say(line('いまの指令に音源を合わせました。位置がずれるときは「細かい設定」の「指令を全部ずらす」で合わせてください'),
        ...(out ? [line(`${out} 件の指令は、曲の長さを超えています（一覧の赤い行）`, 'warn')] : []));
    }
  });

  $('#new-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const seconds = parseFloat($('#new-length').value) || DEFAULT_SILENCE;
    // Without audio, a new length keeps the work.
    const keep = song && !song.hasAudio && song.parts.length === 1;
    open(() => build([blank(keep ? song.name : '信号', seconds)]), keep ? toProject(state()) : undefined);
  });

  // ---- joining and repeating songs -----------------------------------------------------------
  // All of these rebuild the song from groups `{ parts, cues, bars }`: `cues` count from the start of
  // the group (null = whatever is known about the file), `bars` maps its parts to their bar settings.
  const round = (t) => Math.round(t * 1000) / 1000;

  /** The song as one group per part. */
  function groups() {
    return song.parts.map((p, i) => {
      const from = i ? song.starts[i] : -Infinity, to = i + 1 < song.parts.length ? song.starts[i + 1] : Infinity;
      const mine = cues.filter((c) => c.t >= from - 1e-6 && c.t < to - 1e-6);
      return { parts: [p], cues: mine.map((c) => ({ ...c, t: c.t - song.starts[i] })), bars: new Map([[p, bars.of(p)]]) };
    });
  }
  const pause = (id) => {
    const duration = Math.min(600, parseFloat($(id).value) || 0);
    return duration >= 0.01 ? [{ parts: [{ name: '無音', source: null, duration, gap: true }], cues: [], bars: new Map() }] : [];
  };

  /** Edits for a file that came without any: its own signals, what this browser remembers, or off. */
  function knownEdits(part, from, to) {
    const packets = song.found.packets.filter((p) => p.start >= from - 0.01 && p.start < to);
    if (packets.length) return { cues: cuesFromPackets(packets, packet_sec()).cues.map((c) => ({ ...c, t: c.t - from })) };
    let kept = null;
    try { kept = JSON.parse(localStorage.getItem(audioKey(part.name, to - from))); } catch (_) {}
    return kept ? { cues: usable(kept.cues), bars: kept.bars } : { cues: startOff([]) };
  }

  /** Returns whether it worked; tells the outcome in the joining panel. */
  async function rebuild(list, text) {
    const s = state(), info = $('#join-info');
    info.textContent = '曲を組み立てています…';
    const done = await open(() => build(list.flatMap((g) => g.parts)), () => {
      const all = [], settings = new Map();
      let i = 0;
      for (const g of list) {
        const from = song.starts[i], to = song.starts[i += g.parts.length];
        const e = g.cues ? g : knownEdits(g.parts[0], from, to);
        for (const c of e.cues) if (c.t <= to - from + 1e-6) all.push({ t: round(from + c.t), code: c.code });
        for (const p of g.parts) if (!settings.has(p)) settings.set(p, g.cues ? g.bars.get(p) : e.bars);
      }
      const b = song.sources.map((p) => settings.get(p) ?? null);
      return { ...s, cues: all, bars: b.length > 1 ? { mode: s.bars.mode, sources: b } : { ...b[0], mode: s.bars.mode } };
    });
    info.textContent = done ? text : $('#load-msg').textContent;
    return !!done;
  }

  $('#join-file').addEventListener('click', (e) => { e.target.value = ''; });
  $('#join-file').addEventListener('change', async (e) => {
    const files = [...e.target.files], base = song;
    if (!files.length) return;
    $('#join-info').textContent = '読み込み中…';
    try {
      const added = [];
      for (const file of files) {
        added.push(...pause('#join-gap'));
        if (await isProject(file)) {
          const p = await unpackProject(file), s = fromProject(p.edit), parts = projectParts(p), all = [...new Set(parts)];
          added.push({ parts, cues: usable(s.cues), bars: new Map(all.map((x, i) => [x, all.length > 1 ? s.bars?.sources?.[i] : s.bars])) });
        } else if (isMidi(await file.slice(0, 32).arrayBuffer())) {
          throw new Error(`${file.name} は MIDI です。先に「ファイルを開く」で開いてプロジェクトに保存し、それをつなげてください`);
        } else added.push({ parts: [{ name: file.name, source: file }], cues: null });
      }
      if (song !== base) return; // another song was opened meanwhile
      await rebuild([...groups(), ...added], `${files.length} 曲をうしろにつなげました`);
    } catch (err) {
      $('#join-info').textContent = `つなげられませんでした: ${err.message || err}`;
    }
  });

  $('#repeat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const times = Math.round(parseFloat($('#repeat-times').value)), which = $('#repeat-what').value, light = $('#repeat-light').value;
    if (!song || !(times >= 2 && times <= 50)) { $('#join-info').textContent = '回数は 2〜50 で指定してください'; return; }
    const list = groups(), at = which === 'all' ? 0 : Number(which), unit = which === 'all' ? list : [list[at]];
    const gap = pause('#repeat-gap');
    const seconds = song.starts[at + unit.length] - song.starts[at] + (gap[0]?.parts[0].duration ?? 0);
    if (song.duration + seconds * (times - 1) > MAX_JOINED) { $('#join-info').textContent = tooLong().message; return; }
    const again = unit.map((g, i) => ({ ...g, cues: light === 'same' ? g.cues : light === 'off' && !i ? startOff([]) : [] }));
    const copies = Array.from({ length: times - 1 }, () => [...gap, ...again]).flat();
    list.splice(at + unit.length, 0, ...copies);
    rebuild(list, `合計 ${times} 回にしました（2 回目以降のライト：${$('#repeat-light').selectedOptions[0].textContent}）`);
  });

  /** The parts of the song, to look at, reorder and remove. */
  function renderParts() {
    const button = (text, title, f, off) => {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = text; b.title = title; b.setAttribute('aria-label', title); b.disabled = off;
      b.addEventListener('click', f);
      return b;
    };
    const { parts, starts } = song, only = parts.length === 1;
    $('#join-list').replaceChildren(...parts.map((p, i) => {
      const li = document.createElement('li'), name = document.createElement('span');
      name.textContent = `${p.name}（開始 ${clock(starts[i])}、長さ ${clock(starts[i + 1] - starts[i])}）`;
      const swap = (d) => () => {
        const list = groups();
        [list[i], list[i + d]] = [list[i + d], list[i]];
        rebuild(list, '順番を入れ替えました（指令も一緒に動きます）');
      };
      li.append(name, button('移動', `${p.name} の先頭へ移動`, () => player.seek(starts[i])),
        button('↑', `${p.name} を前へ`, swap(-1), i === 0), button('↓', `${p.name} をうしろへ`, swap(1), i === parts.length - 1),
        button('×', `${p.name} を外す`, () => {
          if (confirm(`「${p.name}」と、そこに置いた指令を外しますか？`)) rebuild(groups().filter((_, k) => k !== i), '外しました');
        }, only));
      return li;
    }));
    const option = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; return o; };
    $('#repeat-what').replaceChildren(option('all', '全体'), ...(only ? [] : parts.map((p, i) => option(i, `${i + 1}. ${p.name}`))));
    $('#join-note').hidden = only;
  }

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
        const { mixer, found } = await build([{ name: file.name, source: file }]);
        mixer.free();
        if (!found.packets.length) throw new Error('この音源には信号が入っていません');
        const { cues: c, repeat } = cuesFromPackets(found.packets, packet_sec());
        return { cues: c, bars: null, mix: { repeat, latency: 0, offset: Math.round(found.tone_offset_db) } };
      } finally { $('#mix-info').textContent = info; }
    },
    async apply(d, { shift, replace, tempo }) {
      player.stop();
      const moved = d.cues.map((c) => ({ t: Math.round((c.t + shift) * 1000) / 1000, code: c.code }));
      const end = Math.max(0, ...moved.map((c) => c.t));
      if (!song.hasAudio && song.parts.length === 1 && end > song.duration) {
        const s = state(), old = song, next = await build([blank(song.name, end + 2)]); // nothing fixes the length yet
        if (song !== old) { next.mixer.free(); throw new Error('ほかの曲が開かれました'); }
        use(next);
        apply(s);
      }
      const fits = moved.filter((c) => c.t >= 0 && c.t <= song.duration);
      const known = new Set(replace ? [] : cues.map((c) => `${c.t}:${c.code}`));
      const fresh = fits.filter((c) => { const k = `${c.t}:${c.code}`; return !known.has(k) && known.add(k); });
      const s = state();
      let grid = s.bars;
      if (tempo && d.bars) {
        // The tempo belongs to the song in which the signals start.
        const part = Math.max(0, song.starts.slice(0, -1).findLastIndex((t) => t <= shift + 1e-6));
        const own = { ...d.bars, offset: round((d.bars.offset ?? 0) + shift - song.starts[part]) };
        grid = s.bars.sources ? { ...s.bars, sources: s.bars.sources.map((b, i) => (song.sources[i] === song.parts[part] ? own : b)) } : { ...own, mode: s.bars.mode };
      }
      apply({
        ...s,
        ...(replace && d.mix ? { offset: d.mix.offset, repeat: d.mix.repeat, latency: d.mix.latency } : {}),
        cues: replace ? (d.midi ? startOff(fresh) : fresh) : [...cues, ...fresh],
        bars: grid,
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
    ...(song.hasAudio || song.parts.length > 1 ? {} : { duration: song.duration }),
  });
  /** The edits, for use with one audio file in place of all parts. */
  const whole = () => { const s = state(); return toProject({ ...s, bars: s.bars.sources ? { mode: s.bars.mode } : s.bars }); };
  const fromProject = (p) => ({
    cues: (p.cues ?? []).map((c) => ({ t: c.time, code: c.code })),
    offset: p.mix?.toneOffsetDb, repeat: p.mix?.repeat, latency: p.mix?.latencySec, bits: p.mix?.wavBits, bars: p.bars,
  });

  const usable = (list) => (list ?? []).filter((c) => Number.isFinite(c.t) && byCode.has(c.code)).map((c) => ({ t: c.t, code: c.code }));
  // The light is off until the first command. New songs say so with a command at the start, which
  // gives way (in `changed`) to any command too close to send both.
  const START = Math.ceil(packet_sec() * 100) / 100;
  const startOff = (list) => [{ t: START, code: OFF_CODE }, ...list];
  const isStartOff = (c, from = 0) => Math.abs(c.t - from - START) < 0.002 && c.code === OFF_CODE;

  function apply(s) {
    cues = usable(s.cues);
    $('#mix-offset').value = s.offset ?? 0;
    $('#mix-repeat').value = s.repeat ?? 2;
    $('#mix-latency').value = Math.round((s.latency ?? 0) * 1e6) / 1000;
    $('#mix-bits').value = s.bits === 16 ? '16' : '24';
    bars.load(song, s.bars);
    renderParts();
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
    renderParts();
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

  // ---- cues ----------------------------------------------------------------------------------
  function changed(save = true) {
    cues.sort((a, b) => a.t - b.t);
    for (const from of song.starts.slice(0, -1)) {
      const start = cues.findIndex((c) => isStartOff(c, from));
      if (start >= 0 && cues.some((c, i) => i !== start && c.t >= from && c.t - from - START < MIN_PERIOD)) cues.splice(start, 1);
    }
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

  function renderCues() {
    const problem = (i) => {
      if (plan.dropped.includes(i)) return '送れません：前の指令から1.08秒以上あけるか、曲の範囲内に置いてください';
      if (plan.late.includes(i) && !isStartOff(cues[i])) return '曲の先頭に近いため、指定より遅れて光ります';
      return '';
    };
    $('#mix-cues').replaceChildren(...cues.map((c, i) => {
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
      const recolor = btn('', `色を変える（${label(c.code)}）`, () => openRecolor(c));
      recolor.className = 'recolor';
      recolor.append(swatch(k.colors));
      td(recolor);
      const msg = problem(i);
      td(`${label(c.code)} ${c.code}${msg ? `　${msg}` : ''}`);
      td(btn('移動', 'この1.5秒前へ移動', () => player.seek(c.t - 1.5)), btn('×', 'この指令を消す', () => { cues.splice(cues.indexOf(c), 1); changed(); }));
      tr.classList.toggle('bad', !!msg);
      return tr;
    }));
  }

  const palette = (pick) => table.named.filter((x, i, a) => a.findIndex((y) => y.code === x.code) === i).map((n) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cmd'; b.dataset.code = n.code;
    const name = document.createElement('span'); name.className = 'name'; name.textContent = n.name;
    b.append(swatch(n.colors), name);
    b.addEventListener('click', () => pick(n.code));
    return b;
  });
  $('#mix-palette').append(...palette(add));

  // Changing the colour of a command that is already placed; its time stays as it is.
  let recoloring = null; // the command the dialog is open for
  function openRecolor(c) {
    recoloring = c;
    $('#recolor-title').textContent = `${c.t.toFixed(2)} 秒の色を変える`;
    $('#recolor-code').value = c.code;
    $('#recolor-msg').textContent = '';
    for (const b of $('#recolor-palette').children) {
      if (b.dataset.code === c.code) b.setAttribute('aria-current', 'true'); else b.removeAttribute('aria-current');
    }
    $('#recolor').showModal();
  }
  function recolorTo(code) {
    const c = recoloring;
    $('#recolor').close();
    if (!cues.includes(c) || c.code === code) return;
    c.code = code;
    changed();
    // The list was rebuilt: put the focus back on the same command.
    $('#mix-cues').children[cues.indexOf(c)]?.querySelector('.recolor').focus({ preventScroll: true });
  }
  $('#recolor-palette').append(...palette(recolorTo));
  $('#recolor-form').addEventListener('submit', (e) => {
    e.preventDefault();
    try { recolorTo(normalize($('#recolor-code').value)); } catch (err) { $('#recolor-msg').textContent = String(err.message || err); }
  });
  $('#recolor-cancel').addEventListener('click', () => $('#recolor').close());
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
    const s = state(), at = (t) => round(t + by), moved = (b) => ({ ...b, offset: at(b.offset) });
    apply({ ...s, cues: cues.map((c) => ({ ...c, t: at(c.t) })), bars: s.bars.sources ? { ...s.bars, sources: s.bars.sources.map(moved) } : moved(s.bars) });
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
      out.push(line(song.hasAudio ? `音楽 ${r.music_db} dBFS、信号 ${r.tone_db} dBFS（どちらも RMS）` : `信号 ${r.tone_db} dBFS（RMS）。音源がないので、信号だけの音になります`));
      if (song.hasAudio) out.push(line(cleared ? `${cleared} 個の前後だけ、音楽の 18.25〜19.75 kHz を取り除きました（信号と重なるため）` : '音楽の高音域は削っていません'));
      if (bad.length) out.push(line(`読み取れなかった信号: ${bad.map((p) => clock(p.start)).join('、')}。「信号の強さ」を上げてください`, 'warn'));
    }
    if (song.hasAudio) out.push(line(r.gain_db < 0 ? `音割れを防ぐため、曲全体を一律 ${r.gain_db} dB 下げました（圧縮はしていません）` : '音量は変えていません'));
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
  $('#mix-bits').addEventListener('change', store);
  $('#mix-project').addEventListener('click', guarded($('#mix-project'), async () => {
    const s = song;
    download(await packProject(s.name, s.parts, toProject(state())), `${s.base}.miragift`);
  }));
  $('#mix-signals').addEventListener('click', guarded($('#mix-signals'), async () => {
    const s = song;
    // The same parts, silent; equal parts stay equal.
    const silent = new Map(s.sources.map((p) => { const i = s.parts.indexOf(p); return [p, { ...p, source: null, duration: s.starts[i + 1] - s.starts[i] }]; }));
    const edit = { ...toProject(state()), ...(s.parts.length === 1 ? { duration: s.duration } : {}) };
    download(await packProject(s.base, s.parts.map((p) => silent.get(p)), edit), `${s.base}${s.hasAudio ? '-信号' : ''}.miragift`);
  }));
  $('#mix-save').addEventListener('click', guarded($('#mix-save'), async () => {
    const s = song;
    await ensureRendered();
    download(new Blob([s.mixer.wav(parseInt($('#mix-bits').value, 10))], { type: 'audio/wav' }), `${s.base}-miragift.wav`);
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
    // Where one song ends and the next begins.
    g.fillStyle = css.getPropertyValue('--fg');
    for (const s of song.starts.slice(1, -1)) if (s >= a && s <= a + w) g.fillRect(x(s) - 1, 0, 2, H);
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
