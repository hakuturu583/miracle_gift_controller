// Plays one MIDI track with a simple synthesizer, to hear which one it is.

const AHEAD = 0.5; // notes are scheduled this long before they sound (s)

/** `onChange` runs when playback starts or stops. */
export function createListener(onChange) {
  let ctx = null;
  let noise = null;
  let playing = null; // { track, out, timer }

  function stop() {
    if (!playing) return;
    clearInterval(playing.timer);
    playing.out.disconnect();
    playing = null;
    onChange();
  }

  function sound(out, n, at, drum) {
    const env = new GainNode(ctx, { gain: 0 }), hold = drum ? 0.05 : Math.max(0.08, Math.min(4, n.length));
    const src = drum
      ? new AudioBufferSourceNode(ctx, { buffer: noise })
      : new OscillatorNode(ctx, { type: 'triangle', frequency: 440 * 2 ** ((n.note - 69) / 12) });
    env.gain.setValueAtTime(0, at);
    env.gain.linearRampToValueAtTime(0.25, at + 0.008);
    env.gain.linearRampToValueAtTime(0.12, at + hold);
    env.gain.linearRampToValueAtTime(0, at + hold + 0.05);
    src.connect(env).connect(out);
    src.start(at);
    src.stop(at + hold + 0.06);
  }

  return {
    get track() { return playing?.track ?? null; },
    stop,
    /** Starts at the first note, so that a long rest before it is skipped. Call from a click. */
    async start(track) {
      stop();
      if (!ctx) {
        try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch (_) {}
        ctx = new AudioContext();
        noise = ctx.createBuffer(1, ctx.sampleRate / 5, ctx.sampleRate);
        noise.getChannelData(0).forEach((_, i, d) => { d[i] = Math.random() * 2 - 1; });
      }
      // The compressor keeps thick chords from clipping.
      const out = new DynamicsCompressorNode(ctx);
      out.connect(ctx.destination);
      const me = { track, out, timer: 0 };
      playing = me;
      onChange();
      await ctx.resume();
      if (playing !== me) return;
      const { notes } = track, zero = ctx.currentTime + 0.1 - notes[0].t;
      let i = 0, end = 0;
      const schedule = () => {
        const now = ctx.currentTime;
        for (; i < notes.length && zero + notes[i].t < now + AHEAD; i++) {
          const at = zero + notes[i].t;
          // After the page was in the background, skip what is over instead of playing it at once.
          if (at >= now - 0.05) sound(out, notes[i], Math.max(at, now), track.channel === 10);
          end = Math.max(end, at + Math.min(4, notes[i].length) + 0.1);
        }
        if (i === notes.length && now > end) stop();
      };
      me.timer = setInterval(schedule, 100);
      schedule();
    },
  };
}
