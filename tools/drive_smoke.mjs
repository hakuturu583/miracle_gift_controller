// node tools/drive_smoke.mjs — opens a .miragift file through the Google Drive button in headless
// Chromium. Google's scripts and the Drive API are replaced by stand-ins, so this does not check
// the real sign-in. Needs Playwright and `python3 -m http.server 8765 -d web` running.
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const { chromium } = createRequire(import.meta.url)('playwright');

const browser = await chromium.launch();
const errors = [];
const js = (body) => ({ contentType: 'text/javascript', body });
async function open(configured) {
  const page = await (await browser.newContext()).newPage();
  page.setDefaultTimeout(8000);
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.route('**/config.js*', (r) => r.fulfill(js(configured
    ? "export const GOOGLE_CLIENT_ID = '42-x.apps.googleusercontent.com', GOOGLE_API_KEY = 'key';"
    : "export const GOOGLE_CLIENT_ID = '', GOOGLE_API_KEY = '';")));
  await page.route('https://accounts.google.com/gsi/client', (r) => r.fulfill(js(`
    window.signIns = 0; window.google ??= {};
    google.accounts = { oauth2: { initTokenClient: (o) => ({ requestAccessToken() {
      signIns++;
      setTimeout(() => window.closePopup ? o.error_callback({ type: 'popup_closed' }) : o.callback({ access_token: 'tok', expires_in: 3600 }));
    } }) } };`)));
  await page.route('https://apis.google.com/js/api.js', (r) => r.fulfill(js(`
    window.google ??= {}; window.used = {};
    const chain = (methods) => class { constructor() { for (const m of methods) this[m] = (v) => { (used[m] = v); return this; }; } };
    google.picker = {
      Action: { PICKED: 'picked', CANCEL: 'cancel', LOADED: 'loaded' }, Feature: { SUPPORT_DRIVES: 'sdr' }, ViewId: { DOCS: 'all' },
      DocsView: chain(['setIncludeFolders', 'setParent', 'setOwnedByMe']),
      PickerBuilder: class extends chain(['setAppId', 'setDeveloperKey', 'setOAuthToken', 'setLocale', 'enableFeature', 'addView', 'setCallback']) {
        build() { return { dispose() {}, setVisible() { const cb = used.setCallback; cb({ action: 'loaded' }); setTimeout(() => cb(window.answer)); } }; }
      },
    };
    window.gapi = { load: (_, o) => setTimeout(o.callback) };`)));
  await page.goto('http://127.0.0.1:8765/index.html');
  await page.waitForSelector('#mix-palette button', { state: 'attached' });
  return page;
}
const info = (page) => page.textContent('#mix-info');
const cues = (page) => page.$$eval('#mix-cues tr', (rows) => rows.map((r) => [r.querySelector('input').value, r.children[2].textContent]));

// Without configuration there is no button and nothing is loaded from Google.
const plain = await open(false);
assert.equal(await plain.locator('.drive button').count(), 0);
assert.equal(await plain.evaluate(() => typeof window.google), 'undefined');
await plain.fill('#new-length', '33');
await plain.click('#new-form button');
await plain.waitForSelector('#mix-body:not([hidden])');
await plain.locator('#mix-palette button').nth(3).click();
const saved = await cues(plain);
const [d] = await Promise.all([plain.waitForEvent('download'), plain.click('#mix-signals')]);
const path = join(mkdtempSync(join(tmpdir(), 'miragift-')), 'a.miragift');
await d.saveAs(path);

const page = await open(true);
let status = 200, asked = null, hold = null;
await page.route('https://www.googleapis.com/drive/**', async (r) => {
  asked = r.request();
  if (hold) await hold;
  await r.fulfill({ status, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization' }, body: status === 200 ? readFileSync(path) : '{}' }).catch(() => {});
});
const button = page.locator('.drive[data-for=mix-file] button'), message = page.locator('.drive[data-for=mix-file] .note');

await page.evaluate(() => { window.closePopup = true; });
await button.click();
await page.waitForTimeout(100);
assert.equal(await message.textContent(), '');
await page.evaluate(() => { window.closePopup = false; window.answer = { action: 'cancel' }; });
await button.click();
await page.waitForTimeout(100);
assert.equal(asked, null);

await page.evaluate(() => { window.answer = { action: 'picked', docs: [{ id: 'abc', name: '曲.miragift' }] }; });
status = 404;
await button.click();
await page.waitForFunction(() => /ダウンロードできませんでした（404）/.test(document.querySelector('.drive .note').textContent));

status = 200;
await button.click();
await page.waitForSelector('#mix-body:not([hidden])');
assert.match(await info(page), /0:33/);
assert.deepEqual(await cues(page), saved);
assert.equal(await message.textContent(), '');
assert.match(asked.url(), /files\/abc\?alt=media/);
assert.equal(asked.headers().authorization, 'Bearer tok');
assert.equal(await page.evaluate(() => used.setAppId), '42');
assert.equal(await page.evaluate(() => signIns), 2); // the closed one, then one token for the rest

// The same for the signals to merge.
await page.evaluate(() => { document.querySelector('#merge').open = true; });
await page.click('.drive[data-for=merge-file] button');
await page.waitForSelector('#merge-form:not([hidden])');

// Starting something else while downloading drops the download.
let release;
hold = new Promise((r) => { release = r; });
await button.click();
await page.waitForFunction(() => /ダウンロード中/.test(document.querySelector('.drive .note').textContent));
await page.fill('#new-length', '50');
await page.click('#new-form button');
await page.waitForFunction(() => /0:50/.test(document.querySelector('#mix-info').textContent));
release();
await page.waitForTimeout(300);
assert.match(await info(page), /0:50/);
assert.equal(await message.textContent(), '');

assert.deepEqual(errors, []);
console.log('drive ok');
await browser.close();
