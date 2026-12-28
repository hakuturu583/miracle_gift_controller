// Standard MIDI File reader: tempo, time signatures and note starts.

/** Seconds from the start for quarter-note position `q`. `tempos` is `[{ q, bpm }]`, sorted, from q = 0. */
export function timeAt(tempos, q) {
  let t = 0;
  for (let i = 0; i < tempos.length; i++) {
    const next = tempos[i + 1]?.q ?? Infinity;
    t += ((Math.min(q, next) - tempos[i].q) * 60) / tempos[i].bpm;
    if (q <= next) break;
  }
  return t;
}

/** Where the MIDI data starts: 0, or 20 inside a RIFF wrapper (.rmi); -1 when it is something else. */
function midiStart(buffer) {
  const v = new DataView(buffer), at = (o) => (o + 4 <= buffer.byteLength ? v.getUint32(o) : 0);
  if (at(0) === 0x4d546864) return 0; // 'MThd'
  return at(0) === 0x52494646 && at(8) === 0x524d4944 && at(20) === 0x4d546864 ? 20 : -1; // 'RIFF', 'RMID'
}
export const isMidi = (buffer) => midiStart(buffer) >= 0;

function text(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch (_) { return new TextDecoder('shift_jis').decode(bytes); }
}

/**
 * Returns `{ tempoMap, duration, tracks, damaged }`. A damaged file is read as far as possible.
 * `tempoMap` is `{ tempos: [{ q, bpm }], meters: [{ q, num, den }] }` (bpm counts quarter notes), or
 * null for files timed in seconds. Each track is one channel of one MIDI track with at least one
 * note: `{ name, channel, program, notes: [{ t, length, note }] }`, sorted by time; `program` is
 * the first instrument chosen (0-127), or null.
 */
export function parseMidi(file) {
  const buffer = file.slice(Math.max(0, midiStart(file)));
  if (buffer.byteLength < 14) throw new Error('MIDI ファイルが途中で切れています');
  const v = new DataView(buffer), bytes = new Uint8Array(buffer);
  const format = v.getUint16(8), division = v.getUint16(12);
  if (format > 1) throw new Error('この種類の MIDI（フォーマット 2）には対応していません');
  const smpte = division & 0x8000;
  const perSecond = smpte ? (256 - (division >> 8)) * (division & 255) : 0;
  if (!division || (smpte && !perSecond)) throw new Error('MIDI ファイルが壊れています');

  const tempos = [], meters = [], tracks = [];
  const programs = new Map(); // channel -> first program in any track
  let last = 0, damaged = false;
  for (let o = 8 + v.getUint32(4), index = 0; o + 8 <= bytes.length;) {
    const start = o + 8, next = start + v.getUint32(o + 4), end = Math.min(next, bytes.length);
    const isTrack = v.getUint32(o) === 0x4d54726b; // 'MTrk'
    o = next;
    if (!isTrack) continue;
    if (next > end) damaged = true;
    index++;
    let p = start, tick = 0, running = 0, name = '';
    const channels = new Map(), own = new Map(), held = new Map();
    const byte = () => { if (p >= end) throw new RangeError(); return bytes[p++]; };
    const varLen = () => { let n = 0, b; do { b = byte(); n = n * 128 + (b & 127); } while (b & 128); return n; };
    const event = () => { // returns false at the end of the track
      tick += varLen();
      // Meta and SysEx events should end running status, but many files carry on after them.
      const status = bytes[p] & 128 ? byte() : running;
      if (status === 0xff) {
        const type = byte(), len = varLen(), d = bytes.subarray(p, p + len);
        p += len;
        if (type === 0x2f) return false;
        if (type === 0x03 && !name) name = text(d);
        if (type === 0x51 && len === 3) tempos.push({ tick, bpm: 6e7 / Math.max(1, (d[0] << 16) | (d[1] << 8) | d[2]) });
        if (type === 0x58 && len >= 2 && d[0]) meters.push({ tick, num: d[0], den: 2 ** d[1] });
      } else if (status === 0xf0 || status === 0xf7) {
        const len = varLen(); // moves p
        p += len;
      } else if (status >= 0x80 && status < 0xf0) {
        running = status;
        const a = byte(), kind = status >> 4;
        const b = kind === 0xc || kind === 0xd ? 0 : byte();
        const ch = status & 15, key = ch * 128 + (a & 127);
        if (kind === 0xc) {
          if (!own.has(ch)) own.set(ch, a & 127);
          if (!programs.has(ch)) programs.set(ch, a & 127);
        }
        if (kind === 8 || kind === 9) {
          // A note lasts until its note-off, or until it is struck again.
          if (held.has(key)) held.get(key).end = tick;
          held.delete(key);
        }
        if (kind === 9 && b > 0) {
          if (!channels.has(ch)) channels.set(ch, []);
          const n = { tick, end: null, note: a & 127 };
          held.set(key, n);
          channels.get(ch).push(n);
        }
      } else throw new RangeError();
      return true;
    };
    try { while (p < end && event()); } catch (err) {
      if (!(err instanceof RangeError)) throw err;
      damaged = true;
    }
    last = Math.max(last, tick);
    for (const n of held.values()) n.end = tick;
    for (const [ch, notes] of channels) tracks.push({ name: name || `トラック ${index}`, channel: ch + 1, program: own.get(ch) ?? null, notes });
  }

  // Of several events at one position the last one counts; before the first one, MIDI's defaults.
  const clean = (events, first) => {
    const out = [{ q: 0, ...first }];
    for (const { tick, ...e } of events.sort((a, b) => a.tick - b.tick)) {
      const q = tick / division;
      if (q === out.at(-1).q) out.pop();
      out.push({ q, ...e });
    }
    return out;
  };
  const tempoMap = smpte ? null : { tempos: clean(tempos, { bpm: 120 }), meters: clean(meters, { num: 4, den: 4 }) };
  const seconds = (tick) => (smpte ? tick / perSecond : timeAt(tempoMap.tempos, tick / division));
  for (const t of tracks) {
    t.program ??= programs.get(t.channel - 1) ?? null;
    t.notes = t.notes.map((n) => ({ t: seconds(n.tick), length: seconds(n.end) - seconds(n.tick), note: n.note }));
  }
  return { tempoMap, duration: seconds(last), tracks, damaged };
}

const NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const noteName = (n) => `${NAMES[n % 12]}${Math.floor(n / 12) - 1}`;
