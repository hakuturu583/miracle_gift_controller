// What a light does with the packets it receives.

const OFF = '#424242'; // "black" in the command table

/**
 * Packets -> what the light does. The light changes when the last tone has ended and ignores
 * packets that are unreadable, unknown, or meant for another model. Repeating the running command
 * does not restart its pattern. Returns `[{ t, code, colors, bpm }]`.
 */
export function lightStates(packets, commands, model, packetSec) {
  const byCode = new Map(commands.map((k) => [k.code, k]));
  const states = [];
  for (const p of packets) {
    const k = byCode.get(p.code);
    if (!p.valid || !k?.colors.length || (k.strawberry && model !== 'strawberry')) continue;
    if (states.at(-1)?.code !== p.code) states.push({ t: p.start + packetSec, code: p.code, colors: k.colors, bpm: k.bpm });
  }
  return states;
}

/** Index of the last item with `key(item) <= t`, or -1. Items are sorted by key. */
export function lastAt(items, t, key) {
  let lo = 0, hi = items.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (key(items[mid]) <= t) lo = mid + 1; else hi = mid;
  }
  return lo - 1;
}

/** Colour at time `t`, or null when the light is off. One colour lasts one beat. */
export function colorAt(states, t) {
  const s = states[lastAt(states, t, (x) => x.t)];
  if (!s) return null;
  const c = s.colors.length === 1 ? s.colors[0] : s.colors[Math.floor(((t - s.t) * s.bpm) / 60 + 1e-6) % s.colors.length];
  return c === OFF ? null : c;
}
