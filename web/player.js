// Audio decoding and playback for the editor.

/** Sample rate from the file header (MP3, WAV, FLAC), or null when it cannot be told. */
export function headerRate(bytes) {
  const v = new DataView(bytes);
  const tag = (o) => (o + 4 <= v.byteLength ? String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3)) : '');
  if (tag(0) === 'fLaC' && v.byteLength > 22) return (v.getUint16(18) << 4) | (v.getUint8(20) >> 4);
  if (tag(0) === 'RIFF') {
    for (let o = 12; o + 16 <= v.byteLength; o += 8 + v.getUint32(o + 4, true) + (v.getUint32(o + 4, true) & 1)) {
      if (tag(o) === 'fmt ') return v.getUint32(o + 12, true);
    }
    return null;
  }
  if (tag(4) === 'ftyp' || tag(0) === 'OggS') return null;
  // MP3: skip ID3v2, then need two frame headers in a row so that stray bytes don't match.
  let o = 0;
  if (tag(0).startsWith('ID3') && v.byteLength > 10) {
    o = 10 + ((v.getUint8(6) << 21) | (v.getUint8(7) << 14) | (v.getUint8(8) << 7) | v.getUint8(9));
  }
  const frame = (p) => {
    if (p + 4 > v.byteLength) return null;
    const h = v.getUint32(p);
    const ver = (h >>> 19) & 3, layer = (h >>> 17) & 3, br = (h >>> 12) & 15, sr = (h >>> 10) & 3;
    if (h >>> 21 !== 0x7ff || ver === 1 || layer !== 1 || br === 0 || br === 15 || sr === 3) return null;
    const rate = [44100, 48000, 32000][sr] / { 3: 1, 2: 2, 0: 4 }[ver];
    const kbps = (ver === 3 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
      : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160])[br];
    return { rate, size: Math.floor(((ver === 3 ? 144 : 72) * kbps * 1000) / rate) + ((h >>> 9) & 1) };
  };
  for (const end = Math.min(v.byteLength, o + 65536); o < end; o++) {
    const f = frame(o);
    if (f && frame(o + f.size)?.rate === f.rate) return f.rate;
  }
  return null;
}

/** Rate to work at for a file whose own rate is `own`. 19.5 kHz needs at least 44.1 kHz; only
 *  below that (or if unknown) does the browser have to convert. */
export const workRate = (own) => (own >= 44100 ? own : 48000);

/** Decode at `rate`. At the file's own rate nothing is resampled. */
export async function decodeAudio(bytes, rate) {
  const m4a = bytes.byteLength > 8 && new DataView(bytes).getUint32(4) === 0x66747970; // 'ftyp'
  try {
    return await new OfflineAudioContext(1, 1, rate).decodeAudioData(bytes);
  } catch (_) {
    throw new Error(m4a
      ? 'このブラウザが対応していない形式です。ボイスメモのロスレス録音 (m4a) は Safari で開くか、WAV に変換してください'
      : 'このブラウザでは音声として開けないファイルです');
  }
}

/** Sets text only when it differs. Safari drops a click when the text under the finger is replaced
 *  between press and release, so buttons must not be rewritten on every frame. */
export function setText(el, text) {
  if (el.textContent !== text) el.textContent = text;
}

export const clock = (t) => `${Math.floor(t / 60)}:${(t % 60).toFixed(2).padStart(5, '0')}`;

/** One seekable track. `start` may get `rangeAt(t)`, which returns the part to stay in when playing
 *  from `t`: `{ from, to, loop }`, or null for the rest of the track. `onChange` runs on
 *  every frame while playing and after every change. */
export function createPlayer(onChange) {
  let ctx = null;
  let duration = 0;
  let pos = 0;
  let playing = null; // { src, buffer, at, from, rangeAt, range }

  function now() {
    if (!playing) return pos;
    const heard = ctx.currentTime - playing.at - (ctx.outputLatency || ctx.baseLatency || 0);
    const t = playing.from + Math.max(0, heard), r = playing.range;
    if (!r || t < r.to) return Math.min(duration, t);
    return r.loop ? r.from + ((t - r.from) % (r.to - r.from)) : r.to - 1e-3;
  }
  function halt() {
    if (!playing) return;
    pos = now();
    playing.src.onended = null;
    try { playing.src.stop(); } catch (_) {}
    playing = null;
  }
  function start(buffer, rangeAt) {
    halt();
    if (pos >= duration - 0.05 && !rangeAt) pos = 0;
    const range = rangeAt?.(pos) ?? null;
    const src = new AudioBufferSourceNode(ctx, { buffer });
    src.connect(ctx.destination);
    // Whole samples only; in between, the browser would interpolate.
    const from = Math.floor(pos * buffer.sampleRate + 1e-3) / buffer.sampleRate;
    const me = { src, buffer, at: ctx.currentTime + 0.05, from, rangeAt, range };
    playing = me;
    if (range?.loop) { src.loop = true; src.loopStart = range.from; src.loopEnd = range.to; }
    if (range && !range.loop) src.start(me.at, from, range.to - from);
    else src.start(me.at, from);
    src.onended = () => { halt(); pos = range?.from ?? 0; onChange(); };
    const tick = () => {
      if (playing !== me) return;
      onChange();
      requestAnimationFrame(tick);
    };
    tick();
  }
  return {
    get playing() { return !!playing; },
    now,
    start,
    stop() { if (playing) { halt(); onChange(); } },
    reset(d) { halt(); duration = d; pos = 0; },
    seek(t) {
      const { buffer, rangeAt } = playing ?? {};
      halt();
      pos = Math.max(0, Math.min(duration, t));
      if (buffer) start(buffer, rangeAt); else onChange();
    },
    /** Call from a click before anything slow. The context runs at the track's own rate: buffer
     *  sources at another rate are interpolated crudely in some browsers, which would damage
     *  tones this close to Nyquist. */
    async unlock(rate) {
      if (ctx?.sampleRate !== rate) {
        await ctx?.close();
        try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
        ctx = new AudioContext({ latencyHint: 'playback', sampleRate: rate });
      }
      await ctx.resume();
    },
  };
}
