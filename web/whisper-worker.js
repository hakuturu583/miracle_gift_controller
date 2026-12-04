// Runs Whisper (Transformers.js) off the main thread. Input: 16 kHz mono Float32Array.
// Output: {type:'done', chunks:[{timestamp:[start,end], text}]}.
self.onmessage = async ({ data }) => {
  const { audio, model, device, language, tfUrl, ortWasm } = data;
  try {
    const tf = await import(tfUrl);
    tf.env.allowLocalModels = false;
    if (ortWasm) tf.env.backends.onnx.wasm.wasmPaths = ortWasm;
    const dtype = device === 'webgpu' ? { encoder_model: 'fp32', decoder_model_merged: 'q4' } : 'q8';
    const asr = await tf.pipeline('automatic-speech-recognition', model, {
      device, dtype,
      progress_callback: (p) => self.postMessage({ type: 'progress', p: { status: p.status, file: p.file, loaded: p.loaded, total: p.total } }),
    });
    self.postMessage({ type: 'progress', p: { status: 'ready' } });
    const opts = { task: 'transcribe', return_timestamps: true, chunk_length_s: 30, stride_length_s: 5 };
    if (language) opts.language = language;
    const out = await asr(audio, opts);
    self.postMessage({ type: 'done', text: out.text, chunks: out.chunks });
  } catch (err) {
    const m = String(err?.message || err);
    self.postMessage({ type: 'error', message: /fetch|network/i.test(m) ? `${m}（モデルを Hugging Face から取得できませんでした。ネットワークを確認してください）` : m });
  }
};
