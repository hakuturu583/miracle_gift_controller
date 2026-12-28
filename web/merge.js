// "Lay signals over the song": reads signal data made elsewhere (a signals file, a project, a MIDI
// file, or audio that carries signals) and merges it into the commands being edited.
import { isMidi, noteName, parseMidi } from './midi.js';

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
 * tempo })` merges and returns a message.
 */
export function setupMerge({ table, label, offCode, read, apply }) {
  const byId = new Map(table.all.map((k) => [k.id, k]));
  let data = null; // { name, cues, bars, mix } or { name, midi, bars }
  let token = 0;
  let codes = new Map(); // MIDI note -> command, '' = ignore

  const checked = () => [...$('#merge-tracks').querySelectorAll('input:checked')].map((i) => data.midi.tracks[i.value]);
  const midiCues = () => checked()
    .flatMap((t) => t.notes)
    .filter((n) => codes.get(n.note))
    .map((n) => ({ t: Math.round(n.t * 1000) / 1000, code: codes.get(n.note) }));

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
      s.addEventListener('change', () => { codes.set(note, s.value); summary(); });
      l.append(`${note}（${noteName(note)}）× ${times} `, s);
      return l;
    }));
    summary();
  }

  function summary() {
    const n = data.midi ? midiCues().length : data.cues.length;
    $('#merge-apply').disabled = !n && !data.bars;
    $('#merge-info').textContent = `${data.name}　指令 ${n} 件${data.midi && !checked().length ? '。指令にするトラックを選んでください' : ''}`;
  }

  function show(d) {
    data = d;
    codes = new Map();
    $('#merge-midi').hidden = !d.midi;
    $('#merge-shift').value = 0;
    $('#merge-tempo').checked = !!d.bars;
    $('#merge-tempo').disabled = !d.bars;
    $('#merge-form').hidden = false;
    if (!d.midi) { summary(); return; }
    const tracks = d.midi.tracks;
    const named = tracks.map((t) => /miragift|light|signal|ライト|信号|ミラギフ/i.test(t.name));
    $('#merge-tracks').replaceChildren(...tracks.map((t, i) => {
      const l = document.createElement('label'), c = document.createElement('input');
      c.type = 'checkbox'; c.value = i; c.checked = tracks.length === 1 || named[i];
      c.addEventListener('change', renderNotes);
      l.append(c, ` ${t.name}（ch ${t.channel}、${t.notes.length} 音）`);
      return l;
    }));
    renderNotes();
  }

  /** Reads the file and shows the options. */
  async function open(file) {
    const my = ++token;
    $('#merge-form').hidden = true;
    $('#merge-info').textContent = '読み込み中…';
    try {
      const bytes = await file.arrayBuffer();
      const midi = isMidi(bytes) ? parseMidi(bytes) : null;
      const d = midi ? { midi, bars: barsFromTempoMap(midi.tempoMap) } : await read(file);
      if (my === token) show({ name: file.name, ...d });
    } catch (err) {
      if (my === token) $('#merge-info').textContent = `読み込めませんでした: ${err.message || err}`;
    }
  }

  $('#merge-file').addEventListener('change', (e) => { if (e.target.files[0]) open(e.target.files[0]); });
  $('#merge-apply').addEventListener('click', () => {
    const cues = data.midi ? midiCues() : data.cues;
    $('#merge-info').textContent = apply({ ...data, cues }, {
      shift: parseFloat($('#merge-shift').value) || 0,
      replace: $('#merge-how').value === 'replace',
      tempo: $('#merge-tempo').checked,
    });
  });

  return {
    open,
    reset() { token++; data = null; $('#merge-file').value = ''; $('#merge-form').hidden = true; $('#merge-info').textContent = ''; },
  };
}
