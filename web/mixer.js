// Embed control packets into a music file and save it as WAV.
//
// The browser only decodes the file; levels, band clearing, mixing, read-back check and WAV
// encoding are done in Rust (crates/miragift-core/src/mix.rs). The file is decoded at its own
// sample rate so nothing is resampled on the way to the WAV.
import { MusicMixer, normalize, packet_sec, plan_json } from './pkg/miragift_wasm.js';
import { clock, createPlayer, decodeAudio } from './player.js';

const $ = (s) => document.querySelector(s);
const PEAK_BLOCK = 256;

export function setupMixer({ table, swatch, beforePlay, simulate }) {
  const byCode = new Map(table.all.map((k) => [k.code, k]));
  const nameOf = new Map();
  for (const n of table.named) if (!nameOf.has(n.code)) nameOf.set(n.code, n.name);

  let song = null; // { name, key, rate, duration, channels, peaks, mixer }
  let cues = []; // { t, code }, sorted by t
  let plan = { dropped: [], late: [], packets: [] };
  let report = null; // result of the latest render; null when cues or settings changed since
  let span = 0; // visible seconds; 0 = whole song
  let loadToken = 0;
  const player = createPlayer(() => {
    $('#mix-play').textContent = player.playing ? '■ 停止' : '▶ 信号入りで試聴';
    draw();
  });

  const opts = () => ({
    offset: parseFloat($('#mix-offset').value) || 0,
    repeat: Math.max(1, Math.min(3, parseInt($('#mix-repeat').value, 10) || 1)),
    latency: Math.max(0, Math.min(1000, parseFloat($('#mix-latency').value) || 0)) / 1000,
  });
  const line = (text, cls) => { const d = document.createElement('div'); d.textContent = text; if (cls) d.className = cls; return d; };
  const say = (...lines) => $('#mix-report').replaceChildren(...lines);
  const paint = () => new Promise((r) => setTimeout(r, 30)); // let the message show before blocking

  // ---- loading -------------------------------------------------------------------------------
  $('#mix-file').addEventListener('change', async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const my = ++loadToken;
    player.stop();
    $('#mix-body').hidden = true;
    $('#mix-info').textContent = '読み込み中…';
    try {
      const { buf, own, rate } = await decodeAudio(await file.arrayBuffer());
      if (my !== loadToken) return;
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
      song?.mixer.free();
      song = { name: file.name, key: `miragift-mix-v1:${file.name}:${buf.duration.toFixed(1)}`, rate, duration: buf.duration, channels, peaks, mixer };
      const note = own === rate ? '元のレートのまま' : own ? `元は ${own} Hz。信号を入れるため変換` : '元のレートを判別できないため 48000 Hz で処理';
      $('#mix-info').textContent = `${file.name}　${clock(buf.duration)}　${rate} Hz（${note}）　${channels === 1 ? 'モノラル' : 'ステレオ'}${buf.numberOfChannels > 2 ? '（先頭2chのみ使用）' : ''}`;
      span = 0;
      player.reset(buf.duration);
      $('#mix-seek').max = buf.duration;
      restore();
      say();
      $('#mix-body').hidden = false;
      changed(false);
    } catch (err) {
      if (my !== loadToken) return;
      $('#mix-info').textContent = `読み込めませんでした: ${err.message || err}`;
    }
  });

  function restore() {
    cues = [];
    try {
      const s = JSON.parse(localStorage.getItem(song.key));
      if (!s) return;
      cues = s.cues.filter((c) => Number.isFinite(c.t) && byCode.has(c.code));
      $('#mix-offset').value = s.offset; $('#mix-repeat').value = s.repeat; $('#mix-latency').value = s.latency * 1000;
    } catch (_) {}
  }

  // ---- cues ----------------------------------------------------------------------------------
  function changed(save = true) {
    cues.sort((a, b) => a.t - b.t);
    report = null;
    const o = opts();
    plan = JSON.parse(plan_json(Float64Array.from(cues, (c) => c.t), song.duration, o.repeat, o.latency));
    if (save) {
      try { localStorage.setItem(song.key, JSON.stringify({ cues, ...o })); } catch (_) {}
      say();
    }
    $('#mix-offset-o').textContent = o.offset === 0 ? '実測どおり' : `実測 ${o.offset > 0 ? '+' : '−'}${Math.abs(o.offset)} dB`;
    renderCues();
    draw();
  }

  function add(code) {
    if (!song) return;
    cues.push({ t: Math.round(player.now() * 100) / 100, code });
    changed();
  }

  function renderCues() {
    const problem = (i) => {
      if (plan.dropped.includes(i)) return '送れません：前の指令から1.08秒以上あけるか、曲の範囲内に置いてください';
      if (plan.late.includes(i)) return '曲の先頭に近いため、指定より遅れて光ります';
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
      td(swatch(k.colors, k.bpm));
      const msg = problem(i);
      td(`${nameOf.get(c.code) ?? `#${k.id}`}${k.strawberry ? ' 🍓' : ''} ${c.code}${msg ? `　${msg}` : ''}`);
      td(btn('移動', 'この1.5秒前へ移動', () => player.seek(c.t - 1.5)), btn('×', 'この指令を消す', () => { cues.splice(cues.indexOf(c), 1); changed(); }));
      tr.classList.toggle('bad', !!msg);
      return tr;
    }));
  }

  for (const n of table.named.filter((x, i, a) => a.findIndex((y) => y.code === x.code) === i)) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'cmd';
    const name = document.createElement('span'); name.className = 'name'; name.textContent = n.name;
    b.append(swatch(n.colors, n.bpm), name);
    b.addEventListener('click', () => add(n.code));
    $('#mix-palette').append(b);
  }
  $('#mix-code-form').addEventListener('submit', (e) => {
    e.preventDefault();
    try { add(normalize($('#mix-code').value)); } catch (err) { say(line(String(err.message || err), 'warn')); }
  });
  for (const id of ['#mix-offset', '#mix-repeat', '#mix-latency']) $(id).addEventListener('input', () => song && changed());
  $('#mix-clear').addEventListener('click', () => {
    if (cues.length && confirm('この曲の指令をすべて消しますか？')) { cues = []; changed(); }
  });

  // ---- rendering -----------------------------------------------------------------------------
  async function ensureRendered() {
    if (report) return report;
    say(line('信号を合成しています…'));
    await paint();
    const o = opts();
    report = JSON.parse(song.mixer.render(Float64Array.from(cues, (c) => c.t), cues.map((c) => c.code).join(','), o.offset, o.repeat, o.latency));
    const r = report, bad = r.packets.filter((p) => !p.verified), cleared = r.packets.filter((p) => p.band_removed).length;
    const out = [];
    if (!r.packets.length) out.push(line('送る信号がありません。波形の位置を選んで色を追加してください。', 'warn'));
    else {
      out.push(line(`信号 ${r.packets.length} 個（すべて先頭に 18.5 kHz の同期音つき）。合成後の音を読み直し、${r.packets.length - bad.length} 個を正しく確認`));
      out.push(line(`音楽 ${r.music_db} dBFS、信号 ${r.tone_db} dBFS（どちらも RMS）`));
      out.push(line(cleared ? `${cleared} 個の前後だけ、音楽の 18.25〜19.75 kHz を取り除きました（信号と重なるため）` : '音楽の高音域は削っていません'));
      if (bad.length) out.push(line(`読み取れなかった信号: ${bad.map((p) => clock(p.start)).join('、')}。「信号の強さ」を上げてください`, 'warn'));
    }
    out.push(line(r.gain_db < 0 ? `音割れを防ぐため、曲全体を一律 ${r.gain_db} dB 下げました（圧縮はしていません）` : '音量は変えていません'));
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

  $('#mix-save').addEventListener('click', guarded($('#mix-save'), async () => {
    const s = song;
    await ensureRendered();
    const url = URL.createObjectURL(new Blob([s.mixer.wav(parseInt($('#mix-bits').value, 10))], { type: 'audio/wav' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${s.name.replace(/\.[^.]+$/, '')}-miragift.wav`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }));

  // ---- playback ------------------------------------------------------------------------------
  $('#mix-play').addEventListener('click', guarded($('#mix-play'), async () => {
    if (player.playing) { player.stop(); return; }
    beforePlay();
    await player.unlock(song.rate);
    const s = song;
    await ensureRendered();
    if (s !== song) return;
    const buffer = new AudioBuffer({ numberOfChannels: s.channels, length: Math.round(s.duration * s.rate), sampleRate: s.rate });
    for (let c = 0; c < s.channels; c++) buffer.copyToChannel(s.mixer.channel(c), c);
    player.start(buffer);
  }));
  $('#mix-seek').addEventListener('input', (e) => player.seek(parseFloat(e.target.value)));

  $('#mix-sim').addEventListener('click', guarded($('#mix-sim'), async () => {
    const s = song;
    await ensureRendered();
    // Hand over the exact bytes that would be saved, so the simulator judges the real file.
    await simulate(s.mixer.wav(parseInt($('#mix-bits').value, 10)).buffer, `${s.name}（書き出す内容）`);
  }));

  // ---- timeline ------------------------------------------------------------------------------
  const cv = $('#mix-wave');
  function view() {
    const w = span || song.duration;
    return { w, a: Math.max(0, Math.min(song.duration - w, player.now() - w / 2)) };
  }
  function draw() {
    if (!song || $('#mix-body').hidden) return;
    const t = player.now();
    $('#mix-pos').textContent = `${clock(t)} / ${clock(song.duration)}`;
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

  return { stop: player.stop };
}
