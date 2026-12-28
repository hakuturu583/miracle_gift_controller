# プロジェクトファイル（.miragift）

編集の途中を保存し、あとで同じ状態から続けるための形式です。実装は `web/project.js` にあります。

中身は通常の ZIP で、拡張子を `.zip` に変えれば一般のツールで開けます。

| パス | 内容 |
|---|---|
| `project.json` | 指令と設定（UTF-8 の JSON） |
| `audio/<元のファイル名>`（信号だけのファイルにはない） | 選んだ音源ファイルそのもの。1 バイトも変えず、再エンコードもしない |

* 合成後の音は入れない。開いたときに、元の音源と指令から作り直す
* 信号入りの音源を選んだ場合は、信号を消す前の元ファイルを入れる。開くたびに同じ処理で信号を取り除き、指令は `project.json` のものを使う
* 書き込みは無圧縮（音源はほとんど縮まないため）。読み込みは Deflate にも対応するので、展開して別のツールで固め直したファイルも開ける
* 読み込み時に CRC-32 を確認し、壊れていれば開かない。4 GB を超えるもの（ZIP64）には対応しない

## project.json

```json
{
  "format": "miragift-project",
  "version": 1,
  "name": "song.mp3",
  "audio": { "path": "audio/song.mp3", "name": "song.mp3" },
  "cues": [{ "time": 12.5, "code": "3234321" }],
  "mix": { "toneOffsetDb": 0, "repeat": 2, "latencySec": 0, "wavBits": 24 },
  "bars": { "bpm": 128, "beats": 4, "offset": 0.35, "mode": "loop" }
}
```

| 項目 | 意味 |
|---|---|
| `version` | 1 曲なら 1、曲をつなげたものは 2（下記）。古い実装では正しく読めない変更をしたときに上げる。自分より新しい版のファイルは開かない |
| `name` | 曲の名前（音源があればそのファイル名） |
| `audio.path` / `audio.name` | ZIP 内の位置 / 元のファイル名。信号だけのファイルでは `audio` が `null` |
| `duration` | 長さ（秒）。信号だけのファイルにある |
| `cues[].time` | 光り方を変える時刻（音源の先頭からの秒）。信号を鳴らし始める時刻ではない |
| `cues[].code` | 7 桁コード |
| `mix.toneOffsetDb` | 信号の強さ（実測比からの差、dB） |
| `mix.repeat` | 1 指令の送信回数 |
| `mix.latencySec` | 光るのが遅いときの補正（秒） |
| `mix.wavBits` | 書き出す WAV のビット数（16 / 24） |
| `bars.bpm` | BPM。未設定なら `null` |
| `bars.beats` / `bars.offset` | 1 小節の拍数 / 1 小節目の頭（秒、負も可） |
| `bars.tempoMap` | MIDI から取り込んだテンポと拍子。あれば `bpm` と `beats` の代わりに使う。`tempos: [{ q, bpm }]`、`meters: [{ q, num, den }]` で、`q` は 1 小節目の頭からの四分音符の数、`bpm` は四分音符のテンポ |
| `bars.mode` | 小節の再生方法（`loop` 繰り返す / `once` 1 小節で止まる / `through` 止めずに続ける） |

## 曲をつなげたもの（version 2）

`audio` と `duration` の代わりに、曲の一覧 `sources` と並び順 `parts` を持ちます。くり返す曲の音源は 1 つだけ入れます。

```json
{
  "format": "miragift-project",
  "version": 2,
  "name": "a＋b",
  "sources": [
    { "name": "a.mp3", "path": "audio/1-a.mp3" },
    { "name": "無音", "path": null, "duration": 2, "gap": true },
    { "name": "b.wav", "path": "audio/3-b.wav" }
  ],
  "parts": [0, 1, 2, 1, 2],
  "cues": [],
  "bars": { "mode": "loop", "sources": [{ "bpm": 128, "beats": 4, "offset": 0.35 }, null, null] }
}
```

| 項目 | 意味 |
|---|---|
| `sources[].path` | ZIP 内の位置。音源のない部分は `null` で、`duration`（秒）が長さになる |
| `sources[].gap` | 曲の間に入れた無音なら `true` |
| `parts` | 鳴らす順の、`sources` の番号（0 から） |
| `cues[].time` | つなげた全体の先頭からの秒 |
| `bars.sources` | `sources` と同じ順の小節の設定。`offset` はその曲の先頭からの秒。`sources` が 1 種類だけなら version 1 と同じ形 |
