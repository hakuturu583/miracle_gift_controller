# miracle_gift_controller

ミラクルギフトパレードのペンライト（ミラギフ棒）を、スマホや PC のスピーカーから出す近超音波で操作するツールです。Rust で書いた本体を WebAssembly にコンパイルしてブラウザで動かします。
プロトコルは [PROTOCOL.md](PROTOCOL.md)、編集データの保存形式は [PROJECT_FORMAT.md](PROJECT_FORMAT.md) にまとめています。

## 構成

| パス | 内容 |
|---|---|
| `crates/miragift-core` | プロトコル、事前合成シンセ、ストリーミングデコーダ、コード表（128 件）。依存なし |
| `crates/miragift-wasm` | wasm-bindgen バインディング（`synthesize`, `synthesize_wav`, `commands_json`, `StreamDecoder`） |
| `crates/miragift-cli` | `miragift gen / list / decode / scan`（WAV の生成と解析） |
| `web/` | ブラウザ UI（音源への信号埋め込み、色ボタン、コード直接入力、WAV 保存、マイク受信テスト） |
| `tools/gen_table.py` | 参照実装の `mlc.ts` から `table.rs` を生成する |

## ビルド

```sh
cargo test                                   # 全 128 コード × 44.1/48 kHz の合成→復号、帯域外漏れ、ノイズ耐性
wasm-pack build crates/miragift-wasm --target web --release --out-dir ../../web/pkg --no-typescript
python3 -m http.server 8765 -d web           # http://localhost:8765/
node tools/wasm_smoke.mjs                    # WASM 版の往復テスト
node tools/editor_smoke.mjs                  # 編集画面のテスト（Playwright と、上のサーバーの起動が必要）
```

スマホから使うには `web/` を HTTPS で配信してください（GitHub Pages など）。マイク受信テストは HTTPS か localhost でしか動きません。

## 音源に信号を埋め込む

Web UI の「音源に光らせる信号を埋め込む」で、MP3 などに制御信号を重ねて WAV に書き出せます。処理はブラウザ内で完結し、音源は送信しません。

1. 音源を選び、色を変えたい位置で色ボタンを押す（指令はブラウザに自動保存）
2. 試聴して確認し、「WAVを書き出す」を押す

* **タイミング**: 指定した時刻に 7 音目が終わるよう、約 0.95 s 前から同期音＋7 音を鳴らす。指令どうしは 1.08 s 以上あける
* **信号の強さ**: 録音の実測比（音楽の RMS に対して −13.3 dB）で、曲を通して一定。UI で増減できる
* **音質**: 元のサンプルレートのまま処理し、信号区間以外の波形には手を加えない。18.25〜19.75 kHz で音楽が強い箇所だけ、信号の前後に限ってその帯域を除く。合計が −1 dBFS を超えるときは、曲全体を一律に下げる（リミッターは使わない）
* **確認**: 合成後の音をデコーダで読み直し、読めない信号があれば表示する
* 書き出した WAV を MP3/AAC に再圧縮したり動画サイトに上げたりすると、18 kHz 以上が削られて光らなくなることが多い

### 小節ごとのプレビュー

BPM を入れると曲を小節で区切り、1 小節ずつ再生しながらライトの光り方を表示します。

* 再生方法は「1小節を繰り返す」「1小節で止まる」「止めずに続ける」から選ぶ
* 小節の頭がずれるときは、1 小節目の頭の時刻を指定する。曲の途中でテンポが変わる曲には対応しない
* 小節の一覧を押すとその頭へ移動するので、そこで色ボタンを押せば小節の頭に指令を置ける

### 編集の保存と再開

* **プロジェクト（`.miragift`）**: 元の音源ファイルをそのまま、指令・設定と一緒に保存する。何度保存しても劣化しない。編集を続けるならこちらを使う
* **信号入りの WAV**: 書き出した WAV などを選ぶと、入っている信号を読み取って指令に戻す。元の信号は、その前後だけ 18.25〜19.75 kHz を取り除いて消すため、その部分の高音はわずかに失われる。「光るのが遅いときの補正」は WAV から分からないので 0 に戻る

## ライトのシミュレータ

WAV などから制御信号をデコーダで読み取り、ライトの光り方を再生に合わせて表示します。埋め込み画面の「シミュレータで見る」なら、書き出す WAV と同じデータで確認できます。

* 色とテンポはコード表による（1 色 = 1 拍）。光り始めは 7 音目が終わった瞬間、同じ指令の連送では模様を最初からやり直さない、と仮定している。いずれも実機では未確認
* 機種（通常／🍓）を切り替えられる。🍓 専用の指令に、通常機は反応しない
* ボイスメモのロスレス録音（ALAC の m4a）は Chrome では開けない。Safari を使うか WAV に変換する

## CLI

```sh
cargo run --release -p miragift-cli -- list
cargo run --release -p miragift-cli -- gen red -o red.wav          # 名前でも 7 桁コードでも指定できる
cargo run --release -p miragift-cli -- decode rec.wav --segments
cargo run --release -p miragift-cli -- scan rec.wav                 # プロトコルを仮定しないトーン解析
```

## 成功率を上げるコツ

* 端末の音量は最大近くにし、UI の音量（既定 −6 dBFS）で調整する。歪むときは UI 側の音量を下げる
* Bluetooth スピーカーは避ける（SBC/AAC などのコーデックが 16 kHz 以上をカットすることが多い）。内蔵スピーカーか有線にする
* 「マイクで受信テスト」で余裕 (margin) が 10 dB 以上出る距離と音量を目安にする
