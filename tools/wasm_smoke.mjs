// node tools/wasm_smoke.mjs  — smoke-test the built web/pkg in Node.
import { readFileSync } from 'node:fs';
import { initSync, render_track, track_plan_json, synthesize, synthesize_wav, commands_json, normalize, StreamDecoder } from '../web/pkg/miragift_wasm.js';
initSync({ module: readFileSync(new URL('../web/pkg/miragift_wasm_bg.wasm', import.meta.url)) });
const t = JSON.parse(commands_json());
console.log('named', t.named.length, 'all', t.all.length);
let ok = 0;
for (const sr of [44100, 48000]) for (const k of t.all) {
  const pcm = synthesize(k.code, sr, 0.5, 1, 0.15, 0.3, 0.006);
  const d = new StreamDecoder(sr);
  const pk = [...JSON.parse(d.push(pcm)), ...JSON.parse(d.push(new Float32Array(sr)))];
  if (pk.length === 1 && pk[0].valid && pk[0].code === k.code) ok++; else console.log('FAIL', sr, k.code, pk);
}
console.log('roundtrip ok', ok, '/ 256');
console.log('wav bytes', synthesize_wav('3234321', 48000, 0.5, 2, 0.15, 0.3, 0.006).length);
try { normalize('2222222'); } catch (e) { console.log('rejects bad:', e.message); }

// timeline: red@1.0, blue@2.0 (red's 2nd packet dropped), red@9.5 (past the end -> dropped)
console.log('plan', track_plan_json(new Float64Array([1.0, 2.0, 9.5]), '3234321,1414141,3234321', 10, 2, 0.3));
const tr = render_track(new Float64Array([1.0, 2.0, 9.5]), '3234321,1414141,3234321', 10, 48000, 0.5, 2, 0.3, 0.006);
const td = new StreamDecoder(48000);
console.log('track decodes', [...JSON.parse(td.push(tr)), ...JSON.parse(td.push(new Float32Array(48000)))].map((p) => `${p.start.toFixed(2)} ${p.code}`).join(', '));
