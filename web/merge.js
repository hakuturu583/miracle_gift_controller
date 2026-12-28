// "Lay signals over the song": reads signal data made elsewhere (a signals file, a project, a MIDI
// file, or audio that carries signals) and merges it into the commands being edited.
import { createListener } from './listen.js';
import { byMelody, instrument } from './melody.js';
import { isMidi, noteName, parseMidi } from './midi.js';

const MIN_PERIOD = 1.08; // MIN_PERIOD_SEC in mix.rs: the light needs this long per command (s)

const $ = (s) => document.querySelector(s);

/** `bars` settings for a MIDI tempo map: plain numbers when nothing changes, else the map itself. */
export function barsFromTempoMap(map) {
  if (!map) return null;
  const { tempos: [t], meters: [m] } = map, bpm = Math.round(((t.bpm * m.den) / 4) * 1000) / 1000;
  const steady = map.tempos.every((x) => Math.abs(x.bpm - t.bpm) < 0.01) && map.meters.every((x) => x.num === m.num && x.den === m.den);
  if (steady && bpm >= 20 && bpm <= 400 && m.num <= 16) return { bpm, beats: m.num, offset: 0 };
  return { bpm: null, beats: m.num, offset: 0, tempoMap: map };
}

/**
 * `read(file)` returns `{ cues, bars, mix }` for anything but MIDI. `apply(data, { shift, replace,
 * tempo })` merges and returns a message. `beforeListen` runs before a track is played;
 * `untouched()` tells whether the commands are still as the last merge left them.
 */
export function setupMerge({ table, offCode, read, apply, beforeListen, untouched }) {
  const byId = new Map(table.all.map((k) => [k.id, k]));
  let data = null; // { name, cues, bars, mix } or { name, midi, bars }
  let token = 0;
  let done = false; // `data` has been merged
  let codes = new Map(); // MIDI note -> command, '' = ignore

  const listener = createListener(() => {
    $('#merge-tracks').querySelectorAll('button').forEach((b, i) => {
      const on = listener.track === data?.midi?.tracks[i];
      b.textContent = on ? '■ 停止' : '▶ 試聴';
      b.classList.toggle('on', on);
    });
  });

  const checked = () => [...$('#merge-tracks').querySelectorAll('input:checked')].map((i) => data.midi.tracks[i.value]);
  /** Commands for the chosen notes. Notes too close to the one before cannot be sent: left out. */
  function midiCues() {
    const notes = checked().flatMap((t) => t.notes).filter((n) => codes.get(n.note)).sort((a, b) => a.t - b.t);
    const cues = [];
    for (const n of notes) {
      const t = Math.round(n.t * 1000) / 1000;
      if (!cues.length || t - cues.at(-1).t >= MIN_PERIOD - 1e-9) cues.push({ t, code: codes.get(n.note) });
    }
    return { cues, skipped: notes.length - cues.length };
  }

  function options() {
    const used = new Set();
    const opt = (value, text) => { const o = document.createElement('option'); o.value = value; o.textContent = text; return o; };
    const list = [opt('', '無視する')];
    for (const n of table.named) if (!used.has(n.code)) { used.add(n.code); list.push(opt(n.code, n.name)); }
    for (const k of [...table.all].sort((a, b) => a.id - b.id)) {
      if (!used.has(k.code)) list.push(opt(k.code, `#${k.id}${k.strawberry ? ' 🍓' : ''}${k.colors.length ? '' : '（効果不明）'} ${k.code}`));
    }
    return list;
  }

  function renderNotes() {
    const count = new Map();
    for (const t of checked()) for (const n of t.notes) count.set(n.note, (count.get(n.note) ?? 0) + 1);
    const template = document.createElement('select');
    template.append(...options());
    $('#merge-notes').replaceChildren(...[...count].sort((a, b) => a[0] - b[0]).map(([note, times]) => {
      // Note numbers and reference IDs both run from 0 to 127. Codes without a known effect: off.
      if (!codes.has(note)) codes.set(note, byId.get(note).colors.length ? byId.get(note).code : offCode);
      const l = document.createElement('label'), s = template.cloneNode(true);
      s.value = codes.get(note);
      s.addEventListener('change', () => { codes.set(note, s.value); update(); });
      l.append(`${note}（${noteName(note)}）× ${times} `, s);
      return l;
    }));
    summary();
  }

  const skippedText = (n) => (n ? `（ほかの ${n} 音は、前の指令から 1.08 秒たっていないため省きます）` : '');

  function summary() {
    const { cues, skipped } = data.midi ? midiCues() : { cues: data.cues, skipped: 0 }, n = cues.length;
    $('#merge-apply').disabled = !n && !data.bars;
    $('#merge-info').textContent = `${data.name}　指令 ${n} 件${skippedText(skipped)}`
      + (!data.midi ? '' : !data.midi.tracks.length ? '。この MIDI には音符が入っていません' : !checked().length ? '。指令にするトラックを選んでください' : '')
      + (data.midi?.damaged ? '。ファイルの一部が壊れているため、読めたところまで使います' : '')
      + (n ? '。まだ入れていません。「この内容を入れる」を押すと入ります' : '');
  }

  /** After a change of track or colour: merge again right away, unless that would undo edits. */
  function update() {
    if (done && checked().length && $('#merge-how').value === 'replace' && untouched()) merge(); else summary();
  }

  function show(d) {
    listener.stop();
    done = false;
    $('#merge').open = true;
    data = d;
    codes = new Map();
    $('#merge-midi').hidden = !d.midi;
    $('#merge-shift').value = 0;
    $('#merge-tempo').checked = !!d.bars;
    $('#merge-tempo').disabled = !d.bars;
    $('#merge-form').hidden = false;
    if (!d.midi) { summary(); return; }
    const tracks = d.midi.tracks;
    // Tracks named for the light, else the likeliest melody.
    const named = tracks.map((t) => /miragift|light|signal|ライト|信号|ミラギフ/i.test(t.name));
    $('#merge-tracks').replaceChildren(...tracks.map((t, i) => {
      const row = document.createElement('div'), l = document.createElement('label'), c = document.createElement('input'), play = document.createElement('button');
      c.type = 'checkbox'; c.value = i; c.checked = named.includes(true) ? named[i] : i === 0;
      c.addEventListener('change', () => { renderNotes(); update(); });
      const pitches = t.notes.map((n) => n.note), lo = pitches.reduce((a, b) => Math.min(a, b)), hi = pitches.reduce((a, b) => Math.max(a, b));
      const facts = [`ch ${t.channel}`, instrument(t), `${t.notes.length} 音`, t.channel === 10 ? '' : `${noteName(lo)}〜${noteName(hi)}`];
      l.append(c, ` ${i === 0 && tracks.length > 1 ? '★ ' : ''}${t.name}（${facts.filter(Boolean).join('、')}）`);
      play.type = 'button'; play.textContent = '▶ 試聴'; play.setAttribute('aria-label', `${t.name} を試聴・停止`);
      play.addEventListener('click', () => {
        if (listener.track === t) { listener.stop(); return; }
        beforeListen();
        listener.start(t);
      });
      row.append(play, l);
      return row;
    }));
    renderNotes();
  }

  async function merge() {
    const { cues, skipped } = data.midi ? midiCues() : { cues: data.cues, skipped: 0 };
    const from = data;
    const text = (await apply({ ...data, cues }, {
      shift: parseFloat($('#merge-shift').value) || 0,
      replace: $('#merge-how').value === 'replace',
      tempo: $('#merge-tempo').checked,
    })) + skippedText(skipped);
    if (from !== data) return text;
    $('#merge-info').textContent = text;
    done = true;
    return text;
  }

  /** Reads the file and shows the options. Returns whether that worked. */
  async function open(file) {
    const my = ++token;
    $('#merge-form').hidden = true;
    $('#merge-info').textContent = '読み込み中…';
    try {
      const bytes = await file.arrayBuffer();
      const midi = isMidi(bytes) ? parseMidi(bytes) : null;
      if (midi) midi.tracks = byMelody(midi);
      const d = midi ? { midi, bars: barsFromTempoMap(midi.tempoMap) } : await read(file);
      if (my !== token) return false;
      show({ name: file.name, ...d });
      return true;
    } catch (err) {
      if (my === token) $('#merge-info').textContent = `読み込めませんでした: ${err.message || err}`;
      return false;
    }
  }

  $('#merge-file').addEventListener('change', (e) => { if (e.target.files[0]) open(e.target.files[0]); });
  $('#merge-apply').addEventListener('click', merge);

  $('#merge-file').addEventListener('click', (e) => { e.target.value = ''; }); // the same file can be chosen again

  return {
    open,
    merge,
    stopListening: listener.stop,
    reset() { token++; listener.stop(); data = null; $('#merge-file').value = ''; $('#merge-form').hidden = true; $('#merge-info').textContent = ''; },
  };
}
