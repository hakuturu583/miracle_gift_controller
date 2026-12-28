// Embed control packets into a music file and save it as WAV.
//
// The browser only decodes the file; levels, band clearing, mixing, read-back check and WAV
// encoding are done in Rust (crates/miragift-core/src/mix.rs). The file is decoded at its own
// sample rate so nothing is resampled on the way to the WAV.
import { MusicMixer, normalize, packet_sec, plan_json } from './pkg/miragift_wasm.js';
import { setupBars } from './bars.js';
import { clock, createPlayer, decodeAudio } from './player.js';
import { isProject, packProject, unpackProject } from './project.js';
import { buildTimeline } from './simulator.js';

const $ = (s) => document.querySelector(s);
const PEAK_BLOCK = 256;
const MAX_REPEAT = 3;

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

export function setupMixer({ table, swatch, beforePlay, simulate }) {
  const byCode = new Map(table.all.map((k) => [k.code, k]));
  const nameOf = new Map();
  for (const n of table.named) if (!nameOf.has(n.code)) nameOf.set(n.code, n.name);

  let song = null; // { name, source, key, rate, duration, channels, peaks, mixer, found }
  let cues = []; // { t, code }, sorted by t
  let plan = { dropped: [], late: [], packets: [] };
  let report = null; // result of the latest render; null when cues or settings changed since
  let span = 0; // visible seconds; 0 = whole song
  let loadToken = 0;
  const player = createPlayer(() => {
    $('#mix-play').textContent = player.playing ? '■ 停止' : '▶ 信号入りで試聴';
    draw();
  });
  const label = (code) => { const k = byCode.get(code); return `${nameOf.get(code) ?? `#${k.id}`}${k.strawberry ? ' 🍓' : ''}`; };
  const bars = setupBars({ player, play: (rangeAt) => play(rangeAt), label, saved: () => { store(); draw(); }, peakBlock: PEAK_BLOCK });

  const opts = () => ({
    offset: parseFloat($('#mix-offset').value) || 0,
    repeat: Math.max(1, Math.min(MAX_REPEAT, parseInt($('#mix-repeat').value, 10) || 1)),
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
      const project = (await isProject(file)) ? await unpackProject(file) : null;
      const name = project?.name ?? file.name, source = project?.audio ?? file;
      const { buf, own, rate } = await decodeAudio(await source.arrayBuffer());
      if (my !== loadToken) return;
      $('#mix-info').textContent = '音源に入っている信号を調べています…';
      await paint();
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
      const found = JSON.parse(mixer.lift_signals());
      song?.mixer.free();
      // Edits of a file that carries signals belong to exactly those signals: exporting a song
      // again under the same name must not bring back older edits.
      const id = found.packets.reduce((h, p) => [...`${p.start}${p.code}`].reduce((q, c) => (Math.imul(q, 31) + c.charCodeAt(0)) >>> 0, h), 0);
      const key = `miragift-mix-v1:${name}:${buf.duration.toFixed(1)}${found.packets.length ? `:${id.toString(36)}` : ''}`;
      song = { name, source, key, rate, duration: buf.duration, channels, peaks, mixer, found };
      const note = own === rate ? '元のレートのまま' : own ? `元は ${own} Hz。信号を入れるため変換` : '元のレートを判別できないため 48000 Hz で処理';
      $('#mix-info').textContent = `${name}　${clock(buf.duration)}　${rate} Hz（${note}）　${channels === 1 ? 'モノラル' : 'ステレオ'}${buf.numberOfChannels > 2 ? '（先頭2chのみ使用）' : ''}`;
      span = 0;
      player.reset(buf.duration);
      $('#mix-seek').max = buf.duration;
      $('#mix-reimport').hidden = !found.packets.length;
      const from = restore(project?.edit);
      say();
      $('#mix-body').hidden = false;
      changed(false);
      if (from !== 'browser') store();
      if (project) say(line(from === 'project' ? 'プロジェクトを開きました' : 'このブラウザに残っていた編集内容を開きました'));
      else if (found.packets.length) {
        say(line(from === 'signals'
          ? `音源に入っていた信号 ${found.packets.length} 個を、${cues.length} 件の指令として読み込みました`
          : `音源に信号が ${found.packets.length} 個入っています。指令は、このブラウザに残っていた編集内容を使います`),
        line('元の信号は、その前後だけ 18.25〜19.75 kHz を取り除いて消しました。書き出すときに新しい信号を入れ直します'),
        ...(found.unreadable ? [line(`読み取れない信号が ${found.unreadable} 個ありました（消しましたが、指令にはなっていません）`, 'warn')] : []));
      }
    } catch (err) {
      if (my !== loadToken) return;
      $('#mix-info').textContent = `読み込めませんでした: ${err.message || err}`;
    }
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
  });
  const fromProject = (p) => ({
    cues: (p.cues ?? []).map((c) => ({ t: c.time, code: c.code })),
    offset: p.mix?.toneOffsetDb, repeat: p.mix?.repeat, latency: p.mix?.latencySec, bits: p.mix?.wavBits, bars: p.bars,
  });

  function apply(s) {
    cues = (s.cues ?? []).filter((c) => Number.isFinite(c.t) && byCode.has(c.code)).map((c) => ({ t: c.t, code: c.code }));
    $('#mix-offset').value = s.offset ?? 0;
    $('#mix-repeat').value = s.repeat ?? 2;
    $('#mix-latency').value = Math.round((s.latency ?? 0) * 1e6) / 1000;
    $('#mix-bits').value = s.bits === 16 ? '16' : '24';
    bars.load(song, s.bars);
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
      if (same || confirm('この曲には、このブラウザに残っている別の編集内容があります。プロジェクトファイルの内容で置き換えますか？')) {
        apply(wanted);
        return 'project';
      }
    }
    if (kept) { apply(kept); return 'browser'; }
    bars.load(song, null);
    cues = [];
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
    bars.update(buildTimeline(packets, table.all, $('#bar-model').value, packet_sec() + opts().latency).states, cues);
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
      td(`${label(c.code)} ${c.code}${msg ? `　${msg}` : ''}`);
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
    preview();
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

  function download(blob, name) {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60000);
  }
  const stem = (name) => name.replace(/\.[^.]+$/, '').replace(/-miragift$/, '');

  $('#mix-bits').addEventListener('change', store);
  $('#mix-project').addEventListener('click', guarded($('#mix-project'), async () => {
    const s = song;
    download(await packProject(s.name, s.source, toProject(state())), `${stem(s.name)}.miragift`);
  }));
  $('#mix-save').addEventListener('click', guarded($('#mix-save'), async () => {
    const s = song;
    await ensureRendered();
    download(new Blob([s.mixer.wav(parseInt($('#mix-bits').value, 10))], { type: 'audio/wav' }), `${stem(s.name)}-miragift.wav`);
  }));

  // ---- playback ------------------------------------------------------------------------------
  const play = (rangeAt) => guarded($('#mix-play'), async () => {
    if (player.playing) { player.stop(); return; }
    beforePlay();
    await player.unlock(song.rate);
    const s = song;
    await ensureRendered();
    if (s !== song) return;
    const buffer = new AudioBuffer({ numberOfChannels: s.channels, length: Math.round(s.duration * s.rate), sampleRate: s.rate });
    for (let c = 0; c < s.channels; c++) buffer.copyToChannel(s.mixer.channel(c), c);
    player.start(buffer, rangeAt);
  })();
  $('#mix-play').addEventListener('click', () => play());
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
    bars.draw();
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
    // Bar lines, unless they would be too dense to tell apart.
    const heads = bars.starts;
    if (heads.length > 1 && ((heads[1] - heads[0]) / w) * W >= 6) {
      g.globalAlpha = 0.35;
      g.fillStyle = css.getPropertyValue('--fg');
      for (const s of heads) if (s >= a && s <= a + w) g.fillRect(x(s), 26, 1, H - 42);
      g.globalAlpha = 1;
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
