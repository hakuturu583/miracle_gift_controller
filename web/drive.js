// Opening files from Google Drive: sign in, choose in Google's own picker, download, and hand the
// file to the <input type="file"> next to the button as if it had been chosen there.
//
// The scope is drive.file, so the page can only read files chosen in the picker. The access token
// is kept in memory only.
import { GOOGLE_API_KEY, GOOGLE_CLIENT_ID } from './config.js';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';

const script = (src) => new Promise((resolve, reject) => {
  const s = document.createElement('script');
  s.src = src;
  s.onload = resolve;
  s.onerror = () => reject(new Error(src));
  document.head.append(s);
});

async function loadGoogle() {
  await Promise.all([script('https://accounts.google.com/gsi/client'), script('https://apis.google.com/js/api.js')]);
  await new Promise((callback, onerror) => { gapi.load('picker', { callback, onerror }); });
}

let token = null, expires = 0;

/** Must be called directly from a click, or the browser blocks the sign-in window. */
function signIn() {
  if (token && Date.now() < expires) return Promise.resolve();
  token = null;
  return new Promise((resolve, reject) => {
    google.accounts.oauth2.initTokenClient({
      client_id: GOOGLE_CLIENT_ID,
      scope: SCOPE,
      callback(r) {
        if (!r.access_token) { reject(new Error('Google ドライブの利用が許可されませんでした')); return; }
        token = r.access_token;
        expires = Date.now() + (r.expires_in - 60) * 1000;
        resolve();
      },
      error_callback(e) {
        if (e.type === 'popup_closed') resolve();
        else reject(new Error(e.type === 'popup_failed_to_open' ? 'ログイン画面を開けませんでした。ポップアップを許可してください' : 'Google にログインできませんでした'));
      },
    }).requestAccessToken();
  });
}

/** Resolves to `{ id, name }`, or null when cancelled. */
function pick() {
  return new Promise((resolve) => {
    const { Action, DocsView, Feature, PickerBuilder, ViewId } = google.picker;
    // No type filter: Drive has no fixed type for .miragift files.
    const view = () => new DocsView(ViewId.DOCS).setIncludeFolders(true);
    const picker = new PickerBuilder()
      .setAppId(GOOGLE_CLIENT_ID.split('-')[0]) // the project number; drive.file needs it
      .setDeveloperKey(GOOGLE_API_KEY)
      .setOAuthToken(token)
      .setLocale('ja')
      .enableFeature(Feature.SUPPORT_DRIVES)
      .addView(view().setParent('root'))
      .addView(view().setOwnedByMe(false))
      .setCallback((r) => {
        if (r.action !== Action.PICKED && r.action !== Action.CANCEL) return;
        picker.dispose();
        resolve(r.action === Action.PICKED ? r.docs[0] : null);
      })
      .build();
    picker.setVisible(true);
  });
}

async function download({ id, name }, signal) {
  const r = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media&supportsAllDrives=true`, {
    headers: { Authorization: `Bearer ${token}` }, signal,
  });
  if (r.status === 401) token = null;
  if (!r.ok) throw new Error(`「${name}」をダウンロードできませんでした（${r.status}）`);
  return new File([await r.blob()], name);
}

/** Sets up every `<span class="drive" data-for="id of the file input">`. */
export function setupDrive() {
  if (!GOOGLE_CLIENT_ID || !GOOGLE_API_KEY) return;
  const ready = loadGoogle();
  let running = null;
  // Opening something else meanwhile wins over a download that is still running.
  const cancel = () => { running?.abort(); running = null; };
  document.addEventListener('change', (e) => { if (e.target.type === 'file') cancel(); });
  document.querySelector('#new-form').addEventListener('submit', cancel);

  for (const place of document.querySelectorAll('.drive')) {
    const input = document.getElementById(place.dataset.for);
    const button = document.createElement('button'), status = document.createElement('span');
    button.type = 'button';
    button.textContent = 'Google ドライブから開く';
    button.disabled = true;
    status.className = 'note';
    status.setAttribute('aria-live', 'polite');
    place.append(button, ' ', status);
    ready.then(() => { button.disabled = false; }, () => { status.textContent = 'Google ドライブに接続できません'; });

    button.addEventListener('click', async () => {
      cancel();
      const my = running = new AbortController();
      status.textContent = '';
      try {
        await signIn();
        const doc = token && running === my && await pick();
        if (!doc || running !== my) return;
        status.textContent = `「${doc.name}」をダウンロード中…`;
        const file = await download(doc, my.signal);
        if (running !== my) return;
        const list = new DataTransfer();
        list.items.add(file);
        input.files = list.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
        status.textContent = '';
      } catch (err) {
        status.textContent = my.signal.aborted ? '' : err.message || String(err);
      } finally {
        if (my.signal.aborted) status.textContent = '';
        if (running === my) running = null;
      }
    });
  }
}
