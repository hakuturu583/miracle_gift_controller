import init, { commands_json } from './pkg/miragift_wasm.js';
import { setupMixer } from './mixer.js';

await init();
setupMixer(JSON.parse(commands_json()));
