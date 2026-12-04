# miracle_gift_controller

ミラクルギフトパレードのペンライト（ミラギフ棒）を、スマホや PC のスピーカーから出す近超音波で操作するツールです。Rust で書いた本体を WebAssembly にコンパイルしてブラウザで動かします。
プロトコルは [PROTOCOL.md](PROTOCOL.md) にまとめています。

## 構成

| パス | 内容 |
|---|---|
| `crates/miragift-core` | プロトコル、事前合成シンセ、ストリーミングデコーダ、コード表（128 件）。依存なし |
| `crates/miragift-wasm` | wasm-bindgen バインディング（`synthesize`, `synthesize_wav`, `commands_json`, `StreamDecoder`） |
| `crates/miragift-cli` | `miragift gen / track / list / decode / scan`（WAV の生成と解析） |
| `web/` | ブラウザ UI（色ボタン、コード直接入力、WAV 保存、マイク受信テスト） |
| `web/editor.html` | タイムライン編集（mp4 に合わせてキューを置く、再生プレビュー、信号入り mp4 書き出し、Whisper で歌詞の文字起こし） |
| `web/vendor/ffmpeg` | `@ffmpeg/ffmpeg` 0.12.15 の ESM ラッパー（MIT）。core 本体は書き出し時に CDN から取得 |
| `tools/gen_table.py` | 参照実装の `mlc.ts` から `table.rs` を生成する |

## ビルド

```sh
cargo test                                   # 全 128 コード × 44.1/48 kHz の合成→復号、帯域外漏れ、ノイズ耐性
wasm-pack build crates/miragift-wasm --target web --release --out-dir ../../web/pkg --no-typescript
python3 -m http.server 8765 -d web           # http://localhost:8765/
node tools/wasm_smoke.mjs                    # WASM 版の往復テスト
```

スマホから使うには `web/` を HTTPS で配信してください（GitHub Pages など）。マイク受信テストは HTTPS か localhost でしか動きません。

## CLI

```sh
cargo run --release -p miragift-cli -- list
cargo run --release -p miragift-cli -- gen red -o red.wav          # 名前でも 7 桁コードでも指定できる
cargo run --release -p miragift-cli -- track cues.txt --duration 240 -o sig.wav   # 「時刻 コード」の行を並べたキューシートから 1 本の信号トラックを作る
cargo run --release -p miragift-cli -- decode rec.wav --segments
cargo run --release -p miragift-cli -- scan rec.wav                 # プロトコルを仮定しないトーン解析
```

## タイムライン編集（`editor.html`）

1. mp4 / m4a / mp3 / wav などを開く（ファイルはブラウザ内だけで処理し、外部には送りません）
2. コマンドを選び、再生しながら `C`（または Enter）で再生位置にキューを置く。`1`〜`9` で最近使ったコマンドを置ける
3. キューはタイムライン上でドラッグして動かし、`←`/`→` で微調整する。再生中は信号も同期して鳴るので、実機で確認できる
4. 「信号入り mp4 を書き出す」で書き出す。映像は再エンコードせずコピーし、音声は「音源（17 kHz 以上をカット）＋信号」を AAC 256 kbps（`-cutoff 20000`）で作り直す。書き出したファイルから信号を復号し、何パケット読めたかを表示する

* キューの位置は「光ってほしい時刻」。信号は「前倒し」（既定 0.89 秒 = 1 パケット）だけ早く送り始める
* 次のキューと重なるパケットは丸ごと省く（途中で切ると別のコマンドとして受信されうるため）。重なり方の判定は Rust の `synth::track_plan` で、プレビュー・書き出し・CLI のすべてがこれを使う
* 歌詞: 「文字起こし」でブラウザ内の Whisper（Transformers.js）を動かし、区間ごとのタイムスタンプ付きで歌詞レーンに並べる。LRC / SRT / VTT の読み込みと LRC の保存にも対応
* 編集内容はブラウザに自動保存される（ファイル名とサイズで区別）。プロジェクト JSON の保存と読み込みもできる
* CLI でも同じ信号を作れる: エディタの「キューシート」を保存して `miragift track cues.txt --duration 秒 -o sig.wav` を実行し、ffmpeg で混ぜる

```sh
ffmpeg -i in.mp4 -i sig.wav -filter_complex "[0:a]lowpass=f=17000,lowpass=f=17000,volume=0.45[m];[1:a]aresample=48000[s];[m][s]amix=inputs=2:normalize=0" \
       -map 0:V -c:v copy -c:a aac -b:a 256k -cutoff 20000 -ar 48000 out.mp4
```

## 成功率を上げるコツ

* 端末の音量は最大近くにし、UI の音量（既定 −6 dBFS）で調整する。歪むときは UI 側の音量を下げる
* Bluetooth スピーカーは避ける（SBC/AAC などのコーデックが 16 kHz 以上をカットすることが多い）。内蔵スピーカーか有線にする
* 「マイクで受信テスト」で余裕 (margin) が 10 dB 以上出る距離と音量を目安にする
