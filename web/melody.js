// Which track of a MIDI file is the melody? A guess from names, instruments and the notes.

const FAMILIES = ['ピアノ', '鉄琴・ベル', 'オルガン', 'ギター', 'ベース', '弦楽器', 'ストリングス・コーラス', '金管', 'サックス・木管', '笛',
  'シンセリード', 'シンセパッド', 'シンセ効果音', '民族楽器', '打楽器', '効果音'];
const DRUMS = 10; // General MIDI drum channel

/** Instrument family of a track, or '' when the file does not say. */
export const instrument = (t) => (t.channel === DRUMS ? 'ドラム' : FAMILIES[t.program >> 3] ?? '');

/** Higher = more like a melody. `duration` is the length of the song (s). */
export function melodyScore(track, duration) {
  const { name, channel, program, notes } = track;
  let score = 0;
  if (/melod|vocal|\bvo(x|ice)?\b|\blead\b|sing|メロ|主旋律|ボーカル|ヴォーカル|歌/i.test(name)) score += 4;
  if (/bass|drum|perc|\bpad\b|chord|back|harmon|\bcho|ベース|ドラム|伴奏|和音|コード|ハモ|コーラス/i.test(name)) score -= 3;
  if (channel === DRUMS) return score - 20;
  if (program >= 32 && program < 40) score -= 3; // bass
  if (program >= 88 && program < 104) score -= 1.5; // pads, effects
  if (program >= 112) score -= 6; // percussion, sound effects

  // One note at a time (a little overlap is legato).
  let single = 0, end = -1, sounding = 0;
  notes.forEach((n, i) => {
    const chord = notes[i + 1]?.t - n.t < 0.03 || n.t - notes[i - 1]?.t < 0.03 || n.t < end - Math.max(0.1, n.length * 0.5);
    if (!chord) single++;
    sounding += Math.max(0, n.t + n.length - Math.max(end, n.t));
    end = Math.max(end, n.t + n.length);
  });
  score += 3 * (single / notes.length);
  // In the range of a voice or a lead instrument, neither high nor low.
  const mean = notes.reduce((a, n) => a + n.note, 0) / notes.length;
  score += 2.5 * Math.exp(-(((mean - 72) / 11) ** 2));
  // Present for much of the song, with a tune rather than a few repeated notes.
  score += 1.5 * Math.min(1, sounding / Math.max(1, duration) / 0.4);
  score += 1.5 * Math.min(1, new Set(notes.map((n) => n.note)).size / 10);
  score += Math.min(1, notes.reduce((a, n, i) => a + (i > 0 && n.note !== notes[i - 1].note), 0) / notes.length / 0.7);
  if (notes.length < 16) score -= 2;
  return score;
}

/** The tracks, most melody-like first. */
export function byMelody({ tracks, duration }) {
  const scored = tracks.map((track) => ({ track, score: melodyScore(track, duration) }));
  return scored.sort((a, b) => b.score - a.score).map((x) => x.track);
}
