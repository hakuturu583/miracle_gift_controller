// node tools/editor_smoke.mjs [screenshot.png] — drives the editor in headless Chromium: bar
// preview, project save/open, editing a WAV that already carries signals, and merging MIDI and
// separately made signals with audio.
// Needs Playwright, a UTF-8 locale (e.g. LC_ALL=C.UTF-8, for the Japanese file name) and
// `python3 -m http.server 8765 -d web` running.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { sampleMidi } from './midi_test.mjs';
const { chromium } = createRequire(import.meta.url)('playwright');

// 16 s stereo 44.1 kHz test song at 120 BPM: a click on every beat over a chord.
const sr = 44100, n = sr * 16, wav = Buffer.alloc(44 + n * 4);
wav.write('RIFF', 0); wav.writeUInt32LE(36 + n * 4, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20); wav.writeUInt16LE(2, 22); wav.writeUInt32LE(sr, 24); wav.writeUInt32LE(sr * 4, 28);
wav.writeUInt16LE(4, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36); wav.writeUInt32LE(n * 4, 40);
for (let i = 0; i < n; i++) {
  const t = i / sr, b = t % 0.5;
  const v = 0.15 * (Math.sin(1382 * t) + Math.sin(1741 * t)) + 0.5 * Math.exp(-b * 60) * Math.sin(5000 * b);
  wav.writeInt16LE(Math.round(v * 32767), 44 + i * 4); wav.writeInt16LE(Math.round(v * 32000), 46 + i * 4);
}
const dir = mkdtempSync(join(tmpdir(), 'miragift-'));
const songPath = join(dir, '曲 テスト.wav');
writeFileSync(songPath, wav);

const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const errors = [];
const open = async () => {
  const page = await (await browser.newContext({ viewport: { width: 900, height: 1000 } })).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && !/favicon|404/.test(m.text()) && errors.push(m.text()));
  page.on('dialog', (d) => d.accept());
  await page.goto('http://127.0.0.1:8765/index.html');
  await page.waitForSelector('#mix-palette button', { state: 'attached' });
  await page.evaluate(() => { document.querySelector('#fine').open = true; });
  return page;
};
const load = async (page, path) => { await page.setInputFiles('#mix-file', path); 
  await page.waitForSelector('#mix-body:not([hidden])').catch(async () => { throw new Error(`not loaded: ${await page.textContent('#mix-info')} ${errors}`); });
};
const cues = (page) => page.$$eval('#mix-cues tr', (rows) => rows.map((r) => [r.querySelector('input').value, r.children[2].textContent]));
const value = (page, id) => page.$eval(id, (e) => e.value);
const save = async (page, id) => {
  const [d] = await Promise.all([page.waitForEvent('download'), page.click(id)]);
  const path = join(mkdtempSync(join(dir, 'saved-')), d.suggestedFilename());
  await d.saveAs(path);
  return path;
};
const bar = async (page) => parseInt(await page.textContent('#bar-now'), 10);

const page = await open();
await load(page, songPath);
assert.equal(await page.isVisible('#bar-body'), false);
assert.deepEqual(await cues(page), [['0.95', 'off 3212341']]); // off by default
assert.equal(await page.isVisible('#bar-light'), true); // the light needs no BPM
// Pressing again while the mix is being prepared cancels, however quick the presses are.
const presses = (n) => page.evaluate((k) => { for (let i = 0; i < k; i++) document.querySelector('#mix-play').click(); }, n);
await presses(2);
await page.waitForTimeout(700);
assert.equal(await page.textContent('#mix-play'), '▶ 再生');
await presses(3);
await page.waitForFunction(() => document.querySelector('#mix-play').textContent === '■ 停止');
// The label is not rewritten while playing (Safari would drop clicks), and every press stops.
assert.equal(await page.evaluate(() => new Promise((r) => {
  let n = 0; const o = new MutationObserver((m) => { n += m.length; });
  for (const id of ['#mix-play', '#bar-play']) o.observe(document.querySelector(id), { childList: true, characterData: true, subtree: true });
  setTimeout(() => r(n), 400);
})), 0);
await page.click('#mix-play');
assert.equal(await page.textContent('#mix-play'), '▶ 再生');
await page.fill('#bar-bpm', '120');
assert.equal(await page.locator('#bar-list button').count(), 8);
for (const [i, k] of [[1, 3], [3, 6], [5, 12]]) {
  await page.locator('#bar-list button').nth(i).click();
  await page.locator('#mix-palette button').nth(k).click();
}
const edited = await cues(page);
assert.deepEqual(edited.map((c) => c[0]), ['2.00', '6.00', '10.00']); // the default gave way

// Loop: still in the same bar after more than its 2 s.
await page.locator('#bar-list button').nth(3).click();
await page.click('#bar-play');
await page.waitForFunction(() => document.querySelector('#bar-play').textContent.includes('停止'));
for (let i = 0; i < 7; i++) { await page.waitForTimeout(400); assert.equal(await bar(page), 4); }
assert.equal(await page.$eval('#bar-light', (e) => e.classList.contains('on')), true);
if (process.argv[2]) await page.locator('#mix').screenshot({ path: process.argv[2] });
await page.click('#bar-next');
await page.waitForTimeout(300);
assert.equal(await bar(page), 5);
// Once: stops by itself, back at the head of the bar.
await page.selectOption('#bar-mode', 'once');
await page.waitForFunction(() => document.querySelector('#bar-play').textContent.includes('再生'), null, { timeout: 4000 });
assert.equal(await bar(page), 5);
assert.match(await page.textContent('#mix-pos'), /^0:08\.00/);
// Through: runs on into the next bar.
await page.selectOption('#bar-mode', 'through');
await page.click('#bar-play');
await page.waitForTimeout(2600);
assert.equal(await bar(page), 6);
await page.click('#bar-play');
console.log('bar preview ok');

// Colours change, times stay: one command, all of a colour, and two colours swapped.
{
  const p = await open(), names = async () => (await cues(p)).map((c) => c[1].split(' ')[0]);
  await load(p, songPath);
  for (const [t, name] of [[3, 'red'], [6, 'blue'], [9, 'red'], [12, 'green']]) {
    await p.$eval('#mix-seek', (e, v) => { e.value = v; e.dispatchEvent(new Event('input')); }, t);
    await p.locator('#mix-palette').getByRole('button', { name, exact: true }).click();
  }
  const times = (await cues(p)).map((c) => c[0]);
  const pick = async (row, how, name) => {
    await p.locator('#mix-cues .recolor').nth(row).click();
    await p.check(`#mix-cues input[value=${how}]`);
    if (process.argv[2] && how === 'swap') await p.locator('.mix-list').screenshot({ path: process.argv[2].replace('.png', '-colors.png') });
    await p.locator('#mix-cues .picker').getByRole('button', { name, exact: true }).click();
    assert.equal(await p.locator('#mix-cues .picker').count(), 0);
  };
  await pick(1, 'swap', 'blue');
  assert.deepEqual(await names(), ['off', 'blue', 'red', 'blue', 'green']);
  await pick(1, 'all', 'green');
  assert.deepEqual(await names(), ['off', 'green', 'red', 'green', 'green']);
  await p.click('#cue-msg button');
  assert.deepEqual(await names(), ['off', 'blue', 'red', 'blue', 'green']);
  await pick(3, 'one', 'pink');
  assert.deepEqual(await names(), ['off', 'blue', 'red', 'pink', 'green']);
  assert.deepEqual((await cues(p)).map((c) => c[0]), times);
  await p.click('#mix-clear'); // another edit: nothing left to undo
  assert.equal(await p.locator('#cue-msg button').count(), 0);
  console.log('recolour ok');
}

// A project holds the original file bit for bit and restores every edit in another browser.
await page.fill('#mix-latency', '120');
await page.fill('#bar-offset', '0.5');
const project = await save(page, '#mix-project');
assert.ok(project.endsWith('曲 テスト.miragift'), project);
assert.ok(readFileSync(project).includes(wav));
const other = await open();
await load(other, project);
assert.deepEqual(await cues(other), edited);
for (const id of ['#mix-latency', '#bar-offset', '#bar-bpm', '#bar-mode']) assert.equal(await value(other, id), await value(page, id), id);
assert.ok(readFileSync(await save(other, '#mix-project')).equals(readFileSync(project)));
console.log('project ok', project);

// A WAV with signals becomes editable cues again.
await page.fill('#mix-latency', '0');
const mixed = await save(page, '#mix-save');
const third = await open();
await load(third, mixed);
assert.deepEqual(await cues(third), edited);
assert.equal(await value(third, '#mix-repeat'), '2');
assert.equal(await value(third, '#mix-offset'), '0');
console.log('signal import ok:', await third.textContent('#mix-report'));
await third.locator('#mix-cues tr').nth(1).getByRole('button', { name: 'この指令を消す' }).click();
await save(third, '#mix-save');
console.log('re-export:', await third.textContent('#mix-report'));
await third.click('#mix-reimport');
assert.equal((await cues(third)).length, 3);

// Damaged projects are refused with a message.
const broken = Buffer.from(readFileSync(project)); broken[broken.length >> 1] ^= 1;
writeFileSync(join(dir, 'broken.miragift'), broken);
await third.setInputFiles('#mix-file', join(dir, 'broken.miragift'));
await third.waitForFunction(() => /壊れて/.test(document.querySelector('#load-msg').textContent));
assert.equal(await third.isVisible('#mix-body'), true); // the open song survives
console.log('damaged file ok');

// Signals made without audio, from MIDI; the audio is added afterwards.
const midiPath = join(dir, 'signals.mid');
writeFileSync(midiPath, sampleMidi());
const fourth = await open();
await load(fourth, midiPath);
await fourth.waitForSelector('#merge-form:not([hidden])');
assert.match(await fourth.textContent('#mix-info'), /音源なし/);
// Used at once: no track is named for the light, so the one called "melody" (a single note at 0 s) is taken.
await fourth.waitForFunction(() => /MIDI を読み込みました：1 件/.test(document.querySelector('#mix-info').textContent));
assert.equal((await cues(fourth)).length, 1);
assert.equal(await fourth.$eval('#mix-file', (e) => e.files.length), 1);
const listen = fourth.locator('#merge-tracks button').nth(1);
await listen.click();
assert.match(await listen.textContent(), /停止/);
await fourth.locator('#merge-tracks button').nth(0).click(); // the other track takes over, then ends by itself
assert.match(await listen.textContent(), /試聴/);
await fourth.waitForFunction(() => !document.querySelector('#merge-tracks button.on'));
await listen.click();
await fourth.click('#mix-play'); // never both at once
await fourth.waitForFunction(() => /停止/.test(document.querySelector('#mix-play').textContent));
assert.match(await listen.textContent(), /試聴/);
await listen.click();
assert.match(await fourth.textContent('#mix-play'), /再生/);
await listen.click();
await fourth.locator('#merge-tracks input').nth(0).uncheck();
await fourth.locator('#merge-tracks input').nth(1).check();
assert.equal(await fourth.locator('#merge-notes select').count(), 3);
if (process.argv[2]) await fourth.locator('#merge').screenshot({ path: process.argv[2].replace('.png', '-merge.png') });
await fourth.click('#merge-apply');
// #98 at 2 s, #1 at 4 s, and after the tempo change #96 at 7 s.
assert.deepEqual((await cues(fourth)).map((c) => c[0]), ['2.00', '4.00', '7.00']);
assert.match(await fourth.textContent('#bar-map-text'), /60〜120/);
// Choosing another track applies at once, as long as nothing was edited by hand.
await fourth.locator('#merge-tracks input').nth(0).check();
assert.deepEqual((await cues(fourth)).map((c) => c[0]), ['0.00', '2.00', '4.00', '7.00']);
await fourth.locator('#merge-tracks input').nth(0).uncheck();
const madeFromMidi = await cues(fourth);
const signals = await save(fourth, '#mix-signals');
await fourth.setInputFiles('#audio-file', songPath);
await fourth.waitForFunction(() => /ステレオ/.test(document.querySelector('#mix-info').textContent));
assert.deepEqual(await cues(fourth), madeFromMidi);
await save(fourth, '#mix-save');
assert.match(await fourth.textContent('#mix-report'), /信号 5 個.*5 個を正しく確認/);
await fourth.fill('#move-by', '0.5');
await fourth.click('#move-form button');
assert.equal((await cues(fourth))[0][0], '2.50');
assert.equal(await value(fourth, '#bar-offset'), '0.5');
console.log('MIDI -> signals -> audio ok');

// The other way round: audio first, then the signals file, shifted and added to what is there.
const fifth = await open();
await load(fifth, songPath);
await fifth.setInputFiles('#merge-file', signals);
await fifth.waitForSelector('#merge-form:not([hidden])');
await fifth.selectOption('#merge-how', 'add');
await fifth.fill('#merge-shift', '1');
await fifth.click('#merge-apply');
assert.deepEqual((await cues(fifth)).map((c) => c[0]), ['0.95', '3.00', '5.00', '8.00']);
await fifth.selectOption('#merge-how', 'replace');
await fifth.fill('#merge-shift', '0');
await fifth.click('#merge-apply');
assert.deepEqual(await cues(fifth), madeFromMidi);
// A signals-only file opens on its own, and a signal WAV can be merged as well.
await fifth.setInputFiles('#mix-file', signals);
await fifth.waitForFunction(() => /音源なし/.test(document.querySelector('#mix-info').textContent));
assert.deepEqual(await cues(fifth), madeFromMidi);
await fifth.setInputFiles('#merge-file', mixed);
await fifth.waitForSelector('#merge-form:not([hidden])');
await fifth.click('#merge-apply');
assert.deepEqual(await cues(fifth), edited);
await fifth.setInputFiles('#merge-file', songPath);
await fifth.waitForFunction(() => /信号が入っていません/.test(document.querySelector('#merge-info').textContent));
console.log('merge ok');

assert.deepEqual(errors, []);
console.log('all ok');
await browser.close();
