// node tools/midi_test.mjs — MIDI reader and bar splitting. Also provides a sample for editor_smoke.
import assert from 'node:assert/strict';
import { isMidi, parseMidi, timeAt } from '../web/midi.js';
import { splitBars } from '../web/bars.js';
import { byMelody } from '../web/melody.js';
import { barsFromTempoMap } from '../web/merge.js';

const u32 = (n) => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255];
const vlq = (n) => { const o = [n & 127]; while ((n >>= 7)) o.unshift((n & 127) | 128); return o; };
const track = (...events) => { const d = [...events.flat(), 0, 0xff, 0x2f, 0]; return [0x4d, 0x54, 0x72, 0x6b, ...u32(d.length), ...d]; };
const name = (s) => { const b = [...new TextEncoder().encode(s)]; return [0, 0xff, 3, b.length, ...b]; };
const file = (division, ...tracks) => Buffer.from([0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, division >> 8, division & 255, ...tracks.flat()]);

/** 480 ticks; 120 BPM 4/4, from beat 12 60 BPM 3/4. A melody, and a track with notes 98, 1, 96 at 2, 4, 7 s. */
export function sampleMidi() {
  return file(480,
    track(name('melody'), [0, 0xff, 0x51, 3, 0x07, 0xa1, 0x20], [0, 0xff, 0x58, 4, 4, 2, 24, 8],
      [0, 0x90, 60, 90], [...vlq(480), 60, 0], // running status; velocity 0 ends the note
      [...vlq(480 * 11), 0xff, 0x51, 3, 0x0f, 0x42, 0x40], [0, 0xff, 0x58, 4, 3, 2, 24, 8]),
    track(name('色'), [...vlq(480 * 4), 0x91, 98, 90], [...vlq(480), 0x81, 98, 0], [...vlq(480 * 3), 0x91, 1, 90],
      [0, 0xf0, 2, 1, 0xf7], [...vlq(480 * 5), 0x91, 96, 1]));
}

const toBuffer = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
const m = parseMidi(toBuffer(sampleMidi()));
assert.deepEqual(m.tracks.map((t) => [t.name, t.channel, t.notes.map(({ t: at, note }) => ({ t: at, note }))]), [
  ['melody', 1, [{ t: 0, note: 60 }]],
  ['色', 2, [{ t: 2, note: 98 }, { t: 4, note: 1 }, { t: 7, note: 96 }]],
]);
assert.equal(timeAt(m.tempoMap.tempos, 14), 8);
const map = barsFromTempoMap(m.tempoMap);
assert.ok(map.tempoMap);
const heads = splitBars({ ...map, offset: 1 }, 14, 48000).map((b) => [b.n, b.from, b.to, b.beats.length]);
assert.deepEqual(heads, [[0, 0, 1, 4], [1, 1, 3, 4], [2, 3, 5, 4], [3, 5, 7, 4], [4, 7, 10, 3], [5, 10, 13, 3], [6, 13, 14, 3]]);
// 6/8 at 120 quarter notes: six beats at 240. A steady file becomes plain numbers.
const six = parseMidi(toBuffer(file(96, track([0, 0xff, 0x58, 4, 6, 3, 24, 8], [0, 0x90, 5, 1]))));
assert.deepEqual(barsFromTempoMap(six.tempoMap), { bpm: 240, beats: 6, offset: 0 });
// Negative start: bar 1 lies (partly) before the song.
assert.deepEqual(splitBars({ bpm: 120, beats: 4, offset: -3 }, 5, 48000).map((b) => [b.n, b.from, b.to]), [[2, 0, 1], [3, 1, 3], [4, 3, 5]]);
// Timed in seconds (25 fps, 40 per frame): notes, but no bars.
const smpte = parseMidi(toBuffer(file(0xe728, track([...vlq(1500), 0x90, 7, 1]))));
assert.deepEqual([smpte.tempoMap, smpte.tracks[0].notes[0].t], [null, 1.5]);
// Damaged: the readable part is kept. Running status across a meta event, and the RIFF wrapper.
const cut = parseMidi(toBuffer(sampleMidi().subarray(0, -20)));
assert.deepEqual([cut.damaged, m.damaged, cut.tracks[0].notes.length], [true, false, 1]);
const loose = file(480, track([0, 0x90, 60, 1], [0, 0xff, 1, 1, 65], [...vlq(480), 61, 1]));
const riff = Buffer.concat([Buffer.from('RIFF\0\0\0\0RMIDdata\0\0\0\0', 'latin1'), loose]);
for (const f of [loose, riff]) assert.deepEqual(parseMidi(toBuffer(f)).tracks[0].notes.map((n) => [n.t, n.note]), [[0, 60], [0.5, 61]]);
assert.ok(isMidi(toBuffer(riff)) && !isMidi(toBuffer(Buffer.from('RIFF\0\0\0\0WAVEfmt '))));
// Lengths: ended by velocity 0, by note-off, and by the end of the track.
assert.deepEqual(m.tracks.map((t) => t.notes.map((n) => n.length)), [[0.5], [0.5, 3, 0]]);

// Melody guess: a tune against chords, a bass line and drums, none of them named.
const notes = (list) => list.map(([t, note, length = 0.4]) => ({ t, note, length }));
const seq = (n, f) => notes(Array.from({ length: n }, (_, i) => f(i)).flat());
const tune = [72, 74, 76, 79, 77, 76, 74, 71, 69, 72, 81, 79];
const band = [
  { name: 'トラック 1', channel: 10, program: null, notes: seq(400, (i) => [[i * 0.25, 36 + (i % 3) * 2, 0.05]]) },
  { name: 'トラック 2', channel: 1, program: 0, notes: seq(50, (i) => [60, 64, 67].map((p) => [i * 2, p + (i % 4), 1.9])) },
  { name: 'トラック 3', channel: 2, program: 33, notes: seq(100, (i) => [[i, 36 + (i % 5), 0.9]]) },
  { name: 'トラック 4', channel: 3, program: 73, notes: seq(150, (i) => [[i * 0.6, tune[(i * 5) % 12]]]) },
];
assert.equal(byMelody({ tracks: band, duration: 100 })[0].channel, 3);
assert.equal(byMelody({ tracks: band, duration: 100 }).at(-1).channel, 10);
assert.equal(byMelody({ tracks: band.map((t) => (t.channel === 1 ? { ...t, name: '主旋律' } : t)), duration: 100 })[0].channel, 1);
console.log('midi ok');
