`@ffmpeg/ffmpeg` 0.12.15 (`dist/esm`, unmodified), MIT License, https://github.com/ffmpegwasm/ffmpeg.wasm

Vendored so that its module worker is same-origin (a cross-origin `new Worker()` from a CDN fails).
The ffmpeg core itself (`@ffmpeg/core`, ~31 MB) is fetched from a CDN only when exporting an mp4;
see `FFMPEG_CORE` in `web/editor.js`.
