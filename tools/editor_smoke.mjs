// node tools/editor_smoke.mjs [screenshot.png] — drives the editor in headless Chromium: bar
// preview, project save/open, and editing a WAV that already carries signals.
// Needs Playwright, a UTF-8 locale (e.g. LC_ALL=C.UTF-8, for the Japanese file name) and
// `python3 -m http.server 8765 -d web` running.
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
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
  return page;
};
const load = async (page, path) => { await page.setInputFiles('#mix-file', path); 
  await page.waitForSelector('#mix-body:not([hidden])').catch(async () => { throw new Error(`not loaded: ${await page.textContent('#mix-info')} ${errors}`); });
};
const cues = (page) => page.$$eval('#mix-cues tr', (rows) => rows.map((r) => [r.querySelector('input').value, r.children[2].textContent]));
const value = (page, id) => page.$eval(id, (e) => e.value);
const save = async (page, id) => {
  const [d] = await Promise.all([page.waitForEvent('download'), page.click(id)]);
  const path = join(dir, d.suggestedFilename());
  await d.saveAs(path);
  return path;
};
const bar = async (page) => parseInt(await page.textContent('#bar-now'), 10);

const page = await open();
await load(page, songPath);
assert.equal(await page.isVisible('#bar-body'), false);
await page.fill('#bar-bpm', '120');
assert.equal(await page.locator('#bar-list button').count(), 8);
for (const [i, k] of [[1, 3], [3, 6], [5, 12]]) {
  await page.locator('#bar-list button').nth(i).click();
  await page.locator('#mix-palette button').nth(k).click();
}
const edited = await cues(page);
assert.deepEqual(edited.map((c) => c[0]), ['2.00', '6.00', '10.00']);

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
await third.waitForFunction(() => /壊れて/.test(document.querySelector('#mix-info').textContent));
assert.deepEqual(errors, []);
console.log('all ok');
await browser.close();
