// node tools/join_smoke.mjs [screenshot.png] — joins and repeats songs in headless Chromium.
// Needs the same as editor_smoke.mjs: Playwright, a UTF-8 locale and the server on port 8765.
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { sampleMidi } from './midi_test.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

const dir = mkdtempSync(join(tmpdir(), 'miragift-join-'));
/** 16-bit WAV of a steady tone. */
function song(name, seconds, sr, channels, hz) {
  const n = sr * seconds, size = n * channels * 2, wav = Buffer.alloc(44 + size), path = join(dir, name);
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + size, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(channels, 22); wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * channels * 2, 28);
  wav.writeUInt16LE(channels * 2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(size, 40);
  for (let i = 0; i < n * channels; i++) wav.writeInt16LE(Math.round(6000 * Math.sin((2 * Math.PI * hz * Math.floor(i / channels)) / sr)), 44 + i * 2);
  writeFileSync(path, wav);
  return path;
}
const a = song('A.wav', 8, 44100, 2, 440), b = song('B.wav', 6, 44100, 1, 660), c = song('C.wav', 5, 48000, 2, 880);

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const errors = [];
const start = async (context) => {
  const page = await (context ?? await browser.newContext({ viewport: { width: 900, height: 1000 } })).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('dialog', (d) => d.accept());
  await page.goto('http://127.0.0.1:8765/index.html');
  await page.waitForSelector('#mix-palette button', { state: 'attached' });
  await page.evaluate(() => { document.querySelector('#join').open = true; });
  return page;
};
const load = async (page, path) => { await page.setInputFiles('#mix-file', path); await page.waitForSelector('#mix-body:not([hidden])'); };
const cues = (page) => page.$$eval('#mix-cues tr', (rows) => rows.map((r) => `${r.querySelector('input').value} ${r.children[2].textContent.split(' ')[0]}`));
const parts = (page) => page.$$eval('#join-list span', (e) => e.map((x) => x.textContent));
const said = (page, text) => page.waitForFunction((t) => document.querySelector('#join-info').textContent.includes(t), text);
const seek = (page, t) => page.$eval('#mix-seek', (e, v) => { e.value = v; e.dispatchEvent(new Event('input')); }, t);
const put = async (page, t, name) => { await seek(page, t); await page.locator('#mix-palette button', { hasText: new RegExp(`^${name}$`) }).click(); };
const click = (page, name) => page.locator('#join-list').getByRole('button', { name, exact: true }).click();
const repeat = async (page, what, times, light, gap = 0) => {
  await page.selectOption('#repeat-what', what); await page.fill('#repeat-times', String(times));
  await page.selectOption('#repeat-light', light); await page.fill('#repeat-gap', String(gap));
  await page.click('#repeat-form button'); await said(page, `合計 ${times} 回`);
};
const save = async (page, id) => {
  const [d] = await Promise.all([page.waitForEvent('download'), page.click(id)]);
  const path = join(mkdtempSync(join(dir, 'saved-')), d.suggestedFilename());
  await d.saveAs(path);
  return path;
};

// The three kinds of light in later rounds. The song itself keeps its commands.
async function repeats() {
  for (const [light, expected] of [
    ['same', ['2.00 red', '5.00 blue', '10.00 red', '13.00 blue', '18.00 red', '21.00 blue']],
    ['off', ['2.00 red', '5.00 blue', '8.95 off', '16.95 off']],
    ['keep', ['2.00 red', '5.00 blue']],
  ]) {
    const page = await start();
    await load(page, a);
    await put(page, 2, 'red'); await put(page, 5, 'blue');
    await page.fill('#bar-bpm', '120');
    await repeat(page, 'all', 3, light);
    assert.deepEqual(await cues(page), expected, light);
    assert.equal(await page.locator('#bar-list button').count(), 12); // four bars, three times
    if (light !== 'off') continue;
    await put(page, 9.5, 'green'); // the automatic off gives way in later rounds too
    assert.deepEqual(await cues(page), ['2.00 red', '5.00 blue', '9.50 green', '16.95 off']);
    // The audio really is there three times.
    const wav = readFileSync(await save(page, '#mix-save')), frame = 6; // 24 bit stereo
    assert.equal(wav.readUInt32LE(40), 24 * 44100 * frame);
    const at = (t) => wav.subarray(44 + Math.round(t * 44100) * frame, 44 + Math.round(t * 44100) * frame + 6000);
    assert.ok(at(7.5).equals(at(23.5)) && at(7.5).some((x) => x));
    assert.match(await page.textContent('#mix-report'), /8 個を正しく確認/);
  }
  console.log('repeat ok');
}

async function joins() {
  const context = await browser.newContext({ viewport: { width: 900, height: 1000 } });
  const page = await start(context);
  await load(page, b); // edits of B stay in this browser
  await put(page, 3, 'green');
  await page.fill('#bar-bpm', '60');
  await load(page, a);
  await page.waitForFunction(() => /^A/.test(document.querySelector('#mix-info').textContent));
  await put(page, 2, 'red');
  await page.fill('#bar-bpm', '120');
  await page.fill('#join-gap', '1');
  await page.setInputFiles('#join-file', [b, c]);
  await said(page, '2 曲');
  assert.deepEqual((await parts(page)).map((x) => x.split('（')[0]), ['A.wav', '無音', 'B.wav', '無音', 'C.wav']);
  // A 0-8, gap, B 9-15, gap, C 16-21. B starts dark.
  assert.deepEqual(await cues(page), ['2.00 red', '9.95 off', '12.00 green', '16.95 off']);
  assert.match(await page.textContent('#mix-info'), /48000 Hz（2 曲はレートをそろえるため変換）/);
  // Every song has its own bars, and the form follows the playhead.
  await seek(page, 10); assert.equal(await page.inputValue('#bar-bpm'), '60');
  assert.match(await page.textContent('#bar-now'), /1小節目/);
  await seek(page, 1); assert.equal(await page.inputValue('#bar-bpm'), '120');
  await seek(page, 17); assert.equal(await page.inputValue('#bar-bpm'), '');
  if (process.argv[2]) { await seek(page, 12); await page.screenshot({ path: process.argv[2], fullPage: true }); }

  // Saved and opened elsewhere, everything is there; the originals are inside, once each.
  await repeat(page, '2', 2, 'same', 0.5);
  const all = await cues(page), order = await parts(page);
  assert.deepEqual(all, ['2.00 red', '9.95 off', '12.00 green', '16.45 off', '18.50 green', '23.45 off']);
  const project = await save(page, '#mix-project'), bytes = readFileSync(project);
  assert.equal(bytes.indexOf(readFileSync(b)), bytes.lastIndexOf(readFileSync(b)));
  assert.ok(bytes.includes(readFileSync(a)) && bytes.includes(readFileSync(c)));
  const other = await start();
  await load(other, project);
  assert.deepEqual(await cues(other), all);
  assert.deepEqual(await parts(other), order);
  await seek(other, 10); assert.equal(await other.inputValue('#bar-bpm'), '60');
  assert.ok(readFileSync(await save(other, '#mix-project')).equals(bytes));
  // Signals only: the same shape without audio.
  const third = await start();
  await load(third, await save(other, '#mix-signals'));
  assert.deepEqual(await cues(third), all);
  assert.match(await third.textContent('#mix-info'), /音源なし/);
  console.log('join and project ok');

  // Moving and removing songs takes their commands along.
  await click(other, 'A.wav を外す'); await said(other, '外しました');
  assert.deepEqual((await cues(other)).slice(0, 2), ['1.95 off', '4.00 green']);
  await other.locator('#join-list li').nth(0).getByRole('button', { name: '無音 を外す' }).click();
  await other.waitForFunction(() => document.querySelectorAll('#join-list li').length === 5);
  assert.deepEqual((await cues(other)).slice(0, 2), ['0.95 off', '3.00 green']);
  console.log('reorder ok');
}

// A WAV with signals, and a project that is itself joined, bring their commands along.
async function carried() {
  const page = await start();
  await load(page, a);
  await put(page, 2, 'red'); await put(page, 5, 'blue');
  const mixed = await save(page, '#mix-save');
  await repeat(page, 'all', 2, 'same');
  const project = await save(page, '#mix-project');
  const other = await start();
  await load(other, b);
  await put(other, 3, 'green');
  await other.setInputFiles('#join-file', [mixed, project]);
  await said(other, '2 曲');
  assert.deepEqual(await cues(other), ['0.95 off', '3.00 green', '8.00 red', '11.00 blue', '16.00 red', '19.00 blue', '24.00 red', '27.00 blue']);
  await click(other, 'B.wav をうしろへ'); await said(other, '入れ替え');
  assert.deepEqual((await cues(other)).slice(0, 4), ['2.00 red', '5.00 blue', '8.95 off', '11.00 green']);
  // Refused without harm: MIDI, and more than half an hour.
  const midi = join(dir, 'x.mid'), before = await cues(other);
  writeFileSync(midi, sampleMidi());
  await other.setInputFiles('#join-file', midi); await said(other, 'MIDI です');
  await other.fill('#repeat-times', '50'); await other.selectOption('#repeat-what', 'all');
  await other.fill('#repeat-gap', '60'); await other.click('#repeat-form button'); await said(other, '30 分');
  assert.deepEqual(await cues(other), before);
  // It plays, across the boundary.
  await seek(other, 7.5); await other.click('#mix-play');
  await other.waitForFunction(() => parseFloat(document.querySelector('#mix-seek').value) > 8.3);
  await other.click('#mix-play');
  console.log('carried signals ok');
}

await Promise.all([repeats(), joins(), carried()]);
assert.deepEqual(errors, []);
console.log('all ok');
await browser.close();
