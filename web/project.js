// Project files (.miragift): a ZIP holding project.json and the audio file exactly as it was
// chosen, so saving and opening again loses nothing. The format is described in PROJECT_FORMAT.md.

const FORMAT = 'miragift-project';
const VERSION = 2; // 1: one song, 2: several joined; single songs are still written as 1

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** ZIP without compression. `files` is `[{ name, bytes }]`. */
function zip(files) {
  const parts = [], directory = [];
  let at = 0;
  for (const { name, bytes } of files) {
    const path = new TextEncoder().encode(name);
    // The part shared by the local header and the directory entry. Flag 0x800: the name is UTF-8.
    const common = new DataView(new ArrayBuffer(26));
    common.setUint16(0, 20, true);
    common.setUint16(2, 0x800, true);
    common.setUint16(8, 0x21, true); // 1980-01-01, so that equal projects give equal files
    common.setUint32(10, crc32(bytes), true);
    common.setUint32(14, bytes.length, true);
    common.setUint32(18, bytes.length, true);
    common.setUint16(22, path.length, true);
    const tail = new DataView(new ArrayBuffer(14));
    tail.setUint32(10, at, true);
    parts.push(Uint8Array.of(0x50, 0x4b, 3, 4), common, path, bytes);
    directory.push(Uint8Array.of(0x50, 0x4b, 1, 2, 20, 0), common, tail, path);
    at += 30 + path.length + bytes.length;
  }
  const size = directory.reduce((n, p) => n + p.byteLength, 0);
  if (at + size > 0xfffffffe) throw new Error('音源が大きすぎて保存できません');
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, size, true);
  end.setUint32(16, at, true);
  return new Blob([...parts, ...directory, end], { type: 'application/octet-stream' });
}

/** Reads a ZIP, also one that was unpacked and compressed again by another tool. */
async function unzip(buffer) {
  const v = new DataView(buffer), text = new TextDecoder();
  let end = buffer.byteLength - 22;
  while (end >= 0 && v.getUint32(end, true) !== 0x06054b50) end--;
  if (end < 0) throw new Error('末尾が欠けています');
  const files = new Map();
  let o = v.getUint32(end + 16, true);
  for (let i = v.getUint16(end + 10, true); i > 0; i--) {
    if (v.getUint32(o, true) !== 0x02014b50) throw new Error('目次が壊れています');
    const method = v.getUint16(o + 10, true), crc = v.getUint32(o + 16, true), size = v.getUint32(o + 20, true);
    const nameLen = v.getUint16(o + 28, true), local = v.getUint32(o + 42, true);
    const name = text.decode(new Uint8Array(buffer, o + 46, nameLen));
    o += 46 + nameLen + v.getUint16(o + 30, true) + v.getUint16(o + 32, true);
    files.set(name, async () => {
      const from = local + 30 + v.getUint16(local + 26, true) + v.getUint16(local + 28, true);
      let bytes = new Uint8Array(buffer, from, size);
      if (method === 8) {
        bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
      } else if (method !== 0) throw new Error('対応していない圧縮形式です');
      if (crc32(bytes) !== crc) throw new Error(`${name} が壊れています`);
      return bytes;
    });
  }
  return files;
}

export async function isProject(blob) {
  const b = new Uint8Array(await blob.slice(0, 4).arrayBuffer());
  return b[0] === 0x50 && b[1] === 0x4b && b[2] === 3 && b[3] === 4;
}

/**
 * `parts` are the pieces of the song in order, `{ name, source, duration, gap }`: `source` is the
 * original file, or null for `duration` seconds of silence. A piece that repeats is the same object
 * again and is stored once. `edit` is everything else worth keeping (plain JSON).
 */
export async function packProject(name, parts, edit) {
  const files = [], safe = (n) => n.replace(/[\\/]/g, '_');
  const keep = async (path, source) => { files.push({ name: path, bytes: new Uint8Array(await source.arrayBuffer()) }); return path; };
  let head;
  if (parts.length === 1) {
    const { source } = parts[0];
    head = { version: 1, name, audio: source ? { path: await keep(`audio/${safe(name)}`, source), name } : null };
  } else {
    const all = [...new Set(parts)], sources = [];
    for (const [i, p] of all.entries()) {
      sources.push(p.source ? { name: p.name, path: await keep(`audio/${i + 1}-${safe(p.name)}`, p.source) }
        : { name: p.name, path: null, duration: p.duration, ...(p.gap ? { gap: true } : {}) });
    }
    head = { version: 2, name, sources, parts: parts.map((p) => all.indexOf(p)) };
  }
  const json = JSON.stringify({ format: FORMAT, ...head, ...edit }, null, 2);
  return zip([{ name: 'project.json', bytes: new TextEncoder().encode(json) }, ...files]);
}

/** Returns `{ name, parts, edit }`, the arguments given to `packProject`. */
export async function unpackProject(blob) {
  let files, edit;
  try {
    files = await unzip(await blob.arrayBuffer());
    if (!files.has('project.json')) throw new Error('project.json がありません');
    edit = JSON.parse(new TextDecoder().decode(await files.get('project.json')()));
  } catch (err) {
    throw new Error(`プロジェクトファイルとして開けません（${err.message}）`);
  }
  if (edit?.format !== FORMAT) throw new Error('ミラギフ棒コントローラーのプロジェクトではありません');
  if (!(edit.version <= VERSION)) throw new Error('新しい版で保存されたプロジェクトです。ページを再読み込みしてください');
  const audio = async (path) => {
    const read = files.get(path);
    if (!read) throw new Error('プロジェクトに音源が入っていません');
    return new Blob([await read()]);
  };
  const name = String(edit.name || edit.audio?.name || 'audio');
  if (edit.version !== 2) return { name, parts: [{ name, source: edit.audio ? await audio(edit.audio.path) : null, duration: edit.duration }], edit };
  const sources = [];
  for (const s of edit.sources ?? []) {
    if (!s.path && !(s.duration > 0)) throw new Error('プロジェクトの曲の長さが正しくありません');
    sources.push({ name: String(s.name), source: s.path ? await audio(s.path) : null, duration: s.duration, ...(s.gap ? { gap: true } : {}) });
  }
  const parts = (edit.parts ?? []).map((i) => sources[i]);
  if (!parts.length || parts.includes(undefined)) throw new Error('プロジェクトの曲の並びが正しくありません');
  return { name, parts, edit };
}
